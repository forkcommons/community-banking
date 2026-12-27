// What a signed-in customer can do. Money and card work go through the same commands as the staff's,
// run by the program with the customer's name written in them, so the limits, the second person and the log are the same.
import { AchError, readCsv, routingOk, usd } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { z } from "zod";
import type { Outcome } from "../../commands.ts";
import { one, tx } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { BadRequest, date, id, money, text } from "../../define.ts";

import { hasSigners, needsTwoSigners, signerLimit, MOST_LIMIT, ONLINE, mine, note, notify, plain, RISKY_ABOVE, system, userRow } from "./core.ts";
import type { User } from "./core.ts";
import { onlineChange } from "../../changes.ts";
import { dropCode, sendCode } from "./auth.ts";
import type { Lang } from "./es.ts";
import { bare, ROUTE_DEFAULT } from "../checks.ts";
import { CUSTOMER_LOCK } from "../cards/index.ts";
import { SIGN_BOTH, SIGN_WAIT } from "../checks/signing.ts";
import { sha256 } from "../../secrets.ts";
import { applyFor, applyInput } from "./apply.ts";
import { consentAsk, consentOff, consentYes, marks } from "./alerts.ts";

export interface Env { b: Bank; u: User; key: string; lang: Lang }
export interface Done { status: "done" | "waiting" | "business"; message: string; [k: string]: unknown }
export interface Action<T> { input: z.ZodType<T>; risky?: (e: Env, x: T) => boolean | Promise<boolean>; run: (e: Env, x: T) => Promise<object> }
const act = <T>(a: Action<T>): Action<T> => a;
const no = (message: string, status = 403): BadRequest => new BadRequest(message, status);
const done = (message = "Done.", more: object = {}): Done => ({ status: "done", message, ...more });

/** Runs one command for a customer. A refusal comes back in words that a customer may read. */
export async function send(e: Env, type: string, input: object): Promise<Done> {
  let o: Outcome;
  const { run } = await import("../../commands.ts");
  try { o = await run(e.b, { id: ONLINE, role: "system" }, e.key, type, input, e.u.id); }
  catch (x) { if (x instanceof BadRequest) throw no(plain(e.b, x.message, e.u.id), 400); throw x; }
  if (o.status === "refused" || o.status === "declined") throw no(plain(e.b, o.error, e.u.id), 400);
  return o.status === "waiting" ? { status: "waiting", message: "The bank looks at this first. It waits for a yes." } : done("Done.", { result: o.result });
}
const owns = (u: User): void => { if (u.role === "member") throw no("Only the owner of the business can do this."); };
async function depositOf(e: Env, account: string, need: "see" | "pay" = "pay", takesMoney = true): Promise<{ id: string; customer: string; top: Cents | null }> {
  const m = await mine(e.b.pool, e.u, account, need, takesMoney);
  if (!m.deposit) throw new BadRequest("There is no such account.", 404);
  return { id: m.deposit.id, customer: m.deposit.customer, top: m.top };
}
/** Who of a business may add payees: the owner, or a member who may pay from some account. */
async function mayPayAnything(e: Env): Promise<void> {
  if (e.u.role === "member" && !(await one(e.b.pool, 'select 1 from online_right where "user" = $1 and may_pay', [e.u.id]))) throw no("Your business did not give you this right.");
}
const twoAbove = async (b: Bank, customer: string, account: string): Promise<Cents | null> =>
  (await one<{ n: Cents | null }>(b.pool, "select least((select two_above from online_business where customer = $1), (select two_above from sign_rule where deposit = $2)) n", [customer, account]))?.n ?? null;

/** What this person sent to others today and that is not refused or said no to. */
export const spentToday = async (b: Bank, user: string): Promise<Cents> => (await one<{ n: Cents }>(b.pool, `select coalesce(sum(s.amount), 0)::bigint n from online_spent s left join command c on c.key = s.command
  where s."user" = $1 and s.day = (select day from bank_day) and (s.command is null or c.status in ('done','waiting'))`, [user]))!.n;
/** Keeps a place under the daily limit, so that two requests at one moment cannot both pass. */
const reserve = (e: Env, amount: Cents): Promise<number> => tx(e.b.pool, async (q) => {
  await q.query("select 1 from online_user where id = $1 for update", [e.u.id]);
  const had = await one<{ id: number; amount: Cents }>(q, 'select id, amount from online_spent where "user" = $1 and key = $2', [e.u.id, e.key]);
  if (had) { if (had.amount !== amount) throw no("That key was used for something else.", 409); return had.id; }
  const n = (await one<{ n: Cents }>(q, `select coalesce(sum(s.amount), 0)::bigint n from online_spent s left join command c on c.key = s.command
    where s."user" = $1 and s.day = (select day from bank_day) and (s.command is null or c.status in ('done','waiting'))`, [e.u.id]))!.n;
  if (n + amount > e.u.day_limit) throw no(`That would pass your daily limit of ${usd(e.u.day_limit)}. ${usd(Math.max(0, e.u.day_limit - n))} is left today.`, 400);
  return (await one<{ id: number }>(q, 'insert into online_spent ("user", day, amount, key) values ($1, (select day from bank_day), $2, $3) returning id', [e.u.id, amount, e.key]))!.id;
});

/** Every payment: the member's limit, the daily limit for money to others, and the second person of a business. */
async function pay(e: Env, p: { from: string; amount: Cents; toOthers: boolean; type: string; input: object; what: string }): Promise<Done> {
  const d = await depositOf(e, p.from);
  if (d.top !== null && p.amount > d.top) throw no(`Your business lets you pay up to ${usd(d.top)} at one time.`, 400);
  // A second try with the same key gives the first answer again.
  if (await one(e.b.pool, "select 1 from command where key = $1", [e.key])) return send(e, p.type, p.input);
  if (await one(e.b.pool, "select 1 from online_request where asked = $1", [e.key])) return { status: "business", message: "It waits for a second person of your business." };
  const spent = p.toOthers ? await reserve(e, p.amount) : null;
  const two = e.u.role === "person" ? null : await twoAbove(e.b, e.u.customer, p.from);
  if (two !== null && p.amount > two) {
    await e.b.pool.query(`insert into online_request (customer, "user", type, input, amount, account, what, spent, asked, day) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,(select day from bank_day)) on conflict (asked) do nothing`,
      [e.u.customer, e.u.id, p.type, p.input, p.amount, p.from, p.what, spent, e.key]);
    return { status: "business", message: `Above ${usd(two)} a second person of your business must say yes.` };
  }
  return submit(e, p.type, p.input, spent);
}
async function submit(e: Env, type: string, input: object, spent: number | null): Promise<Done> {
  try {
    const out = await send(e, type, input);
    if (spent !== null) await e.b.pool.query("update online_spent set command = $2 where id = $1", [spent, e.key]);
    return out;
  } catch (x) { if (spent !== null) await e.b.pool.query("delete from online_spent where id = $1 and not exists (select 1 from command where key = $2)", [spent, e.key]); throw x; }
}
const big = <T extends { amount: Cents }>(_e: Env, x: T): boolean => x.amount > RISKY_ABOVE;
const picture = z.strictObject({ data: z.string().min(8).max(2_800_000), type: z.enum(["image/png", "image/jpeg"]) });
/** The browser says what kind of picture it is. The first bytes must say the same. */
export function checkPicture(p: { data: string; type: string }): void {
  const b = Buffer.from(p.data, "base64");
  if (b.length > 2_000_000) throw no("The picture is too large. Take it again, a little smaller.", 400);
  const ok = p.type === "image/png" ? b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) : p.type === "image/jpeg" && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (!ok) throw no("Only a real JPEG or PNG picture can be used.", 400);
}
async function cardOf(e: Env, card: string): Promise<string> {
  const k = await one<{ deposit: string }>(e.b.pool, "select deposit from card where id = $1", [card]);
  if (!k) throw new BadRequest("There is no such card.", 404);
  await mine(e.b.pool, e.u, k.deposit, "see").catch(() => { throw new BadRequest("There is no such card.", 404); });
  if (e.u.role === "member" && !(await one(e.b.pool, 'select 1 from online_right where "user" = $1 and account = $2 and may_pay', [e.u.id, k.deposit]))) throw no("Your business did not give you this right.");
  return k.deposit;
}
async function payeeOf(e: Env, payee: string): Promise<void> {
  if (!(await one(e.b.pool, "select 1 from pay_payee where id = $1 and customer = $2", [payee, e.u.customer]))) throw new BadRequest("There is no such payee.", 404);
}
/** The person of a business, if this signed-in owner may manage them. */
async function memberOf(e: Env, user: string): Promise<User> {
  const m = await userRow(e.b.pool, user);
  if (!m || m.customer !== e.u.customer || m.role !== "member" || m.status === "closed") throw new BadRequest("There is no such person.", 404);
  return m;
}

export const ACTIONS = {
  "transfer.own": act({
    input: z.strictObject({ from: id, to: id, amount: money }),
    run: async (e, x) => { await depositOf(e, x.from); await depositOf(e, x.to, "see"); return pay(e, { from: x.from, amount: x.amount, toOthers: false, type: "move", input: x, what: `Move to account ${x.to}` }); },
  }),
  "transfer.person": act({
    input: z.strictObject({ from: id, number: z.string().trim().regex(/^\d{6,17}$/, "An account number is only digits."), amount: money }), risky: big,
    run: async (e, x) => {
      await depositOf(e, x.from);
      const to = await one<{ id: string }>(e.b.pool, "select d.id from deposit d join product p on p.id = d.product where d.number = $1 and d.status = 'open' and p.type <> 'certificate' and d.id <> $2", [x.number, x.from]);
      if (!to) throw no("We cannot send money to that account number. Look at it again.", 400);
      return pay(e, { from: x.from, amount: x.amount, toOthers: true, type: "move", input: { from: x.from, to: to.id, amount: x.amount }, what: `Send to account number ending ${x.number.slice(-4)}` });
    },
  }),
  "transfer.bank": act({
    input: z.strictObject({ from: id, name: text, routing: z.string().refine(routingOk, "That is not a good routing number."), account: z.string().trim().regex(/^[0-9A-Za-z-]{1,17}$/, "That account number is not good."), type: z.enum(["checking", "savings"]), amount: money }), risky: big,
    run: (e, x) => pay(e, { from: x.from, amount: x.amount, toOthers: true, type: "transfer.send", input: { deposit: x.from, name: x.name, routing: x.routing, account: x.account, type: x.type, amount: x.amount }, what: `Send to ${x.name} at another bank` }),
  }),
  "loan.pay": act({
    input: z.strictObject({ loan: id, from: id, amount: money }),
    run: async (e, x) => { await mine(e.b.pool, e.u, x.loan, "see"); return pay(e, { from: x.from, amount: x.amount, toOthers: false, type: "loan.pay", input: { loan: x.loan, amount: x.amount, from: x.from }, what: `Pay loan ${x.loan}` }); },
  }),
  "payee.add": act({
    input: z.strictObject({ name: text, address: text, routing: z.string().refine(routingOk, "That is not a good routing number."), account: z.string().trim().regex(/^\d{4,17}$/, "That account number is not good."), type: z.enum(["checking", "savings"]).default("checking") }), risky: () => true,
    run: async (e, x) => { await mayPayAnything(e); return send(e, "payee.add", { customer: e.u.customer, ...x }); },
  }),
  "payee.stop": act({ input: z.strictObject({ payee: id }), run: async (e, x) => { await mayPayAnything(e); await payeeOf(e, x.payee); return send(e, "payee.stop", { payee: x.payee, why: "Removed in online banking" }); } }),
  "bill.pay": act({
    input: z.strictObject({ from: id, payee: id, amount: money, way: z.enum(["transfer", "instant", "check"]), fraudOk: z.boolean().default(false) }), risky: big,
    run: async (e, x) => {
      await depositOf(e, x.from); await payeeOf(e, x.payee);
      const name = (await one<{ name: string }>(e.b.pool, "select name from pay_payee where id = $1", [x.payee]))!.name;
      return pay(e, { from: x.from, amount: x.amount, toOthers: true, type: "payment.send", input: { deposit: x.from, payee: x.payee, amount: x.amount, way: x.way, fraudOk: x.fraudOk }, what: `Pay ${name}` });
    },
  }),
  "card.lock": act({ input: z.strictObject({ card: id }), run: async (e, x) => { await cardOf(e, x.card); return send(e, "card.lock", { card: x.card, why: CUSTOMER_LOCK }); } }),
  "card.unlock": act({ input: z.strictObject({ card: id }), run: async (e, x) => {
    // Only the person whose card it is (the main owner of the account) may turn it on again.
    const deposit = await cardOf(e, x.card);
    if (e.u.role === "member" || !(await one(e.b.pool, "select 1 from deposit where id = $1 and customer = $2", [deposit, e.u.customer]))) throw no("Only the main owner of the account can unlock this card.");
    // A card that the bank locked stays locked until the bank opens it.
    if (!(await one(e.b.pool, "select 1 from card where id = $1 and status = 'locked' and lock_why = $2", [x.card, CUSTOMER_LOCK]))) throw no("Please call us to unlock this card.");
    return send(e, "card.unlock", x);
  } }),
  "check.stop": act({
    input: z.strictObject({ account: id, check: z.string().trim().regex(/^\d{1,9}$/, "A check number is only digits."), reason: text }),
    run: async (e, x) => { await depositOf(e, x.account, "pay", false); return send(e, "stop.add", { deposit: x.account, kind: "check", check: x.check, reason: x.reason, written: true }); },
  }),
  "match.answer": act({
    input: z.strictObject({ item: z.number().int().positive(), pay: z.boolean() }),
    run: async (e, x) => { const out = await send(e, "my.match", { item: x.item, pay: x.pay }); const r = (out as { result?: { state?: string; reason?: string } }).result;
      const waits = r?.reason === SIGN_WAIT ? "Saved. The bank must look at the signatures on this check before it can be paid." : r?.reason === SIGN_BOTH ? "Saved. The bank must look at the signatures on this check, and there is not enough money. The bank decides today." : "Saved. There is not enough money, so the bank decides today if it pays the check.";
      return { ...out, message: !x.pay ? "Saved. The check will go back." : r?.state === "decision" ? waits : "Saved. The check will be paid." }; },
  }),
  "check.list": act({
    input: z.strictObject({ account: id, items: z.array(z.strictObject({ number: z.string().max(30), amount: z.number().int().positive(), payee: z.string().max(200) })).min(1).max(500) }), risky: () => true,
    run: async (e, x) => {
      if (e.u.role === "person") throw no("A list of checks is for a business account.");
      await depositOf(e, x.account, "pay", false);
      const out = await send(e, "my.checklist", { deposit: x.account, items: x.items });
      return out.status === "done" ? { ...out, message: `The bank has your list of ${x.items.length} checks.` } : out;
    },
  }),
  "checkbook": act({
    input: z.strictObject({ account: id }),
    run: async (e, x) => {
      await depositOf(e, x.account, "pay", false);
      // A second try with the same key has the same numbers.
      const first = (await one<{ n: number }>(e.b.pool, "select coalesce((select (input->>'first')::int from command where key = $2), (select max(last_no) + 1 from checkbook where deposit = $1), 1001) n", [x.account, e.key]))!.n;
      return send(e, "checkbook.order", { deposit: x.account, first, last: first + 99 });
    },
  }),
  "deposit.picture": act({
    input: z.strictObject({ account: id, amount: money, routing: z.string().regex(/^\d{9}$/, "A routing number has nine digits.").refine(routingOk, "That is not a good routing number."), checkAccount: z.string().trim().min(1).max(30), number: z.string().trim().min(1).max(30), front: picture, back: picture }),
    run: async (e, x) => {
      await depositOf(e, x.account, "pay", false);
      checkPicture(x.front); checkPicture(x.back);
      // These two mean "not known" to the check rules, so a person cannot type them.
      if (x.routing === ROUTE_DEFAULT || bare(x.checkAccount) === "") throw no("Type the numbers that are printed on the check.", 400);
      return send(e, "my.check", { deposit: x.account, amount: x.amount, routing: x.routing, account: x.checkAccount, number: x.number, front: x.front, back: x.back });
    },
  }),
  "address": act({
    input: z.strictObject({ address: text }), risky: () => true,
    run: (e, x) => { owns(e.u); return send(e, "my.address", { customer: e.u.customer, address: x.address }); },
  }),
  "message.send": act({
    input: z.strictObject({ subject: text, text: z.string().trim().min(1).max(2000) }),
    run: async (e, x) => {
      const n = (await one<{ n: number }>(e.b.pool, 'select count(*) n from online_msg where "user" = $1 and not from_bank and day = (select day from bank_day)', [e.u.id]))!.n;
      if (n >= 20) throw no("That is many messages for one day. Please call us.", 429);
      await e.b.pool.query('insert into online_msg ("user", from_bank, kind, subject, text, day, seen) values ($1, false, $2, $3, $4, (select day from bank_day), true)', [e.u.id, "message", x.subject, x.text]);
      return done("Sent. The bank will answer here.");
    },
  }),
  "messages.seen": act({ input: z.strictObject({}), run: async (e) => { await e.b.pool.query('update online_msg set seen = true where "user" = $1 and not seen', [e.u.id]); return done(); } }),
  "language.set": act({
    input: z.strictObject({ language: z.enum(["en", "es"]) }),
    run: async (e, x) => {
      // The choice is the signed-in person's own. The letters of a business change only when its owner chooses.
      await e.b.pool.query("update online_user set language = $2 where id = $1", [e.u.id, x.language]);
      if (e.u.role !== "member") {
        const old = (await one<{ language: string }>(e.b.pool, "select language from letter_pref where customer = $1", [e.u.customer]))?.language ?? "en";
        await e.b.pool.query("insert into letter_pref (customer, language) values ($1,$2) on conflict (customer) do update set language = excluded.language", [e.u.customer, x.language]);
        await onlineChange(e.b.pool, e.u.customer, "language", old, x.language, "letter choice");
      }
      return done(x.language === "es" ? "Guardado." : "Saved.");
    },
  }),
  "alerts.set": act({
    input: z.strictObject({ low: z.number().int().min(0).max(100_000_000).nullable(), large: money.nullable(), signin: z.boolean(), card: z.boolean(), late: z.boolean() }),
    run: async (e, x) => {
      const m = await marks(e.b.pool);
      await e.b.pool.query(`insert into online_alert ("user", low, large, signin, card, late, entry_mark, auth_mark) values ($1,$2,$3,$4,$5,$6,$7,$8)
        on conflict ("user") do update set low = excluded.low, large = excluded.large, signin = excluded.signin, card = excluded.card, late = excluded.late`, [e.u.id, x.low, x.large, x.signin, x.card, x.late, m.entry, m.auth]);
      return done("Saved.");
    },
  }),
  "limit.set": act({
    input: z.strictObject({ limit: z.number().int().min(0).max(MOST_LIMIT) }), risky: (e, x) => x.limit > e.u.day_limit,
    // Lower counts at once. Higher counts from the next bank day, so a stolen sign-in cannot raise it and spend it.
    run: async (e, x) => {
      const higher = x.limit > e.u.day_limit;
      await e.b.pool.query(higher ? "update online_user set limit_next = $2, limit_from = (select day + 1 from bank_day) where id = $1" : "update online_user set day_limit = $2, limit_next = null, limit_from = null where id = $1", [e.u.id, x.limit]);
      await onlineChange(e.b.pool, e.u.id, higher ? "daily limit, from the next bank day" : "daily limit", usd(e.u.day_limit), usd(x.limit));
      const words = higher ? `It will be ${usd(x.limit)} from the next bank day.` : `It is now ${usd(x.limit)}.`;
      await note(e.b, e.u.id, "changed the online daily limit"); await notify(e.b.pool, e.u.id, "Your daily limit changed", words);
      return done(`Saved. ${words}`);
    },
  }),
  "consent.ask": act({ input: z.strictObject({}), run: async (e) => { owns(e.u); return done("", await consentAsk(e.b, e.u, e.lang)); } }),
  "consent.yes": act({ input: z.strictObject({ code: z.string().max(12) }), run: async (e, x) => { owns(e.u); await consentYes(e.b, e.u, x.code); return done("Saved. Your papers will come here."); } }),
  "consent.no": act({ input: z.strictObject({}), run: async (e) => { owns(e.u); await consentOff(e.b, e.u); return done("Saved. Your papers will come by mail."); } }),
  "apply": act({ input: applyInput, run: async (e, x) => { owns(e.u); return done("We received it. Staff will look at it.", await applyFor(e.b, x, e.u, undefined, e.key)); } }),
  // A list of a business that pays people or collects from them. It always takes two people of the business, and then the bank looks.
  "company.file": act({
    input: z.strictObject({ company: z.coerce.number().int().positive(), way: z.enum(["pay", "collect"]), secc: z.enum(["PPD", "CCD"]), csv: z.string().min(1).max(100_000) }),
    run: async (e, x) => {
      const o = await one<{ deposit: string; name: string; pays: boolean; collects: boolean }>(e.b.pool, "select deposit, name, pays, collects from ach_company where id = $1 and customer = $2 and stopped is null", [x.company, e.u.customer]);
      if (!o || e.u.role === "person") throw new BadRequest("There is no such company agreement.", 404);
      const m = await mine(e.b.pool, e.u, o.deposit, "pay");
      if (!(x.way === "pay" ? o.pays : o.collects)) throw no(`Your agreement with the bank does not let you ${x.way} this way.`, 400);
      let lines;
      try { lines = readCsv(x.csv); } catch (error) { if (error instanceof AchError) throw no(error.message, 400); throw error; }
      const total = lines.reduce((t, l) => t + l.amount, 0);
      if (m.top !== null && total > m.top) throw no(`Your business lets you pay up to ${usd(m.top)} at one time.`, 400);
      if (await one(e.b.pool, "select 1 from online_request where asked = $1", [e.key])) return { status: "business", message: "It waits for a second person of your business." };
      await e.b.pool.query(`insert into online_request (customer, "user", type, input, amount, account, what, asked, day) values ($1,$2,'my.batch',$3,$4,$5,$6,$7,(select day from bank_day)) on conflict (asked) do nothing`,
        [e.u.customer, e.u.id, { ...x, sha: sha256(x.csv) }, total, o.deposit, `${x.way === "pay" ? "Pay list" : "Collect list"} of ${lines.length} for ${o.name}`, e.key]);
      return { status: "business", message: "It waits for a second person of your business. Then the bank looks at it." };
    },
  }),
  "request.approve": act({
    input: z.strictObject({ request: z.number().int().positive() }), risky: () => true,
    run: async (e, x) => {
      const r = await one<{ id: number; user: string; type: string; input: object; amount: Cents; account: string; spent: number | null }>(e.b.pool, "select * from online_request where id = $1 and customer = $2 and (state = 'waiting' or (state = 'sent' and run = $3))", [x.request, e.u.customer, e.key]);
      if (!r) throw new BadRequest("There is no such request.", 404);
      if (r.user === e.u.id) throw no("Another person must say yes. You asked for this.");
      await mine(e.b.pool, e.u, r.account, "approve");
      // The person who asked must still be allowed to pay.
      const maker = (await userRow(e.b.pool, r.user))!;
      const m = await mine(e.b.pool, maker, r.account, "pay");
      // The same person is the same link to a person, whatever the sign-in.
      if (!maker.person || !e.u.person || maker.person === e.u.person) throw no("Another person must say yes. Both sign-ins belong to one person.");
      if (await needsTwoSigners(e.b.pool, r.account, r.amount) && ((await signerLimit(e.b.pool, e.u, r.account)) ?? -1) < r.amount) throw no("Above this amount two people who sign for the account must agree. Another signer must say yes.");
      if (m.top !== null && r.amount > m.top) throw no("The person who asked may not pay this much now.");
      if (!(await e.b.pool.query("update online_request set state = 'sent', second = $2, run = $3, command = null where id = $1 and (state = 'waiting' or run = $3)", [r.id, e.u.id, e.key])).rowCount) throw no("Someone else answered this already.", 409);
      try {
        const out = await submit({ b: e.b, u: maker, key: e.key, lang: e.lang }, r.type, r.type === "my.batch" ? { ...r.input, request: r.id } : r.input, r.spent);
        await e.b.pool.query("update online_request set command = $2 where id = $1", [r.id, e.key]);
        return out;
      } catch (x) { await e.b.pool.query("update online_request set state = 'declined' where id = $1", [r.id]); throw x; }
    },
  }),
  "request.decline": act({
    input: z.strictObject({ request: z.number().int().positive() }),
    run: async (e, x) => {
      const r = await one<{ id: number; user: string; account: string; spent: number | null }>(e.b.pool, "select * from online_request where id = $1 and customer = $2 and state = 'waiting'", [x.request, e.u.customer]);
      if (!r) throw new BadRequest("There is no such request.", 404);
      if (r.user !== e.u.id) await mine(e.b.pool, e.u, r.account, "approve");
      // The same row as a yes: whichever comes first wins, and the other changes nothing.
      if (!(await e.b.pool.query("update online_request set state = 'declined', second = $2 where id = $1 and state = 'waiting'", [r.id, e.u.id])).rowCount) throw no("Someone else answered this already.", 409);
      if (r.spent !== null) await e.b.pool.query("delete from online_spent where id = $1", [r.spent]);
      return done("It will not be paid.");
    },
  }),
  "user.add": act({
    input: z.strictObject({ name: text, born: date.optional(), customer: id.optional() }), risky: () => true,
    run: async (e, x) => {
      if (e.u.role !== "owner") throw no("Only the owner of the business can do this.");
      if ((await one<{ n: number }>(e.b.pool, "select count(*) n from online_user where customer = $1 and status <> 'closed'", [e.u.customer]))!.n >= 20) throw no("A business can have 20 people. Close one first.", 400);
      const user = await system(e.b, async (c) => {
        const person = await personFor(c.q, x);
        if (person === null) throw no("Give the day of birth of this person, or the customer number that goes with this name.", 400);
        if (await one(c.q, "select 1 from online_user where customer = $1 and person = $2 and status <> 'closed'", [e.u.customer, person])) throw no("This person has a sign-in already.", 400);
        const u = await newUser(c.q, e.u.customer, x.name, "member");
        await c.q.query("update online_user set person = $2 where id = $1", [u, person]);
        await sendCode(c, u);
        return u;
      });
      await onlineChange(e.b.pool, user, "person of the business", null, `added to ${e.u.customer}`, "may act online");
      await note(e.b, e.u.id, "added a person to the business");
      return done("Added. A letter with a code goes to the business address.", { user });
    },
  }),
  "user.rights": act({
    input: z.strictObject({ user: z.string().max(10), account: id, see: z.boolean(), may_pay: z.boolean(), approve: z.boolean(), top: z.number().int().min(0).max(MOST_LIMIT) }), risky: () => true,
    run: async (e, x) => {
      if (e.u.role !== "owner") throw no("Only the owner of the business can do this.");
      const member = await memberOf(e, x.user);
      // Only an account or loan of the business itself.
      await mine(e.b.pool, e.u, x.account, "see");
      const see = x.see || x.may_pay || x.approve;
      const rights = (r: { may_see: boolean; may_pay: boolean; may_approve: boolean; top: number | null } | undefined): string | null => (r ? `see ${r.may_see ? "yes" : "no"}, pay ${r.may_pay ? "yes" : "no"}, approve ${r.may_approve ? "yes" : "no"}, top ${usd(r.top ?? 0)}` : null);
      const before = await one<Parameters<typeof rights>[0] & object>(e.b.pool, 'select may_see, may_pay, may_approve, top from online_right where "user" = $1 and account = $2', [x.user, x.account]);
      await e.b.pool.query(`insert into online_right ("user", account, may_see, may_pay, may_approve, top) values ($1,$2,$3,$4,$5,$6)
        on conflict ("user", account) do update set may_see = excluded.may_see, may_pay = excluded.may_pay, may_approve = excluded.may_approve, top = excluded.top`, [x.user, x.account, see, x.may_pay, x.approve, x.top]);
      await onlineChange(e.b.pool, x.user, `rights on ${x.account}`, rights(before), rights({ may_see: see, may_pay: x.may_pay, may_approve: x.approve, top: x.top }));
      await note(e.b, e.u.id, "changed the rights of a person of the business");
      // To say yes to others, or to sign for an account with signers, the bank must first say yes to the person.
      if (!member.checked && (x.approve || (x.may_pay && await hasSigners(e.b.pool, x.account)))) {
        await send(e, "my.approver", { user: x.user });
        return { status: "waiting", message: "Saved. The bank must say yes to this person before they can say yes to others or sign." };
      }
      return done("Saved.");
    },
  }),
  "user.close": act({
    input: z.strictObject({ user: z.string().max(10) }), risky: () => true,
    run: async (e, x) => {
      if (e.u.role !== "owner") throw no("Only the owner of the business can do this.");
      await memberOf(e, x.user);
      await closeUser(e.b.pool, x.user);
      await onlineChange(e.b.pool, x.user, "person of the business", `of ${e.u.customer}`, "removed", "may act online");
      await note(e.b, e.u.id, "removed a person of the business");
      return done("That person cannot sign in any more.");
    },
  }),
  "biz.two": act({
    input: z.strictObject({ above: z.number().int().min(0).max(100_000_000_000) }), risky: () => true,
    run: async (e, x) => {
      if (e.u.role !== "owner") throw no("Only the owner of the business can do this.");
      const was = (await one<{ two_above: number }>(e.b.pool, "select two_above from online_business where customer = $1", [e.u.customer]))?.two_above;
      await onlineChange(e.b.pool, `business ${e.u.customer}`, "two people above", was === undefined ? null : usd(was), usd(x.above));
      await e.b.pool.query("insert into online_business values ($1,$2) on conflict (customer) do update set two_above = excluded.two_above", [e.u.customer, x.above]);
      await note(e.b, e.u.id, "changed when two people must say yes");
      return done("Saved.");
    },
  }),
};

/**
 * The person behind a sign-in of a business: by customer number, or else by name and day of birth.
 * The same person always gets the same row. Null when the words do not name a person.
 */
export async function personFor(q: Q, x: { name: string; born?: string | undefined; customer?: string | undefined }): Promise<number | null> {
  let { name, born = null } = x as { name: string; born?: string | null }, customer: string | null = null;
  if (x.customer) {
    const c = await one<{ name: string; born: string | null }>(q, "select name, born from customer where id = $1 and kind = 'person' and lower(trim(name)) = lower(trim($2))", [x.customer, x.name]);
    if (!c) return null;
    name = c.name; born = c.born; customer = x.customer;
  } else {
    if (!born) return null;
    customer = (await one<{ id: string }>(q, "select id from customer where kind = 'person' and lower(trim(name)) = lower(trim($1)) and born = $2 order by id limit 1", [name, born]))?.id ?? null;
  }
  const had = await one<{ id: number }>(q, "select id from online_person where ($1::text is not null and customer = $1) or (lower(trim(name)) = lower(trim($2)) and born is not distinct from $3::date and (customer is null or $1::text is null)) order by id limit 1", [customer, name, born]);
  if (had) { if (customer) await q.query("update online_person set customer = $2 where id = $1", [had.id, customer]); return had.id; }
  return (await one<{ id: number }>(q, "insert into online_person (name, born, customer) values (trim($1), $2, $3) returning id", [name, born, customer]))!.id;
}
export async function newUser(q: import("../../db.ts").Q, customer: string, name: string, role: User["role"], phone: string | null = null, by: string = ONLINE): Promise<string> {
  const n = (await one<{ n: number }>(q, "select nextval('online_user_no') n"))!.n, uid = `U-${String(n).padStart(5, "0")}`;
  await q.query("insert into online_user (id, customer, name, role, phone, made, made_by) values ($1,$2,$3,$4,$5,(select day from bank_day),$6)", [uid, customer, name, role, phone, by]);
  return uid;
}
export async function closeUser(q: import("../../db.ts").Q, user: string): Promise<void> {
  await q.query("update online_user set status = 'closed', login = null, password = null, totp = null, invite_hash = null where id = $1", [user]);
  await dropCode(q, user);
  await q.query('delete from online_session where "user" = $1', [user]);
}

