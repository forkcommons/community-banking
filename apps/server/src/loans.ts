// Moves a loan in the database: the engine works out the new state, and the ledger gets the difference.
import { keepCapAfterUndo } from "./areas/origination/core.ts";
import { add, addDays, addMonths, advance, apply, checkLoan, daysLate, loanPosting, parts, partPosting, replay, RuleError, split, GL } from "@cb/engine";
import type { Cents, Day, Finding, LoanEvent, LoanState, LoanTerms, Part, Plan } from "@cb/engine";
import { balance, cashOf, getDeposit, post, totals, trial } from "./ledger.ts";
import type { Ctx } from "./ledger.ts";
import { loadRules, many, one } from "./db.ts";
import type { Q } from "./db.ts";
import { addLetter } from "./shared.ts";
import { AREAS } from "./registry.ts";

export interface LoanRow { id: string; customer: string; purpose: string; status: string; terms: LoanTerms; state: LoanState | null; apr: string; fee: Cents; autopay: string | null; asked_by: string | null; asked: Day; own_part: Cents; weights: number[]; checks: Finding[]; borrower: string }
// The bills are a separate column, because they are long and seldom change.
export const LOAN = "select l.*, l.state || jsonb_build_object('owed', l.owed) state, c.name borrower from loan l join customer c on c.id = l.customer";
export async function getLoan(c: Ctx, id: string): Promise<LoanRow> {
  const l = await one<LoanRow>(c.q, `${LOAN} where l.id = $1 for update of l`, [id]);
  if (!l) throw new RuleError(`There is no loan ${id}.`);
  return l;
}
export async function activeLoan(c: Ctx, id: string): Promise<LoanRow & { state: LoanState }> {
  const l = await getLoan(c, id);
  if (!l.state || !["active", "lost"].includes(l.status)) throw new RuleError(`Loan ${id} is not active.`);
  return l as LoanRow & { state: LoanState };
}
/** The first due date: the wanted day of a month, at least 20 days after the money goes out. */
export function firstDueFor(start: Day, dueDay: number, plan?: Plan): Day {
  let d = addMonths(start, plan?.kind === "every" ? plan.months : 0, dueDay);
  while (d < addDays(start, 20) || (plan?.kind === "seasons" && !plan.months.includes(Number(d.slice(5, 7))))) d = addMonths(d, 1, dueDay);
  return d;
}

/** What this borrower, and anyone linked to them, owes us now. Loans that are approved but not paid out count too. */
export async function owes(c: Ctx, customer: string, notLoan = ""): Promise<Cents> {
  const r = await one<{ total: Cents }>(c.q, `with root as (select coalesce(linked_to, id) id, name from customer where id = $1), grp as (select x.id, x.name from customer x, root where x.id = root.id or x.linked_to = root.id)
    select (coalesce((select sum(case when l.status = 'approved' then l.own_part else round((l.state->>'principal')::numeric * (l.weights->>0)::numeric / (select sum(w::numeric) from jsonb_array_elements_text(l.weights) w)) end)
      from loan l join grp on grp.id = l.customer where l.status in ('approved','active') and l.id <> $2), 0)
    + coalesce((select sum(case when b.status = 'active' then (b.part->>'principal')::bigint else b.amount end) from bought b join grp on lower(grp.name) = lower(b.borrower) where b.status in ('accepted','active')), 0))::bigint total`, [customer, notLoan]);
  // A government guarantee covers a part of the loan. That part does not count toward the limit.
  // A credit union's limit for one member has no such rule for all loans, so there it counts in full.
  return (r?.total ?? 0) + (await borrowerOther(c, customer, notLoan)) - (c.bank.cfg.kind === "cu" ? 0 : await guaranteed(c.q, customer, notLoan));
}
const GROUP = "with root as (select coalesce(linked_to, id) id from customer where id = $1), grp as (select x.id from customer x, root where x.id = root.id or x.linked_to = root.id)";
/** What the borrower can still take from us without a new yes: unused credit lines and building loans. A line counts with its whole limit. */
export async function borrowerOther(c: Ctx, customer: string, notId = ""): Promise<Cents> {
  return (await one<{ total: Cents }>(c.q, `${GROUP} select (
      coalesce((select sum(greatest((l.state->>'limit')::bigint, (l.state->>'principal')::bigint)) from credit_line l join grp on grp.id = l.customer where l.status = 'open' and l.id <> $2), 0)
    + coalesce((select sum((l.terms->>'principal')::bigint - (l.state->>'lent')::bigint) from loan l join grp on grp.id = l.customer
        where l.status = 'active' and l.terms->'plan'->>'kind' = 'build' and l.id <> $2
          and (l.state->>'day')::date < (select max((o->>'due')::date) from jsonb_array_elements(coalesce(l.owed, '[]'::jsonb)) o where o ? 'io')), 0))::bigint total`, [customer, notId]))!.total;
}
/** The part of our own loans that a government promises to pay. For one borrower's group, or for all loans. */
export async function guaranteed(q: Q, customer: string | null = null, notLoan = ""): Promise<Cents> {
  // Our part of a shared loan is the first weight. The partners' parts are not on our books.
  const sum = "coalesce(sum(round((case when l.status = 'approved' then l.own_part else (l.state->>'principal')::numeric * (l.weights->>0)::numeric / (select sum(w::numeric) from jsonb_array_elements_text(l.weights) w) end) * g.percent / 100)), 0)::bigint total from gov_loan g join loan l on l.id = g.loan";
  if (customer === null) return (await one<{ total: Cents }>(q, `select ${sum} where l.status = 'active'`))!.total;
  return (await one<{ total: Cents }>(q, `${GROUP} select ${sum} join grp on grp.id = l.customer where l.status in ('approved','active') and l.id <> $2`, [customer, notLoan]))!.total;
}
/** Two people must not say yes to the same borrower at one moment, each without seeing the other loan. */
const oneAtATime = (c: Ctx): Promise<unknown> => c.q.query("select pg_advisory_xact_lock(1)");
/** The part of one asked loan that a government promises to pay. A credit union counts the whole loan. */
export async function promisedPart(c: Ctx, l: { ownPart: Cents; id?: string }): Promise<Cents> {
  if (c.bank.cfg.kind === "cu" || !l.id) return 0;
  const g = await one<{ percent: string }>(c.q, "select percent from gov_loan where loan = $1", [l.id]);
  return Math.round((l.ownPart * Number(g?.percent ?? 0)) / 100);
}
export async function testLoan(c: Ctx, l: { customer: string; ownPart: Cents; rate: string; id?: string; count?: number }): Promise<Finding[]> {
  await oneAtATime(c);
  const who = await one<{ is_owner: boolean }>(c.q, "select c.is_owner or coalesce(r.is_owner, false) is_owner from customer c left join customer r on r.id = c.linked_to where c.id = $1", [l.customer]);
  if (!who) throw new RuleError(`There is no customer ${l.customer}.`);
  const t = totals(await trial(c.q));
  const more = await Promise.all(AREAS.map((a) => a.loanChecks?.(c, l) ?? []));
  const counted = l.ownPart - (await promisedPart(c, l));
  return checkLoan(await loadRules(c.q, c.bank.cfg.kind), c.bank.cfg.kind, c.day, t.ownersMoney, { ownPart: counted, rate: l.rate, owesNow: await owes(c, l.customer, l.id), isShared: false, toOwner: who.is_owner }).concat(more.flat());
}
export function mustPass(checks: Finding[]): void {
  const bad = checks.filter((f) => f.status === "fail");
  if (bad.length) throw new RuleError(`The law does not allow this. ${bad.map((f) => `${f.name}: ${f.now}. The limit is ${f.limit}.`).join(" ")}`);
}

/** Saves a new loan state, posts the difference, and tells the partner lenders. `cash` is the account that pays or gets the money. */
export async function moveLoan(c: Ctx, l: LoanRow, next: LoanState, cash: string, note: { kind: string; memo: string }): Promise<number | null> {
  const p = loanPosting(l.state, next, l.weights, cash), own = p.get("loan");
  if (own !== undefined) { p.delete("loan"); p.set(l.id, own); }
  const entry = p.size ? await post(c, { ...note, customer: l.customer }, p) : null;
  await saveLoan(c, l, next);
  return entry;
}
export async function saveLoan(c: Ctx, l: LoanRow, next: LoanState): Promise<void> {
  const { owed, ...rest } = next, same = l.state !== null && JSON.stringify(l.state.owed) === JSON.stringify(owed), before = l.state;
  await c.q.query("update loan set state = $2, status = $3, owed = coalesce($4, owed) where id = $1", [l.id, rest, next.status, same ? null : JSON.stringify(owed)]);
  l.state = next;
  if (l.weights.length > 1) await tellPartners(c, l, next, before ?? undefined);
}
export async function addEvent(c: Ctx, loan: string, e: LoanEvent | { type: "undo"; day: Day }, cash: string | null, entry: number | null, undoes: number | null = null): Promise<void> {
  const { type, day, ...data } = e;
  await c.q.query("insert into loan_event (loan, n, day, type, data, undoes, cash, entry) select $1, coalesce(max(n), 0) + 1, $2, $3, $4, $5, $6, $7 from loan_event where loan = $1", [loan, day, type, data, undoes, cash, entry]);
}
export async function events(c: Ctx, loan: string, without = 0): Promise<LoanEvent[]> {
  const rows = await many<{ n: number; day: Day; type: string; data: object }>(c.q, "select n, day, type, data from loan_event e where loan = $1 and type <> 'undo' and n <> $2 and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n) order by n", [loan, without]);
  return rows.map((r) => ({ type: r.type, day: r.day, ...r.data }) as LoanEvent);
}
/** Plays the loan again without one event. */
export async function undoEvent(c: Ctx, loan: string, n: number): Promise<number | null> {
  if (await one(c.q, "select 1 from loan_event e where e.loan = $1 and e.type = 'new-terms' and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n)", [loan]))
    throw new RuleError("New terms cannot be undone by half. The new loan pays off this one; make a new change on the new loan instead.");
  const l = await getLoan(c, loan), e = await one<{ type: string; cash: string | null; day: Day }>(c.q, "select type, cash, day from loan_event e where loan = $1 and n = $2 and type <> 'undo' and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n)", [loan, n]);
  if (!e || !l.state) throw new RuleError("There is nothing to undo there, or it was undone before.");
  if (e.type === "new-terms") throw new RuleError("New terms cannot be undone by half. The new loan pays off this one; make a new change on the new loan instead.");
  if (e.type === "draw" || e.type === "sell") throw new RuleError("A step that was paid out, or a part that was sold, cannot be undone here.");
  if (await one(c.q, "select 1 from loan_event where loan = $1 and type = 'sell' and n > $2", [loan, n])) throw new RuleError("A part of this loan was sold after this. Events before a sale cannot be undone.");
  if (e.cash?.startsWith("A-")) await getDeposit(c, e.cash); // it must still be open
  let next: LoanState;
  try { next = replay(l.terms, await events(c, loan, n), c.day); } catch (x) {
    if (x instanceof RuleError) throw new RuleError(`Undo the later payments first. Without this one, a later one does not fit. ${x.message}`);
    throw x;
  }
  const openDrawer = e.cash && /^T-/.test(e.cash) && await one(c.q, "select 1 from drawer_session where drawer = $1 and status = 'open'", [e.cash]);
  const acct = e.cash === null ? GL.cash : e.cash.startsWith("A-") ? e.cash : openDrawer ? e.cash : e.cash === "cash" || /^(1000|[TM]-)/.test(e.cash) ? await cashOf(c) : e.cash;
  const entry = await moveLoan(c, l, next, acct, { kind: "loan-undo", memo: `Undo of ${e.type === "pay" ? "the payment" : "the change"} on ${e.day}, loan ${loan}` });
  await addEvent(c, loan, { type: "undo", day: c.day }, e.cash, entry, n);
  await keepCapAfterUndo(c, loan);
  return entry;
}
export const advanceLoan = (l: LoanRow, to: Day): LoanState => advance(l.terms, l.state!, to);

// ---- Partner lenders. Each lender has its own database. They talk only with notices, as two real lenders do.
export interface StateNotice { type: "state"; loan: string; part: Part; paidOver: Cents; status: string; daysLate: number; seqOf: number; rate?: string; wroteOff?: boolean; rateChanged?: boolean }
export type Notice =
  | { type: "offer"; loan: string; borrower: string; purpose: string; rate: string; matures: Day; whole: Cents; amount: Cents }
  | { type: "answer"; loan: string; yes: boolean }
  | { type: "cancel"; loan: string }
  | { type: "rate-ask"; loan: string; rate: string }
  | { type: "rate-answer"; loan: string; rate: string; yes: boolean }
  | StateNotice;

export const isOutside = async (c: Ctx, lender: string): Promise<boolean> => !!(await one(c.q, "select 1 from outside_lender where name = $1", [lender]));
/** A lender outside our system has no computer link to us. It gets letters, and a person writes down its answers. */
async function tellOutside(c: Ctx, lender: string, n: Notice): Promise<void> {
  const say = n.type === "offer" ? ["We offer you a part of a loan.", `Loan ${n.loan}, ${n.borrower}: ${n.purpose}. Your part is ${(n.amount / 100).toFixed(2)} at ${n.rate}% a year. The loan ends on ${n.matures}.`, "Please answer yes or no in writing. If you say yes, you also pay your part of the interest that is waiting on the day of the sale."]
    : n.type === "rate-ask" ? ["May we change the rate?", `Loan ${n.loan}: we ask to change the rate to ${n.rate}% a year. Please answer yes or no in writing. The rate stays as it is until every owner says yes.`]
    : n.type === "cancel" ? ["The offer is taken back.", `Loan ${n.loan} will not be made. You owe nothing.`]
    : n.type === "state" && n.wroteOff ? ["Loan written off", `Loan ${n.loan} was written off on ${c.day}. Your part of the loss is ${(n.part.lost / 100).toFixed(2)} dollars.`]
    : n.type === "state" && n.rateChanged ? ["New rate", `The rate on loan ${n.loan} is now ${n.rate}% a year, from ${c.day}. Your part of the loan follows the new rate.`] : null;
  if (say) await addLetter(c, { customer: null, kind: "lender", about: n.loan, title: `To ${lender}: ${say[0]}`, body: say.slice(1) });
}
export async function send(c: Ctx, partner: string, body: Notice): Promise<void> {
  if (await isOutside(c, partner)) return tellOutside(c, partner, body);
  if (!c.bank.cfg.partners.some((p) => p.id === partner)) throw new RuleError(`${partner} is not a partner lender.`);
  await c.q.query("insert into notice_out (partner, body) values ($1, $2)", [partner, body]);
}
async function tellPartners(c: Ctx, l: LoanRow, s: LoanState, before?: LoanState): Promise<void> {
  const all = parts(s, l.weights), wroteOff = !!before && before.status !== "lost" && s.status === "lost", rateChanged = !!before && before.status === "active" && s.status === "active" && before.rate !== s.rate;
  for (const p of await many<{ n: number; lender: string; paid_over: Cents }>(c.q, "select n, lender, paid_over from loan_part where loan = $1 order by n", [l.id])) {
    await send(c, p.lender, { type: "state", loan: l.id, part: all[p.n]!, paidOver: p.paid_over, status: s.status, daysLate: daysLate(s), seqOf: 0, rate: s.rate, ...(wroteOff ? { wroteOff } : {}), ...(rateChanged ? { rateChanged } : {}) });
  }
}
/** Pays each partner what we collected for it. Runs at the end of a month. */
export async function payPartners(c: Ctx): Promise<Cents> {
  const rows = await many<LoanRow>(c.q, `${LOAN} where jsonb_array_length(l.weights) > 1 and l.state is not null order by l.id for update of l`);
  let total = 0;
  for (const l of rows) {
    const all = parts(l.state!, l.weights);
    for (const p of await many<{ n: number; lender: string; paid_over: Cents }>(c.q, "select n, lender, paid_over from loan_part where loan = $1", [l.id])) {
      if (!all[p.n]) continue;
      const due = all[p.n]!.collected - p.paid_over;
      if (due === 0) continue;
      total += due;
      await c.q.query("update loan_part set paid_over = paid_over + $3 where loan = $1 and n = $2", [l.id, p.n, due]);
      if (await isOutside(c, p.lender)) await wire(c, l.id, p.lender, due, all[p.n]!);
    }
    await tellPartners(c, l, l.state!);
  }
  if (total !== 0) await post(c, { kind: "partners", memo: "Loan money paid to partner lenders" }, [[GL.toPartners, total], [GL.fed, -total]]);
  return total;
}

/** Pretend: no bank wire is sent. We keep the record of it and write the lender a letter. */
async function wire(c: Ctx, loan: string, lender: string, amount: Cents, part: Part): Promise<void> {
  await c.q.query("insert into outside_payment (loan, lender, day, amount) values ($1,$2,$3,$4)", [loan, lender, c.day, amount]);
  const to = (await one<{ routing: string; account_last4: string }>(c.q, "select routing, account_last4 from outside_lender where name = $1", [lender]))!;
  await addLetter(c, { customer: null, kind: "lender", about: loan, title: `To ${lender}: your money for loan ${loan}`, body: [`${amount < 0 ? "We take back" : "We send you"} ${(Math.abs(amount) / 100).toFixed(2)} by bank transfer to routing number ${to.routing}, account ending in ${to.account_last4}. (Pretend transfer.)`, `Your part of what is still owed on the loan is ${(part.principal / 100).toFixed(2)}.`] });
}

export interface BoughtRow { id: string; lender: string; loan: string; borrower: string; purpose: string; rate: string; matures: Day; whole: Cents; amount: Cents; status: string; part: Part | null; seq: number; paid_over: Cents; days_late: number; checks: Finding[] | null }
/** Works on one notice from a partner. Notices carry totals, not changes. So a lost or late notice does no harm. */
export async function receive(c: Ctx, partner: string, seq: number, n: Notice): Promise<void> {
  if (n.type === "answer") {
    const l = await getLoan(c, n.loan);
    if (!["approved", "active"].includes(l.status)) return;
    await c.q.query("update loan_part set status = $3 where loan = $1 and lender = $2 and status = 'asked'", [n.loan, partner, n.yes ? "accepted" : "declined"]);
    return;
  }
  if (n.type === "rate-ask") {
    const { no } = (await one<{ no: number }>(c.q, "select nextval('rate_offer_no') no"))!;
    await c.q.query("insert into rate_offer (id, lender, loan, rate, day) values ($1,$2,$3,$4,$5)", [`Q-${String(no).padStart(4, "0")}`, partner, n.loan, n.rate, c.day]);
    return;
  }
  if (n.type === "rate-answer") return rateAnswer(c, n.loan, partner, n.rate, n.yes);
  if (n.type === "offer") {
    const checks = await testPart(c, { borrower: n.borrower, amount: n.amount, rate: n.rate });
    const { rows } = await c.q.query<{ no: number }>("select nextval('bought_no') no");
    await c.q.query(`insert into bought (id, lender, loan, borrower, purpose, rate, matures, whole, amount, status, checks) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'offered',$10)
      on conflict (lender, loan) do update set borrower = excluded.borrower, purpose = excluded.purpose, rate = excluded.rate, matures = excluded.matures, whole = excluded.whole,
        amount = excluded.amount, status = 'offered', part = null, seq = 0, paid_over = 0, days_late = 0, checks = excluded.checks where bought.status = 'declined'`,
      [`P-${String(rows[0]!.no).padStart(4, "0")}`, partner, n.loan, n.borrower, n.purpose, n.rate, n.matures, n.whole, n.amount, JSON.stringify(checks)]);
    return;
  }
  const b = await one<BoughtRow>(c.q, "select * from bought where lender = $1 and loan = $2 for update", [partner, n.loan]);
  if (n.type === "cancel") { if (b && ["offered", "accepted"].includes(b.status)) await c.q.query("update bought set status = 'declined' where id = $1", [b.id]); return; }
  if (!b || !["accepted", "active", "paid", "lost"].includes(b.status) || seq <= b.seq) return;
  if (n.rate !== undefined) await c.q.query("update bought set rate = $2 where id = $1", [b.id, n.rate]);
  const bought = b.part ? b.amount : n.part.principal, p = partPosting(b.part, n.part, bought), over = n.paidOver - b.paid_over;
  if (over !== 0) for (const [a, v] of [[GL.fed, over], [GL.fromPartners, -over]] as const) { const x = (p.get(a) ?? 0) + v; if (x === 0) p.delete(a); else p.set(a, x); }
  if (p.size) await post(c, { kind: "part", memo: `${b.part ? "News" : "We paid for our part"} from ${c.bank.cfg.partners.find((x) => x.id === partner)?.name ?? partner}: ${b.borrower}` }, p);
  await c.q.query("update bought set part = $2, seq = $3, paid_over = $4, status = $5, days_late = $6, amount = $7 where id = $1", [b.id, n.part, seq, n.paidOver, n.status, n.daysLate, bought]);
  await c.q.query("insert into bought_history (bought, day, part, status, days_late) values ($1,$2,$3,$4,$5)", [b.id, c.day, n.part, n.status, n.daysLate]);
}
/** One owner answers our wish for a new rate. When every owner said yes, the rate changes. One no ends it. */
export async function rateAnswer(c: Ctx, loan: string, lender: string, rate: string, yes: boolean): Promise<void> {
  const l = await getLoan(c, loan);
  const { rowCount } = await c.q.query("update rate_ask set answer = $4 where loan = $1 and lender = $2 and rate = $3 and answer is null and closed is null", [loan, lender, rate, yes]);
  if (!rowCount) return;
  const open = await many<{ answer: boolean | null }>(c.q, "select answer from rate_ask where loan = $1 and closed is null", [loan]);
  if (yes && open.some((a) => a.answer !== true)) return;
  await c.q.query("update rate_ask set closed = $2 where loan = $1 and closed is null", [loan, c.day]);
  if (!yes || l.status !== "active") return;
  const e: LoanEvent = { type: "rate", day: l.state!.day, rate };
  await saveLoan(c, l, apply(l.state!, l.terms, e));
  await addEvent(c, loan, e, null, null);
}
/** Our own limits, tested before we say yes to a part of a partner's loan. */
export async function testPart(c: Ctx, x: { borrower: string; amount: Cents; rate: string }, notPart = ""): Promise<Finding[]> {
  await oneAtATime(c);
  const known = await one<{ id: string; is_owner: boolean }>(c.q, "select c.id, c.is_owner or coalesce(r.is_owner, false) is_owner from customer c left join customer r on r.id = c.linked_to where lower(c.name) = lower($1) order by 2 desc, 1 limit 1", [x.borrower]);
  const other = await one<{ total: Cents }>(c.q, "select coalesce(sum(case when status = 'active' then (part->>'principal')::bigint else amount end), 0)::bigint total from bought where lower(borrower) = lower($1) and status in ('accepted','active') and id <> $2", [x.borrower, notPart]);
  const t = totals(await trial(c.q));
  return checkLoan(await loadRules(c.q, c.bank.cfg.kind), c.bank.cfg.kind, c.day, t.ownersMoney, { ownPart: x.amount, rate: x.rate, owesNow: known ? await owes(c, known.id) : other!.total, isShared: true, toOwner: known?.is_owner ?? false });
}
export const wholeOf = (weights: readonly number[]): number => add(weights);
export const ownPart = (whole: Cents, weights: readonly number[]): Cents => split(whole, weights)[0]!;
export { balance };
