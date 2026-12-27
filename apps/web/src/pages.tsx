import { Decline } from "./areas/origination.tsx";
import { useState } from "react";
import type { ReactNode } from "react";
import { ApiError, call, date, full, newKey, pct, rate, short, useData } from "./api.ts";
import type { Outcome } from "./api.ts";
import { Act, Bars, Decide, Find, ICON, Link, Load, More, Table, Tile, useApp, useBank } from "./parts.tsx";
import type { Field } from "./parts.tsx";
import { AREAS } from "./areas/index.ts";
import { planFields, planShape } from "./areas/plans.tsx";
import { Password } from "./areas/access.tsx";
import { ACTION as CORE } from "./words.ts";
import type { Page } from "./words.ts";
import { NAICS, naicsLabel } from "./naics.ts";
import { keepReason, keptReason } from "./reasons.ts";

/** The plain names of all actions, with those of the areas. */
const ACTION: Record<string, string> = Object.assign({}, CORE, ...AREAS.map((a) => a.actions ?? {})) as Record<string, string>;
const Extra = ({ on, id }: { on: "customer" | "account" | "loan"; id: string }): ReactNode => AREAS.map((a) => { const V = a[on]; return V && <V key={a.id} id={id} />; });
interface Finding { id: string; name: string; plain: string; now: string; limit: string; status: "pass" | "watch" | "fail"; cite: string; url: string }
interface Totals { assets: number; deposits: number; loans: number; reserve: number; ownersMoney: number; income: number; costs: number; result: number }
interface TodayData { day: string; totals: Totals; months: { month: string; result: number }[]; findings: Finding[]; late: number; loans: number; proof: string[]; deposits: number; customers: number; waiting: number; asked: number; offered: number; todo: { text: string; page: string; id?: string; bad?: boolean }[] }
const monthName = (m: string): string => new Date(`${m}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "short", timeZone: "UTC" });
const signed = (c: number): string => (c >= 0 ? "+" : "") + short(c);

export function Today(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<TodayData>("today");
  if (!d) return <Load error={error} />;
  const notOk = d.findings.filter((f) => f.status !== "pass"), open = d.waiting + d.asked + d.offered;
  return <>
    <div className="tiles"><Tile label="Everything it owns" value={short(d.totals.assets)} /><Tile label="Deposits it holds" value={short(d.totals.deposits)} note={`${d.deposits.toLocaleString()} accounts`} /><Tile label="Loans" value={short(d.totals.loans)} note={`${d.loans.toLocaleString()} loans`} /><Tile label={`Result in ${d.day.slice(0, 4)}`} value={signed(d.totals.result)} note={`${d.totals.result >= 0 ? "It earned money" : "It lost money"}${me.bank.kind === "cu" || me.bank.kind === "city" ? "" : ", before tax"}`} /></div>
    <div className="cols"><section><h2>Needs a person</h2><ul className="todo">
      <li><b className={d.proof.length ? "fail" : "pass"}>{d.proof.length ? ICON.fail : ICON.pass}</b><div>{d.proof[0] ?? "The books match. Every account and loan adds up to the totals."}<Link page="books">See the books</Link></div></li>
      <li><b className={open ? "watch" : "pass"}>{open ? ICON.watch : ICON.pass}</b><div>{open ? `${open} ${open === 1 ? "thing waits" : "things wait"} for a second person.` : "Nothing waits for a second person."}<Link page="approvals">See what waits</Link></div></li>
      {notOk.map((f) => <li key={f.id}><b className={f.status}>{ICON[f.status]}</b><div>{f.name}: {f.now}<Link page="rules">See the rule</Link></div></li>)}
      <li><b className={d.late ? "watch" : "pass"}>{d.late ? ICON.watch : ICON.pass}</b><div>{d.late ? `${d.late} ${d.late === 1 ? "loan has" : "loans have"} a late payment.` : "No loan has a late payment."}{d.late > 0 && <Link page="loans" id="late">See the loans</Link>}</div></li>
      {d.todo.map((x) => <li key={x.text}><b className={x.bad ? "fail" : "watch"}>{x.bad ? ICON.fail : ICON.watch}</b><div>{x.text}<Link page={x.page} {...(x.id ? { id: x.id } : {})}>Open it</Link></div></li>)}
    </ul></section>
    <section><h2>Earned or lost each month</h2><Bars values={d.months.map((m) => m.result)} names={d.months.map((m) => monthName(m.month))} tips={d.months.map((m) => m.month)} label="Result for each month" />
      <p className="note">The pretend days begin on September 26, 2026. The first and last months are not full months.</p>
      <details><summary>See these numbers as a table</summary><Table className="bk" heads={["Month", ">Result"]} rows={d.months.map((m) => [m.month, full(m.result)])} /></details></section></div>
  </>;
}

interface DepositLine { id: string; number: string; holder: string; product_name: string; balance: number; status: string; total: number }
interface Product { id: string; name: string; type: string; rate: string; yield: string; min_balance: number; way: string | null; tiers: { floor: number; rate: string; low: string; high: string }[] }
export function People({ id }: { id: string }): ReactNode {
  return id.startsWith("A-") ? <Account id={id} /> : id.startsWith("C-") ? <Customer id={id} /> : <Accounts />;
}
function Accounts(): ReactNode {
  const { me, go } = useApp(), [find, setFind] = useState(""), [skip, setSkip] = useState(0), [by, setBy] = useState<"deposits" | "customers">("deposits");
  const q = `?find=${encodeURIComponent(find)}&skip=${skip}`, a = useBank<{ rows: DepositLine[] }>(`deposits${q}`), c = useBank<{ rows: { id: string; name: string; kind: string; since: string; deposits: number; loans: number; total: number }[] }>(`customers${q}`), p = useBank<Product[]>("products");
  const kinds: [string, string][] = (p.data ?? []).map((x) => [x.id, x.tiers.length ? `${x.name}, ${x.tiers.map((t) => `${t.rate}%`).join("/")} by balance` : `${x.name}, ${x.rate}%`]), city = me.bank.kind === "city";
  return <>
    <Act type="customer.add" title={`Add a ${me.bank.kind === "cu" ? "person who wants to join" : "customer"}`} button="Add" fields={[{ name: "name", label: "Name" }, { name: "kind", label: "Kind", kind: "choice", options: city ? [["business", "Business"], ["nonprofit", "Nonprofit"], ["government", "Government"]] : [["person", "Person"], ["business", "Business"], ["nonprofit", "Nonprofit"], ["government", "Government"]] }, { name: "taxId", label: "Tax number, made up, nine digits", optional: true }, { name: "born", label: "Birth date", kind: "date", optional: true }, { name: "address", label: "Address", optional: true }, { name: "phone", label: "Phone", optional: true }, { name: "email", label: "Email", optional: true }, { name: "naics", label: "Kind of business (NAICS two-digit sector), for a business", kind: "choice", options: [["", "Not known or not a business"], ...NAICS], optional: true }, { name: "linkedTo", label: "Counts together with customer number", optional: true }, { name: "insider", label: "Insider (director, officer or large owner)", kind: "check" }]} />
    {p.data && <Act type="deposit.open" title="Open an account" fields={[{ name: "customer", label: "Customer number, like C-00012" }, { name: "product", label: "Kind of account", kind: "choice", options: kinds }, { name: "amount", label: "First deposit, in cash", kind: "money" }]} fixed={{ from: "cash" }} />}
    <div className="law"><div className="seg" role="group" aria-label="List"><button aria-pressed={by === "deposits"} onClick={() => { setBy("deposits"); setSkip(0); }}>Accounts</button><button aria-pressed={by === "customers"} onClick={() => { setBy("customers"); setSkip(0); }}>People and businesses</button></div></div>
    {p.data && <Act type="product.rate" title="Set a new deposit rate" fields={[{ name: "product", label: "Kind of account", kind: "choice", options: kinds }, { name: "rate", label: "New rate, percent" }, { name: "from", label: "From", kind: "date" }]} />}
    <Find label="Find a name or number" value={find} set={(v) => { setFind(v); setSkip(0); }} />
    {by === "deposits" ? a.data ? <><Table heads={["Account", me.bank.kind === "cu" ? "Member" : "Customer", "Kind", ">Balance"]} rows={a.data.rows.map((x) => [<Link page="people" id={x.id}>{x.id}</Link>, x.holder, x.product_name + (x.status === "closed" ? ", closed" : ""), full(x.balance)])} /><More skip={skip} total={a.data.rows[0]?.total ?? 0} set={setSkip} /></> : <Load error={a.error} />
      : c.data ? <><Table heads={["Number", "Name", "Since", ">Accounts", ">Loans"]} rows={c.data.rows.map((x) => [<button className="link" onClick={() => go("people", x.id)}>{x.id}</button>, x.name, date(x.since), x.deposits, x.loans])} /><More skip={skip} total={c.data.rows[0]?.total ?? 0} set={setSkip} /></> : <Load error={c.error} />}
  </>;
}
interface LoanLine { id: string; customer: string; borrower: string; purpose: string; status: string; rate: string; amount: number; owed: number; daysLate: number; shared: boolean; ownPart: number }
const LOAN_STATUS: Record<string, string> = { asked: "Waits for a yes", approved: "Approved, not paid out", declined: "Not made", active: "On time", paid: "Paid in full", lost: "Written off" };
const loanState = (l: LoanLine): ReactNode => (l.daysLate > 0 ? <span className="tag watch">{l.daysLate} days late</span> : LOAN_STATUS[l.status]);
const askFields = (dueDay = "10"): Field[] => [{ name: "purpose", label: "What it is for" }, { name: "amount", label: "Amount", kind: "money" }, { name: "rate", label: "Rate, percent", value: "6.5" }, { name: "count", label: "Number of monthly payments", kind: "number", value: "60" }, { name: "dueDay", label: "Day of the month, 1 to 28", kind: "number", value: dueDay }, ...planFields];
function Customer({ id }: { id: string }): ReactNode {
  const { go, me } = useApp(), { data: c, ask } = useReasoned<{ id: string; name: string; kind: string; tax_last4: string | null; born: string | null; email: string | null; naics: string | null; insider: boolean; address: string | null; phone: string | null; since: string; linked_to: string | null; deposits: DepositLine[]; loans: LoanLine[] }>(`customers/${id}`, id);
  const partners = me.bank.partners;
  if (!c) return ask;
  return <><button className="back" onClick={() => go("people")}>Back to the list</button><h2>{c.name}</h2>
    <dl className="facts"><div><dt>Number</dt><dd>{c.id}</dd></div><div><dt>Here since</dt><dd>{date(c.since)}</dd></div><div><dt>Tax number</dt><dd>{c.tax_last4 ? `ends in ${c.tax_last4}` : "none"}</dd></div><div><dt>Address</dt><dd>{c.address ?? "none"}</dd></div><div><dt>Phone</dt><dd>{c.phone ?? "none"}</dd></div><div><dt>Email</dt><dd>{c.email ?? "none"}</dd></div><div><dt>Born</dt><dd>{c.born ? date(c.born) : "none"}</dd></div>{c.kind === "business" && <div><dt>Kind of business (NAICS)</dt><dd>{naicsLabel(c.naics)}</dd></div>}{c.insider && <div><dt>Insider</dt><dd>Yes</dd></div>}{c.linked_to && <div><dt>Counts together with</dt><dd><Link page="people" id={c.linked_to}>{c.linked_to}</Link></dd></div>}</dl>
    <h2>Accounts</h2><Table heads={["Account", "Kind", ">Balance"]} rows={c.deposits.map((x) => [<Link page="people" id={x.id}>{x.id}</Link>, x.product_name + (x.status === "closed" ? ", closed" : ""), full(x.balance)])} />
    <h2>Loans</h2><Table heads={["Loan", "For", "State", ">Still owed"]} rows={c.loans.map((l) => [<Link page="loans" id={l.id}>{l.id}</Link>, l.purpose, loanState(l), full(l.owed)])} />
    <Act type="loan.ask" title="Write a loan application" button="Send it" fixed={{ customer: id }} fields={askFields()} shape={planShape} />
    <Act type="loan.ask" title="Write an application for a shared loan" button="Send it" fixed={{ customer: id }} fields={[...askFields("15"), { name: "lender", label: "Partner", kind: "choice", options: partners.map((p) => [p.id, p.name]) }, { name: "part", label: "The partner's part", kind: "money" }]} shape={({ lender, part, ...x }) => planShape({ ...x, parts: [{ lender, amount: part }] })} />
    <Extra on="customer" id={id} />
  </>;
}
interface Line { entry: number; day: string; memo: string; kind: string; amount: number; balance: number }
function Account({ id }: { id: string }): ReactNode {
  const { go, me } = useApp(), [from, setFrom] = useState(""), { data: d, ask } = useReasoned<DepositLine & { customer: string; type: string; opened: string; matures: string | null; available: number; held: number; statement: { from: string; to: string; opening: number; closing: number; lines: Line[] }; fees: { overdraft: { period: number; year: number }; returned: { period: number; year: number } }; holds: { amount: number; until: string }[]; owners: { id: string; name: string; role: string }[] }>(`deposits/${id}${from ? `?from=${from}` : ""}`, id);
  if (!d) return ask;
  const fixed = { deposit: id }, amount: Field = { name: "amount", label: "Amount", kind: "money" }, open = d.status === "open", cert = d.type === "certificate", first = `${me.day.slice(0, 4)}-01-01`;
  return <><button className="back" onClick={() => go("people")}>Back to the list</button><h2>{d.holder}, {d.product_name}</h2>
    <div className="tiles"><Tile label="Balance" value={full(d.balance)} /><Tile label="Can leave today" value={full(d.available)} note={cert ? `It ends on ${date(d.matures)}` : d.held ? `${full(d.held)} is on hold` : undefined} /><Tile label="Account number" value={d.number} /><Tile label="Opened" value={date(d.opened)} note={open ? undefined : "Closed"} /></div>
    <p>Main owner: <Link page="people" id={d.customer}>{d.customer}</Link>{d.owners.map((o) => <span key={o.id}>. {o.name}: {o.role === "joint" ? "also an owner" : "gets the money if the owner dies"}</span>)}</p>
    {open && !cert && <><Act type="cash.in" title="Put cash in" fixed={fixed} fields={[amount]} /><Act type="cash.out" title="Take cash out" fixed={fixed} fields={[amount]} /><Act type="check.in" title="Put a check in" fixed={fixed} fields={[amount]} /><Act type="move" title="Move money to another account here" fixed={{ from: id }} fields={[{ name: "to", label: "To account, like A-00012" }, amount]} />
      <Act type="transfer.send" title="Send money to another bank" fixed={fixed} fields={[{ name: "name", label: "Name of the person" }, { name: "routing", label: "Routing number", value: "990000990" }, { name: "account", label: "Their account number" }, { name: "type", label: "Kind", kind: "choice", options: [["checking", "Checking"], ["savings", "Savings"]] }, amount, { name: "sameDay", label: "Send it the same day", kind: "check" }]} /></>}
    {open && <><Act type="deposit.owner" title="Add an owner" fixed={fixed} fields={[{ name: "customer", label: "Customer number" }, { name: "role", label: "As", kind: "choice", options: [["joint", "A second owner"], ["beneficiary", "A person who gets the money if the owner dies"]] }]} /><Act type="deposit.close" title="Close this account" fixed={fixed} fields={[]} /></>}
    <h2>Statement from {date(d.statement.from)} to {date(d.statement.to)}</h2><p>It began with {full(d.statement.opening)}. {!from && <button className="link" onClick={() => setFrom(first)}>Show the whole year</button>}</p>
    <div className="tiles"><Tile label="Overdraft fees in this statement" value={full(d.fees.overdraft.period)} note={`${full(d.fees.overdraft.year)} this year to ${date(d.statement.to)}`} /><Tile label="Returned item fees in this statement" value={full(d.fees.returned.period)} note={`${full(d.fees.returned.year)} this year to ${date(d.statement.to)}`} /></div>
    <Table heads={["Day", "What happened", ">In or out", ">Balance", ""]} rows={[...d.statement.lines].reverse().map((l) => [date(l.day), l.memo, full(l.amount), full(l.balance), <Link page="books" id={`entry-${l.entry}`}>Entry {l.entry}</Link>])} />
    {d.holds.length > 0 && <><h2>On hold</h2><Table heads={["Free on", ">Amount"]} rows={d.holds.map((h) => [date(h.until), full(h.amount)])} /></>}
    <Extra on="account" id={id} />
  </>;
}

export function Loans({ id }: { id: string }): ReactNode { return id.startsWith("L-") ? <OneLoan id={id} /> : <LoanList late={id === "late"} />; }
function LoanList({ late: start }: { late: boolean }): ReactNode {
  const [find, setFind] = useState(""), [skip, setSkip] = useState(0), [late, setLate] = useState(start), { data: d, error } = useBank<{ rows: LoanLine[]; total: number }>(`loans?find=${encodeURIComponent(find)}&skip=${skip}${late ? "&late=1" : ""}`);
  return <><p className="note">To write a new application, open the customer on the Accounts page. Enter as a lender first.</p>
    <Find label="Find a borrower, a number or a purpose" value={find} set={(v) => { setFind(v); setSkip(0); }} /><label className="check"><input type="checkbox" checked={late} onChange={(e) => { setLate(e.target.checked); setSkip(0); }} />Only late loans</label>
    {d ? <><Table heads={["Loan", "Borrower", "For", "State", ">Rate", ">Still owed"]} rows={d.rows.map((l) => [<Link page="loans" id={l.id}>{l.id}</Link>, l.borrower, l.purpose + (l.shared ? ", shared" : ""), loanState(l), rate(l.rate), full(l.owed)])} /><More skip={skip} total={d.total} set={setSkip} /></> : <Load error={error} />}</>;
}
const COLOR = ["s1", "s2", "s3", "s4"];
const Share = ({ parts }: { parts: { name: string; amount: number; status?: string }[] }): ReactNode => { const all = parts.reduce((t, p) => t + p.amount, 0); return <><div className="sharebar" aria-hidden="true">{parts.map((p, i) => <i key={i} className={COLOR[i]} style={{ flex: p.amount }} />)}</div><ul className="legend">{parts.map((p, i) => <li key={i}><i className={COLOR[i]} />{p.name}<b>{short(p.amount)}, {pct(p.amount / all, 0)}{p.status === "asked" ? ", not answered yet" : p.status === "declined" ? ", said no" : ""}</b></li>)}</ul></>; };
const Checks = ({ checks }: { checks: Finding[] | null }): ReactNode => <ul className="todo">{(checks ?? []).map((f) => <li key={f.id}><b className={f.status}>{ICON[f.status]}</b><div>{f.name}: {f.now}. The limit is {f.limit}. <a href={f.url} target="_blank" rel="noopener noreferrer">{f.cite}</a></div></li>)}</ul>;
interface LoanData extends LoanLine { apr: string; fee: number; autopay: string | null; asked: string; checks: Finding[] | null; matures: string; interest: number; payoff: number; next: { due: string; amount: number; paid: number } | null; plan: { due: string; amount: number; left: number }[]; owners: { name: string; amount: number; now: number; status: string }[]; events: { n: number; day: string; type: string; data: { amount?: number; rate?: string }; undone: boolean; entry: number | null }[]; state: { fees: number; stopped: boolean; interestPaid: number; recovered: number; lost: number } | null }
const EVENT: Record<string, string> = { pay: "Payment", rate: "New rate", waive: "Fee taken off", resume: "Interest counts again", lose: "Written off", undo: "Undo", draw: "Step paid out", sell: "Part sold" };
function OneLoan({ id }: { id: string }): ReactNode {
  const { go } = useApp(), { data: l, ask } = useReasoned<LoanData>(`loans/${id}`, id);
  if (!l) return ask;
  const fixed = { loan: id }, live = l.status === "active";
  return <><button className="back" onClick={() => go("loans")}>Back to all loans</button><h2>{l.borrower}, {l.purpose}</h2>
    <p>{live ? (l.daysLate ? `The payment is ${l.daysLate} days late.` : "Payments are on time.") : LOAN_STATUS[l.status]} The borrower is <Link page="people" id={l.customer}>{l.customer}</Link>.{l.autopay && <> Payments come from <Link page="people" id={l.autopay}>{l.autopay}</Link>.</>}</p>
    <div className="tiles"><Tile label="Still owed" value={full(l.owed)} note={`It began here with ${full(l.amount)}`} /><Tile label="Next payment" value={l.next ? full(l.next.amount - l.next.paid) : "None"} note={l.next ? `Due ${date(l.next.due)}` : undefined} /><Tile label="Pay it all today" value={full(l.payoff)} note={`With ${full(l.interest)} interest${l.state?.fees ? ` and ${full(l.state.fees)} late fees` : ""}`} /><Tile label="Rate" value={`${Number(l.rate).toFixed(2)}%`} note={`APR ${Number(l.apr).toFixed(2)}%. Ends ${date(l.matures)}`} /></div>
    {l.state?.stopped && <p className="say wait">This loan is very late. Its interest no longer counts as income.</p>}{l.state?.stopped && <Act type="loan.resume" title="Count the interest again" fixed={fixed} fields={[]} />}
    {l.owners.length > 0 && <section><h2>Who holds this loan</h2><Share parts={l.owners} /></section>}
    {live && <><Act type="loan.pay" title="Take a payment" fixed={fixed} fields={[{ name: "amount", label: "Amount", kind: "money", ...(l.next ? { value: ((l.next.amount - l.next.paid) / 100).toFixed(2) } : {}) }, { name: "from", label: "From cash, or an account like A-00012", value: "cash" }, { name: "principalOnly", label: "Only make the loan smaller", kind: "check" }]} /><Act type="loan.autopay" title="Pay from an account each month" fixed={fixed} fields={[{ name: "deposit", label: "Account" }]} />{!l.owners.length && <Act type="loan.rate" title="Change the rate" fixed={fixed} fields={[{ name: "rate", label: "New rate, percent" }, { name: "why", label: "Reason, only for an insider when no loan compares", optional: true }]} />}<Act type="loan.waive" title="Take off a late fee" fixed={fixed} fields={[{ name: "amount", label: "Amount", kind: "money" }]} /><Act type="loan.lose" title="Write off this loan" fixed={fixed} fields={[{ name: "why", label: "Why" }]} /></>}
    {l.status === "lost" && <Act type="loan.pay" title="Take money for a loan that was written off" fixed={{ ...fixed, from: "cash" }} fields={[{ name: "amount", label: "Amount", kind: "money" }]} />}
    {l.status === "asked" && <Act type="loan.decide" title="Say yes to this loan" fixed={{ ...fixed, yes: true }} fields={[{ name: "why", label: "Why", optional: true }]} button="Say yes" />}
    {l.status === "approved" && <Act type="loan.fund" title="Pay out this loan" fixed={fixed} fields={[{ name: "to", label: "To cash, or the borrower's account", value: "cash" }]} />}
    {["asked", "approved"].includes(l.status) && <Act type="loan.cancel" title="Cancel this loan" fixed={fixed} fields={[{ name: "why", label: "Why" }, { name: "by", label: "Who said no", kind: "choice", options: [["bank", "The bank says no"], ["customer", "The customer withdrew"]] }, { name: "signed", label: "The customer signed the withdrawal", kind: "check" }]} />}
    {l.checks && <section><h2>Limits, tested before the yes</h2><Checks checks={l.checks} /></section>}
    <h2>What happened</h2><Table heads={["Number", "Day", "What", ">Amount", ""]} rows={l.events.map((e) => [e.n, date(e.day), <span className={e.undone ? "gone" : ""}>{EVENT[e.type]}{e.data.rate ? ` ${e.data.rate}%` : ""}{e.undone ? " (undone)" : ""}</span>, e.data.amount ? full(e.data.amount) : "", e.entry ? <Link page="books" id={`entry-${e.entry}`}>Entry {e.entry}</Link> : ""])} />
    <Act type="loan.undo" title="Undo something above" fixed={fixed} fields={[{ name: "n", label: "Number in the list", kind: "number" }, { name: "why", label: "Why" }]} />
    {l.plan.length > 0 && <details open><summary>What the rest looks like</summary><Table heads={["Due", ">Payment", ">Left after it"]} rows={l.plan.slice(0, 24).map((p) => [date(p.due), full(p.amount), full(p.left)])} /><p className="note">{l.plan.length > 24 ? `These are the next 24 of ${l.plan.length} payments. ` : ""}Each payment must come on time for this to be true.</p></details>}
    <Extra on="loan" id={id} />
  </>;
}

interface Bought { id: string; leadName: string; borrower: string; purpose: string; rate: string; whole: number; amount: number; status: string; part: { principal: number } | null; checks: Finding[] | null; days_late: number }
const part = { offered: "Waits for an answer", accepted: "We said yes, not paid out", declined: "Not made", active: "Active", paid: "Paid in full", lost: "Written off" } as Record<string, string>;
export function Shared(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<{ ours: (LoanLine & { parts: { name: string; amount: number; status: string }[] })[]; bought: Bought[] }>("shared");
  if (!d) return <Load error={error} />;
  return <><h2>Loans that {me.bank.name} leads</h2>{d.ours.length ? <div className="shared">{d.ours.map((l) => <section key={l.id}><h3><Link page="loans" id={l.id}>{l.borrower}</Link></h3><p className="note">{l.purpose}, {short(l.amount)} in total. {LOAN_STATUS[l.status]}.</p><Share parts={l.parts} /></section>)}</div> : <p>None.</p>}
    <h2>Our parts of loans that others lead</h2><Table heads={["Borrower", "Lead lender", "State", ">Whole loan", ">Our part", ">Still owed to us"]} rows={d.bought.map((b) => [b.borrower, b.leadName, b.days_late ? `${b.days_late} days late` : part[b.status], full(b.whole), full(b.amount), b.part ? full(b.part.principal) : ""])} />
    {d.bought.some((b) => b.status === "offered") && <p><Link page="approvals">An offer waits for an answer</Link></p>}</>;
}
/** The lines that a person can write in by hand. */
const GL_NAME: Record<string, string> = { 1000: "Cash", 1290: "Set aside for bad loans", 3000: "Owners' money", 4100: "Fees", 5100: "Staff", 5110: "Computer systems", 5120: "Other running costs", 5200: "Bad loans" };
const sayInput = (x: Record<string, unknown>): string => Object.entries(x).map(([k, v]) => `${({ amount: "amount", deposit: "account", why: "why", loan: "loan", memo: "note", from: "from", to: "to", rate: "rate", name: "name", lines: "lines", id: "rule", value: "new number (money in cents)", part: "part", entry: "entry", product: "kind of account", card: "card", case: "case", auths: "payments", atm: "cash machine top or limit (cents)", shop: "shop top or limit (cents)", online: "online top or limit (cents)", wire: "wire", instant: "instant payment", payment: "payment", payee: "payee", plan: "repeat payment", calledBy: "who called", number: "number called", reply: "pretend reply" } as Record<string, string>)[k] ?? k}: ${k === "amount" ? full(v as number) : k === "lines" ? (v as { account: string; amount: number }[]).map((l) => `${GL_NAME[l.account] ?? l.account} ${full(l.amount)}`).join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v)}`).join(", ");
export function Approvals(): ReactNode {
  const app = useApp(), { data: d, error } = useBank<{ staff: { id: string; name: string; role: string; made_by: string }[]; waiting: { key: string; type: string; input: Record<string, unknown>; why: string; made_by: string; name: string; detail?: string | null }[]; loans: (LoanLine & { askedBy: string; checks: Finding[] | null })[]; offers: Bought[] }>("approvals"), a = useBank<{ rows: { key: string; type: string; status: string; why: string | null; error: string | null; day: string; made_by: string; decided_by: string | null; input: Record<string, unknown> }[] }>("actions");
  if (!d) return <Load error={error} />;
  const post = (path: string, body: object): Promise<Outcome> => call<Outcome>(app.url(path), body), cmd = (type: string, input: object): Promise<Outcome> => post("commands", { key: newKey(), type, input }), boss = app.me.role === "manager";
  const none = !d.waiting.length && !d.staff.length && !d.loans.length && !d.offers.length, ST: Record<string, string> = { done: "Done", waiting: "Waits", refused: "Refused by a rule", declined: "A person said no" };
  return <>{none && <section><p>Nothing waits. Good.</p></section>}
    {!app.me.decides.length && !none && <p className="say wait">Enter as a manager to answer.</p>}
    <div className="stack">{d.staff.map((s) => <section key={s.id}><h2>New staff member</h2><p>{s.name} ({s.id}) wants to start as {s.role}. {s.made_by} added this person.</p>{app.me.can.includes("staff.start") && <Link page="staff">Open the staff page</Link>}</section>)}{d.waiting.map((w) => <section key={w.key}><h2>{ACTION[w.type] ?? w.type}</h2><p>{w.detail ?? sayInput(w.input)}</p><p className="note">{w.name} asked for this. {w.why}</p>{app.me.decides.includes(w.type) && (w.made_by === app.me.id ? <p className="note">You asked for this, so another person must answer.</p> : <Decide yes={() => post(`commands/${w.key}/decide`, { yes: true })} no={() => post(`commands/${w.key}/decide`, { yes: false })} />)}</section>)}
      {d.loans.map((l) => <section key={l.id}><h2>Loan for {l.borrower}</h2><p>{l.purpose}, {full(l.amount)} at {rate(l.rate)}{l.shared ? `. Our part is ${full(l.ownPart)}` : ""}. <Link page="loans" id={l.id}>Open {l.id}</Link></p><Checks checks={l.checks} />{boss && <><Act type="loan.decide" title="Say yes" button="Say yes" fixed={{ loan: l.id, yes: true }} fields={[{ name: "why", label: "Why", optional: true }]} /><Decline loan={l.id} /></>}</section>)}
      {d.offers.map((o) => <section key={o.id}><h2>{o.leadName} offers us a part of a loan</h2><p>{o.borrower}, {o.purpose}. The whole loan is {full(o.whole)}. Our part would be {full(o.amount)}, at {Number(o.rate).toFixed(2)}%.</p><Checks checks={o.checks} />{boss && <Decide yes={() => cmd("part.answer", { part: o.id, yes: true })} no={() => cmd("part.answer", { part: o.id, yes: false })} />}</section>)}</div>
    <h2>Everything that people did</h2>{a.data ? <Table heads={["Bank day", "What", "Who", "Second person", "What happened"]} rows={a.data.rows.map((x) => [date(x.day), ACTION[x.type] ?? x.type, x.made_by, x.decided_by ?? "", <>{ST[x.status]}{x.error && <><br /><small>{x.error}</small></>}</>])} /> : <Load error={a.error} />}<p className="note">These are the last 50. No screen can change this list.</p></>;
}
export function Close(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<{ day: string; took_ms: number; facts: Totals & { autopay: number; late: number; transfersSent: number } }[]>("closed");
  return <><section><h2>The bank day is {date(me.day)}</h2>{me.can.includes("day.close") ? <Act key={me.day} open type="day.close" title={`Close ${date(me.day)}`} fixed={{ day: me.day }} fields={[]} button="Close the day" /> : <p>Only a manager can close the day. Enter as a manager at the top.</p>}<p className="note">Each institution has its own day. If you close one, close the others too, so that shared loans move together.</p></section>
    <h2>Days that are closed</h2>{d ? <Table heads={["Day", ">Loan payments collected", ">Late loans", ">Transfers sent", ">Result this year", "Books"]} rows={d.slice(0, 100).map((x) => [date(x.day), x.facts.autopay, x.facts.late, x.facts.transfersSent, full(x.facts.result), <b className="pass">✓ match</b>])} /> : <Load error={error} />}</>;
}

interface Gl { code: string; name: string; group: string; amount: number }
export function Books({ id }: { id: string }): ReactNode { return id.startsWith("entry-") ? <Entry id={id.slice(6)} /> : id ? <GlLine code={id} /> : <AllBooks />; }
function AllBooks(): ReactNode {
  const { data: d, error } = useBank<{ rows: Gl[]; totals: Totals; proof: string[]; sum: number }>("books");
  if (!d) return <Load error={error} />;
  const group = (g: string, title: string, total?: [string, number]): ReactNode => <section><h2>{title}</h2><Table className="bk" heads={["Line", ">Amount"]} rows={[...d.rows.filter((r) => r.group === g && r.amount !== 0).map((r) => [<Link page="books" id={r.code}>{r.name}</Link>, full(r.amount)]), ...(total ? [[<b>{total[0]}</b>, <b>{full(total[1])}</b>]] : [])]} /></section>, sum = (g: string): number => d.rows.filter((r) => r.group === g).reduce((t, r) => t + r.amount, 0);
  return <><section><ul className="todo"><li><b className={d.proof.length ? "fail" : "pass"}>{d.proof.length ? ICON.fail : ICON.pass}</b><div>{d.proof.length ? d.proof.join(" ") : "What it owns equals what it owes plus the owners' money. The program checked this now."}</div></li></ul></section>
    <p className="note">Lines with nothing on them are not shown. All lines are under <Link page="month">Month end and budget</Link>.</p>
    <div className="cols">{group("asset", "What it owns", ["All that it owns", sum("asset")])}<div className="stack">{group("debt", "What it owes", ["All that it owes", sum("debt")])}{group("equity", "Owners' money", ["With this year's result", d.totals.ownersMoney])}</div></div>
    <div className="cols">{group("income", "Earned this year", ["All income", sum("income")])}{group("cost", "Spent this year", ["All costs", sum("cost")])}</div>
    <Act type="books.journal" title="Write in the books by hand, paid from our Fed account" fields={[{ name: "memo", label: "What it is" }, { name: "amount", label: "Amount", kind: "money" }, { name: "what", label: "Kind", kind: "choice", options: [["5120", "Other running costs"], ["5100", "Staff"], ["5110", "Computer systems"], ["4100", "Fees that came in"]] }]} shape={({ memo, amount, what }) => { const a = (what === "4100" ? -1 : 1) * (amount as number); return { memo, lines: [{ account: what, amount: a }, { account: "1005", amount: -a }] }; }} /></>;
}
function GlLine({ code }: { code: string }): ReactNode {
  const { go } = useApp(), [skip, setSkip] = useState(0), b = useBank<{ rows: Gl[] }>("books"), { data: d, error } = useBank<{ rows: { id: number; day: string; memo: string; made_by: string | null; decided_by: string | null; amount: number; undone: boolean }[] }>(`entries?gl=${encodeURIComponent(code)}&skip=${skip}`), me = b.data?.rows.find((r) => r.code === code);
  return <><button className="back" onClick={() => go("books")}>Back to the books</button><h2>{me?.name ?? code}: {me ? full(me.amount) : ""}</h2><p>These are the entries that touch this line. The newest is first.</p>
    {d ? <><Table heads={["Entry", "Day", "What happened", "Who", ">Size of the entry"]} rows={d.rows.map((e) => [<Link page="books" id={`entry-${e.id}`}>{e.id}</Link>, date(e.day), <span className={e.undone ? "gone" : ""}>{e.memo}</span>, `${e.made_by ?? "The program"}${e.decided_by ? `, and ${e.decided_by}` : ""}`, full(e.amount)])} /><p className="yes"><button className="no" disabled={!skip} onClick={() => setSkip(skip - 50)}>Newer</button><button className="no" disabled={d.rows.length < 50} onClick={() => setSkip(skip + 50)}>Older</button></p></> : <Load error={error} />}</>;
}
function Entry({ id }: { id: string }): ReactNode {
  const { go } = useApp(), [why, setWhy] = useState(""), { data: e, error } = useBank<{ id: number; day: string; memo: string; kind: string; undoes: number | null; made_by: string | null; decided_by: string | null; lines: { acct: string; name: string; amount: number }[] }>(`entries/${id}${because(why)}`);
  if (!e) return <AskReason error={error} set={setWhy} />;
  const page = (a: string): Page | null => (a.startsWith("A-") ? "people" : a.startsWith("L-") ? "loans" : null), acct = (a: string): ReactNode => { const p = page(a); return p ? <Link page={p} id={a}>{a}</Link> : a; };
  return <><button className="back" onClick={() => go("books")}>Back to the books</button><h2>Entry {e.id}: {e.memo}</h2><p>{date(e.day)}. {e.made_by ?? "The program"} made it.{e.decided_by ? ` ${e.decided_by} said yes.` : ""}{e.undoes ? <> It undoes <Link page="books" id={`entry-${e.undoes}`}>entry {e.undoes}</Link>.</> : ""}</p>
    <Table heads={["Account", "Line of the books", ">Plus side", ">Minus side"]} rows={[...e.lines.map((l) => [acct(l.acct), l.name, l.amount > 0 ? full(l.amount) : "", l.amount < 0 ? full(-l.amount) : ""]), ...(e.lines.length < 200 ? [[<b>Both sides</b>, "", <b>{full(e.lines.filter((l) => l.amount > 0).reduce((t, l) => t + l.amount, 0))}</b>, <b>{full(-e.lines.filter((l) => l.amount < 0).reduce((t, l) => t + l.amount, 0))}</b>]] : [])]} />{e.lines.length >= 200 && <p className="note">This entry has more lines. These are the 200 largest.</p>}
    <Act type="entry.undo" title="Undo this entry" fixed={{ entry: e.id }} fields={[{ name: "why", label: "Why" }]} /></>;
}
export function Rules(): ReactNode {
  const { data: d, error } = useBank<{ findings: Finding[]; rules: { id: string; from: string; to: string | null; value: string; name: string; plain: string; unit: string; cite: string; url: string; now: boolean }[] }>("rules");
  if (!d) return <Load error={error} />;
  const word = { pass: "OK", watch: "Look at this", fail: "Over the limit" }, show = (v: string, u: string): string => (u === "cents" ? full(Number(v)) : u === "percent" ? `${v}%` : u === "days" ? `${v} business days` : u === "calendar-days" ? `${v} days` : u === "months" || u === "years" ? `${v} ${u}` : u === "number" || u === "text" ? v : "Yes"), ids = [...new Map(d.rules.map((r) => [r.id, r.name]))];
  return <><div className="rules">{d.findings.map((f) => <section key={f.id}><b className={f.status}>{ICON[f.status]} {word[f.status]}</b><h2>{f.name}</h2><p>{f.plain}</p><dl><div><dt>Now</dt><dd>{f.now}</dd></div><div><dt>Limit</dt><dd>{f.limit}</dd></div></dl><a href={f.url} target="_blank" rel="noopener noreferrer">{f.cite}</a></section>)}</div>
    <h2>All numbers that the program uses</h2><Table heads={["Rule", "Number", "From", "To", "Source"]} rows={d.rules.map((r) => [<>{r.name}{r.now ? "" : <small> (not today)</small>}</>, show(r.value, r.unit), date(r.from), r.to ? date(r.to) : "No end", <a href={r.url} target="_blank" rel="noopener noreferrer">{r.cite}</a>])} />
    <p className="note">We read each source in December 2026. “From” is the first day that this program uses the number. It is not the day that the law began. A lawyer has not checked these.</p>
    <Act type="rule.set" title="Change a number from a later day" fields={[{ name: "id", label: "Rule", kind: "choice", options: ids }, { name: "value", label: "New number (money in cents)" }, { name: "from", label: "From", kind: "date" }, { name: "cite", label: "Name of the source" }, { name: "url", label: "Web address of the source" }]} />
    <Act type="app.require" title="Make the numbers a must before a yes" fields={[{ name: "on", label: "A person's loan needs the numbers, the papers and a reason for each exception", kind: "check" }]} /></>;
}
export function Reports({ id }: { id: string }): ReactNode {
  const { go, me } = useApp(), { data: list, error } = useBank<{ id: string; title: string }[]>("reports"), year = `${me.day.slice(0, 4)}-01-01`;
  if (id) return <OneReport id={id} from={year} back={() => go("reports")} />;
  return list ? <Table heads={["Report", ""]} rows={list.map((r) => [<Link page="reports" id={r.id}>{r.title}</Link>, <a href={`/api/${me.bank.id}/reports/${r.id}?csv&from=${year}`}>Save for a spreadsheet</a>])} /> : <Load error={error} />;
}
function OneReport({ id, from, back }: { id: string; from: string; back: () => void }): ReactNode {
  const { data: r, error } = useBank<{ title: string; note: string; heads: string[]; rows: (string | number | null)[][] }>(`reports/${id}?from=${from}`);
  return <><button className="back" onClick={back}>Back to the reports</button>{r ? <><h2>{r.title}</h2><p>{r.note}</p><Table heads={r.heads.map((h) => (h.startsWith("$") ? `>${h.slice(1)}` : h))} rows={r.rows.slice(0, 300).map((row) => row.map((v, i) => (r.heads[i]!.startsWith("$") && typeof v === "number" ? (v === 0 && id === "trial-balance" ? "" : full(v)) : String(v ?? ""))))} />{r.rows.length > 300 && <p className="note">These are the first 300 of {r.rows.length.toLocaleString()}. The saved file has all of them.</p>}</> : <Load error={error} />}</>;
}
export function Leave(): ReactNode {
  const { me } = useApp(), { data: a } = useBank<{ rows: { key: string; type: string; status: string; made_by: string }[] }>("actions"), ready = a?.rows.find((x) => x.type === "export.make" && x.status === "done" && x.made_by === me.id);
  return <><div className="cards"><section><h3>What is in the file</h3><p>Every customer, account, loan, payment and entry in the books. The rules, the staff list and the action log are in it too. It also has the crime checks: sanctions checks, large cash reports with the ID numbers, suspicious activity reports and government name requests. Only the rules officer sees those on the screens. The copy is for the bank itself, so keep it safe. Passwords stay out.</p></section><section><h3>How the next system knows that it is complete</h3><p>The last line counts the rows of each table. It also has a fingerprint of the whole file. We tested this: a copy went into an empty system, and both had the same balances a month later.</p></section></div>
    <h2>Take a full copy</h2><p>The file has every tax number, so two people must agree.</p>
    {me.can.includes("export.make") ? <Act type="export.make" title="Ask for a full copy" fields={[{ name: "why", label: "Why" }]} /> : <p>Only an admin can ask for a copy. Enter as an admin at the top.</p>}
    {ready && me.role === "admin" && <p><a className="go" style={{ display: "inline-block", textDecoration: "none" }} href={`/api/${me.bank.id}/copy/${ready.key}`}>Save the full copy</a></p>}</>;
}
/** The reason goes with the request, and the server keeps it. */
export const because = (why: string): string => (why ? `?reason=${encodeURIComponent(why)}` : "");
/** The kept reason of a record, for a link to one of its files. */
export const reasonOf = (id: string): string => because(keptReason(id));
export function useReasoned<T>(path: string, id: string): { data: T | null; error: ApiError | null; ask: ReactNode } {
  const [, again] = useState(0), why = keptReason(id), { data, error } = useBank<T>(`${path}${why ? `${path.includes("?") ? "&" : "?"}reason=${encodeURIComponent(why)}` : ""}`);
  return { data, error, ask: <AskReason error={error} set={(w) => { keepReason(id, w); again((n) => n + 1); }} /> };
}
export function AskReason({ error, set }: { error: ApiError | null; set: (why: string) => void }): ReactNode {
  if (!error || !error.message.startsWith("Staff account")) return <Load error={error} />;
  return <><h2>Staff account</h2><p className="say wait">{error.message}</p><form className="login" onSubmit={(e) => { e.preventDefault(); set(String(new FormData(e.currentTarget).get("why") ?? "")); }}><label>Why do you need to open it?<input name="why" minLength={5} required /></label><button className="go">Open it</button></form></>;
}
/** Saves a file from the server. Where it holds a colleague's account, a teller or lender is asked for the reason first. */
export function SaveFile({ href, name, children }: { href: string; name: string; children: ReactNode }): ReactNode {
  const [error, setError] = useState<ApiError | null>(null);
  const save = (why: string): void => {
    void fetch(`${href}${why ? `${href.includes("?") ? "&" : "?"}reason=${encodeURIComponent(why)}` : ""}`).then(async (r) => {
      if (!r.ok) { setError(new ApiError(r.status, ((await r.json().catch(() => ({}))) as { error?: string }).error ?? "Something went wrong.")); return; }
      const a = document.createElement("a"), url = URL.createObjectURL(await r.blob());
      a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url); setError(null);
    }, () => setError(new ApiError(0, "The server did not answer. Try again.")));
  };
  return <><button className="link" onClick={() => save("")}>{children}</button>{error && <AskReason error={error} set={save} />}</>;
}
/** Shows a stored picture or paper on the page. Where it is a colleague's, a teller or lender is asked for the reason first. */
export function ViewFile({ href, children }: { href: string; children: ReactNode }): ReactNode {
  const [error, setError] = useState<ApiError | null>(null), [file, setFile] = useState<{ url: string; type: string } | null>(null);
  const open = (why: string): void => {
    void fetch(`${href}${why ? `?reason=${encodeURIComponent(why)}` : ""}`).then(async (r) => {
      if (!r.ok) { setError(new ApiError(r.status, ((await r.json().catch(() => ({}))) as { error?: string }).error ?? "Something went wrong.")); return; }
      const data = await r.blob();
      setFile({ url: URL.createObjectURL(data), type: data.type }); setError(null);
    }, () => setError(new ApiError(0, "The server did not answer. Try again.")));
  };
  return <><button className="link" onClick={() => open("")}>{children}</button>{error && <AskReason error={error} set={open} />}
    {file && (file.type.startsWith("image/") ? <img src={file.url} alt="The stored picture" style={{ display: "block", maxWidth: "100%" }} /> : <a href={file.url} target="_blank" rel="noopener noreferrer">Show the file</a>)}</>;
}
export function Staff(): ReactNode {
  const app = useApp(), { data: d, error } = useBank<{ id: string; name: string; role: string; off: string | null; fresh: boolean; waits: boolean; branch: string | null }[]>("staff"), [code, setCode] = useState(""), branches = useBank<{ id: string; name: string }[]>("branches");
  const see = (id: string): void => { call<{ code: string }>(app.url(`staff/${id}/code`)).then((x) => setCode(`${id}: ${x.code}`), (e: Error) => setCode(e.message)); };
  return <>{d ? <Table heads={["Sign-in name", "Name", "Job", "Branch", ""]} rows={d.map((s) => [s.id, s.name, s.role, s.branch ?? "", s.fresh ? <button className="link" onClick={() => see(s.id)}>Show the phone code</button> : s.off ? "Turned off" : s.waits ? "Waits for a second person" : ""])} /> : <Load error={error} />}
    {code && <p className="say" role="status">Type this code into the phone app. It is shown only until the first sign-in. {code}</p>}
    {d?.some((s) => s.waits) && <Act type="staff.start" title="Let a new staff member start" fields={[{ name: "staff", label: "New person", kind: "choice", options: d.filter((s) => s.waits).map((s) => [s.id, s.name]) }]} />}
    <Act type="staff.add" title="Add a staff member" fields={[{ name: "id", label: "Sign-in name, small letters" }, { name: "name", label: "Name" }, { name: "role", label: "Job", kind: "choice", options: [["teller", "Teller"], ["lender", "Lender"], ["manager", "Manager"], ["operations", "Back office"], ["compliance", "Rules officer"], ["board", "Board member"], ["auditor", "Auditor"], ["admin", "Admin"]] }, { name: "password", label: "First password, at least 12 letters", kind: "password" }, { name: "branch", label: "Branch", kind: "choice", optional: true, options: [["", branches.data?.length === 1 ? "The only branch" : "Choose a branch"], ...(branches.data ?? []).map((b): [string, string] => [b.id, `${b.id}, ${b.name}`])] }]} />
    {branches.data?.length && d?.some((s) => !s.branch && !s.off) ? <><h2>Staff with no branch</h2><p>{d.filter((s) => !s.branch && !s.off).map((s) => s.name).join(", ")}. Give each one a branch on the page <Link page="cash">Cash and branches</Link>.</p></> : null}
    <p>Turn a person off, change a job or give a new phone code on the page <Link page="access">Staff rights</Link>.</p><Password /></>;
}
export { useData };
