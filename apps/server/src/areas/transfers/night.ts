// What happens with transfers when the day closes, and in a same-day window: files go out, and money that we pulled arrives.
import { add, addBusinessDays, addDays, addMonths, GL, isCredit, payoff, prenoteCode, returnCode, writeAch } from "@cb/engine";
import type { AchBatch, AchEntry, Cents, Day } from "@cb/engine";
import { many, one } from "../../db.ts";
import { available, DEPOSIT, getDeposit, mustHave, post } from "../../ledger.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import { activeLoan } from "../../loans.ts";
import { guard } from "../../registry.ts";
import { sha256 } from "../../secrets.ts";
import { addTask, blockOn } from "../../shared.ts";
import { payLoan } from "../../work.ts";
import { closeDecisions } from "../products/money.ts";
import { coverFromLine } from "../plans/lines.ts";
import { attempt, makeTransfer, rule, senderOf, traceOf } from "./common.ts";

type Item = { entry: AchEntry; company: string; companyId: string; secc: string; what: string };
async function writeFile(c: Ctx, way: "out" | "returns", effective: Day, items: Item[]): Promise<number> {
  const { cfg } = c.bank, batches = new Map<string, AchBatch>();
  for (const i of items) {
    const key = [i.company, i.companyId, i.secc, i.what].join("|");
    if (!batches.has(key)) batches.set(key, { company: i.company, companyId: i.companyId, kind: i.secc, what: i.what, effective, odfi: cfg.routing.slice(0, 8), entries: [] });
    batches.get(key)!.entries.push(i.entry);
  }
  const before = await one<{ n: number }>(c.q, "select count(*) n from ach_file where day = $1 and way <> 'in'", [c.day]);
  const content = writeAch({ to: "990000008", from: cfg.routing, toName: "PRACTICE CLEARING", fromName: cfg.name, day: c.day, modifier: String.fromCharCode(65 + (before!.n % 26)), batches: [...batches.values()] });
  const total = (credit: boolean): Cents => add(items.filter((i) => isCredit(i.entry.code) === credit).map((i) => i.entry.amount));
  return (await one<{ id: number }>(c.q, "insert into ach_file (way, day, hash, content, items, debit, credit) values ($1,$2,$3,$4,$5,$6,$7) returning id", [way, c.day, sha256(content), content, items.length, total(false), total(true)]))!.id;
}

interface Row { id: number; deposit: string; name: string; routing: string; account: string; code: number; amount: Cents; secc: string; company: string | null; company_id: string | null; source: string }
/** Puts what waits in one file. With `sameDayOnly`, only the transfers that are marked for today. Gives the number of the file. */
export async function sendOut(c: Ctx, effective: Day, sameDayOnly: boolean): Promise<number | null> {
  const bank = c.bank.cfg, us = bank.routing, items: Item[] = [];
  const own = (e: AchEntry, secc = "PPD", what = "TRANSFER", company = bank.name, companyId = us): void => { items.push({ entry: e, secc, what, company, companyId }); };
  const transfers: Row[] = [];
  for (const t of await many<Row>(c.q, `select * from transfer where status = 'waiting'${sameDayOnly ? " and same_day" : ""} order by id for update`)) {
    // A block that came after the order stops the money. It stays in line until the block ends or a person stops it.
    const why = await blockOn(c, t.deposit, "out");
    if (why) await c.q.query("update transfer set why = $2 where id = $1", [t.id, `Stopped: ${why}`]); else transfers.push(t);
  }
  for (const t of transfers) own({ code: t.code, routing: t.routing, account: t.account, amount: t.amount, id: `T${t.id}`, name: t.name, trace: traceOf(us, t.id) }, t.secc, t.source === "payroll" ? "PAYROLL" : "TRANSFER", t.company ?? bank.name, t.company_id ?? us);
  const pulls = sameDayOnly ? [] : await many<Row & { batch: number | null }>(c.q, "select p.*, coalesce(b.secc, 'PPD') secc, o.name company, '9' || lpad(o.id::text, 9, '0') company_id from ach_pull p left join ach_batch b on b.id = p.batch left join ach_company o on o.id = b.company where p.status = 'waiting' order by p.id for update of p");
  for (const p of pulls) own({ code: p.code, routing: p.routing, account: p.account, amount: p.amount, id: `P${p.id}`, name: p.name, trace: traceOf(us, 6_000_000 + p.id) }, p.secc, "COLLECT", p.company ?? bank.name, p.company_id ?? us);
  const tests = sameDayOnly ? [] : await many<{ id: number; name: string; routing: string; account: string; code: number }>(c.q, "select * from ach_auth where status = 'active' and test_trace is null order by id for update");
  for (const a of tests) own({ code: prenoteCode(a.code), routing: a.routing, account: a.account, amount: 0, id: `A${a.id}`, name: a.name, trace: traceOf(us, 7_000_000 + a.id) }, "PPD", "PRENOTE");
  if (!items.length) return null;
  const file = await writeFile(c, "out", effective, items);
  for (const t of transfers) await c.q.query("update transfer set status = 'sent', file = $2, effective = $3, trace = $4, sent_day = $5, why = null where id = $1", [t.id, file, effective, traceOf(us, t.id), c.day]);
  for (const p of pulls) await c.q.query("update ach_pull set status = 'sent', file = $2, effective = $3, trace = $4, sent_day = $5 where id = $1", [p.id, file, effective, traceOf(us, 6_000_000 + p.id), c.day]);
  // We wait three business days after a test entry, so that a "no" from the other bank has time to arrive. This is our own caution.
  for (const a of tests) await c.q.query("update ach_auth set test_file = $2, test_trace = $3, ready_on = $4 where id = $1", [a.id, file, traceOf(us, 7_000_000 + a.id), addBusinessDays(effective, 3)]);
  return file;
}

/** Entries that go back, and notices of change. */
async function sendBack(c: Ctx, effective: Day): Promise<void> {
  const us = c.bank.cfg.routing, items: Item[] = [], name = c.bank.cfg.name;
  const back = await many<{ id: number; file: number; n: number; reason: string; original: string; trace: string; code: number; account: string; name: string; amount: Cents }>(c.q, "select b.id, b.file, b.n, b.reason, coalesce(i.answers, i.trace) original, i.trace, i.code, i.account, i.name, i.amount from ach_back b join ach_item i on i.file = b.file and i.n = b.n where b.sent is null order by b.id for update of b");
  for (const b of back) items.push({ company: name, companyId: us, secc: "PPD", what: "RETURN", entry: { code: returnCode(b.code), routing: senderOf(b.trace), account: b.account, amount: b.amount, id: `F${b.file}-${b.n}`, name: b.name, trace: traceOf(us, 5_000_000 + b.id), returns: { reason: b.reason, trace: b.original } } });
  const notes = await many<{ id: number; change: string; data: string; trace: string; code: number; account: string; name: string }>(c.q, "select o.id, o.change, o.data, i.trace, i.code, i.account, i.name from ach_noc o join ach_item i on i.file = o.file and i.n = o.n where o.way = 'out' and o.sent is null order by o.id for update of o");
  for (const x of notes) items.push({ company: name, companyId: us, secc: "COR", what: "CHANGE", entry: { code: returnCode(x.code), routing: senderOf(x.trace), account: x.account, amount: 0, id: `C${x.id}`, name: x.name, trace: traceOf(us, 8_000_000 + x.id), change: { code: x.change, trace: x.trace, data: x.data } } });
  if (!items.length) return;
  const file = await writeFile(c, "returns", effective, items);
  await c.q.query("update ach_back set sent = $2 where id = any($1)", [back.map((b) => b.id), file]);
  await c.q.query("update ach_item i set result = i.result || ' sent' from ach_back b where b.id = any($1) and b.file = i.file and b.n = i.n and i.result ~ '^R[0-9][0-9]$'", [back.map((b) => b.id)]);
  await c.q.query("update ach_noc set sent = $2 where id = any($1)", [notes.map((x) => x.id), file]);
}

export type Every = "once" | "week" | "two-weeks" | "month";
/** The date of payment number k (from 0) of a repeat payment. */
export const dueDate = (first: Day, every: Every, k: number): Day => (every === "month" ? addMonths(first, k) : every === "once" ? first : addDays(first, k * (every === "week" ? 7 : 14)));

async function runRepeats(c: Ctx): Promise<void> {
  const rows = await many<{ id: number; deposit: string; name: string; routing: string; account: string; code: number; amount: Cents; every: Every; first_day: Day; end_day: Day | null; done: number; next_due: Day }>(c.q, "select * from ach_repeat where status = 'on' and next_due <= $1 order by id for update", [c.day]);
  for (const r of rows) {
    if (!(await one(c.q, "select 1 from ach_skip where repeat = $1 and due = $2", [r.id, r.next_due]))) {
      const made = await attempt(c, () => makeTransfer(c, { ...r, source: "repeat", ref: r.id }));
      if (!made.ok) await addTask(c, { area: "transfers", text: `A repeat payment of ${r.next_due} did not go out. ${made.why} Tell the customer.`, who: "teller", page: "transfer-returns", about: `repeat-${r.id}`, whose: [r.deposit] });
    }
    const done = r.done + 1, next = dueDate(r.first_day, r.every, done), over = r.every === "once" || (r.end_day !== null && next > r.end_day);
    await c.q.query("update ach_repeat set done = $2, next_due = $3, status = $4 where id = $1", [r.id, done, next, over ? "done" : "on"]);
  }
}

/** Company files that have their yes become transfers. Money for pay leaves the company's account now, when the file is made. */
async function runBatches(c: Ctx): Promise<void> {
  const batches = await many<{ id: number; way: "pay" | "collect"; secc: string; total: Cents; deposit: string; name: string; company: number }>(c.q, "select b.id, b.way, b.secc, b.total, b.company, o.deposit, o.name from ach_batch b join ach_company o on o.id = b.company where b.status = 'approved' order by b.id for update of b");
  for (const b of batches) {
    const made = await attempt(c, async () => {
      const lines = await many<{ name: string; routing: string; account: string; code: number; amount: Cents }>(c.q, "select name, routing, account, code, amount from ach_line where batch = $1 order by n", [b.id]);
      let d = await getDeposit(c, b.deposit);
      if (b.way === "pay") {
        let fromLine = available(d) < b.total ? await coverFromLine(c, d.id, b.total) : 0;
        if (fromLine) d = await getDeposit(c, b.deposit);
        mustHave(d, b.total);
        for (const l of lines) {
          const t = await makeTransfer(c, { ...l, deposit: d.id, secc: b.secc, company: b.name, companyId: `9${String(b.company).padStart(9, "0")}`, source: "payroll", ref: b.id });
          // The line gave once for the whole file. Each transfer carries its share, so that a returned one pays it back.
          const part = Math.min(fromLine, l.amount);
          if (part) await c.q.query("update transfer set from_line = $2 where id = $1", [t.transfer, part]);
          fromLine -= part;
        }
      }
      else for (const l of lines) {
        await guard(c, { what: "payee", name: l.name, amount: l.amount, kind: "transfer-pull", customer: d.customer, routing: l.routing, account: l.account });
        await c.q.query("insert into ach_pull (batch, deposit, name, routing, account, code, amount, made) values ($1,$2,$3,$4,$5,$6,$7,$8)", [b.id, d.id, l.name, l.routing, l.account, l.code, l.amount, c.day]);
      }
    });
    await c.q.query("update ach_batch set status = $2, why = $3, sent_day = $4 where id = $1", [b.id, made.ok ? "sent" : "held", made.ok ? null : made.why, made.ok ? c.day : null]);
    if (!made.ok) await addTask(c, { area: "transfers", text: `The file of ${b.name} did not go out. ${made.why}`, who: "teller", page: "companies", about: `batch-${b.id}`, whose: [b.deposit] });
  }
}

export async function early(c: Ctx, businessDay: boolean): Promise<void> {
  // Before the night work on loans, because a payment must happen on the loan's own day.
  await payFromPulls(c);
  await takeFirstDeposits(c);
  // A payment that nobody answered goes back, so it must be in line before the return file is made.
  await closeDecisions(c);
  if (!businessDay) return;
  const effective = addBusinessDays(c.day, 1);
  await runRepeats(c); await runBatches(c);
  const sent = await attempt(c, () => sendOut(c, effective, false));
  if (!sent.ok) await addTask(c, { area: "transfers", text: `The transfer file at night did not go out: ${sent.why}`, who: "operations", page: "transfers", about: "night-out" });
  const back = await attempt(c, () => sendBack(c, effective));
  if (!back.ok) await addTask(c, { area: "transfers", text: `The return file at night did not go out: ${back.why}`, who: "operations", page: "transfers", about: "night-returns" });
}

/** Takes the first deposit of a new account, once the test entry to the other bank is back. */
async function takeFirstDeposits(c: Ctx): Promise<void> {
  for (const f of await many<{ auth: number; amount: Cents; deposit: string; name: string; routing: string; account: string; code: number; status: string; open: boolean; customer: string }>(c.q, `select f.auth, f.amount, a.deposit, a.name, a.routing, a.account, a.code, a.status, d.status = 'open' open, d.customer
    from first_pull f join ach_auth a on a.id = f.auth join deposit d on d.id = a.deposit where f.pull is null and f.ended is null and (a.status <> 'active' or d.status <> 'open' or a.ready_on <= $1) order by f.auth for update of a, f`, [c.day])) {
    const about = `first-pull-${f.auth}`;
    if (f.status !== "active" || !f.open) {
      await c.q.query("update first_pull set ended = $2 where auth = $1", [f.auth, c.day]);
      await addTask(c, { area: "transfers", text: `The first deposit for account ${f.deposit} will not come from the other bank. Ask the customer for it.`, who: "teller", page: "transfers", about });
      continue;
    }
    const done = await attempt(c, async () => {
      await guard(c, { what: "payee", name: f.name, amount: f.amount, kind: "transfer-pull", customer: f.customer, routing: f.routing, account: f.account });
      const p = await one<{ id: number }>(c.q, "insert into ach_pull (auth, deposit, name, routing, account, code, amount, made) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id", [f.auth, f.deposit, f.name, f.routing, f.account, f.code, f.amount, c.day]);
      await c.q.query("update first_pull set pull = $2 where auth = $1", [f.auth, p!.id]);
    });
    if (!done.ok) await addTask(c, { area: "transfers", text: `The first deposit for account ${f.deposit} was not taken: ${done.why}`, who: "operations", page: "transfers", about });
  }
}

/** Money that we took from another bank arrives. It stays on hold until the time for a return has passed. */
async function settlePulls(c: Ctx): Promise<void> {
  const days = await rule(c, "return-days");
  for (const p of await many<{ id: number; deposit: string; name: string; amount: Cents; effective: Day }>(c.q, "select * from ach_pull where status = 'sent' and effective <= $1 order by id for update", [c.day])) {
    const done = await attempt(c, async () => {
      const d = (await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [p.deposit]))!;
      // Forced: the money is on its way from the other bank, so a block cannot send it elsewhere. A block still keeps it in the account.
      const entry = await post(c, { kind: "transfer-in", memo: `Money taken from ${p.name}'s account at another bank`, customer: d.customer, forced: true }, [[GL.fed, p.amount], [d.id, -p.amount]]);
      const free = addBusinessDays(p.effective, days + 1);
      const hold = await one<{ id: number }>(c.q, "insert into hold (deposit, amount, until, why, entry) values ($1,$2,$3,$4,$5) returning id", [d.id, p.amount, free, "The other bank can still send this back", entry]);
      await c.q.query("update ach_pull set status = 'settled', hold = $2, free_on = $3 where id = $1", [p.id, hold!.id, free]);
      // The money of a first deposit arrived. Its permission is used up.
      await c.q.query("update ach_auth set status = 'stopped', why = 'It was for the first deposit, which arrived' where id = (select auth from first_pull where pull = $1)", [p.id]);
    });
    if (!done.ok) await addTask(c, { area: "transfers", text: `Money from another bank (${p.id}) did not settle at night: ${done.why}`, who: "operations", page: "transfer-returns", about: `pull-${p.id}`, whose: [p.deposit] });
  }
}
/** A loan payment that came from another bank is used when its hold ends. */
async function payFromPulls(c: Ctx): Promise<void> {
  for (const p of await many<{ id: number; deposit: string; amount: Cents; loan: string }>(c.q, "select p.id, p.deposit, p.amount, a.loan from ach_pull p join ach_auth a on a.id = p.auth where a.purpose = 'loan' and p.status = 'settled' and p.paid is null and p.free_on <= $1 order by p.id for update of p", [c.day])) {
    const paid = await attempt(c, async () => { const l = await activeLoan(c, p.loan); await payLoan(c, p.loan, Math.min(p.amount, payoff(l.state!)), p.deposit, false, "Payment from another bank"); });
    if (!paid.ok) await addTask(c, { area: "transfers", text: `Money for loan ${p.loan} came from another bank, but it did not pay the loan. ${paid.why}`, who: "teller", page: "transfer-returns", about: `pull-${p.id}`, whose: [p.deposit] });
    await c.q.query("update ach_pull set paid = $2 where id = $1", [p.id, c.day]);
  }
}
export async function night(c: Ctx): Promise<Record<string, number>> {
  await settlePulls(c);
  const sent = await one<{ n: number }>(c.q, "select (select count(*) from transfer where sent_day = $1) + (select count(*) from ach_pull where sent_day = $1) n", [c.day]);
  return { transfersSent: Number(sent!.n) };
}
