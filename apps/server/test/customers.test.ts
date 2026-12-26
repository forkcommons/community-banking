import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { routing, writeAch } from "@cb/engine";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";

let b: Bank;
before(async () => { b = await bank("customers", "bank", "2027-03-01"); });
after(async () => { await b.pool.end(); });

const file = (name: string): object => ({ name, type: "text/plain", data: Buffer.from(name).toString("base64") });
const paper = async (who: { customer?: string; about?: string }): Promise<number> => (await ok<{ paper: number }>(b, "teller", "paper.add", { ...who, ...file("a paper") })).paper;
const license = (c: string, more: object = {}): object => ({ customer: c, kind: "license", number: "D1234567", place: "Colorado", expires: "2030-01-01", method: "saw the paper", result: "passed", ...more });
const task = async (about: string): Promise<number> => (await many(b.pool, "select 1 from task where area = 'customers' and about = $1 and done is null", [about])).length;
const rows = async <T>(sql: string, args: unknown[] = []): Promise<T[]> => many(b.pool, sql, args) as Promise<T[]>;
async function get(staff: string, path: string): Promise<{ statusCode: number; body: string; headers: Record<string, unknown>; json: () => never }> {
  const app = buildServer(new Map([[b.id, b]]), { web: "/nowhere" }), t = randomUUID();
  await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]);
  const r = await app.inject({ url: `/api/${b.id}/${path}`, headers: { cookie: `cb_${b.id}=${t}` } });
  await app.close(); return r as never;
}
const benefit = async (acct: string, amount: number, code: "2" | "1", n: number): Promise<void> => {
  const day = await dayOf(b), from = routing("99000098"), number = (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [acct]))!.number;
  const text = writeAch({ to: b.cfg.routing, from, toName: "T", fromName: "Treasury", day, modifier: "A", batches: [{ company: "SSA", companyId: "9", kind: "PPD", what: "XXSOC SEC", effective: day, odfi: from.slice(0, 8), entries: [{ code: 22, routing: b.cfg.routing, account: number, amount, id: "1", name: "A", trace: `99000098${String(n).padStart(7, "0")}` }] }] });
  await ok(b, "office", "ach.receive", { content: text.split("\n").map((l) => (l.startsWith("5") ? `${l.slice(0, 78)}${code}${l.slice(79)}` : l)).join("\n") });
};

test("without the setting, a new customer opens an account as before", async () => {
  await open(b, await customer(b, "Old Way"), "savings", 1_000);
});

test("with the rule on, an account needs the identity check, or a manager's reason that blocks money out", async () => {
  await b.pool.query("insert into setting values ('identity-check', 'true')");
  const c = await customer(b, "Ann New", "person", { taxId: "900111111" });
  await refused(b, "teller", "deposit.open", { customer: c, product: "savings", amount: 1_000 }, /First check who this customer is/);
  await refused(b, "teller", "id.check", license(c, { expires: "2020-01-01" }), /run out/);
  await ok(b, "teller", "id.check", license(c, { result: "failed" }));
  await refused(b, "teller", "deposit.open", { customer: c, product: "savings", amount: 1_000 }, /First check/);
  await assert.rejects(act(b, "teller", "id.wait", { customer: c, why: "x" }), /job/);
  await ok(b, "boss", "id.wait", { customer: c, why: "Passport in the mail", days: 5 });
  assert.equal(await task(c), 1);
  const a = await open(b, c, "savings", 10_000);
  await refused(b, "teller", "cash.out", { deposit: a, amount: 100 }, /identity check/);
  await ok(b, "teller", "id.check", license(c));
  await ok(b, "teller", "cash.out", { deposit: a, amount: 100 });
  assert.equal(await task(c), 0);
  const stored = (await one<{ number_secret: string; last4: string }>(b.pool, "select number_secret, last4 from cust_id where customer = $1 order by id desc", [c]))!;
  assert.ok(!stored.number_secret.includes("D1234567") && stored.last4 === "4567");
  assert.equal((await rows("select 1 from command where input::text like '%D1234567%'")).length, 0);
});

test("a company names its owners at the first account, and again when something changes", async () => {
  const c = await customer(b, "Made Up Bakery", "business");
  await ok(b, "teller", "id.check", license(c, { kind: "company-papers", method: "saw the company papers", expires: undefined }));
  await refused(b, "teller", "deposit.open", { customer: c, product: "checking", amount: 1_000 }, /who owns/);
  const o = (name: string, percent: number, control: boolean): object => ({ name, born: "1970-01-01", address: "1 Road", idNumber: "900222333", percent, control });
  const say = (owners: object[], more: object = {}): object => ({ customer: c, reason: "first account", signedBy: "Rosa", signed: true, owners, ...more });
  await refused(b, "teller", "company.owners", say([o("A", 60, true)], { signed: false }), /sign/);
  await refused(b, "teller", "company.owners", say([o("A", 60, false)]), /exactly one/);
  await refused(b, "teller", "company.owners", say([o("A", 60, true), o("B", 24, false)]), /less than 25%/);
  await refused(b, "teller", "company.owners", say([o("A", 60, true), o("B", 41, false)]), /more than 100/);
  await ok(b, "teller", "company.owners", say([o("A", 60, true), o("B", 25, false)]));
  await open(b, c, "checking", 1_000);
  await ok(b, "teller", "company.changed", { customer: c, why: "A new partner came in" });
  await refused(b, "teller", "deposit.open", { customer: c, product: "savings", amount: 1_000 }, /may have changed/);
  await ok(b, "teller", "company.owners", say([o("A", 100, true)], { reason: "something changed" }));
  await open(b, c, "savings", 1_000);
  assert.equal((await rows("select 1 from cust_cert where customer = $1", [c])).length, 2);
});

test("a bad history needs a manager, and a refusal writes the letter and stops new accounts", async () => {
  const c = await customer(b, "Bad History", "person", { taxId: "900333337" });
  await ok(b, "teller", "id.check", license(c));
  await ok(b, "teller", "fraud.ask", { customer: c });
  await assert.rejects(act(b, "teller", "fraud.decide", { customer: c, refuse: true }), /job/);
  await ok(b, "boss", "fraud.decide", { customer: c, refuse: true });
  const l = (await one<{ body: string }>(b.pool, "select body from letter where customer = $1 and kind = 'adverse-action'", [c]))!.body;
  assert.match(l, /did not make this decision/); assert.match(l, /within 60 days/); assert.match(l, /dispute/);
  await refused(b, "teller", "deposit.open", { customer: c, product: "savings", amount: 1_000 }, /refused this customer/);
  await b.pool.query("delete from setting where key = 'identity-check'");
});

test("insurance counts each owner group", async () => {
  const a = await customer(b, "Rich Ann"), bo = await customer(b, "Bo"), x = await customer(b, "Xi");
  const one_ = await open(b, a, "savings", 30_000_000), joint = await open(b, a, "savings", 60_000_000), pod = await open(b, a, "savings", 40_000_000), ira = await open(b, a, "savings", 26_000_000);
  await ok(b, "teller", "deposit.owner", { deposit: joint, customer: bo, role: "joint" });
  await ok(b, "teller", "deposit.owner", { deposit: pod, customer: x, role: "beneficiary" });
  await ok(b, "teller", "account.retirement", { deposit: ira, retirement: true });
  const r = (await get("teller", `cust/customer/${a}`)).json() as { insurance: { parts: { group: string; over: number }[]; over: number } };
  assert.deepEqual(Object.fromEntries(r.insurance.parts.map((p) => [p.group, p.over])), { single: 5_000_000, joint: 5_000_000, trust: 15_000_000, retirement: 1_000_000 });
  const all = (await get("teller", "cust/insurance")).json() as { rows: { customer: string; over: number }[] };
  assert.equal(all.rows.find((y) => y.customer === a)!.over, 26_000_000);
  assert.equal(all.rows.find((y) => y.customer === bo)!.over, 5_000_000);
  const rep = await get("teller", "reports/insurance"); assert.equal(rep.statusCode, 200, rep.body);
  assert.ok(one_);
});

test("joint owners: rights, the signature card, removal", async () => {
  const a = await customer(b, "Jo One"), c = await customer(b, "Jo Two"), d = await open(b, a, "checking", 100_000);
  await refused(b, "teller", "account.rights", { deposit: d, rights: "together" }, /one owner/);
  await ok(b, "teller", "deposit.owner", { deposit: d, customer: c, role: "joint" });
  await ok(b, "teller", "account.rights", { deposit: d, rights: "together" });
  await refused(b, "teller", "cash.out", { deposit: d, amount: 5_000 }, /act together/);
  await ok(b, "teller", "account.signed", { deposit: d, amount: 5_000 });
  await refused(b, "teller", "cash.out", { deposit: d, amount: 5_001 }, /act together/);
  await ok(b, "teller", "cash.out", { deposit: d, amount: 5_000 });
  await refused(b, "teller", "cash.out", { deposit: d, amount: 5_000 }, /act together/);
  await refused(b, "teller", "account.card", { deposit: d, paper: await paper({ customer: a }) }, /paper of this account/);
  await ok(b, "teller", "account.card", { deposit: d, paper: await paper({ about: d }) });
  const o = await act(b, "teller", "owner.remove", { deposit: d, customer: c, why: "Asked" }); assert.equal(o.status, "waiting");
  await answer(b, "boss", o.key);
  assert.equal((await rows("select 1 from deposit_owner where deposit = $1", [d])).length, 0);
});

test("people who act for others need the paper, and a parent's right ends at 18", async () => {
  const mom = await customer(b, "Mom"), kid = await customer(b, "Kid", "person", { born: "2015-06-01" }), d = await open(b, kid, "savings", 1_000);
  await refused(b, "teller", "actor.add", { customer: kid, agent: mom, role: "parent", may: "all", paper: 999_999 }, /Add the paper/);
  const p = await paper({ customer: kid });
  await refused(b, "teller", "actor.add", { customer: mom, agent: kid, role: "attorney", may: "all", paper: p }, /Add the paper/);
  const { actor } = await ok<{ actor: number }>(b, "teller", "actor.add", { customer: kid, agent: mom, role: "parent", may: "money", paper: p });
  assert.equal((await one<{ until: string }>(b.pool, "select until from cust_actor where id = $1", [actor]))!.until, "2033-06-01");
  type Who = { helpers: { agent: string }[] };
  assert.deepEqual(((await get("teller", `cust/account/${d}`)).json() as Who).helpers.map((h) => h.agent), [mom]);
  await ok(b, "teller", "actor.end", { actor, why: "Asked" });
  assert.equal(((await get("teller", `cust/account/${d}`)).json() as Who).helpers.length, 0);
});

test("a death freezes what is not joint, and the papers lead to beneficiaries or the estate", async () => {
  const dead = await customer(b, "Gone Gray"), heir1 = await customer(b, "Heir One"), heir2 = await customer(b, "Heir Two"), other = await customer(b, "Partner");
  const pod = await open(b, dead, "savings", 100_001), own = await open(b, dead, "checking", 50_000), joint = await open(b, dead, "savings", 70_000);
  for (const h of [heir1, heir2]) await ok(b, "teller", "deposit.owner", { deposit: pod, customer: h, role: "beneficiary" });
  await ok(b, "teller", "deposit.owner", { deposit: joint, customer: other, role: "joint" });
  await ok(b, "teller", "death.report", { customer: dead, died: await dayOf(b) });
  await refused(b, "teller", "cash.out", { deposit: pod, amount: 100 }, /owner died/);
  await refused(b, "teller", "cash.out", { deposit: own, amount: 100 }, /owner died/);
  await ok(b, "teller", "cash.out", { deposit: joint, amount: 100 });
  await refused(b, "teller", "deposit.open", { customer: dead, product: "savings", amount: 1_000 }, /died/);
  await refused(b, "office", "death.pay", { deposit: pod }, /Papers are still missing/);
  for (const n of await rows<{ id: number }>("select id from cust_need where customer = $1", [dead])) await ok(b, "teller", "death.paper", { need: n.id });
  await ok(b, "office", "death.pay", { deposit: pod });
  assert.deepEqual((await rows<{ amount: number }>("select amount from cust_payout where deposit = $1 order by customer", [pod])).map((x) => x.amount), [50_001, 50_000]);
  assert.equal(await bal(b, pod), 0);
  await ok(b, "office", "death.joint", { deposit: joint });
  assert.equal((await one<{ customer: string }>(b.pool, "select customer from deposit where id = $1", [joint]))!.customer, other);
  assert.equal(await task(dead), 1);
  await refused(b, "office", "death.estate", { customer: dead, executor: "Lee Gray" }, /tax number of the estate/);
  await ok(b, "teller", "death.number", { customer: dead, taxId: "900888777" });
  assert.equal((await rows("select 1 from command where input::text like '%900888777%'")).length, 0);
  const { customer: estate } = await ok<{ customer: string }>(b, "office", "death.estate", { customer: dead, executor: "Lee Gray" });
  assert.equal((await one<{ customer: string }>(b.pool, "select customer from deposit where id = $1", [own]))!.customer, estate);
  await ok(b, "teller", "cash.out", { deposit: own, amount: 100 });
  assert.equal(await task(dead), 0);
  await clean(b);
});

test("each kind of freeze is lifted only by its own people, and a teller learns nothing about a crime freeze", async () => {
  const c = await customer(b, "Frozen Fred"), d = await open(b, c, "checking", 100_000);
  const wish = (await ok<{ order: number }>(b, "teller", "order.hold", { deposit: d, why: "Lost book" })).order;
  await refused(b, "teller", "cash.out", { deposit: d, amount: 100 }, /asked us/);
  await ok(b, "teller", "order.lift", { order: wish, why: "Found it" });
  const court = (await ok<{ order: number }>(b, "office", "order.freeze", { deposit: d, kind: "bankruptcy", why: "Filed", reference: "BK-1" })).order;
  await refused(b, "teller", "order.lift", { order: court, why: "x" }, /Only these jobs/);
  await ok(b, "boss", "order.lift", { order: court, why: "Case closed" });
  await assert.rejects(act(b, "teller", "order.crime", { deposit: d, why: "secret reason" }), /job/);
  const crime = (await ok<{ order: number }>(b, "watch", "order.crime", { deposit: d, why: "secret reason" })).order;
  await refused(b, "teller", "cash.out", { deposit: d, amount: 100 }, /Ask a manager\.$/);
  for (const p of [`cust/account/${d}`, `cust/customer/${c}`, "cust/blocks"]) { const r = await get("teller", p); assert.ok(!r.body.includes("secret reason") && !r.body.includes('"crime","why"') && r.body.includes("Ask a manager"), p); }
  assert.match((await get("watch", `cust/account/${d}`)).body, /secret reason/);
  assert.equal((await rows("select 1 from command where input::text like '%secret reason%'")).length, 0);
  await refused(b, "boss", "order.lift", { order: crime, why: "x" }, /Ask a manager/);
  await refused(b, "watch", "order.lift", { order: crime, why: "Cleared" }, /Leave the reason empty/);
  await ok(b, "watch", "order.lift", { order: crime });
  await ok(b, "teller", "cash.out", { deposit: d, amount: 100 });
});

test("a court levy leaves benefit money free, writes the notice, and pays only the rest", async () => {
  const c = await customer(b, "Ben Efit"), d = await open(b, c, "checking", 100_000);
  await benefit(d, 160_000, "2", 1);
  await benefit(d, 7_000, "1", 2); // not marked as a benefit
  await until(b, "2027-03-05");
  const entry = { deposit: d, kind: "court-levy", amount: 500_000, source: "County Court", reference: "CV-1" };
  const r = await ok<{ order: number; protected: number; held: number; notice: boolean }>(b, "office", "order.levy", entry);
  assert.deepEqual([r.protected, r.held, r.notice], [160_000, 107_000, true]);
  await refused(b, "office", "order.levy", entry, /only one time/);
  await refused(b, "teller", "cash.out", { deposit: d, amount: 160_001 }, /Not enough/);
  await ok(b, "teller", "cash.out", { deposit: d, amount: 160_000 });
  const t = await one<{ due: string }>(b.pool, "select due from task where about = $1 and text like 'Send the letter%'", [`order-${r.order}`]);
  assert.equal(t!.due, "2027-03-10");
  assert.match((await one<{ body: string }>(b.pool, "select body from letter where kind = 'garnishment' and customer = $1", [c]))!.body, /Protected amount: \$1,600\.00[\s\S]*no fee[\s\S]*lawyer/);
  await refused(b, "office", "order.pay", { order: r.order, how: "check" }, /Send the letter/);
  await ok(b, "office", "order.notice", { order: r.order, way: "mail" });
  assert.equal((await rows("select 1 from task where about = $1 and done is null and text like 'Send the letter%'", [`order-${r.order}`])).length, 0);
  await ok(b, "office", "order.pay", { order: r.order, how: "check" });
  assert.equal(await bal(b, d), 0, "credit balances are kept as a minus");
  await clean(b);
});

test("money older than two months is not protected, and a tax levy waits 21 days", async () => {
  const c = await customer(b, "Tax Tom"), d = await open(b, c, "checking", 50_000);
  await benefit(d, 40_000, "2", 3);
  await until(b, "2027-03-09");
  const r = await ok<{ order: number; protected: number; held: number; notice: boolean }>(b, "office", "order.levy", { deposit: d, kind: "tax-levy", amount: 30_000, source: "IRS", reference: "T-1" });
  assert.deepEqual([r.protected, r.held, r.notice], [0, 30_000, false]);
  await refused(b, "office", "order.pay", { order: r.order, how: "check" }, /2027-03-30/);
  await until(b, "2027-03-31");
  await ok(b, "office", "order.pay", { order: r.order, how: "transfer", routing: routing("99000097"), account: "123" });
  assert.equal(await bal(b, d), -60_000);
  await until(b, "2027-06-02");
  const late = await ok<{ protected: number }>(b, "office", "order.levy", { deposit: d, kind: "court-levy", amount: 10_000, source: "Court", reference: "CV-2" });
  assert.equal(late.protected, 0);
  await clean(b);
});

test("notes, links with a second person, and papers that open only as a file and leave a trace", async () => {
  const a = await customer(b, "Link A"), c = await customer(b, "Link B");
  await ok(b, "teller", "note.add", { customer: a, kind: "call", text: "Called about a fee" });
  const o = await act(b, "teller", "customer.link", { customer: a, with: c }); assert.equal(o.status, "waiting");
  await answer(b, "boss", o.key);
  assert.equal((await one<{ linked_to: string }>(b.pool, "select linked_to from customer where id = $1", [a]))!.linked_to, c);
  const n = await paper({ customer: a });
  await refused(b, "teller", "paper.add", { customer: a, name: "x", type: "text/html", data: "PGI+" }, /Only PDF/);
  const r = await get("teller", `cust/paper/${n}`);
  assert.equal(r.body, "a paper"); assert.match(String(r.headers["content-disposition"]), /^attachment/);
  assert.equal((await rows("select 1 from log where what = $1", [`opened paper ${n}`])).length, 1);
  assert.equal((await get("board", `cust/paper/${n}`)).statusCode, 403);
  const view = (await get("teller", `cust/customer/${a}`)).json() as { notes: unknown[]; links: { id: string }[]; papers: unknown[] };
  assert.deepEqual([view.notes.length, view.links.map((l) => l.id), view.papers.length], [1, [c], 1]);
  for (const p of ["cust/identity", "cust/blocks", "cust/insurance", `cust/papers?about=${a}`, `cust/papers?about=A-00001`]) assert.equal((await get("auditor", p)).statusCode, 200, p);
  await clean(b);
});
