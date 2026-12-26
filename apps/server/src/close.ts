// The end of the bank's day. All of it happens, or none of it.
import { add, addBusinessDays, addDays, addMonths, advance, BILL_DAYS, dec, GL, interestDue, isBusinessDay, isMonthEnd, loanPosting, nightInterest, parts, pay, payoff, RuleError, sign, toCents, writeAch, yearOf } from "@cb/engine";
import type { AchEntry, Cents, Day, Posting } from "@cb/engine";
import { many, one } from "./db.ts";
import type { Q } from "./db.ts";
import { DEPOSIT, available, post, sumPostings, totals, trial } from "./ledger.ts";
import type { Ctx, DepositRow } from "./ledger.ts";
import { addEvent, guaranteed, LOAN, moveLoan, payPartners, saveLoan } from "./loans.ts";
import { coverFromLine } from "./areas/plans/lines.ts";
import type { LoanRow } from "./loans.ts";
import { AREAS } from "./registry.ts";
import { sha256 } from "./secrets.ts";
import { addTask, blockOn } from "./shared.ts";

export async function notePaid(c: Ctx, deposits: string[], amounts: Cents[]): Promise<void> {
  await c.q.query("insert into interest_paid select d, $1, a from unnest($2::text[], $3::bigint[]) x(d, a) where a <> 0 on conflict (deposit, year) do update set amount = interest_paid.amount + excluded.amount", [yearOf(c.day), deposits, amounts]);
}

export async function closeDay(c: Ctx): Promise<object> {
  const began = Date.now(), D = c.day, next = addDays(D, 1), monthEnd = isMonthEnd(D);
  const waiting = await one<{ n: number }>(c.q, "select count(*) n from command where status = 'waiting'");
  const n = { next, monthEnd, yearEnd: D.endsWith("-12-31"), businessDay: isBusinessDay(D) }, more: Record<string, number> = {};
  for (const a of AREAS) await a.early?.(c, n);
  const sent = n.businessDay ? await sendTransfers(c) : 0;
  await settleTransfers(c);
  const autopay = await payLoans(c), late = await nightOnLoans(c, next);
  await nightOnDeposits(c, monthEnd);
  await nightOnBonds(c, monthEnd, next);
  const renewed = await renewCertificates(c, next);
  if (monthEnd) { await payPartners(c); await setReserve(c); }
  for (const a of AREAS) Object.assign(more, (await a.night?.(c, n)) ?? {});
  const before = await trial(c.q), t = totals(before);
  // The last day of the year shows its income and costs. The year-end entry moves them after those totals are saved.
  await c.q.query("insert into day_balance select $1, gl, sum(balance)::bigint from acct group by gl", [D]);
  if (n.yearEnd) await endYear(c, before);
  const wrong = await proof(c.q);
  if (wrong.length) throw new Error(`The books do not match. The day stays open. ${wrong.join(" ")}`);
  const facts = { ...t, ...more, autopay, late, transfersSent: sent, renewed, waiting: waiting!.n };
  await c.q.query("insert into close_log (day, took_ms, facts) values ($1, $2, $3)", [D, Date.now() - began, facts]);
  await c.q.query("update bank_day set day = $1", [next]);
  return { closed: D, next, ...facts };
}

/** Pays each loan that is due today from the account that the borrower chose. */
async function payLoans(c: Ctx): Promise<number> {
  const loans = await many<LoanRow>(c.q, `${LOAN} where l.status = 'active' and l.autopay is not null order by l.id for update of l`);
  let n = 0;
  for (const l of loans) {
    const s = l.state!, bills = add(s.owed.filter((o) => o.due <= c.day).map((o) => o.amount - o.paid));
    // A payment covers the next bill before late fees, when that bill comes soon. So we ask for fees only when no bill comes soon.
    const soon = s.owed.some((o) => o.due > c.day && o.due <= addDays(c.day, BILL_DAYS) && o.paid < o.amount), due = Math.min(payoff(s), bills + (soon ? 0 : s.fees));
    if (due <= 0) continue;
    let d = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [l.autopay]);
    const why = d?.status === "open" ? (await blockOn(c, d.id, "in")) ?? (await blockOn(c, d.id, "out")) : null;
    if (why) {
      await addTask(c, { area: "lending", text: `Automatic payment for loan ${l.id} did not run: account ${d!.id} is blocked. ${why}`, who: "lender", page: "loans", about: l.id, due: c.day });
      continue;
    }
    if (d?.status !== "open") continue; // it stays unpaid, and the late rules start
    await c.q.query("savepoint autopay");
    try {
      if (available(d) < due && (await coverFromLine(c, d.id, due))) d = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [l.autopay]);
      if (d?.status !== "open" || available(d) < due) { await c.q.query("release savepoint autopay"); continue; }
      const entry = await moveLoan(c, l, pay(s, l.terms, due), l.autopay!, { kind: "loan-pay", memo: `Automatic payment, loan ${l.id}` });
      await addEvent(c, l.id, { type: "pay", day: c.day, amount: due }, l.autopay, entry);
      await c.q.query("release savepoint autopay");
      n++;
    } catch (e) {
      if (!(e instanceof RuleError)) throw e;
      await c.q.query("rollback to savepoint autopay");
      await addTask(c, { area: "lending", text: `Automatic payment for loan ${l.id} did not run: ${e.message}`, who: "lender", page: "loans", about: l.id, due: c.day });
    }
  }
  return n;
}
async function nightOnLoans(c: Ctx, next: Day): Promise<number> {
  const loans = await many<LoanRow>(c.q, `${LOAN} where l.status in ('active','lost') order by l.id for update of l`), all: Posting[] = [];
  let late = 0;
  for (const l of loans) {
    const s = advance(l.terms, l.state!, next);
    all.push(loanPosting(l.state, s, l.weights, GL.fed));
    if (s.owed.some((o) => o.due < next && o.paid < o.amount) && s.status === "active") late++;
    await saveLoan(c, l, s);
  }
  const p = sumPostings(all);
  if (p.size) await post(c, { kind: "loan-interest", memo: "One night of loan interest and late fees" }, p);
  return late;
}
async function nightOnDeposits(c: Ctx, monthEnd: boolean): Promise<void> {
  const rows = await many<{ id: string; balance: Cents; accrued: string; rate: string }>(c.q, `select d.id, -a.balance balance, d.accrued, coalesce(d.rate, (select r.rate from product_rate r where r.product = d.product and r.from_day <= $1 order by r.from_day desc limit 1), 0) rate
    from deposit d join acct a on a.id = d.id where d.status = 'open' order by d.id`, [c.day]);
  const ids: string[] = [], left: string[] = [], paid: Cents[] = [];
  let more = 0;
  for (const r of rows) {
    const old = dec(r.accrued), now = old.plus(nightInterest(r.balance, r.rate));
    more += toCents(now) - toCents(old);
    const out = monthEnd ? Math.max(0, toCents(now)) : 0;
    // The part of a cent that is left goes with the payment. It does not carry over.
    ids.push(r.id); left.push(out > 0 ? "0" : now.toString()); paid.push(out);
  }
  if (more !== 0) await post(c, { kind: "deposit-interest", memo: "One night of deposit interest" }, [[GL.coDeposits, more], [GL.depositInterest, -more]]);
  await c.q.query("update deposit set accrued = x.a from unnest($1::text[], $2::numeric[]) x(id, a) where deposit.id = x.id and deposit.accrued <> x.a", [ids, left]);
  const total = add(paid);
  if (total > 0) {
    await post(c, { kind: "interest", memo: "Interest for the month" }, [[GL.depositInterest, total], ...ids.map((id, i): [string, Cents] => [id, -paid[i]!])]);
    await notePaid(c, ids, paid);
  }
}
async function nightOnBonds(c: Ctx, monthEnd: boolean, next: Day): Promise<void> {
  const p = new Map<string, Cents>(), move = (a: string, v: Cents): void => { p.set(a, (p.get(a) ?? 0) + v); };
  for (const b of await many<{ id: string; gl: string; amount: Cents; rate: string; accrued: string; matures: Day }>(c.q, "select * from bond where amount > 0 order by id for update")) {
    const old = dec(b.accrued), now = old.plus(nightInterest(b.amount, b.rate)), more = toCents(now) - toCents(old), ends = b.matures <= next;
    move(GL.bondInterest, more); move(b.gl === GL.safeBonds ? GL.inSafe : GL.inLocal, -more);
    let left = now.toString();
    if (monthEnd || ends) { const got = toCents(now); move(GL.fed, got); move(GL.bondInterest, -got); left = "0"; }
    if (ends) { move(GL.fed, b.amount); move(b.gl, -b.amount); }
    await c.q.query("update bond set accrued = $2, amount = $3 where id = $1", [b.id, left, ends ? 0 : b.amount]);
  }
  if ([...p.values()].some((v) => v !== 0)) await post(c, { kind: "bonds", memo: "Bond interest and bonds that ended" }, [...p]);
}
/** A certificate that started again can be closed without a penalty for this many days. The bank chose this. */
export const GRACE_DAYS = 10;
/** A certificate that ends starts again for the same time, at the rate of that day. The customer may choose that it stops. */
async function renewCertificates(c: Ctx, next: Day): Promise<number> {
  const rows = await many<{ id: string; customer: string; months: number; rate: string; at_end: string; end_to: string | null; accrued: string; balance: Cents }>(c.q, `select d.id, d.customer, p.months, d.at_end, d.end_to, d.accrued, -a.balance balance,
    (select r.rate from product_rate r where r.product = p.id and r.from_day <= $1 order by r.from_day desc limit 1) rate
    from deposit d join acct a on a.id = d.id join product p on p.id = d.product
    where p.type = 'certificate' and d.status = 'open' and d.matures <= $1 and not (d.at_end = 'wait' and d.term_start >= d.matures) order by d.id`, [next]);
  let renewed = 0;
  for (const r of rows) {
    if (r.at_end === "renew") {
      await c.q.query("update deposit set term_start = $2, matures = $3, rate = $4 where id = $1", [r.id, next, addMonths(next, r.months), r.rate]);
      await c.q.query("insert into deposit_term values ($1, $2, $3)", [r.id, next, r.rate]);
      renewed++;
    } else if (r.at_end !== "move" || !(await moveAtEnd(c, r))) {
      // It waits: no interest from now on, and no penalty, because its end day has passed.
      await c.q.query("update deposit set at_end = 'wait', term_start = $2, rate = 0 where id = $1", [r.id, next]);
      await c.q.query("insert into deposit_term values ($1, $2, 0) on conflict do nothing", [r.id, next]);
    }
  }
  return renewed;
}
/** Sends the money of an ended certificate to the account that the owner chose. False if that account cannot take it. */
async function moveAtEnd(c: Ctx, r: { id: string; customer: string; end_to: string | null; accrued: string; balance: Cents }): Promise<boolean> {
  if (!(await one(c.q, "select 1 from deposit d join product p on p.id = d.product where d.id = $1 and d.customer = $2 and d.status = 'open' and p.type <> 'certificate'", [r.end_to, r.customer]))) return false;
  const interest = toCents(dec(r.accrued)), pay = Math.max(0, interest);
  await c.q.query("savepoint move_at_end");
  try {
    if (r.balance + pay > 0 || interest !== 0) await post(c, { kind: "close", memo: `Certificate ${r.id} ended. Money moved to ${r.end_to}`, customer: r.customer }, [[r.id, r.balance], [GL.depositInterest, interest], [GL.coDeposits, pay - interest], [r.end_to!, -(r.balance + pay)]]);
  } catch (e) {
    if (!(e instanceof RuleError)) throw e;
    await c.q.query("rollback to savepoint move_at_end");
    return false;
  }
  await c.q.query("update deposit set status = 'closed', closed = $2, accrued = 0 where id = $1", [r.id, c.day]);
  await notePaid(c, [r.id], [pay]);
  return true;
}
async function setReserve(c: Ctx): Promise<void> {
  const t = await trial(c.q), target = toCents(dec(totals(t).loans - (await guaranteed(c.q))).times(c.bank.cfg.reservePercent).div(100)), change = target + (t.get(GL.reserve) ?? 0);
  if (change !== 0) await post(c, { kind: "reserve", memo: "Money set aside for bad loans" }, [[GL.coLoss, change], [GL.reserve, -change]]);
}
async function endYear(c: Ctx, t: Map<string, Cents>): Promise<void> {
  // Income, costs and this year's dividends all move to the results of earlier years.
  const lines = [...t].filter(([code]) => /^[45]/.test(code) || code === GL.dividends).map(([code, v]): [string, Cents] => [code, -v]);
  const result = add(lines.map(([, v]) => v));
  if (lines.some(([, v]) => v !== 0)) await post(c, { kind: "year-end", memo: `Result of ${yearOf(c.day)}` }, [...lines, [GL.kept, -result]]);
}

const entryTo = (t: { routing: string; account: string; code: number; amount: Cents; name: string }, id: string, trace: string): AchEntry => ({ code: t.code, routing: t.routing, account: t.account, amount: t.amount, id, name: t.name, trace });
async function writeFile(c: Ctx, way: "out" | "returns", effective: Day, entries: AchEntry[]): Promise<number> {
  const { cfg } = c.bank, content = writeAch({ to: "990000008", from: cfg.routing, toName: "PRACTICE CLEARING", fromName: cfg.name, day: c.day, modifier: way === "out" ? "A" : "B", batches: [{ company: cfg.name, companyId: cfg.routing, kind: "PPD", what: way === "out" ? "TRANSFER" : "RETURN", effective, odfi: cfg.routing.slice(0, 8), entries }] });
  const credit = add(entries.filter((e) => [21, 22, 31, 32].includes(e.code)).map((e) => e.amount)), all = add(entries.map((e) => e.amount));
  return (await one<{ id: number }>(c.q, "insert into ach_file (way, day, hash, content, items, debit, credit) values ($1,$2,$3,$4,$5,$6,$7) returning id", [way, c.day, sha256(content), content, entries.length, all - credit, credit]))!.id;
}
const traceOf = (routing: string, n: number): string => routing.slice(0, 8) + String(n % 10_000_000).padStart(7, "0");
async function sendTransfers(c: Ctx): Promise<number> {
  const { routing } = c.bank.cfg, effective = addBusinessDays(c.day, 1);
  const out = await many<{ id: number; routing: string; account: string; code: number; amount: Cents; name: string }>(c.q, "select id, routing, account, code, amount, name from transfer where status = 'waiting' order by id for update");
  if (out.length) {
    const file = await writeFile(c, "out", effective, out.map((t) => entryTo(t, `T${t.id}`, traceOf(routing, t.id))));
    for (const t of out) await c.q.query("update transfer set status = 'sent', file = $2, effective = $3, trace = $4 where id = $1", [t.id, file, effective, traceOf(routing, t.id)]);
  }
  // Money that came for an account that we could not use goes back.
  const back = await many<{ file: number; n: number; trace: string; code: number; account: string; name: string; amount: Cents; result: string }>(c.q, "update ach_item set result = result || ' sent' where result ~ '^R[0-9][0-9]$' returning file, n, trace, code, account, name, amount, left(result, 3) result");
  if (back.length) await writeFile(c, "returns", effective, back.map((b, i) => ({ code: b.code - 1, routing: b.trace.slice(0, 8) + check(b.trace.slice(0, 8)), account: b.account, amount: b.amount, id: `F${b.file}-${b.n}`, name: b.name, trace: traceOf(routing, 5_000_000 + b.file * 1000 + i), returns: { reason: b.result, trace: b.trace } })));
  return out.length;
}
const check = (eight: string): string => String((10 - (add([...eight].map((d, i) => Number(d) * [3, 7, 1][i % 3]!)) % 10)) % 10);
/** Our cash goes down on the day that the other bank gets the money. */
async function settleTransfers(c: Ctx): Promise<void> {
  const rows = await many<{ amount: Cents }>(c.q, "update transfer set status = 'settled' where status = 'sent' and effective <= $1 returning amount", [c.day]), total = add(rows.map((r) => r.amount));
  if (total > 0) await post(c, { kind: "transfer-settle", memo: `${rows.length} transfers reached other banks` }, [[GL.transfersOut, total], [GL.fed, -total]]);
}

/** Checks that every account and loan agrees with the books. An empty list means that all is well. `deep` also adds up every line again. */
export async function proof(q: Q, deep = false): Promise<string[]> {
  const bad: string[] = [], t = await trial(q), at = (code: string): Cents => t.get(code) ?? 0;
  const same = (what: string, books: Cents, detail: Cents): void => { if (books !== detail) bad.push(`${what}: the books say ${books}, but the accounts say ${detail}.`); };
  same("All accounts together", add([...t.values()]), 0);
  const other = await one<{ n: number }>(q, "select count(*) n from acct where id <> gl and gl not in (select code from gl where detail)");
  same("Accounts with their own number", other!.n, 0);
  const loans = await many<LoanRow & { booked: Cents }>(q, "select l.id, l.status, l.weights, l.state - 'day' state, a.balance booked from loan l join acct a on a.id = l.id where l.state is not null");
  let interest = 0, fees = 0, sold = 0, toPartners = 0, partnerInterest = 0;
  const paidOver = new Map((await many<{ loan: string; n: number; paid_over: Cents }>(q, "select loan, n, paid_over from loan_part")).map((p) => [`${p.loan}/${p.n}`, p.paid_over]));
  for (const l of loans) {
    const s = l.state!;
    if (l.booked !== s.principal) bad.push(`Loan ${l.id}: the books say ${l.booked}, but the loan says ${s.principal}.`);
    fees += s.fees; if (!s.stopped && s.status === "active") interest += interestDue(s);
    if (l.weights.length > 1) parts(s, l.weights).forEach((p, i) => { if (i > 0) { sold += p.principal; toPartners += p.collected - paidOver.get(`${l.id}/${i}`)!; partnerInterest += p.income - p.interestPaid; } });
  }
  const b = (await one<{ principal: Cents; interest: Cents; due: Cents }>(q, "select coalesce(sum((part->>'principal')::bigint), 0)::bigint principal, coalesce(sum((part->>'income')::bigint - (part->>'interestPaid')::bigint), 0)::bigint interest, coalesce(sum((part->>'collected')::bigint - paid_over), 0)::bigint due from bought where part is not null"))!;
  const lineFees = (await one<{ n: Cents }>(q, "select coalesce(sum((state->>'fees')::bigint), 0)::bigint n from credit_line where state is not null"))!.n;
  same("Loan interest", at(GL.loanInterest), interest + b.interest); same("Late fees", at(GL.loanFees), fees + lineFees);
  same("Parts that partners own", at(GL.partsSold), -sold); same("Collected for partners", at(GL.toPartners), -toPartners); same("Partners' interest", at(GL.partnerInterest), -partnerInterest);
  same("Our parts of partners' loans", at(GL.partsBought), b.principal); same("Owed by partners", at(GL.fromPartners), b.due);
  const d = await many<{ accrued: string }>(q, "select accrued from deposit where accrued <> 0");
  same("Deposit interest", at(GL.depositInterest), -add(d.map((x) => toCents(dec(x.accrued)))));
  const bonds = await many<{ gl: string; amount: Cents; accrued: string }>(q, "select gl, amount, accrued from bond");
  for (const gl of [GL.safeBonds, GL.localBonds]) same("Bonds", at(gl), add(bonds.filter((x) => x.gl === gl).map((x) => x.amount)));
  same("Bond interest", at(GL.bondInterest), add(bonds.map((x) => toCents(dec(x.accrued)))));
  same("Transfers on the way", at(GL.transfersOut), -(await one<{ n: Cents }>(q, "select coalesce(sum(amount), 0)::bigint n from transfer where status in ('waiting','sent')"))!.n);
  for (const a of AREAS) bad.push(...((await a.proof?.(q)) ?? []));
  if (deep) {
    for (const r of await many<{ id: string }>(q, "select a.id from acct a left join line l on l.acct = a.id group by a.id having a.balance <> coalesce(sum(l.amount), 0)")) bad.push(`Account ${r.id} does not agree with its lines.`);
    for (const r of await many<{ entry: number }>(q, "select entry from line group by entry having sum(amount) <> 0")) bad.push(`Entry ${r.entry} does not add up to zero.`);
  }
  return bad;
}
export { RuleError, sign };
