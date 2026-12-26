// Transfers between banks, with ACH files. The parts are in the folder transfers/.
import { ACH_MAX, AchError, addBusinessDays, addDays, CHANGE_CODES, GL, isBusinessDay, readCsv, RETURN_REASONS, routing, routingOk, RuleError, usd, writeAch } from "@cb/engine";
import type { AchEntry, Cents, Day } from "@cb/engine";
import { z } from "zod";
import { many, one } from "../db.ts";
import { date, def, id, money, OFFICE, TELLERS, text } from "../define.ts";
import type { Role } from "../define.ts";
import { getDeposit, post } from "../ledger.ts";
import type { Ctx } from "../ledger.ts";
import { area, guard } from "../registry.ts";
import type { PracticeKit } from "../registry.ts";
import { sha256 } from "../secrets.ts";
import { limitOf } from "../limits.ts";
import { addDocument, finishTask } from "../shared.ts";
import { makeTransfer, rule, runDay } from "./transfers/common.ts";
import { dueDate, early, night, sendOut } from "./transfers/night.ts";
import type { Every } from "./transfers/night.ts";
import { receiveAch } from "./transfers/receive.ts";

/** The jobs that may see customers and their money. */
const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
const nine = z.string().refine(routingOk, "That is not a good routing number."), number = z.string().regex(/^[0-9A-Za-z-]{1,17}$/, "That account number is not good."), type = z.enum(["checking", "savings"]);
const amount = money.max(ACH_MAX, "One transfer can hold at most $99,999,999.99."), ref = z.number().int().positive();
const far = { name: text, routing: nine, account: number, type };
const pay = (t: "checking" | "savings"): number => (t === "checking" ? 22 : 32), take = (t: "checking" | "savings"): number => (t === "checking" ? 27 : 37);
const tooBig = async (c: Ctx, x: Cents): Promise<string | null> => { const top = await limitOf(c, "transfer"); return x > top ? `A transfer above ${usd(top)} needs a second person.` : null; };

interface Repeat { id: number; deposit: string; name: string; every: Every; first_day: Day; end_day: Day | null; done: number; status: string }
/** Stops one date, or all payments. The person must say it at least three business days before (12 CFR 1005.10(c)). */
async function stopRepeat(c: Ctx, x: { repeat: number; date?: Day | undefined }): Promise<object> {
  const r = await one<Repeat>(c.q, "select * from ach_repeat where id = $1 for update", [x.repeat]);
  if (r?.status !== "on") throw new RuleError("There is no such repeat payment, or it ended already.");
  const days = await rule(c, "stop-days"), first = addBusinessDays(c.day, days), over = (k: number): boolean => (r.every === "once" && k > 0) || (r.end_day !== null && dueDate(r.first_day, r.every, k) > r.end_day);
  if (x.date !== undefined) {
    let k = r.done;
    while (!over(k) && dueDate(r.first_day, r.every, k) < x.date) k++;
    if (over(k) || dueDate(r.first_day, r.every, k) !== x.date) throw new RuleError("No payment is planned on that day.");
    if (runDay(x.date) < first) throw new RuleError(`It is too late to stop the payment of ${x.date}. The bank needs ${days} business days.`);
    await c.q.query("insert into ach_skip values ($1,$2,$3,$4) on conflict do nothing", [r.id, x.date, c.day, c.staff]);
    return { repeat: r.id, stopped: x.date };
  }
  let k = r.done;
  while (!over(k) && runDay(dueDate(r.first_day, r.every, k)) < first) k++;
  if (over(k)) throw new RuleError(`It is too late to stop it. The bank needs ${days} business days.`);
  if (k === r.done) await c.q.query("update ach_repeat set status = 'stopped' where id = $1", [r.id]);
  else await c.q.query("update ach_repeat set end_day = $2 where id = $1", [r.id, dueDate(r.first_day, r.every, k - 1)]);
  return { repeat: r.id, stillGoes: k - r.done };
}

interface Item { day: Day; code: number; amount: Cents; entry: number | null; returned: string | null; trace: string }
const item = async (c: Ctx, file: number, n: number): Promise<Item & { account: string }> => {
  const i = await one<Item & { account: string }>(c.q, "select i.*, f.day, l.acct account from ach_item i join ach_file f on f.id = i.file left join line l on l.entry = i.entry and l.acct like 'A-%' where i.file = $1 and i.n = $2 for update of i", [file, n]);
  if (!i?.entry || !i.account) throw new RuleError("There is no such received entry that moved money.");
  if (i.returned) throw new RuleError("This entry was sent back already.");
  return i;
};
/** Takes back what a received entry did, and puts it in line to go back. */
async function sendItBack(c: Ctx, x: { file: number; n: number }, i: Item & { account: string }, reason: string, statement: number | null): Promise<object> {
  const d = await getDeposit(c, i.account), debit = i.code % 10 >= 6, name = RETURN_REASONS.find((r) => r.code === reason)!.name;
  if (!debit && d.balance < i.amount) throw new RuleError("The money is not in the account any more, so it cannot go back.");
  // A debit that goes back gives the customer the money at once. A credit that goes back takes it out again.
  const entry = await post(c, { kind: "transfer-back", memo: `${debit ? "Debit" : "Payment"} sent back: ${name}`, customer: d.customer, forced: true }, debit ? [[d.id, -i.amount], [GL.fed, i.amount]] : [[d.id, i.amount], [GL.fed, -i.amount]]);
  await c.q.query("update ach_item set returned = $3 where file = $1 and n = $2", [x.file, x.n, reason]);
  await c.q.query("insert into ach_back (file, n, reason, day, statement) values ($1,$2,$3,$4,$5)", [x.file, x.n, reason, c.day, statement]);
  return { entry };
}
const UNAUTHORIZED = ["R05", "R07", "R10", "R11"], PLAIN = RETURN_REASONS.filter((r) => r.days === 2 && !["R01", "R29"].includes(r.code)).map((r) => r.code);

async function companyRow(c: Ctx, company: number): Promise<{ id: number; customer: string; deposit: string; name: string; pays: boolean; collects: boolean; file_limit: Cents; day_limit: Cents; stopped: Day | null }> {
  const o = await one<Awaited<ReturnType<typeof companyRow>>>(c.q, "select * from ach_company where id = $1 for update", [company]);
  if (!o || o.stopped) throw new RuleError("There is no such company agreement, or it was stopped.");
  return o;
}
interface Batch { id: number; company: number; way: "pay" | "collect"; total: Cents; status: string }
const batchRow = async (c: Ctx, batch: number): Promise<Batch> => { const b = await one<Batch>(c.q, "select * from ach_batch where id = $1 for update", [batch]); if (!b) throw new RuleError("There is no such company file."); return b; };
/** Why a second person at the bank must look, or null. */
async function batchWhy(c: Ctx, batch: number): Promise<string | null> {
  const b = await batchRow(c, batch), o = await companyRow(c, b.company);
  if (!(await one(c.q, "select 1 from ach_batch where company = $1 and status in ('approved','sent')", [o.id]))) return "This is the first file of this company, so a second person must look.";
  if (b.total > o.file_limit) return `This file is above the company's limit of ${usd(o.file_limit)} for each file.`;
  const today = await one<{ t: Cents }>(c.q, "select coalesce(sum(total), 0)::bigint t from ach_batch where company = $1 and approved = $2 and status in ('approved','sent','held')", [o.id, c.day]);
  return today!.t + b.total > o.day_limit ? `With this file, the company is above its limit of ${usd(o.day_limit)} for one day.` : null;
}

const commands = {
  "transfer.send": def({
    title: "Send money to another bank", who: TELLERS, input: z.strictObject({ deposit: id, ...far, amount, sameDay: z.boolean().optional() }),
    second: (c, x) => tooBig(c, x.amount),
    run: async (c, x) => {
      if (x.sameDay) {
        const max = await rule(c, "same-day-limit");
        if (x.amount > max) throw new RuleError(`One same-day transfer can be at most ${usd(max)}. Send it the normal way.`);
        if (!isBusinessDay(c.day)) throw new RuleError("Banks do not work today, so it cannot go the same day.");
      }
      return makeTransfer(c, { deposit: x.deposit, name: x.name, routing: x.routing, account: x.account, code: pay(x.type), amount: x.amount, sameDay: x.sameDay ?? false });
    },
  }),
  "transfer.cancel": def({ title: "Stop a transfer before its file goes", who: TELLERS, input: z.strictObject({ transfer: ref }), run: async (c, x) => {
    const t = await one<{ deposit: string; amount: Cents; status: string; name: string; customer: string }>(c.q, "select t.*, d.customer from transfer t join deposit d on d.id = t.deposit where t.id = $1 for update of t", [x.transfer]);
    if (t?.status !== "waiting") throw new RuleError("Only a transfer that still waits can be stopped. This one left already, or there is none.");
    const entry = await post(c, { kind: "transfer-cancel", memo: `Stopped the transfer to ${t.name}`, customer: t.customer, forced: true }, [[GL.transfersOut, t.amount], [t.deposit, -t.amount]]);
    await c.q.query("update transfer set status = 'cancelled' where id = $1", [x.transfer]);
    return { entry };
  } }),
  "ach.receive": def({ title: "Load a transfer file", who: OFFICE, hide: (x) => ({ file: sha256(x.content) }), input: z.strictObject({ content: z.string().min(94).max(5_000_000) }), run: (c, x) => receiveAch(c, x.content) }),
  "ach.window": def({ title: "Send the same-day file (pretend window)", who: OFFICE, input: z.strictObject({ window: z.number().int().min(1).max(3) }), run: async (c, x) => {
    if (!isBusinessDay(c.day)) throw new RuleError("Banks do not work today.");
    if (await one(c.q, "select 1 from ach_window where day = $1 and n >= $2", [c.day, x.window])) throw new RuleError("This window is over. Use a later one, or close the day.");
    const file = await sendOut(c, c.day, true);
    if (file === null) throw new RuleError("No same-day transfer waits.");
    await c.q.query("insert into ach_window values ($1,$2,$3)", [c.day, x.window, file]);
    return { file };
  } }),
  "ach.dispute": def({
    title: "A customer did not allow a debit", who: TELLERS,
    input: z.strictObject({ file: ref, n: ref, reason: z.enum(["R05", "R07", "R10", "R11", "R29"]), way: z.enum(["paper", "text"]), statement: z.string().trim().min(10, "Write what the customer says.").max(2000) }),
    run: async (c, x) => {
      const i = await item(c, x.file, x.n);
      if (i.code % 10 < 6) throw new RuleError("This entry put money in. Only a debit can be disputed this way.");
      const d = await getDeposit(c, i.account), person = d.owner_kind === "person";
      if (person !== UNAUTHORIZED.includes(x.reason)) throw new RuleError(person ? "For a person's account, use R05, R07, R10 or R11." : "For a business or a government, use R29.");
      const days = await rule(c, person ? "unauthorized-days" : "return-days"), last = person ? addDays(i.day, days) : addBusinessDays(i.day, days - 1);
      if (c.day > last) throw new RuleError(`It is too late to send this back through the network. The last day was ${last}. The customer can still be paid back by the bank.`);
      const statement = await addDocument(c, { customer: d.customer, about: `dispute-${x.file}-${x.n}`, name: `Statement (${x.way})`, type: "text/plain", data: Buffer.from(x.statement).toString("base64") });
      return sendItBack(c, x, i, x.reason, statement);
    },
  }),
  "ach.return": def({ title: "Send a received entry back", who: OFFICE, input: z.strictObject({ file: ref, n: ref, reason: z.string().regex(/^R\d\d$/) }), run: async (c, x) => {
    if (!PLAIN.includes(x.reason)) throw new RuleError("Use the dispute form for this reason, or choose another one.");
    const i = await item(c, x.file, x.n), days = await rule(c, "return-days"), last = addBusinessDays(i.day, days - 1);
    if (c.day > last) throw new RuleError(`It is too late. A bank has ${days} banking days, and the last day to do this was ${last}.`);
    return sendItBack(c, x, i, x.reason, null);
  } }),
  "transfer.task-done": def({ title: "Mark a transfer task as done", who: ["teller", "lender", "manager", "operations"], input: z.strictObject({ task: ref }), run: async (c, x) => {
    const t = await one<{ about: string }>(c.q, "select about from task where id = $1 and area = 'transfers' and done is null", [x.task]);
    if (!t) throw new RuleError("There is no such open task.");
    await finishTask(c, "transfers", t.about);
    return {};
  } }),

  "repeat.add": def({
    title: "Set up a repeat payment", who: TELLERS,
    input: z.strictObject({ deposit: id, ...far, amount, every: z.enum(["once", "week", "two-weeks", "month"]), first: date, end: date.optional(), consentWay: z.enum(["paper", "online"]), consent: z.string().trim().min(5, "Write how the customer said yes.").max(1000) }),
    second: (c, x) => tooBig(c, x.amount),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      if (d.type === "certificate") throw new RuleError("Money in a certificate must stay until it ends.");
      if (x.first < c.day) throw new RuleError("The first payment cannot be in the past.");
      if (x.end !== undefined && x.end < x.first) throw new RuleError("The end is before the first payment.");
      await guard(c, { what: "payee", name: x.name, amount: x.amount, kind: "transfer-out", customer: d.customer });
      const r = await one<{ id: number }>(c.q, "insert into ach_repeat (deposit, name, routing, account, code, amount, every, first_day, end_day, next_due, consent_way, consent, made, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$8,$10,$11,$12,$13) returning id",
        [d.id, x.name, x.routing, x.account, pay(x.type), x.amount, x.every, x.first, x.end ?? null, x.consentWay, x.consent, c.day, c.staff]);
      return { repeat: r!.id };
    },
  }),
  "repeat.stop": def({ title: "Stop a repeat payment", who: TELLERS, input: z.strictObject({ repeat: ref, date: date.optional() }), run: stopRepeat }),

  "pull.add": def({
    title: "Record a yes to take money from another bank", who: TELLERS,
    input: z.strictObject({ deposit: id, ...far, purpose: z.enum(["deposit", "loan"]), loan: id.optional(), consentWay: z.enum(["paper", "online"]), consent: z.string().trim().min(5, "Write what the person signed.").max(1000) }),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      if (d.type === "certificate") throw new RuleError("Money cannot be added to a certificate.");
      if (x.purpose === "loan" && !(x.loan && (await one(c.q, "select 1 from loan where id = $1 and customer = $2 and status = 'active'", [x.loan, d.customer])))) throw new RuleError("Name a running loan of the same customer.");
      await guard(c, { what: "payee", name: x.name, amount: 0, kind: "transfer-pull", customer: d.customer });
      const a = await one<{ id: number }>(c.q, "insert into ach_auth (deposit, name, routing, account, code, purpose, loan, consent_way, consent, consent_day, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id",
        [d.id, x.name, x.routing, x.account, take(x.type), x.purpose, x.purpose === "loan" ? x.loan : null, x.consentWay, x.consent, c.day, c.staff]);
      return { permission: a!.id };
    },
  }),
  "pull.take": def({
    title: "Take money from another bank", who: TELLERS, input: z.strictObject({ permission: ref, amount }),
    second: (c, x) => tooBig(c, x.amount),
    run: async (c, x) => {
      const a = await one<{ deposit: string; name: string; routing: string; account: string; code: number; status: string; ready_on: Day | null; why: string | null }>(c.q, "select * from ach_auth where id = $1 for update", [x.permission]);
      if (a?.status !== "active") throw new RuleError(`There is no such permission, or it was stopped. ${a?.why ?? ""}`);
      if (!a.ready_on || a.ready_on > c.day) throw new RuleError(a.ready_on ? `The test entry is still out. You can take money from ${a.ready_on}.` : "The test entry goes out when the day closes. Wait for it.");
      const d = await getDeposit(c, a.deposit);
      await guard(c, { what: "payee", name: a.name, amount: x.amount, kind: "transfer-pull", customer: d.customer });
      const p = await one<{ id: number }>(c.q, "insert into ach_pull (auth, deposit, name, routing, account, code, amount, made) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id", [x.permission, d.id, a.name, a.routing, a.account, a.code, x.amount, c.day]);
      return { pull: p!.id };
    },
  }),
  "pull.stop": def({ title: "Stop taking money from another bank", who: TELLERS, input: z.strictObject({ permission: ref }), run: async (c, x) => {
    if (!(await c.q.query("update ach_auth set status = 'stopped', why = 'The person took back the yes' where id = $1 and status = 'active'", [x.permission])).rowCount) throw new RuleError("There is no such permission, or it was stopped already.");
    await c.q.query("update ach_pull set status = 'cancelled' where auth = $1 and status = 'waiting'", [x.permission]);
    return {};
  } }),

  "company.add": def({
    title: "Make a company payment agreement", who: OFFICE,
    input: z.strictObject({ customer: id, deposit: id, name: z.string().trim().min(1).max(16), pays: z.boolean(), collects: z.boolean(), fileLimit: amount, dayLimit: money, agreement: z.string().trim().min(10, "Write what the company signed.").max(2000) }),
    second: () => "A company agreement is a new promise of the bank, so a second person must look.",
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      if (d.customer !== x.customer || d.owner_kind === "person") throw new RuleError("Use an account of this business.");
      if (!x.pays && !x.collects) throw new RuleError("Choose what the company may do: pay, collect, or both.");
      const o = await one<{ id: number }>(c.q, "insert into ach_company (customer, deposit, name, pays, collects, file_limit, day_limit, agreement, made, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id", [x.customer, x.deposit, x.name, x.pays, x.collects, x.fileLimit, x.dayLimit, x.agreement, c.day, c.staff]);
      return { company: o!.id };
    },
  }),
  "company.stop": def({ title: "Stop a company agreement", who: OFFICE, input: z.strictObject({ company: ref }), run: async (c, x) => {
    await companyRow(c, x.company);
    await c.q.query("update ach_company set stopped = $2 where id = $1", [x.company, c.day]);
    await c.q.query("update ach_batch set status = 'cancelled' where company = $1 and status in ('preview','approved','held')", [x.company]);
    return {};
  } }),
  "batch.make": def({
    title: "Load a company file and show it", who: TELLERS, input: z.strictObject({ company: ref, way: z.enum(["pay", "collect"]), secc: z.enum(["PPD", "CCD"]), csv: z.string().min(1).max(200_000) }),
    run: async (c, x) => {
      const o = await companyRow(c, x.company);
      if (!(x.way === "pay" ? o.pays : o.collects)) throw new RuleError(`The agreement does not let ${o.name} ${x.way === "pay" ? "pay" : "collect"} this way.`);
      let lines; try { lines = readCsv(x.csv); } catch (e) { if (e instanceof AchError) throw new RuleError(e.message); throw e; }
      const total = lines.reduce((t, l) => t + l.amount, 0);
      const b = (await one<{ id: number }>(c.q, "insert into ach_batch (company, way, secc, total, items, made, made_by) values ($1,$2,$3,$4,$5,$6,$7) returning id", [o.id, x.way, x.secc, total, lines.length, c.day, c.staff]))!.id;
      for (const [n, l] of lines.entries()) await c.q.query("insert into ach_line values ($1,$2,$3,$4,$5,$6,$7)", [b, n + 1, l.name, l.routing, l.account, (x.way === "pay" ? pay : take)(l.type), l.amount]);
      return { batch: b, total, items: lines.length };
    },
  }),
  "batch.send": def({
    title: "Send a company file", who: TELLERS, input: z.strictObject({ batch: ref }),
    second: (c, x) => batchWhy(c, x.batch),
    run: async (c, x) => {
      const b = await batchRow(c, x.batch), o = await companyRow(c, b.company);
      if (b.status !== "preview" && b.status !== "held") throw new RuleError("This file was sent or stopped already.");
      const d = await getDeposit(c, o.deposit);
      for (const l of await many<{ name: string; amount: Cents }>(c.q, "select name, amount from ach_line where batch = $1 order by n", [b.id])) await guard(c, { what: "payee", name: l.name, amount: l.amount, kind: b.way === "pay" ? "transfer-out" : "transfer-pull", customer: d.customer });
      await c.q.query("update ach_batch set status = 'approved', approved = $2, why = null where id = $1", [b.id, c.day]);
      await finishTask(c, "transfers", `batch-${b.id}`);
      return { batch: b.id };
    },
  }),
  "batch.cancel": def({ title: "Stop a company file", who: TELLERS, input: z.strictObject({ batch: ref }), run: async (c, x) => {
    const b = await batchRow(c, x.batch);
    if (!["preview", "approved", "held"].includes(b.status)) throw new RuleError("This file left already, or was stopped.");
    await c.q.query("update ach_batch set status = 'cancelled' where id = $1", [b.id]);
    await finishTask(c, "transfers", `batch-${b.id}`);
    return {};
  } }),
};

export default area({
  id: "transfers", commands,
  tables: [["ach_repeat", "id"], ["ach_skip", "repeat, due"], ["ach_company", "id"], ["ach_batch", "id"], ["ach_line", "batch, n"], ["ach_auth", "id"], ["ach_pull", "id"], ["ach_back", "id"], ["ach_noc", "id"], ["ach_window", "day, n"]],
  sequences: ["ach_repeat_id_seq", "ach_company_id_seq", "ach_batch_id_seq", "ach_auth_id_seq", "ach_pull_id_seq", "ach_back_id_seq", "ach_noc_id_seq"],
  early: (c, n) => early(c, n.businessDay),
  night: (c) => night(c),
  proof: async (q) => {
    const bad: string[] = [];
    for (const b of await many<{ id: number }>(q, "select b.id from ach_batch b where b.status = 'sent' and b.total <> case b.way when 'pay' then (select coalesce(sum(amount), 0) from transfer where source = 'payroll' and ref = b.id) else (select coalesce(sum(amount), 0) from ach_pull where batch = b.id) end")) bad.push(`Company file ${b.id}: its transfers do not add up to its total.`);
    for (const p of await many<{ id: number }>(q, "select id from ach_pull where status = 'settled' and hold is null")) bad.push(`Money from another bank (${p.id}) arrived without its hold.`);
    return bad;
  },
  reads: (t) => {
    t.read("transfers", SEE, async (b) => ({
      routing: b.cfg.routing, limit: Number((await one<{ value: string }>(b.pool, "select value from rule where id = 'same-day-limit' and from_day <= (select day from bank_day) order by from_day desc limit 1"))!.value),
      windows: await many(b.pool, "select n, file from ach_window where day = (select day from bank_day) order by n"),
      transfers: await many(b.pool, "select id, deposit, name, routing, right(account, 4) last4, amount, status, effective, why, same_day, source from transfer order by id desc limit 100"),
      files: await many(b.pool, "select id, way, day, items, debit, credit from ach_file order by id desc limit 60"),
      problems: await many(b.pool, "select i.file, i.n, i.name, i.amount, i.code, left(i.result, 3) result, f.day from ach_item i join ach_file f on f.id = i.file where i.entry is null and i.result not in ('test ok','note only','return used','change noted') order by i.file desc, i.n limit 50"),
      notes: await many(b.pool, "select i.file, i.n, i.name, i.company, i.note, i.amount, f.day from ach_item i join ach_file f on f.id = i.file where i.note is not null order by i.file desc, i.n limit 30"),
    }));
    t.read("transfer-returns", SEE, async (b, w) => {
      await t.log(b, w.id, "looked at returned transfers");
      return {
        reasons: RETURN_REASONS, changes: CHANGE_CODES, plain: PLAIN,
        tasks: await many(b.pool, "select id, text, made from task where area = 'transfers' and done is null order by id"),
        out: await many(b.pool, "select b.id, b.reason, b.day, b.sent, i.name, i.amount from ach_back b join ach_item i on i.file = b.file and i.n = b.n order by b.id desc limit 50"),
        in: await many(b.pool, "select id, name, amount, why reason from transfer where status = 'returned' order by id desc limit 50"),
        recent: await many(b.pool, "select i.file, i.n, i.name, i.company, i.amount, i.code, f.day, l.acct deposit from ach_item i join ach_file f on f.id = i.file join line l on l.entry = i.entry and l.acct like 'A-%' where i.returned is null and f.way = 'in' and i.result = 'posted' and i.code % 10 between 2 and 7 and i.code not in (21,26,31,36) and f.day >= (select day from bank_day) - 60 order by i.file desc, i.n limit 60"),
        notices: await many(b.pool, "select o.id, o.way, o.change, o.day, o.sent, o.used, i.name from ach_noc o join ach_item i on i.file = o.file and i.n = o.n order by o.id desc limit 50"),
      };
    });
    t.read("account-transfers/:id", SEE, async (b, w, { params }) => {
      const d = t.need(await one<{ id: string }>(b.pool, "select id from deposit where id = $1", [params["id"]]), "account");
      await t.log(b, w.id, "looked at the transfers of an account", d.id);
      return {
        repeats: await many(b.pool, "select id, name, right(account, 4) last4, amount, every, next_due, end_day, status, consent_way, (select array_agg(due order by due) from ach_skip s where s.repeat = r.id) skips from ach_repeat r where deposit = $1 order by id", [d.id]),
        permissions: await many(b.pool, "select id, name, right(account, 4) last4, purpose, loan, status, ready_on, why from ach_auth where deposit = $1 order by id", [d.id]),
        pulls: await many(b.pool, "select id, name, amount, status, free_on from ach_pull where deposit = $1 order by id desc limit 20", [d.id]),
        waiting: await many(b.pool, "select id, name, amount from transfer where deposit = $1 and status = 'waiting' order by id", [d.id]),
      };
    });
    t.read("companies", SEE, async (b, w) => {
      await t.log(b, w.id, "looked at company payments");
      return {
        companies: await many(b.pool, "select o.id, o.name, o.customer, o.deposit, o.pays, o.collects, o.file_limit, o.day_limit, o.stopped, c.name holder from ach_company o join customer c on c.id = o.customer order by o.id"),
        batches: await many(b.pool, "select b.id, b.way, b.secc, b.total, b.items, b.status, b.why, b.made, o.name company from ach_batch b join ach_company o on o.id = b.company order by b.id desc limit 40"),
        lines: await many(b.pool, "select l.batch, l.n, l.name, right(l.account, 4) last4, l.amount from ach_line l join ach_batch b on b.id = l.batch where b.status in ('preview','held','approved') order by l.batch, l.n limit 500"),
      };
    });
  },
  practice: { start: practiceStart, day: practiceDay, end: practiceEnd },
});

// ---- Practice data. A city bank holds only the city's money, so it has none of this.
const FAR = routing("99000099");
const csv = (rows: [string, string, number][]): string => rows.map(([name, account, dollars]) => `${name},${FAR},${account},checking,${dollars}.00`).join("\n");
const PAY = csv([["Rosa Quill", "550010001", 1850], ["Theo Marsh", "550010002", 2100], ["Ida Vance", "550010003", 1620]]);
const mine = async (k: PracticeKit): Promise<{ person: { id: string; number: string } | undefined; company: number | undefined }> => ({
  person: await one<{ id: string; number: string }>(k.b.pool, "select d.id, d.number from deposit d join customer c on c.id = d.customer where c.name = 'Nell Harbor' limit 1"),
  company: (await one<{ id: number }>(k.b.pool, "select id from ach_company where name = 'Juniper Bakery'"))?.id,
});
async function practiceStart(k: PracticeKit): Promise<void> {
  if (k.b.cfg.kind === "city") return;
  const make = async (name: string, kind: string, dollars: number): Promise<{ customer: string; deposit: string }> => {
    const customer = (await k.act("demo-teller", "customer.add", { name, kind }))!["customer"] as string;
    if (k.b.cfg.kind === "cu") await k.act("demo-teller", "deposit.open", { customer, product: "share", amount: 500, from: "cash" });
    return { customer, deposit: (await k.act("demo-teller", "deposit.open", { customer, product: k.b.cfg.kind === "cu" ? "draft" : "checking", amount: dollars * 100, from: "cash" }))!["deposit"] as string };
  };
  const nell = await make("Nell Harbor", "person", 4_000), bakery = await make("Juniper Hollow Bakery", "business", 60_000);
  await k.act("demo-manager", "company.add", { customer: bakery.customer, deposit: bakery.deposit, name: "Juniper Bakery", pays: true, collects: true, fileLimit: 1_000_000, dayLimit: 2_000_000, agreement: "Signed company payment agreement, made up for practice." });
  await k.act("demo-teller", "repeat.add", { deposit: nell.deposit, name: "Larkspur Rentals", routing: FAR, account: "550020001", type: "checking", amount: 12_500, every: "week", first: k.day, consentWay: "paper", consent: "Signed form, made up for practice." });
  await k.act("demo-teller", "pull.add", { deposit: nell.deposit, name: "Nell Harbor", routing: FAR, account: "550030001", type: "checking", purpose: "deposit", consentWay: "paper", consent: "Signed form, made up for practice." });
}
/** One file from another bank, written the way real files are. */
const incoming = (k: PracticeKit, what: string, secc: string, entries: AchEntry[]): string => writeAch({ to: k.b.cfg.routing, from: FAR, toName: k.b.cfg.name, fromName: "Practice Bank", day: k.day, modifier: "B", batches: [{ company: "Practice Employer", companyId: "990000002", kind: secc, what, effective: k.day, odfi: FAR.slice(0, 8), entries }] });
const trace = (k: PracticeKit, n: number): string => FAR.slice(0, 8) + String(Number(k.day.slice(5).replace("-", "")) * 1000 + 900 + n).padStart(7, "0");
async function practiceDay(k: PracticeKit): Promise<void> {
  if (k.b.cfg.kind === "city" || !isBusinessDay(k.day)) return;
  const { person, company } = await mine(k), q = k.b.pool;
  if (!person || !company) return;
  if (!(await one(q, "select 1 from ach_item where note is not null"))) {
    const row = (n: number, code: number, account: string, amount: Cents): AchEntry => ({ code, routing: k.b.cfg.routing, account, amount, id: `W${n}`, name: "NELL HARBOR", trace: trace(k, n) });
    await k.act("demo-manager", "ach.receive", { content: incoming(k, "PAYROLL", "PPD", [{ ...row(1, 22, person.number, 90_000), notes: ["Pay for two weeks, made up"] }, row(2, 23, person.number, 0), row(3, 22, `${person.number.slice(0, 4)}-${person.number.slice(4)}`, 4_000), row(4, 27, "7888888888", 2_500)]) });
  }
  // The other bank asks us to correct the account of the weekly payment.
  const sent = await one<{ trace: string }>(q, "select trace from transfer where source = 'repeat' and status in ('sent','settled') order by id limit 1");
  if (sent && !(await one(q, "select 1 from ach_noc where way = 'in'"))) await k.act("demo-manager", "ach.receive", { content: incoming(k, "CHANGE", "COR", [{ code: 21, routing: k.b.cfg.routing, account: "550020001", amount: 0, id: "N1", name: "LARKSPUR RENTALS", trace: trace(k, 9), change: { code: "C01", trace: sent.trace, data: "550020099" } }]) });
  if (!(await one(q, "select 1 from ach_batch where company = $1", [company]))) {
    const made = await k.act("demo-teller", "batch.make", { company, way: "pay", secc: "PPD", csv: PAY });
    await k.act("demo-teller", "batch.send", { batch: made!["batch"] });
  }
  const ready = await one<{ id: number }>(q, "select id from ach_auth a where status = 'active' and ready_on <= $1 and not exists (select 1 from ach_pull p where p.auth = a.id)", [k.day]);
  if (ready) await k.act("demo-teller", "pull.take", { permission: ready.id, amount: 25_000 });
}
/** Leaves a company file that waits for a second person. */
async function practiceEnd(k: PracticeKit): Promise<void> {
  if (k.b.cfg.kind === "city") return;
  const { company } = await mine(k);
  if (!company) return;
  const made = await k.act("demo-teller", "batch.make", { company, way: "pay", secc: "PPD", csv: csv([["Rosa Quill", "550010001", 9500], ["Theo Marsh", "550010002", 9800]]) });
  await k.ask("demo-teller", "batch.send", { batch: made!["batch"] });
}
