// Moves a loan in the database: the engine works out the new state, and the ledger gets the difference.
import { add, addDays, addMonths, advance, checkLoan, daysLate, loanPosting, parts, partPosting, replay, RuleError, split, GL } from "@cb/engine";
import type { Cents, Day, Finding, LoanEvent, LoanState, LoanTerms, Part } from "@cb/engine";
import { balance, cashOf, getDeposit, post, totals, trial } from "./ledger.ts";
import type { Ctx } from "./ledger.ts";
import { loadRules, many, one } from "./db.ts";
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
export function firstDueFor(start: Day, dueDay: number): Day {
  let d = addMonths(start, 0, dueDay);
  while (d < addDays(start, 20)) d = addMonths(d, 1, dueDay);
  return d;
}

/** What this borrower, and anyone linked to them, owes us now. Loans that are approved but not paid out count too. */
export async function owes(c: Ctx, customer: string, notLoan = ""): Promise<Cents> {
  const r = await one<{ total: Cents }>(c.q, `with root as (select coalesce(linked_to, id) id, name from customer where id = $1), grp as (select x.id, x.name from customer x, root where x.id = root.id or x.linked_to = root.id)
    select (coalesce((select sum(case when l.status = 'approved' then l.own_part else round((l.state->>'principal')::numeric * (l.weights->>0)::numeric / (select sum(w::numeric) from jsonb_array_elements_text(l.weights) w)) end)
      from loan l join grp on grp.id = l.customer where l.status in ('approved','active') and l.id <> $2), 0)
    + coalesce((select sum(case when b.status = 'active' then (b.part->>'principal')::bigint else b.amount end) from bought b join grp on lower(grp.name) = lower(b.borrower) where b.status in ('accepted','active')), 0))::bigint total`, [customer, notLoan]);
  return r?.total ?? 0;
}
/** Two people must not say yes to the same borrower at one moment, each without seeing the other loan. */
const oneAtATime = (c: Ctx): Promise<unknown> => c.q.query("select pg_advisory_xact_lock(1)");
export async function testLoan(c: Ctx, l: { customer: string; ownPart: Cents; rate: string; id?: string; count?: number }): Promise<Finding[]> {
  await oneAtATime(c);
  const who = await one<{ is_owner: boolean }>(c.q, "select c.is_owner or coalesce(r.is_owner, false) is_owner from customer c left join customer r on r.id = c.linked_to where c.id = $1", [l.customer]);
  if (!who) throw new RuleError(`There is no customer ${l.customer}.`);
  const t = totals(await trial(c.q));
  const more = await Promise.all(AREAS.map((a) => a.loanChecks?.(c, l) ?? []));
  return checkLoan(await loadRules(c.q, c.bank.cfg.kind), c.bank.cfg.kind, c.day, t.ownersMoney, { ownPart: l.ownPart, rate: l.rate, owesNow: await owes(c, l.customer, l.id), isShared: false, toOwner: who.is_owner }).concat(more.flat());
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
  const { owed, ...rest } = next, same = l.state !== null && JSON.stringify(l.state.owed) === JSON.stringify(owed);
  await c.q.query("update loan set state = $2, status = $3, owed = coalesce($4, owed) where id = $1", [l.id, rest, next.status, same ? null : JSON.stringify(owed)]);
  l.state = next;
  if (l.weights.length > 1) await tellPartners(c, l, next);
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
  return entry;
}
export const advanceLoan = (l: LoanRow, to: Day): LoanState => advance(l.terms, l.state!, to);

// ---- Partner lenders. Each lender has its own database. They talk only with notices, as two real lenders do.
export interface StateNotice { type: "state"; loan: string; part: Part; paidOver: Cents; status: string; daysLate: number; seqOf: number }
export type Notice =
  | { type: "offer"; loan: string; borrower: string; purpose: string; rate: string; matures: Day; whole: Cents; amount: Cents }
  | { type: "answer"; loan: string; yes: boolean }
  | { type: "cancel"; loan: string }
  | StateNotice;

export async function send(c: Ctx, partner: string, body: Notice): Promise<void> {
  if (!c.bank.cfg.partners.some((p) => p.id === partner)) throw new RuleError(`${partner} is not a partner lender.`);
  await c.q.query("insert into notice_out (partner, body) values ($1, $2)", [partner, body]);
}
async function tellPartners(c: Ctx, l: LoanRow, s: LoanState): Promise<void> {
  const all = parts(s, l.weights);
  for (const p of await many<{ n: number; lender: string; paid_over: Cents }>(c.q, "select n, lender, paid_over from loan_part where loan = $1 order by n", [l.id])) {
    await send(c, p.lender, { type: "state", loan: l.id, part: all[p.n]!, paidOver: p.paid_over, status: s.status, daysLate: daysLate(s), seqOf: 0 });
  }
}
/** Pays each partner what we collected for it. Runs at the end of a month. */
export async function payPartners(c: Ctx): Promise<Cents> {
  const rows = await many<LoanRow>(c.q, `${LOAN} where jsonb_array_length(l.weights) > 1 and l.state is not null order by l.id for update of l`);
  let total = 0;
  for (const l of rows) {
    const all = parts(l.state!, l.weights);
    for (const p of await many<{ n: number; paid_over: Cents }>(c.q, "select n, paid_over from loan_part where loan = $1", [l.id])) {
      const due = all[p.n]!.collected - p.paid_over;
      if (due === 0) continue;
      total += due;
      await c.q.query("update loan_part set paid_over = paid_over + $3 where loan = $1 and n = $2", [l.id, p.n, due]);
    }
    await tellPartners(c, l, l.state!);
  }
  if (total !== 0) await post(c, { kind: "partners", memo: "Loan money paid to partner lenders" }, [[GL.toPartners, total], [GL.fed, -total]]);
  return total;
}

export interface BoughtRow { id: string; lender: string; loan: string; borrower: string; purpose: string; rate: string; matures: Day; whole: Cents; amount: Cents; status: string; part: Part | null; seq: number; paid_over: Cents; days_late: number; checks: Finding[] | null }
/** Works on one notice from a partner. Notices carry totals, not changes. So a lost or late notice does no harm. */
export async function receive(c: Ctx, partner: string, seq: number, n: Notice): Promise<void> {
  if (n.type === "answer") {
    const l = await getLoan(c, n.loan);
    if (l.status !== "approved") return;
    await c.q.query("update loan_part set status = $3 where loan = $1 and lender = $2", [n.loan, partner, n.yes ? "accepted" : "declined"]);
    return;
  }
  if (n.type === "offer") {
    const checks = await testPart(c, { borrower: n.borrower, amount: n.amount, rate: n.rate });
    const { rows } = await c.q.query<{ no: number }>("select nextval('bought_no') no");
    await c.q.query("insert into bought (id, lender, loan, borrower, purpose, rate, matures, whole, amount, status, checks) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'offered',$10) on conflict (lender, loan) do nothing",
      [`P-${String(rows[0]!.no).padStart(4, "0")}`, partner, n.loan, n.borrower, n.purpose, n.rate, n.matures, n.whole, n.amount, JSON.stringify(checks)]);
    return;
  }
  const b = await one<BoughtRow>(c.q, "select * from bought where lender = $1 and loan = $2 for update", [partner, n.loan]);
  if (n.type === "cancel") { if (b && ["offered", "accepted"].includes(b.status)) await c.q.query("update bought set status = 'declined' where id = $1", [b.id]); return; }
  if (!b || !["accepted", "active", "paid", "lost"].includes(b.status) || seq <= b.seq) return;
  const p = partPosting(b.part, n.part, b.amount), over = n.paidOver - b.paid_over;
  if (over !== 0) for (const [a, v] of [[GL.fed, over], [GL.fromPartners, -over]] as const) { const x = (p.get(a) ?? 0) + v; if (x === 0) p.delete(a); else p.set(a, x); }
  if (p.size) await post(c, { kind: "part", memo: `${b.part ? "News" : "We paid for our part"} from ${c.bank.cfg.partners.find((x) => x.id === partner)?.name ?? partner}: ${b.borrower}` }, p);
  await c.q.query("update bought set part = $2, seq = $3, paid_over = $4, status = $5, days_late = $6 where id = $1", [b.id, n.part, seq, n.paidOver, n.status, n.daysLate]);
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
