import { useReasoned } from "../pages.tsx";
import { useState } from "react";
import type { ReactNode } from "react";
import { date, full } from "../api.ts";
import { Act, Link, Load, Table, Tile, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";

const amount: Field = { name: "amount", label: "Amount", kind: "money" };
const today: Field = { name: "from", label: "From", kind: "date" };
const yesNo = (name: string, label: string): Field => ({ name, label, kind: "choice", options: [["", "No change"], ["yes", "Yes"], ["no", "No"]], optional: true });
const WHO: [string, string][] = [["", "The usual"], ["person", "People"], ["business", "Businesses"], ["person,business,nonprofit", "All but government"], ["business,nonprofit", "Businesses and nonprofits"]];
const who = (x: Record<string, unknown>): Record<string, unknown> => (typeof x["who"] === "string" ? { ...x, who: x["who"].split(",") } : x);
const FEES: [string, string][] = [["monthly", "Monthly fee"], ["returned", "Returned item fee"], ["overdraft", "Overdraft fee"], ["statement", "Paper statement fee"], ["copy", "Copies"]];

interface Kind { id: string; name: string; type: string; template: string; who: string[]; age_under: number | null; payout: string | null; ira: string | null; trust: boolean; analysis: boolean; months: number | null; penalty_days: number; min_balance: number; min_open: number | null; active: boolean; rate: string; yield: string; accounts: number; way: string | null; tiers: { floor: number; rate: string; low: string; high: string }[] }
interface Fee { product: string; kind: string; from_day: string; amount: number; min_balance: number | null; avg_balance: number | null; direct_deposit: boolean; under_age: number | null; students: boolean; per_day: number | null }
function excuses(f: Fee): string {
  const out = [f.min_balance !== null && `the balance never goes under ${full(f.min_balance)}`, f.avg_balance !== null && `the average balance is ${full(f.avg_balance)} or more`, f.direct_deposit && "pay comes in by transfer", f.under_age !== null && `the owner is under ${f.under_age}`, f.students && "the owner is a student"].filter(Boolean);
  return out.length ? `Not charged when ${out.join(", or ")}.` : f.per_day !== null ? `At most ${f.per_day} a day.` : "";
}
function Kinds(): ReactNode {
  const { data: d, error } = useBank<{ rows: Kind[]; fees: Fee[]; later: { product: string; from_day: string; amount: number; kind: string }[]; changes: { product: string; from_day: string }[]; prices: { product: string; monthly: number; per_item: number; credit_rate: string }[]; templates: [string, string][] }>("kinds");
  if (!d) return <Load error={error} />;
  const choose: Field = { name: "product", label: "Kind of account", kind: "choice", options: d.rows.map((k) => [k.id, k.name]) };
  return <>
    <Table heads={["Kind", "Short name", ">Rate", ">Yield", ">To open", ">Must stay", "Who", ">Open accounts"]} rows={d.rows.map((k) => [
      <>{k.name}{k.active ? "" : " (not on sale)"}{k.months ? <small> {k.months} months, early penalty {k.penalty_days} days of interest</small> : null}{k.payout ? <small> pays out on {k.payout.replace("-", "/")}</small> : null}{k.age_under ? <small> under {k.age_under}</small> : null}</>,
      k.id, k.tiers.length ? "by balance" : `${k.rate}%`, k.tiers.length ? "see below" : `${k.yield}%`, full(k.min_open ?? k.min_balance), full(k.min_balance), k.who.join(", "), k.accounts])} />
    {d.changes.length > 0 && <p className="say wait">Waiting for their day: {d.changes.map((c) => `${c.product} on ${date(c.from_day)}`).join(", ")}.</p>}
    <h2>Rates by balance</h2>
    <Table heads={["Kind", "How it counts", ">From balance", ">Rate", ">Yield a year"]} rows={d.rows.flatMap((k) => k.tiers.map((t) => [k.name, k.way === "whole" ? "The whole balance at one rate" : "Each part at its own rate", full(t.floor), `${t.rate}%`, t.low === t.high ? `${t.low}%` : `${t.low}% to ${t.high}%`]))} />
    <h2>Fees</h2>
    <Table heads={["Kind", "Fee", ">Amount", "Since", "When it is not charged"]} rows={d.fees.map((f) => [f.product, FEES.find((x) => x[0] === f.kind)?.[1] ?? f.kind, full(f.amount), date(f.from_day), excuses(f)])} />
    {d.later.length > 0 && <p className="note">Coming: {d.later.map((f) => `${f.product} ${f.kind} ${full(f.amount)} from ${date(f.from_day)}`).join(", ")}.</p>}
    {d.prices.length > 0 && <><h2>Business analysis</h2><Table heads={["Kind", ">Each month", ">Each item", ">Credit rate for the balance"]} rows={d.prices.map((p) => [p.product, full(p.monthly), full(p.per_item), `${p.credit_rate}%`])} /></>}
    <h2>Change them</h2>
    <Act type="product.make" title="Make a kind of account" shape={who} fields={[{ name: "id", label: "Short name, such as money-market" }, { name: "template", label: "Start from a ready-made kind", kind: "choice", options: [["", "None"], ...d.templates], optional: true }, { name: "name", label: "Name", optional: true }, { name: "type", label: "Type", kind: "choice", options: [["", "From the ready-made kind"], ["checking", "Checking"], ["savings", "Savings"], ["certificate", "Certificate"]], optional: true }, { name: "months", label: "Months, for a certificate", kind: "number", optional: true }, { name: "minOpen", label: "Smallest first deposit", kind: "money", optional: true }, { name: "minKeep", label: "Smallest balance that must stay", kind: "money", optional: true }, { name: "penaltyDays", label: "Early penalty, days of interest", kind: "number", optional: true }, { name: "rate", label: "Rate, percent", optional: true }, { name: "who", label: "Who may have it", kind: "choice", options: WHO, optional: true }, { name: "ageUnder", label: "Only younger than", kind: "number", optional: true }]} />
    <Act type="product.change" title="Change the terms of a kind" shape={({ active, ...x }) => who({ ...x, ...(active ? { active: active === "yes" } : {}) })} fields={[choose, today, { name: "name", label: "New name", optional: true }, { name: "minOpen", label: "Smallest first deposit", kind: "money", optional: true }, { name: "minKeep", label: "Smallest balance that must stay", kind: "money", optional: true }, { name: "penaltyDays", label: "Early penalty, days of interest", kind: "number", optional: true }, { name: "months", label: "Months", kind: "number", optional: true }, yesNo("active", "On sale"), { name: "who", label: "Who may have it", kind: "choice", options: WHO, optional: true }]} />
    <Act type="product.rate" title="Set one rate for a kind" fields={[choose, { name: "rate", label: "New rate, percent" }, today]} />
    <Act type="product.tiers" title="Set rates by balance" fields={[choose, today, { name: "way", label: "How to count", kind: "choice", options: [["whole", "The whole balance at one rate"], ["each", "Each part at its own rate"]] }, { name: "r1", label: "Rate from zero, percent" }, { name: "f2", label: "Second step starts at", kind: "money" }, { name: "r2", label: "Rate of the second step, percent" }, { name: "f3", label: "Third step starts at", kind: "money", optional: true }, { name: "r3", label: "Rate of the third step, percent", optional: true }]}
      shape={({ r1, f2, r2, f3, r3, ...x }) => ({ ...x, tiers: [{ floor: 0, rate: r1 }, { floor: f2, rate: r2 }, ...(f3 !== undefined && r3 !== undefined ? [{ floor: f3, rate: r3 }] : [])] })} />
    <Act type="fee.set" title="Set a fee" fields={[choose, { name: "kind", label: "Fee", kind: "choice", options: FEES }, today, { ...amount, label: "Amount, 0 to stop the fee" }, { name: "minBalance", label: "Not charged if the balance never goes under", kind: "money", optional: true }, { name: "avgBalance", label: "Not charged if the average balance is at least", kind: "money", optional: true }, { name: "directDeposit", label: "Not charged if pay comes in by transfer", kind: "check" }, { name: "underAge", label: "Not charged under this age", kind: "number", optional: true }, { name: "students", label: "Not charged for students", kind: "check" }, { name: "perDay", label: "At most this many a day (overdraft)", kind: "number", optional: true }]} />
    <Act type="analysis.price" title="Set business analysis prices" fields={[choose, { name: "monthly", label: "Each month", kind: "money" }, { name: "perItem", label: "Each item", kind: "money" }, { name: "creditRate", label: "Credit rate, percent" }]} />
  </>;
}

function Overdrawn(): ReactNode {
  const { data: d, error } = useBank<{ limit: number; rows: { id: string; holder: string; owed: number; od_limit: number; since: string; days: number }[]; losses: { id: number; deposit: string; holder: string; day: string; amount: number; recovered: number }[]; waiting: { id: number; deposit: string; holder: string; company: string; what: string; amount: number; reason: string | null }[]; recent: { id: number; deposit: string; holder: string; company: string; what: string; amount: number; state: string; reason: string | null; fee: number; decided: string | null }[] }>("overdrawn");
  if (!d) return <Load error={error} />;
  return <>
    <h2>Incoming payments that wait for a decision</h2>
    <p className="note">There is not enough money, and the overdraft limit does not cover the payment. Pay it anyway (overdraft) or send it back with a fee today. No answer sends it back by the close.</p>
    {d.waiting.length ? d.waiting.map((o) => <section key={o.id} className="act"><h3>Payment of {full(o.amount)} on account <Link page="people" id={o.deposit}>{o.deposit}</Link>, {o.holder}</h3>
      <p className="note">{o.company}: {o.what}. {o.reason ?? "Not enough money"}.</p>
      <Act type="payment.decide" title="Pay it" fixed={{ item: o.id, pay: true }} fields={[]} button="Pay it" />
      <Act type="payment.decide" title="Send it back" fixed={{ item: o.id, pay: false }} fields={[]} button="Send it back" /></section>) : <p>No payment waits for a decision.</p>}
    {d.recent.length > 0 && <><h2>Payments that waited</h2><Table heads={["Number", "Account", "Owner", "From", ">Amount", "Answer", "Fee"]} rows={d.recent.map((o) => [o.id, o.deposit, o.holder, `${o.company}: ${o.what}`, full(o.amount), `${o.state === "paid" ? "Paid" : "Sent back"}${o.reason ? `: ${o.reason}` : ""}`, full(o.fee)])} /></>}
    <h2>Accounts below zero</h2>
    <Table heads={["Account", "Owner", ">Below zero by", ">Limit", "Since", ">Days"]} rows={d.rows.map((r) => [<Link page="people" id={r.id}>{r.id}</Link>, r.holder, full(r.owed), full(r.od_limit), date(r.since), r.days > d.limit - 15 ? <span className="tag watch">{r.days}</span> : r.days])} />
    <p className="note">After {d.limit} days below zero the account is written off as a loss.</p>
    <h2>Written off</h2>
    <Table heads={["Number", "Account", "Owner", "Day", ">Lost", ">Paid back"]} rows={d.losses.map((l) => [l.id, <Link page="people" id={l.deposit}>{l.deposit}</Link>, l.holder, date(l.day), full(l.amount), full(l.recovered)])} />
    <Act type="overdraft.recover" title="Take in money that was written off" fields={[{ name: "loss", label: "Number in the list above", kind: "number" }, amount]} fixed={{ from: "cash" }} />
  </>;
}

function Sleeping(): ReactNode {
  const { me, url } = useApp(), { data: d, error } = useBank<{ months: number; year: number; asleep: { deposit: string; marked: string; holder: string; balance: number; last_day: string }[]; unclaimed: { deposit: string; holder: string; kind: string; balance: number; last: string; abandoned: string; notice: string | null; ready: boolean }[]; reports: { id: number; year: number; day: string; items: number; amount: number; paid: string | null }[] }>("sleeping");
  if (!d) return <Load error={error} />;
  return <>
    <h2>Asleep: nothing from the owner for {d.months} months</h2>
    <Table heads={["Account", "Owner", ">Balance", "Last sign from the owner", "Marked"]} rows={d.asleep.map((r) => [<Link page="people" id={r.deposit}>{r.deposit}</Link>, r.holder, full(r.balance), date(r.last_day), date(r.marked)])} />
    <Act type="sleeping.wake" title="Wake an account" fields={[{ name: "deposit", label: "Account number, like A-00012" }, { name: "how", label: "How the owner got in touch" }]} />
    <h2>Unclaimed money for the report due before November 1, {d.year}</h2>
    <Table heads={["Account", "Owner", "Kind", ">Balance", "Abandoned by law since", "Letter", "Ready"]} rows={d.unclaimed.map((r) => [<Link page="people" id={r.deposit}>{r.deposit}</Link>, r.holder, r.kind, full(r.balance), date(r.abandoned), r.notice ? date(r.notice) : "none yet", r.ready ? "Yes" : "No"])} />
    <Act type="unclaimed.letter" title="Write to an owner" fields={[{ name: "deposit", label: "Account number" }]} />
    <Act type="unclaimed.report" title="Report the ready money to the state" fields={[]} />
    <h2>Reports to the state</h2>
    <Table heads={["Number", "Year", "Made", ">Accounts", ">Money", "Paid", "File"]} rows={d.reports.map((r) => [r.id, r.year, date(r.day), r.items, full(r.amount), r.paid ? date(r.paid) : "not yet", ["manager", "operations", "auditor"].includes(me.role) ? <a href={`/api/${url(`unclaimed/${r.id}/file`)}`}>Download</a> : ""])} />
    <p className="note">The state and its money line are pretend here. Nothing is sent anywhere.</p>
    <Act type="unclaimed.pay" title="Pay a report to the state (pretend)" fields={[{ name: "report", label: "Report number", kind: "number" }]} />
    <Act type="sleeping.old" title="Bring over a last-activity day from an older system" fields={[{ name: "deposit", label: "Account number" }, { name: "last", label: "Last day the owner did something", kind: "date" }]} />
  </>;
}

interface More {
  info: { ira: string | null; trust: boolean; analysis: boolean; payout: string | null }; odLimit: number; balance: number; consent: { yes: boolean; day: string; way: string } | null; flags: { paper: boolean; student: boolean; paper_by: string | null; paper_day: string | null; student_by: string | null; student_day: string | null };
  totals: { overdraft: { period: number; year: number }; returned: { period: number; year: number } }; fees: { id: number; day: string; kind: string; about: string; amount: number; back: string | null }[];
  signers: { id: number; name: string; limit_amount: number }[]; twoAbove: number | null; slips: { amount: number; signers: string; used: string | null }[];
  ira: { kind: string; withhold: number; payout_to: string | null; prior_value: number | null; moves: { day: string; way: string; tax_year: number; amount: number; code: string | null; withheld: number }[]; limits: { year: number; limit: number; put: number; until: string }[]; forced: { must: number; taken: number; due: string } | null } | null;
  clients: { id: number; name: string; balance: number }[]; trustLines: { day: string; name: string; amount: number; what: string }[]; analysis: { month: string; avg_balance: number; credit: number; charges: number; items: number; fee: number }[];
  sweep: { other: string; target: number; refill: boolean } | null; club: { payout_to: string } | null; asleep: { marked: string } | null; losses: { id: number; day: string; amount: number; recovered: number }[];
}
function AccountMore({ id }: { id: string }): ReactNode {
  const { me } = useApp(), { data: d, ask } = useReasoned<More>(`account-more/${id}`, id), [open, setOpen] = useState(false);
  if (!d) return ask;
  const fixed = { deposit: id }, year = Number(me.day.slice(0, 4)), signer = (name: string, label: string, optional = false): Field => ({ name, label, kind: "choice", options: [...(optional ? [["", "Nobody else"] as [string, string]] : []), ...d.signers.map((s): [string, string] => [String(s.id), s.name])], optional }), client: Field = { name: "client", label: "Client", kind: "choice", options: d.clients.map((c) => [String(c.id), c.name]) };
  const numbers = ({ client: c, signer: s, second, ...x }: Record<string, unknown>): object => ({ ...x, ...(c ? { client: Number(c) } : {}), ...(s ? { signer: Number(s) } : {}), ...(second ? { second: Number(second) } : {}) });
  const years: Field = { name: "taxYear", label: "Tax year", kind: "choice", options: [[String(year), String(year)], [String(year - 1), String(year - 1)]] }, year_ = ({ taxYear, ...x }: Record<string, unknown>): object => ({ ...x, taxYear: Number(taxYear) });
  return <>
    {d.asleep && <><p className="say wait">This account is asleep since {date(d.asleep.marked)}. No money can leave it until two people wake it.</p><Act type="sleeping.wake" title="Wake this account" fixed={fixed} fields={[{ name: "how", label: "How the owner got in touch" }]} /></>}
    <h2>Fees and overdrafts</h2>
    <div className="tiles"><Tile label="Overdraft limit" value={d.odLimit ? full(d.odLimit) : "Off"} note={d.consent?.yes ? "Said yes to card overdraft fees" : "No yes for card overdraft fees"} /></div>
    <Table heads={["Number", "Day", "Fee", ">Amount", "Given back"]} rows={d.fees.map((f) => [f.id, date(f.day), `${FEES.find((x) => x[0] === f.kind)?.[1] ?? f.kind}: ${f.about}`, full(f.amount), f.back ? date(f.back) : ""])} />
    <Act type="fee.back" title="Give a fee back" fields={[{ name: "fee", label: "Number of the fee above", kind: "number" }, { name: "why", label: "Why" }]} />
    <Act type="fee.back-alone" title="Set how much one person may give back alone" fields={[{ name: "amount", label: "Each day, 0 for a second person every time", kind: "money" }]} />
    <Act type="fee.charge" title="Charge for copies or a paper statement" fixed={fixed} fields={[{ name: "kind", label: "Fee", kind: "choice", options: [["copy", "Copies"], ["statement", "Paper statement"]] }, { name: "about", label: "For what" }]} />
    {d.flags.paper && d.flags.paper_day && <p className="note">Paper statements were turned on by {d.flags.paper_by} on {date(d.flags.paper_day)}.</p>}
    {d.flags.student && d.flags.student_day && <p className="note">The student flag was set by {d.flags.student_by} on {date(d.flags.student_day)}.</p>}
    <Act type="account.flag" title="Paper statements and students" fixed={fixed} fields={[{ name: "paper", label: "Sends paper statements", kind: "check", value: d.flags.paper ? "yes" : "" }, { name: "student", label: "The owner is a student", kind: "check", value: d.flags.student ? "yes" : "" }]} />
    <Act type="overdraft.set" title="Set the overdraft limit" fixed={fixed} fields={[{ name: "limit", label: "Limit, 0 for none", kind: "money" }]} />
    <Act type="overdraft.consent" title="Record the customer's yes or no for card overdrafts" fixed={fixed} shape={({ yes, ...x }) => ({ ...x, yes: yes === "yes" })} fields={[{ name: "yes", label: "Answer", kind: "choice", options: [["yes", "Yes"], ["no", "No"]] }, { name: "way", label: "How they said it", kind: "choice", options: [["window", "At the window"], ["online", "Online"], ["mail", "By mail"], ["phone", "By phone"]] }]} />
    {d.losses.length > 0 && <p>Written off: {d.losses.map((l) => `${full(l.amount)} on ${date(l.day)}, paid back ${full(l.recovered)}`).join("; ")}.</p>}

    {d.ira && <><h2>Retirement account ({d.ira.kind})</h2>
      <Table heads={["Tax year", ">Limit for the person", ">Put in", "Money can count until"]} rows={d.ira.limits.map((l) => [l.year, full(l.limit), full(l.put), date(l.until)])} />
      {d.ira.forced && <p className="say wait">This year {full(d.ira.forced.must)} must be paid out, by {date(d.ira.forced.due)}. Paid so far: {full(d.ira.forced.taken)}.</p>}
      <p>Tax held back: {d.ira.withhold}%. Payouts go to: {d.ira.payout_to ?? "not chosen"}. Value at the end of last year: {d.ira.prior_value === null ? "not known" : full(d.ira.prior_value)}.</p>
      <Table heads={["Day", "In or out", "Tax year", ">Amount", "Code", ">Tax held"]} rows={d.ira.moves.map((m) => [date(m.day), m.way === "in" ? "In" : "Out", m.tax_year, full(m.amount), m.code ?? "", full(m.withheld)])} />
      <Act type="ira.put" title="Put money in" fixed={fixed} shape={year_} fields={[amount, years]} />
      <Act type="ira.take" title="Take money out" fixed={fixed} fields={[amount, { name: "reason", label: "Reason", kind: "choice", options: [["normal", "Normal, age 59 and a half or more"], ["early", "Early"], ["exception", "Early, with an exception"], ["disability", "Disability"], ["death", "The owner died"]] }, { name: "beneficiary", label: "If the owner died: customer number of who gets the money", optional: true }, { name: "to", label: "To account (empty for cash)", optional: true }, { name: "withhold", label: "Tax to hold back, percent", kind: "number", optional: true }]} />
      <Act type="ira.setup" title="Tax, payout account and last year's value" fixed={fixed} fields={[{ name: "withhold", label: "Tax to hold back, percent", kind: "number", optional: true }, { name: "payoutTo", label: "Payout account", optional: true }, { name: "priorValue", label: "Value at the end of last year", kind: "money", optional: true }]} /></>}

    {d.info.trust && <><h2>Clients' parts</h2>
      <Table heads={["Client", ">Part"]} rows={[...d.clients.map((c) => [c.name, full(c.balance)]), [<b>All together, the same as the balance</b>, <b>{full(d.clients.reduce((t, c) => t + c.balance, 0))}</b>]]} />
      <Table heads={["Day", "Client", "What", ">In or out"]} rows={d.trustLines.map((l) => [date(l.day), l.name, l.what, full(l.amount)])} />
      <Act type="trust.client" title="Add a client" fixed={fixed} fields={[{ name: "name", label: "Name" }]} />
      <Act type="trust.in" title="Money in for a client" shape={numbers} fields={[client, amount]} />
      <Act type="trust.out" title="Money out for a client" shape={numbers} fields={[client, amount, { name: "why", label: "Why" }]} /></>}

    {d.analysis.length > 0 && <><h2>Monthly analysis</h2><Table heads={["Month", ">Average balance", ">Items", ">Cost", ">Credit for the balance", ">Charged"]} rows={d.analysis.map((a) => [a.month, full(a.avg_balance), a.items, full(a.charges), full(a.credit), full(a.fee)])} /></>}

    <p><button className="link" onClick={() => setOpen(!open)}>{open ? "Hide" : "Show"} signers, nightly moves and more</button></p>
    {(open || d.signers.length > 0 || d.sweep || d.info.payout) && <>
      <h2>Signers</h2>
      <Table heads={["Number", "Signer", ">May sign up to"]} rows={d.signers.map((s) => [s.id, s.name, full(s.limit_amount)])} />
      {d.twoAbove !== null && <p>Above {full(d.twoAbove)}, two must sign.</p>}
      {d.slips.length > 0 && <Table heads={["Signed today", ">Amount", "Used"]} rows={d.slips.map((s) => [s.signers, full(s.amount), s.used ? "Yes" : "Not yet"])} />}
      {d.signers.length > 0 && <Act type="slip.sign" title="Record who signed for a payment" fixed={fixed} shape={numbers} fields={[amount, signer("signer", "Signer"), signer("second", "Second signer", true)]} />}
      <Act type="signer.add" title="Add a signer" fixed={fixed} fields={[{ name: "name", label: "Name" }, { name: "limit", label: "May sign up to", kind: "money" }]} />
      <Act type="signer.remove" title="Remove a signer" fields={[{ name: "signer", label: "Number of the signer", kind: "number" }]} />
      <Act type="signer.two" title="Set when two must sign" fixed={fixed} fields={[{ name: "above", label: "Two must sign above", kind: "money" }]} />
      <h2>Move spare money each night</h2>
      {d.sweep && <p>Above {full(d.sweep.target)} the money moves to <Link page="people" id={d.sweep.other}>{d.sweep.other}</Link>{d.sweep.refill ? ", and comes back when the balance is below that" : ""}.</p>}
      <Act type="sweep.set" title="Set a nightly move" fixed={fixed} fields={[{ name: "other", label: "Other account of the same owner" }, { name: "target", label: "Balance to keep here", kind: "money" }, { name: "refill", label: "Also move money back when below", kind: "check" }]} />
      <Act type="sweep.off" title="Stop the nightly move" fixed={fixed} fields={[]} />
      {d.info.payout && <><p>This club pays out on {d.info.payout.replace("-", "/")} to {d.club?.payout_to ?? "no account yet"}.</p><Act type="club.target" title="Choose where the club pays out" fixed={fixed} fields={[{ name: "to", label: "Account number" }]} /></>}
    </>}
  </>;
}

/** Actions that open special accounts start on the customer's page. */
function CustomerMore({ id }: { id: string }): ReactNode {
  const { me } = useApp(), { data: d } = useBank<{ rows: Kind[] }>("kinds");
  if (!d) return null;
  const of = (f: (k: Kind) => boolean): Field => ({ name: "product", label: "Kind", kind: "choice", options: d.rows.filter((k) => k.active && f(k)).map((k) => [k.id, k.name]) }), year = Number(me.day.slice(0, 4)), fixed = { customer: id, from: "cash" };
  return <>
    {d.rows.some((k) => k.ira) && <Act type="ira.open" title="Open a retirement account" fixed={fixed} shape={({ taxYear, ...x }) => ({ ...x, taxYear: Number(taxYear) })} fields={[of((k) => !!k.ira), { ...amount, label: "First money, in cash" }, { name: "taxYear", label: "Tax year", kind: "choice", options: [[String(year), String(year)], [String(year - 1), String(year - 1)]] }, { name: "payoutTo", label: "Account for payouts", optional: true }]} />}
    {d.rows.some((k) => k.trust) && <Act type="trust.open" title="Open a lawyer trust account" fixed={fixed} fields={[of((k) => k.trust), { ...amount, label: "First client money, in cash" }, { name: "client", label: "Name of the first client" }]} />}
  </>;
}

export default webArea({
  id: "products",
  pages: [
    { id: "kinds", group: "Customers", name: "Kinds of account and fees", asks: "What kinds of account are there, and what do they cost?", view: Kinds,
      explain: () => ({ what: "Every kind of account with its rate, its smallest balance, who may have it, and its fees.", why: "These terms are a promise to customers. A worse term needs a letter 30 days before.", go: "Enter as a manager and make a kind from a ready-made one. A second manager says yes.", words: [["Yield", "What a rate pays in a year, when each month's interest also earns interest."], ["Rates by balance", "A larger balance can earn a higher rate."], ["COLTAF", "Interest from money that lawyers hold for clients goes to a Colorado foundation."], ["IRA", "A retirement account with tax rules."]] }) },
    { id: "overdrawn", group: "Customers", name: "Accounts below zero", asks: "Who spent more than they had?", view: Overdrawn, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"],
      explain: () => ({ what: "Each account below zero, for how many days, and the ones that were written off.", why: "An overdraft is a loan. If it is not paid back in 60 days, it is a loss.", go: "Open an account in the list and look at its fees.", words: [["Overdraft", "A payment larger than the balance, that the bank pays anyway."], ["Written off", "Counted as a loss in the books. The customer still owes it."]] }) },
    { id: "sleeping", group: "Safety and rules", name: "Sleeping accounts", asks: "Whose money has nobody touched in a long time?", view: Sleeping, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"],
      explain: () => ({ what: "Accounts with no sign from the owner, and money that Colorado law counts as abandoned.", why: "Sleeping accounts are a target for thieves. After five years the law sends the money to the state.", go: "Enter as a teller and wake an account. A manager says yes.", words: [["Unclaimed property", "Money whose owner has not been heard from for years. The state keeps it for them."], ["Asleep", "Locked until two people open it again."]] }) },
  ],
  actions: { "product.make": "Make a kind of account", "product.change": "Change the terms of a kind", "product.tiers": "Set rates by balance", "fee.set": "Set a fee", "fee.charge": "Charge a fee", "fee.back": "Give a fee back", "fee.back-alone": "Set how much one person may give back alone", "account.flag": "Paper statements and students", "overdraft.set": "Set an overdraft limit", "overdraft.consent": "Card overdraft answer", "overdraft.recover": "Money for a written-off overdraft", "payment.decide": "Pay or send back a waiting payment", "sleeping.wake": "Wake a sleeping account", "sleeping.old": "Bring over last activity", "unclaimed.letter": "Letter about unclaimed money", "unclaimed.report": "Report unclaimed money", "unclaimed.pay": "Pay the state", "ira.open": "Open a retirement account", "ira.put": "Retirement money in", "ira.take": "Retirement payout", "ira.setup": "Retirement settings", "signer.add": "Add a signer", "signer.remove": "Remove a signer", "signer.two": "When two must sign", "slip.sign": "Record signatures", "analysis.price": "Business analysis prices", "trust.open": "Open a trust account", "trust.client": "Add a trust client", "trust.in": "Trust money in", "trust.out": "Trust money out", "sweep.set": "Set a nightly move", "sweep.off": "Stop a nightly move", "club.target": "Club payout account" },
  account: AccountMore,
  customer: CustomerMore,
});
