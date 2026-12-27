// Screens for loan plans, rates that move, credit lines, shared loan changes, building and government loans.
import { useReasoned } from "../pages.tsx";
import { useState } from "react";
import type { ReactNode } from "react";
import { date, full } from "../api.ts";
import { Act, Find, Link, Load, Table, Tile, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";
import { LineCare } from "./loancare.tsx";
import { Papers, reasonFields, reasonsOf, Things } from "./origination.tsx";
import type { Letter, Thing } from "./origination.tsx";

/** The extra questions of a loan application. */
export const planFields: Field[] = [
  { name: "plan", label: "How is it paid back?", kind: "choice", options: [["equal", "The same payment each month"], ["interest-only", "Interest only first, then equal payments"], ["balloon", "Smaller payments, one big last payment"], ["seasons", "Only in chosen months (farm seasons)"], ["every-3", "Every three months"], ["every-12", "Once a year"], ["build", "Building loan, paid out in steps"]] },
  { name: "planMonths", label: "Interest only or building: how many first payments are interest only", kind: "number", optional: true },
  { name: "over", label: "Big last payment: size the payments as if the loan lasted this many months", kind: "number", optional: true },
  { name: "seasonMonths", label: "Chosen months, as numbers, like 10, 11", optional: true },
];
/** Turns the answers into what the server reads. */
export function planShape(input: Record<string, unknown>): Record<string, unknown> {
  const { plan, planMonths, over, seasonMonths, ...x } = input;
  const p = plan === "interest-only" || plan === "build" ? { kind: plan, months: planMonths ?? 12 }
    : plan === "balloon" ? { kind: plan, over: over ?? 240 }
    : plan === "seasons" ? { kind: plan, months: String(seasonMonths ?? "").split(/[,\s]+/).filter(Boolean).map(Number) }
    : plan === "every-3" || plan === "every-12" ? { kind: "every", months: Number(plan.slice(6)) } : null;
  return p ? { ...x, plan: p } : x;
}
const PLAN_NAME: Record<string, string> = { "interest-only": "Interest only first", balloon: "One big last payment", seasons: "Chosen months only", every: "Every few months", build: "Building loan" };
const STATUS: Record<string, string> = { asked: "Waits for a yes", declined: "Not made", open: "Open", closed: "Closed", lost: "Written off" };

interface LineRow { id: string; customer: string; borrower: string; kind: string; purpose: string; status: string; limit: number; used: number; rate: string; daysLate: number; frozen: boolean; stopped: boolean }
const lineState = (l: LineRow): ReactNode => (l.daysLate > 0 ? <span className="tag watch">{l.daysLate} days late</span> : l.stopped ? "Stopped" : l.frozen ? "Frozen" : STATUS[l.status]);

function Lines({ id }: { id: string }): ReactNode { return id.startsWith("R-") ? <OneLine id={id} /> : <LineList />; }
function LineList(): ReactNode {
  const [find, setFind] = useState(""), { data: d, error } = useBank<{ rows: LineRow[]; indexes: { id: string; name: string }[] }>(`lines?find=${encodeURIComponent(find)}`);
  return <><p className="note">To write a new application, open the customer on the Accounts page. Enter as a lender first.</p>
    <Find label="Find a borrower or a number" value={find} set={setFind} />
    {d ? <Table heads={["Line", "Borrower", "Kind", "State", ">Rate", ">In use", ">Limit"]} rows={d.rows.map((l) => [<Link page="lines" id={l.id}>{l.id}</Link>, l.borrower, l.kind, lineState(l), `${Number(l.rate).toFixed(2)}%`, full(l.used), full(l.limit)])} /> : <Load error={error} />}</>;
}
interface Statement { from: string; closed: string; previous: number; items: { day: string; what: string; amount: number }[]; interest: number; fees: number; balance: number; average: number; rates: string[]; due: string | null; minimum: number; lateFee: number }
interface LineData extends LineRow { numbers: { income: number; debts: number; value: number; houseDebt: number; payment: number; ours: number; dti: string | null; cltv: string; day: string } | null; deposit: string | null; follows: string | null; maxRate: string | null; margin: string | null; terms: { drawUntil: string; ends: string; dueDay: number }; interest: number; fees: number; payoff: number; free: number; bills: { due: string; amount: number }[]; reasons: Record<string, string> | null; statement: Statement | null; events: { n: number; day: string; type: string; data: { amount?: number; rate?: string; limit?: number; on?: boolean }; entry: number | null }[] }
const EVENT: Record<string, string> = { draw: "Money taken", pay: "Payment", rate: "New rate", limit: "New limit", freeze: "Freeze", waive: "Fee taken off", close: "Closed", lose: "Written off", resume: "Interest counts as income again" };
interface Waiting { rows: { id: string; votes: string[]; board: string | null; boardDone: boolean }[] }
/** The committee and the board vote on a line in the same way as on a loan. */
function Votes({ id, limit }: { id: string; limit: number }): ReactNode {
  const { me } = useApp(), { data: d } = useBank<Waiting>("access/loans"), l = d?.rows.find((x) => x.id === id);
  if (!["manager", "lender", "board", "auditor"].includes(me.role) || !l) return null;
  return <><h3>Votes</h3><p>Committee yes: {l.votes.join(", ") || "none yet"}. {l.board ? `${l.board} ${l.boardDone ? "The board said yes." : "The board did not say yes yet."}` : "The board need not vote."} A limit of {full(limit)} counts in full.</p>
    <Act type="loan.vote" title="Vote yes in the committee" fixed={{ loan: id }} fields={[]} button="Vote yes" /><Act type="board.yes" title="Say yes for the board" fixed={{ about: id }} fields={[]} button="Board says yes" /></>;
}
interface PaperData { person: boolean; score: number | null; signed: string | null; toDo: string | null; reasons: string[]; clocks: { text: string; due: string | null }[]; parties: { customer: string; name: string; role: string; share: string; score: number | null }[]; letters: Letter[]; things: Thing[] }
/** The people, the house or other things, the papers and what still stops a draw. */
function LinePapers({ id, home, status, limit }: { id: string; home: boolean; status: string; limit: number }): ReactNode {
  const { data: d, error, ask } = useReasoned<PaperData>(`line-papers/${id}`, id);
  if (!d) return error?.status === 403 ? null : ask;
  const asked = status === "asked", open = status === "open", L = { loan: id };
  return <>
    {d.toDo && <p className="say wait">No money can go out yet: {d.toDo}</p>}
    {d.clocks.length > 0 && <><h3>Still to do</h3><ul>{d.clocks.map((c) => <li key={c.text}>{c.text}{c.due ? `, by ${date(c.due)}` : ""}</li>)}</ul></>}
    {d.reasons.length > 0 && <p>Reasons given: {d.reasons.join("; ")}.</p>}
    <h3>People on this line</h3><p>Credit score of the borrower (pretend bureau): {d.score ?? "none"}.{d.signed ? ` The agreement was signed on ${date(d.signed)}.` : ""}</p>
    <Table heads={["Person", "Part they play", ">Share", ">Credit score (pretend)"]} rows={d.parties.map((p) => [<Link page="people" id={p.customer}>{p.name}</Link>, p.role === "co" ? "Borrows too" : "Promises to pay", `${Number(p.share)}%`, p.score ?? "none"])} />
    {asked && <><Act type="app.party.add" title="Add a co-borrower or a guarantor" fixed={L} fields={[{ name: "customer", label: "Customer number" }, { name: "role", label: "As", kind: "choice", options: [["co", "Borrows too"], ["guarantor", "Promises to pay"]] }, { name: "share", label: "Their share, percent", kind: "number", value: "100" }, { name: "benefit", label: "They get the money", kind: "check" }, { name: "common", label: "They pay from the same source of money", kind: "check" }, { name: "spouse", label: "Husband or wife of the borrower", kind: "check" }, { name: "joint", label: "They asked for the line together", kind: "check" }]} />
      {d.parties.length > 0 && <Act type="app.party.remove" title="Take a person off" fixed={L} fields={[{ name: "customer", label: "Customer number" }]} />}</>}
    <h3>What protects the line</h3><Things rows={d.things} />
    {(asked || open) && <Act type="col.add" title="Add a house, car, business things or other thing" fixed={L} fields={[{ name: "kind", label: "Kind", kind: "choice", options: [["house", "House"], ["land", "Land"], ["car", "Car"], ["machine", "Machine"], ["stock", "Goods in stock"], ["deposit", "Money in an account here"]] }, { name: "what", label: "What it is, with the address for a building" }, { name: "value", label: "Value", kind: "money" }, { name: "valuedBy", label: "Who valued it" }, { name: "claimNo", label: "Filing number of our claim", optional: true }, { name: "building", label: "Value of the building on it (0 if none; you must answer for a house or land)", kind: "money", optional: true }, { name: "insuredBy", label: "Insurer", optional: true }, { name: "insuredUntil", label: "Insurance ends", kind: "date", optional: true }, { name: "insured", label: "Amount covered", kind: "money", optional: true }, { name: "deposit", label: "Account number, for a deposit", optional: true }, { name: "owner", label: "Owner, if not the borrower", optional: true }]} />}
    {d.things.length > 0 && <p className="note">To change insurance, value or our claim, or to release it, open the page “What protects our loans”.</p>}
    <h3>Papers</h3>{d.letters.length ? <Papers letters={d.letters} /> : <p>No papers yet.</p>}
    {open && home && d.person && !d.signed && <Act type="papers.sign" title="The agreement is signed" fixed={L} fields={[]} button="Record the signing" />}
    {open && home && d.person && <Act type="line.cancel" title="A borrower or owner cancels in the time to cancel" fixed={{ line: id }} fields={[{ name: "why", label: "What they wrote" }, { name: "by", label: "Customer number of who canceled, if not the borrower", optional: true }]} />}
    {open && <Act type="board.yes" title="The board says yes again (an insider's yes lasts 14 months)" fixed={{ about: id }} fields={[]} button="Board says yes again" />}
    {open && <><p className="note">A higher limit than {full(limit)} is new lending. If it is above a person's limit or the amount where the board votes, they vote on it first, with the new limit.</p>
      <Act type="loan.vote" title="Committee vote on a higher limit" fields={[{ name: "limit", label: "New limit", kind: "money" }]} shape={(x) => ({ loan: `${id} limit ${x["limit"]}` })} button="Vote yes" />
      <Act type="board.yes" title="Board yes to a higher limit" fields={[{ name: "limit", label: "New limit", kind: "money" }]} shape={(x) => ({ about: `${id} limit ${x["limit"]}` })} button="Board says yes" /></>}
  </>;
}
function OneLine({ id }: { id: string }): ReactNode {
  const { go } = useApp(), [month, setMonth] = useState(""), { data: l, ask } = useReasoned<LineData>(`lines/${id}${month ? `?month=${month}` : ""}`, id);
  if (!l) return ask;
  const fixed = { line: id }, amount: Field = { name: "amount", label: "Amount", kind: "money" }, open = l.status === "open", s = l.statement;
  return <><button className="back" onClick={() => go("lines")}>Back to all lines</button><h2>{l.borrower}, {l.purpose}</h2>
    <p>{l.kind}. {l.status === "open" ? (l.frozen ? "No new borrowing now." : "Open.") : STATUS[l.status]} The borrower is <Link page="people" id={l.customer}>{l.customer}</Link>.{l.deposit && <> It fills <Link page="people" id={l.deposit}>{l.deposit}</Link> when a payment would bounce.</>}</p>
    <div className="tiles"><Tile label="In use" value={full(l.used)} note={`Limit ${full(l.limit)}`} /><Tile label="Free to take today" value={full(l.free)} note={`Until ${date(l.terms.drawUntil)}`} /><Tile label="Pay it all today" value={full(l.payoff)} note={`With ${full(l.interest)} interest${l.fees ? ` and ${full(l.fees)} late fees` : ""}`} /><Tile label="Rate" value={`${Number(l.rate).toFixed(2)}%`} note={l.follows ? `Follows a public rate, margin ${l.margin}${l.maxRate ? `, never above ${l.maxRate}%` : ""}` : `Ends ${date(l.terms.ends)}`} /></div>
    {l.numbers && <section><h3>The numbers of this application</h3>
      <dl className="facts"><div><dt>Income in a month</dt><dd>{full(l.numbers.income)}</dd></div><div><dt>Payment on this line</dt><dd>{full(l.numbers.payment)}</dd></div><div><dt>Payments to us on other loans and lines</dt><dd>{full(l.numbers.ours)}</dd></div><div><dt>Other debt payments</dt><dd>{full(l.numbers.debts)}</dd></div><div><dt>Debt to income</dt><dd>{l.numbers.dti === null ? "No income" : `${l.numbers.dti}%`}</dd></div><div><dt>Value of the home</dt><dd>{full(l.numbers.value)}</dd></div><div><dt>Other debt on the home</dt><dd>{full(l.numbers.houseDebt)}</dd></div><div><dt>Combined loan to value</dt><dd>{l.numbers.cltv}%</dd></div></dl></section>}
    {l.status === "asked" && <><Votes id={id} limit={l.limit} /><Act type="line.decide" title="Say yes to this line" fixed={{ ...fixed, yes: true }} fields={[{ name: "why", label: "Only for an insider with no loan or line to compare with: why this rate is right", optional: true }, { name: "exception", label: "Only if what protects it is not worth enough: why we say yes anyway", optional: true }]} button="Say yes" /><Act type="line.decide" title="Say no" button="Say no" fixed={{ ...fixed, yes: false }} fields={[...reasonFields, { name: "why", label: "In your own words" }]} shape={reasonsOf} /></>}
    <LinePapers id={id} home={l.reasons !== null} status={l.status} limit={l.limit} />
    {l.reasons && <><h3>For the home loan data file</h3>
      {l.status === "asked" ? <><p className="note">Write the numbers before the yes or no. They cannot be written after it, and the file then says NA. The payment on this line is counted as if the whole limit were in use: a month of interest and the smallest part of the money, and never less than the smallest payment. We add our own payments for the borrower's running and approved loans and other open credit lines, so do not type those under other debt.</p>
      <Act type="line.numbers" title="The numbers of this application" fixed={fixed} fields={[{ name: "income", label: "Income in a month", kind: "money" }, { name: "debts", label: "Other debt payments in a month", kind: "money" }, { name: "propertyValue", label: "Value of the home", kind: "money" }, { name: "houseDebt", label: "Other debt on this home, all lenders", kind: "money", value: "0" }]} /></> : <p className="note">The numbers cannot be written after the yes or no.</p>}
      <Act type="line.answers" title="Fair-treatment questions (the person who decides does not see the answers)" fixed={fixed} shape={({ native, asian, black, pacific, white, ...x }) => { const races = Object.entries({ native, asian, black, pacific, white }).filter(([, on]) => on).map(([k]) => k); return x["race"] === "more" && races.length ? { ...x, races } : x; }} fields={[{ name: "ethnicity", label: "Ethnicity", kind: "choice", options: [["not-given", "Did not want to say"], ["hispanic", "Hispanic or Latino"], ["not-hispanic", "Not Hispanic or Latino"]] }, { name: "race", label: "Race", kind: "choice", options: [["not-given", "Did not want to say"], ["native", "American Indian or Alaska Native"], ["asian", "Asian"], ["black", "Black or African American"], ["pacific", "Native Hawaiian or other Pacific Islander"], ["white", "White"], ["more", "More than one"]] }, ...([["native", "American Indian or Alaska Native"], ["asian", "Asian"], ["black", "Black or African American"], ["pacific", "Native Hawaiian or other Pacific Islander"], ["white", "White"]] as const).map(([name, label]) => ({ name, label: `If more than one: ${label}`, kind: "check" as const })), { name: "sex", label: "Sex", kind: "choice", options: [["not-given", "Did not want to say"], ["female", "Female"], ["male", "Male"]] }, { name: "marital", label: "Marital status", kind: "choice", options: [["not-given", "Did not want to say"], ["married", "Married"], ["unmarried", "Not married"], ["separated", "Separated"]] }]} /></>}
    {open && <><Act type="line.draw" title="Take money from the line" fixed={fixed} fields={[amount, { name: "to", label: "To cash, or the borrower's account", value: l.deposit ?? "cash" }]} />
      <Act type="line.pay" title="Take a payment" fixed={fixed} fields={[{ ...amount, ...(l.bills.length ? { value: (l.bills.reduce((t, b) => t + b.amount, 0) / 100).toFixed(2) } : {}) }, { name: "from", label: "From cash, or an account like A-00012", value: "cash" }]} />
      {l.frozen ? <Act type="line.freeze" title="Allow borrowing again" fixed={{ ...fixed, on: false }} fields={[]} /> : <Act type="line.freeze" title="Stop new borrowing" fixed={{ ...fixed, on: true }} fields={l.reasons ? [{ name: "reason", label: "Reason that the law allows", kind: "choice", options: Object.entries(l.reasons) }] : [{ name: "reason", label: "Why", optional: true }]} />}
      <Act type="line.limit" title="Change the limit" fixed={fixed} fields={[{ name: "limit", label: "New limit", kind: "money" }, ...(l.reasons ? [{ name: "reason", label: "If lower: the reason that the law allows", kind: "choice" as const, options: Object.entries(l.reasons) }] : []), { name: "exception", label: "Only if what protects it is not worth enough: why we say yes anyway", optional: true }]} />
      {!l.follows && <Act type="line.rate" title="Change the rate" fixed={fixed} fields={[{ name: "rate", label: "New rate, percent" }]} />}
      <Act type="loan.service-rate" title="Lower the rate to 6 percent for military service" fixed={{ loan: fixed.line }} fields={[{ name: "from", label: "First day of service", kind: "date" }]} />
      <Act type="line.waive" title="Take off a late fee" fixed={fixed} fields={[amount]} /><Act type="line.close" title="Close the line" fixed={fixed} fields={[]} /><Act type="line.lose" title="Write off this line" fixed={fixed} fields={[{ name: "why", label: "Why" }]} />
      {l.stopped && <Act type="line.resume" title="Count interest again" fixed={fixed} fields={[]} />}</>}
    {l.status === "lost" && <Act type="line.pay" title="Take money for a line that was written off" fixed={{ ...fixed, from: "cash" }} fields={[amount]} />}
    {l.bills.length > 0 && <><h2>Bills that are not paid</h2><Table heads={["Due", ">Still to pay"]} rows={l.bills.map((b) => [date(b.due), full(b.amount)])} /></>}
    {s && <section><h2>Statement</h2><label className="find">Month<input type="month" value={month || s.closed.slice(0, 7)} onChange={(e) => setMonth(e.target.value)} /></label>
      <dl className="facts"><div><dt>From</dt><dd>{date(s.from)}</dd></div><div><dt>Closing date</dt><dd>{date(s.closed)}</dd></div><div><dt>Balance before</dt><dd>{full(s.previous)}</dd></div><div><dt>Interest charge</dt><dd>{full(s.interest)}</dd></div><div><dt>Fees</dt><dd>{full(s.fees)}</dd></div><div><dt>New balance</dt><dd>{full(s.balance)}</dd></div><div><dt>Annual Percentage Rate</dt><dd>{s.rates.join("%, then ")}%</dd></div><div><dt>Balance Subject to Interest Rate</dt><dd>{full(s.average)}</dd></div><div><dt>Smallest payment</dt><dd>{full(s.minimum)}{s.due ? `, due ${date(s.due)}` : ""}</dd></div><div><dt>Late fee</dt><dd>{full(s.lateFee)}</dd></div></dl>
      <Table heads={["Day", "What", ">Amount"]} rows={s.items.map((i) => [date(i.day), i.what, full(Math.abs(i.amount))])} />
      <p className="note">The balance subject to the rate is the average money in use at the end of each day. Interest is counted on each day's balance, at the yearly rate divided by 365. If something is wrong, write to the bank within 60 days.</p></section>}
    {l.status !== "asked" && <LineCare id={id} open={open} />}
    <h2>What happened</h2><Table heads={["Day", "What", ">Amount", ""]} rows={l.events.map((e) => [date(e.day), `${EVENT[e.type]}${e.data.rate ? ` ${e.data.rate}%` : ""}${e.data.on === false ? " ended" : ""}`, e.data.amount ? full(e.data.amount) : e.data.limit ? full(e.data.limit) : "", e.entry ? <Link page="books" id={`entry-${e.entry}`}>Entry {e.entry}</Link> : ""])} />
  </>;
}

interface Rates { indexes: { id: string; name: string; source: string; value: string | null; day: string | null }[]; floats: { loan: string; borrower: string; rate: string; idx: string; margin: string; nextChange: string; every: number; pending: string | null }[]; offers: { id: string; lender: string; loan: string; rate: string; answer: boolean | null }[]; outside: { name: string; routing: string; account_last4: string }[]; reports: { month: string; loans: number; fee: number; sent: string | null }[] }
function RatesPage(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<Rates>("rates");
  if (!d) return <Load error={error} />;
  const lender = (x: string): string => me.bank.partners.find((p) => p.id === x)?.name ?? x;
  return <><h2>Public rates</h2><Table heads={["Number", "Name", "Where it comes from", ">Latest, percent", "Of day"]} rows={d.indexes.map((i) => [i.id, i.name, i.source, i.value ?? "none", date(i.day)])} />
    <p className="note">All values are made up. A person types each one in, and a second person checks it.</p>
    <Act type="index.value" title="Type in a value" fields={[{ name: "index", label: "Which rate", kind: "choice", options: d.indexes.map((i) => [i.id, i.name]) }, { name: "day", label: "Day", kind: "date", value: me.day }, { name: "value", label: "Percent" }]} />
    <Act type="index.add" title="Add a public rate" fields={[{ name: "name", label: "Name" }, { name: "source", label: "Where the number comes from" }]} />
    <h2>Loans that follow a public rate</h2><Table heads={["Loan", "Borrower", ">Rate now", ">Margin", "Next change", "Every", ">Told to borrower"]} rows={d.floats.map((f) => [<Link page="loans" id={f.loan}>{f.loan}</Link>, f.borrower, `${f.rate}%`, f.margin, date(f.nextChange), `${f.every} months`, f.pending ? `${f.pending}%` : ""])} />
    <h2>Partners who ask for a new rate</h2><Table heads={["Number", "Lender", "Loan", ">New rate", "Our answer"]} rows={d.offers.map((o) => [o.id, lender(o.lender), o.loan, `${o.rate}%`, o.answer === null ? "Waits" : o.answer ? "Yes" : "No"])} />
    {d.offers.filter((o) => o.answer === null).map((o) => <div key={o.id}><Act type="part.rate.answer" title={`Say yes to ${o.id}`} fixed={{ offer: o.id, yes: true }} fields={[]} button="Say yes" /><Act type="part.rate.answer" title={`Say no to ${o.id}`} fixed={{ offer: o.id, yes: false }} fields={[]} button="Say no" /></div>)}
    <h2>Lenders outside our system</h2><p>They have no computer link to us. They get letters, and money by transfer. The transfer here is pretend.</p><Table heads={["Name", "Routing number", "Account ends in"]} rows={d.outside.map((o) => [o.name, o.routing, o.account_last4])} />
    <Act type="outside.add" title="Add an outside lender" fields={[{ name: "name", label: "Name" }, { name: "routing", label: "Routing number (made up, starts with 99)" }, { name: "account", label: "Account number" }]} />
    <h2>Monthly government loan reports</h2><p>The full columns of SBA form 1502 are on the Reports page. Sending here is pretend; the yearly fee leaves our account.</p><Table heads={["Month", ">Loans", ">Fee", "Sent"]} rows={d.reports.map((r) => [r.month, r.loans, full(r.fee), r.sent ? date(r.sent) : "Not yet"])} />
    <Act type="gov.send" title="Send a monthly report" fields={[{ name: "month", label: "Month, like 2026-10" }]} />
  </>;
}

interface Panel { status: string; plan: { kind: string; months?: number | number[]; over?: number } | null; amount: number; dates: string[]; lent: number; shared: boolean; items: { n: number; what: string; budget: number; done: number; drawn: number }[]; checks: { n: number; day: string; staff: string; note: string }[];
  float: { idx: string; margin: string; next_change: string; every: number; cap_each: string | null; cap_life: string | null; floor: string; home: boolean; pending: { rate: string } | null } | null;
  gov: { program: string; percent: string; number: string; first_fee: number; yearly: string; first_paid: string | null } | null; sale: { lender: string; amount: number; status: string; paid_over: number }[]; asks: { lender: string; rate: string; answer: boolean | null; day: string; closed: string | null }[] }
function LoanPanel({ id }: { id: string }): ReactNode {
  const { data: d, ask } = useReasoned<Panel>(`plans/loan/${id}`, id);
  if (!d) return ask;
  const fixed = { loan: id }, before = d.status === "asked" || d.status === "approved", active = d.status === "active", build = d.plan?.kind === "build", waiting = d.sale.find((s) => s.status === "asked"), pending = d.sale.find((s) => s.status === "asked" || s.status === "accepted"), open = d.asks.filter((a) => !a.closed);
  return <>
    {d.plan && <section><h2>Payment plan: {PLAN_NAME[d.plan.kind]}</h2><p>{d.plan.kind === "balloon" ? `The payments are sized as if the loan lasted ${d.plan.over} months. The last one pays all that is left.` : build ? `Money goes out in steps. The first ${String(d.plan.months)} payments are interest only, on the money that is out. Then the equal payments are worked out from that amount.` : d.plan.kind === "interest-only" ? `The first ${String(d.plan.months)} payments are interest only.` : `The first payments are due on ${d.dates.slice(0, 6).map(date).join(", ")}.`}</p></section>}
    {build && <section><h2>Building budget</h2><p>{full(d.lent)} of {full(d.amount)} is paid out.</p><Table heads={["Line", "Work", ">Budget", ">Done, by inspection", ">Paid out"]} rows={d.items.map((i) => [i.n, i.what, full(i.budget), full(i.done), full(i.drawn)])} />
      {before && <Act type="build.budget" title="Write the budget" fixed={fixed} fields={[1, 2, 3, 4].flatMap((n): Field[] => [{ name: `what${n}`, label: `Line ${n}: work`, optional: n > 1 }, { name: `amount${n}`, label: `Line ${n}: amount`, kind: "money", optional: n > 1 }])} shape={(x) => ({ loan: id, items: [1, 2, 3, 4].filter((n) => x[`what${n}`]).map((n) => ({ what: x[`what${n}`], amount: x[`amount${n}`] })) })} />}
      {active && <><Act type="build.inspect" title="Write down an inspection" fixed={fixed} fields={[{ name: "n", label: "Budget line", kind: "number" }, { name: "done", label: "Value of all work done on that line", kind: "money" }, { name: "note", label: "What the inspector saw" }]} shape={({ n, done, note, loan }) => ({ loan, note, items: [{ n, done }] })} />
        <Act type="build.draw" title="Pay out a step" fixed={fixed} fields={[{ name: "n", label: "Budget line", kind: "number" }, { name: "amount", label: "Amount", kind: "money" }, { name: "to", label: "To cash, or the borrower's account", value: "cash" }]} /></>}
      {d.checks.length > 0 && <Table heads={["Day", "Inspector", "Note"]} rows={d.checks.map((c) => [date(c.day), c.staff, c.note])} />}</section>}
    {d.float ? <section><h2>The rate follows a public rate</h2><p>Public rate {d.float.idx} plus {d.float.margin}. Next change {date(d.float.next_change)}, then every {d.float.every} months. {d.float.cap_each ? `At most ${d.float.cap_each} points in one change. ` : ""}{d.float.cap_life ? `At most ${d.float.cap_life} points above the first rate. ` : ""}Never below {d.float.floor}%. {d.float.pending ? `The borrower was told of the new rate, ${d.float.pending.rate}%.` : ""} <Link page="rates">See the rates</Link></p></section> : null}
    {before && <Act type="loan.float" title="Let the rate follow a public rate" fixed={fixed} fields={[{ name: "index", label: "Public rate, like X-0001" }, { name: "margin", label: "Margin, points added", value: "1" }, { name: "firstChange", label: "First change day", kind: "date" }, { name: "every", label: "Months between changes", kind: "number", value: "12" }, { name: "capEach", label: "Most that one change can move it", optional: true }, { name: "capLife", label: "Most it can ever rise", optional: true }, { name: "floor", label: "Lowest rate", value: "0" }, { name: "round", label: "Round to", kind: "choice", options: [["0.125", "One eighth"], ["0.25", "One quarter"], ["0", "No rounding"]] }, { name: "home", label: "This is a loan on the borrower's home", kind: "check" }]} />}
    {d.gov ? <section><h2>Government promise</h2><p>{d.gov.program === "sba" ? "Small Business Administration" : "Farm Service Agency"} promises {d.gov.percent}% (number {d.gov.number}). First fee {full(d.gov.first_fee)}{d.gov.first_paid ? `, paid ${date(d.gov.first_paid)}` : ""}. Yearly fee {d.gov.yearly}% of the promised part. The promised part is not counted in the money set aside for bad loans, and for a bank it is not counted in the limit for one borrower.</p>
      {active && !d.gov.first_paid && d.gov.first_fee > 0 && <Act type="gov.first-fee" title="Pay the first fee" fixed={fixed} fields={[{ name: "charge", label: "Charge it to the borrower", kind: "check" }, { name: "from", label: "From cash, or an account", value: "cash" }]} />}</section> : null}
    {before && <Act type="loan.guarantee" title="Put a government promise on it" fixed={fixed} fields={[{ name: "program", label: "Program", kind: "choice", options: [["sba", "SBA"], ["fsa", "Farm Service Agency"]] }, { name: "percent", label: "Promised part, percent" }, { name: "number", label: "Their number for this loan" }, { name: "firstFee", label: "First fee", kind: "money", optional: true }, { name: "yearly", label: "Yearly fee, percent", optional: true }]} />}
    {d.sale.length > 0 && <section><h2>Parts offered or sold</h2><Table heads={["Lender", ">Amount", "Answer"]} rows={d.sale.map((s) => [s.lender, full(s.amount), s.status])} /></section>}
    {active && !d.shared && !build && <><Act type="loan.sell" title="Sell a part of this loan" fixed={fixed} fields={[{ name: "lender", label: "Partner short name, or an outside lender's name" }, { name: "amount", label: "Part of what is still owed", kind: "money" }]} />{pending && <Act type="loan.sell.close" title="Finish the sale" fixed={fixed} fields={[]} />}</>}
    {pending && !d.shared && <Act type="loan.sell.cancel" title="Take back the offer" fixed={fixed} fields={[]} />}
    {waiting && <Act type="part.outside" title="Write down the outside lender's answer" fixed={{ ...fixed, lender: waiting.lender }} fields={[{ name: "yes", label: "They said yes", kind: "check" }]} />}
    {active && d.shared && <Act type="loan.rate.ask" title="Ask the other owners for a new rate" fixed={fixed} fields={[{ name: "rate", label: "New rate, percent" }]} />}
    {d.asks.length > 0 && <Table heads={["Asked", "Lender", ">Rate", "Answer"]} rows={d.asks.map((a) => [date(a.day), a.lender, `${a.rate}%`, a.answer === null ? (a.closed ? "Ended" : "Waits") : a.answer ? "Yes" : "No"])} />}
    {open.map((a) => <Act key={a.lender} type="part.outside" title={`Write down the answer of ${a.lender}, if it is outside our system`} fixed={{ ...fixed, lender: a.lender }} fields={[{ name: "yes", label: "They said yes", kind: "check" }]} />)}
  </>;
}

function AskLine({ id }: { id: string }): ReactNode {
  return <Act type="line.ask" title="Write an application for a credit line" button="Send it" fixed={{ customer: id }} fields={[
    { name: "kind", label: "Kind of line", kind: "choice", options: [["business", "Business line"], ["home", "Home equity line"], ["overdraft", "Overdraft line"]] }, { name: "purpose", label: "What it is for" }, { name: "limit", label: "Limit", kind: "money" },
    { name: "rate", label: "Rate, percent (not needed when it follows a public rate)", optional: true }, { name: "months", label: "Months until all must be paid", kind: "number", value: "24" }, { name: "drawMonths", label: "Months in which money can be taken", kind: "number", optional: true },
    { name: "dueDay", label: "Bill due day, 15 to 28", kind: "number", value: "25" }, { name: "minPercent", label: "Smallest payment: percent of the money in use", value: "2" },
    { name: "deposit", label: "Overdraft: the checking account", optional: true }, { name: "index", label: "Public rate to follow, like X-0001 (needed for a home line)", optional: true }, { name: "margin", label: "Margin", optional: true }, { name: "maxRate", label: "Highest rate (needed for a home line)", optional: true }]} />;
}

export default webArea({
  id: "plans",
  customer: AskLine,
  loan: LoanPanel,
  pages: [
    { id: "lines", group: "Lending", name: "Credit lines", asks: "Who can borrow again and again, and what do they owe?", view: Lines, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"],
      explain: () => ({ what: "A credit line lets a borrower take money, pay it back, and take it again, up to a limit.", why: "Shops need money between orders. Homeowners need it for repairs. An overdraft line stops a payment from bouncing. Interest is counted each day, only on the money in use.", go: "Open a line. Look at its statement.", words: [["Limit", "The most that can be out at one time."], ["Smallest payment", "What must be paid each month so that the line is not late."], ["Frozen", "No more money can be taken. What is owed must still be paid."], ["Home equity line", "A line that a home stands behind."]] }) },
    { id: "rates", group: "Lending", name: "Rates that move", asks: "Which loans change their rate, and when?", view: RatesPage, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"],
      explain: () => ({ what: "Some loans follow a public rate. When it moves, the loan's rate and payment move too, inside set limits.", why: "The borrower must be told in time. For a home loan the law says when: 210 to 240 days before the first new payment for the first change, and 60 to 120 days for each change that moves the payment.", go: "Type in a new value of the public rate. A second person checks it.", words: [["Index", "The public rate that a loan follows."], ["Margin", "The points that the lender adds to the public rate."], ["Cap", "A limit on how far the rate can move."], ["Floor", "The lowest the rate can go."]] }) },
  ],
  actions: {
    "line.cancel": "Borrower or owner cancels in the time to cancel", "line.ask": "Application for a credit line", "line.decide": "Yes or no to a credit line", "line.draw": "Money from a credit line", "line.pay": "Payment on a credit line", "line.freeze": "Stop or allow borrowing", "line.limit": "New limit for a line", "line.rate": "New rate for a line", "line.waive": "Late fee taken off a line", "line.close": "Close a credit line", "line.lose": "Write off a credit line", "line.resume": "Count interest again on a line",
    "index.add": "New public rate", "index.value": "Value of a public rate", "loan.float": "Rate follows a public rate", "outside.add": "New outside lender", "part.outside": "Answer of an outside lender", "loan.sell": "Offer a part of a loan", "loan.sell.close": "Finish a sale", "loan.sell.cancel": "Take back an offer to sell", "loan.rate.ask": "Ask for a new rate on a shared loan", "part.rate.answer": "Answer a wish for a new rate",
    "build.budget": "Building budget", "build.inspect": "Building inspection", "build.draw": "Building step paid out", "loan.guarantee": "Government promise", "gov.first-fee": "First guarantee fee", "gov.send": "Monthly government report",
  },
});
