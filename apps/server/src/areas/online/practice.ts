// Made-up online customers. They sign in, send money, send a check by picture, ask for a loan and turn on alerts.
// Everything goes through the same functions as the screens use.
import { routing } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { deflateSync, crc32 } from "node:zlib";
import { many, one, tx } from "../../db.ts";
import type { PracticeKit } from "../../registry.ts";
import { hashPassword, sha256 } from "../../secrets.ts";
import { ACTIONS, newUser, personFor } from "./act.ts";
import type { Action } from "./act.ts";
import { consentPaper } from "./alerts.ts";
import { applyFor, signWords } from "./apply.ts";
import { login } from "./auth.ts";
import { userRow } from "./core.ts";
import type { User } from "./core.ts";

const FAR = routing("99000099");
/** A small made-up picture of a check, so that the picture pages have something to show. */
export function picture(shade: number): { type: "image/png"; data: string } {
  const chunk = (kind: string, data: Buffer): Buffer => { const body = Buffer.concat([Buffer.from(kind), data]), out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4); return out; };
  const w = 120, h = 50, head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; // grey
  const rows = Buffer.concat(Array.from({ length: h }, (_, y) => Buffer.from([0, ...Array.from({ length: w }, (_, x) => (y % 12 === 6 && x > 10 && x < 100 ? 40 : shade))])));
  return { type: "image/png", data: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]).toString("base64") };
}
const key = (k: PracticeKit): string => { const h = Array.from({ length: 32 }, () => k.dice.int(0, 15).toString(16)); h[12] = "4"; h[16] = "8"; const s = h.join(""); return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`; };
const userOf = async (k: PracticeKit, login_: string): Promise<User | undefined> => one<User>(k.b.pool, "select * from online_user where login = $1 and status = 'active'", [login_]);
/** What a customer does on a screen. A refusal is not an error in practice. */
async function does(k: PracticeKit, u: User, name: keyof typeof ACTIONS, input: object): Promise<boolean> {
  const a = ACTIONS[name] as unknown as Action<unknown>;
  try { await a.run({ b: k.b, u: (await userRow(k.b.pool, u.id))!, key: key(k), lang: "en" }, a.input.parse(input)); return true; }
  catch (e) { if ((e as { code?: unknown }).code === undefined && (e as Error).name !== "RuleError") throw e; return false; }
}
const make = (k: PracticeKit, customer: string, name: string, role: User["role"], login_: string): Promise<string> => tx(k.b.pool, async (q) => {
  const id = await newUser(q, customer, name, role, "303-555-0142");
  const person = role === "person" ? null : await personFor(q, { name, born: role === "owner" ? "1975-04-04" : "1991-09-09" });
  await q.query("update online_user set status = 'active', login = $2, password = $3, person = $4, checked = true where id = $1", [id, login_, hashPassword(sha256(`${k.b.id}-${login_}-practice`)), person]);
  return id;
});
const accounts = (k: PracticeKit, customer: string): Promise<{ id: string; number: string; free: Cents }[]> => many(k.b.pool,
  "select d.id, d.number, (-a.balance - p.min_balance)::bigint free from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.customer = $1 and d.status = 'open' and p.type <> 'certificate' order by free desc", [customer]);

export async function start(k: PracticeKit): Promise<void> {
  const kind = k.b.cfg.kind;
  // Customers with money, without staff, without a court order or a guardian. In a city all customers are departments.
  const pick = (what: string[], not: string[]): Promise<{ id: string; name: string } | undefined> => one(k.b.pool,
    `select c.id, c.name from customer c join deposit d on d.customer = c.id join acct a on a.id = d.id join product p on p.id = d.product
     where c.kind = any($1) and d.status = 'open' and p.type <> 'certificate' and c.id <> all($2) and not c.is_owner and c.id not in (select customer from staff where customer is not null)
       and c.id not in (select customer from cust_actor) and d.id not in (select deposit from cust_order) and d.id not in (select deposit from cust_account) and d.id not in (select deposit from block where lifted is null)
     group by c.id, c.name order by exists (select 1 from ach_company f where f.customer = c.id and f.stopped is null) desc, count(distinct d.id) desc, sum(-a.balance) desc, c.id limit 1`, [what, not]);
  const person = await pick(kind === "city" ? ["government"] : ["person"], []);
  const business = person && await pick(kind === "city" ? ["government"] : ["business", "nonprofit"], [person.id]);
  if (!person || !business) return;
  await make(k, person.id, kind === "city" ? "Pat Rademaker" : person.name, "person", "demo-person");
  const owner = await make(k, business.id, "Olive Underhay", "owner", "demo-owner");
  const clerk = await make(k, business.id, "Casey Vasquell", "member", "demo-clerk");
  const company = await one<{ id: number; deposit: string }>(k.b.pool, "select id, deposit from ach_company where customer = $1 and stopped is null order by id limit 1", [business.id]);
  const mineAccounts = await accounts(k, business.id), first = mineAccounts.find((a) => a.id === company?.deposit) ?? mineAccounts[0]!;
  await k.b.pool.query('insert into online_right ("user", account, may_see, may_pay, may_approve, top) values ($1,$2,true,true,false,$3)', [clerk, first.id, 500_000]);
  await k.b.pool.query("insert into online_business (customer, two_above) values ($1, $2)", [business.id, 100_000]);
  const p = (await userOf(k, "demo-person"))!, o = (await userRow(k.b.pool, owner))!, c = (await userRow(k.b.pool, clerk))!;
  // Sign-in with the password and the pretend text message.
  for (const u of [p, o, c]) {
    const password = sha256(`${k.b.id}-${u.login}-practice`), step = await login(k.b, { user: u.login!, password }, { device: undefined, address: "practice" });
    const code = "phone" in step ? /\d{6}/.exec(step.phone ?? "")?.[0] : undefined;
    if (code) await login(k.b, { user: u.login!, password, code }, { device: undefined, address: "practice" });
  }
  await does(k, p, "alerts.set", { low: 50_000, large: 100_000, signin: true, card: true, late: true });
  await does(k, o, "alerts.set", { low: null, large: 200_000, signin: true, card: false, late: true });
  // The yes to electronic papers, with the test paper.
  await does(k, p, "consent.ask", {});
  await does(k, p, "consent.yes", { code: await consentPaper(k.b, p) });
  await does(k, p, "message.send", { subject: "A question about my account", text: "When do you send the statements?" });
  await does(k, p, "payee.add", { name: "Vista Verde Water", address: "1 Spring Road, Vista Verde", routing: FAR, account: "5550123" });
  // A payment of the business that waits for its owner.
  await does(k, c, "transfer.bank", { from: first.id, name: "Foothill Supply", routing: FAR, account: "7700123", type: "checking", amount: 150_000 });
  // A pay list: the clerk makes it, the owner says yes, and then it waits for the bank.
  if (company) {
    await does(k, c, "company.file", { company: company.id, way: "pay", secc: "PPD", csv: `Rosa Quill,${FAR},550010001,checking,410.00\nTheo Marsh,${FAR},550010002,checking,385.00` });
    // The clerk may make a list, but the owner says yes. The clerk has no right to say yes.
    const list = await one<{ id: number }>(k.b.pool, "select id from online_request where type = 'my.batch' and state = 'waiting' order by id desc limit 1");
    if (list) await does(k, o, "request.approve", { request: list.id });
  }
  // A new person asks for a loan online.
  if (kind !== "city") {
    const form = { kind: "loan" as const, amount: kind === "cu" ? 900_000 : 2_500_000, months: 48, purpose: "A car for work", signName: "Robin Castellan" };
    const words = await signWords(k.b, form);
    await applyFor(k.b, { ...form, name: "Robin Castellan", born: "1991-05-14", address: "44 Mesa Street, Vista Verde", phone: "303-555-0177", taxId: "900-55-0177", signSha: words.sha, papers: [{ name: "Photo paper (made up)", ...picture(210) }] }, null);
  }
}

export async function day(k: PracticeKit): Promise<void> {
  const p = await userOf(k, "demo-person");
  if (!p) return;
  const accts = await accounts(k, p.customer), from = accts[0];
  if (!from) return;
  const n = (await one<{ n: number }>(k.b.pool, "select count(*) n from close_log"))!.n;
  const small = (): Cents => Math.max(500, Math.min(k.dice.int(1_000, 9_000), Math.floor(from.free / 20)));
  if (n % 4 === 0 && accts[1]) await does(k, p, "transfer.own", { from: from.id, to: accts[1].id, amount: small() });
  if (n % 4 === 1) {
    const payee = await one<{ id: string }>(k.b.pool, "select id from pay_payee where customer = $1 and status = 'active' order by id limit 1", [p.customer]);
    if (payee) await does(k, p, "bill.pay", { from: from.id, payee: payee.id, amount: small(), way: "transfer", fraudOk: true });
  }
  if (n % 4 === 2) await does(k, p, "transfer.bank", { from: from.id, name: "Ada Farrow", routing: FAR, account: "8812345", type: "checking", amount: small() });
  // A check by picture, now and then. The newest one is left for a staff member to look at.
  if (n % 5 === 1) await does(k, p, "deposit.picture", { account: from.id, amount: k.dice.int(2_000, 40_000), routing: routing("99000077"), checkAccount: "4400123", number: String(2000 + n), front: picture(235), back: picture(220) });
  if (n === 2) {
    const card = await one<{ id: string }>(k.b.pool, "select id from card where deposit = $1 and status = 'active' limit 1", [from.id]);
    if (card && await does(k, p, "card.lock", { card: card.id })) await does(k, p, "card.unlock", { card: card.id });
  }
  if (n === 3) await does(k, p, "address", { address: "72 River Street, Vista Verde" });
}
