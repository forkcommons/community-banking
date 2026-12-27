// The screens of the books area: matching, unclear items, bills and buildings, month end, and the books on a past day.
import { useState } from "react";
import type { ReactNode } from "react";
import { ApiError, call, date, full, newKey } from "../api.ts";
import type { Outcome } from "../api.ts";
import { Act, Link, Load, Table, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";

interface Name { code: string; name: string }
const choice = (name: string, label: string, options: [string, string][]): Field => ({ name, label, kind: "choice", options });
const lines = (xs: Name[]): [string, string][] => xs.map((x) => [x.code, `${x.code} ${x.name}`]);
const depts = (xs: string[]): [string, string][] => [["", "No department"], ...xs.map((d): [string, string] => [d, d])];
const skipEmpty = (x: Record<string, unknown>): object => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== ""));

/** Loads a statement: from a file, pasted, or the pretend one for yesterday. */
function LoadStatement({ account }: { account: string }): ReactNode {
  const app = useApp(), [content, setContent] = useState(""), [say, setSay] = useState(""), [key, setKey] = useState(() => newKey());
  if (!app.me.can.includes("stmt.load")) return null;
  const change = (v: string): void => { setContent(v); setKey(newKey()); };
  const run = async (f: () => Promise<string>): Promise<void> => { try { setSay(await f()); } catch (e) { setSay((e as ApiError).message); } };
  return <details className="act"><summary>Load a statement</summary>
    <p>For account {account}. The statement file must name the same account. The statement is pretend. No outside company is connected.</p>
    <div className="yes"><button className="no" onClick={() => void run(async () => { const x = await call<{ content: string | null }>(app.url(`match/pretend?account=${account}`)); if (!x.content) return "Yesterday's statement is loaded already."; change(x.content); return "This is yesterday's pretend statement. Press Load."; })}>Get yesterday's pretend statement</button></div>
    <label>Or choose a file<input type="file" accept=".txt,text/plain" onChange={(e) => { void e.target.files?.[0]?.text().then(change); }} /></label>
    <label>The statement<textarea rows={8} value={content} onChange={(e) => change(e.target.value)} /></label>
    <button className="go" disabled={!content} onClick={() => void run(async () => { const o = await call<Outcome>(app.url("commands"), { key, type: "stmt.load", input: { account, content } }); setKey(newKey()); if (o.status !== "done") return `Not done. ${o.error ?? ""}`; setContent(""); app.changed(); return `Loaded. ${String(o.result?.["matched"])} of ${String(o.result?.["items"])} items found their match by themselves.`; })}>Load</button>
    {say && <p className="say" role="status">{say}</p>}</details>;
}
interface MatchData {
  account: string; outside: Record<string, string>; targets: Name[];
  statements: { id: number; day: string; closing: number; made_by: string; reviewed_by: string | null; items: number; open: number }[];
  proof: { day: string; balance: number; ourOpen: number; theirOpen: number; theirs: number; difference: number } | null;
  ours: { entry: number; day: string; memo: string; amount: number }[]; theirs: { stmt: number; n: number; day: string; amount: number; kind: string; ref: string }[];
  matched: { stmt: number; n: number; day: string; amount: number; ref: string; entry: number; how: string; reviewed_by: string | null }[];
}
const age = (today: string, d: string): string => `${Math.round((Date.parse(today) - Date.parse(d)) / 86_400_000)} days`;
function Match({ id }: { id: string }): ReactNode {
  const { me, go } = useApp(), account = id || "1005", { data: d, error } = useBank<MatchData>(`match?account=${account}`);
  if (!d) return <Load error={error} />;
  const p = d.proof, number = (name: string, label: string, value?: number): Field => ({ name, label, kind: "number", ...(value ? { value: String(value) } : {}) });
  return <><div className="yes">{Object.entries(d.outside).map(([code, name]) => <button key={code} className={code === account ? "go" : "no"} onClick={() => go("match", code)}>{name}</button>)}</div>
    {p ? <section><h2>Do we agree on {date(p.day)}?</h2><Table heads={["Step", ">Amount"]} rows={[["Our balance", full(p.balance)], ["Take away our open items (they do not show them yet)", full(-p.ourOpen)], ["Add their open items (we do not show them yet)", full(p.theirOpen)], [<b>What their balance should be</b>, <b>{full(p.balance - p.ourOpen + p.theirOpen)}</b>], [<b>Their balance</b>, <b>{full(p.theirs)}</b>]]} /><p className={`say ${p.difference ? "fail" : ""}`}>{p.difference ? `There is a difference of ${full(p.difference)} that no open item explains.` : "Every cent of the difference is explained by the open items."}</p></section> : <p>No statement is loaded for this account yet.</p>}
    <LoadStatement key={account} account={account} />
    <h2>Our open items</h2><Table heads={["Entry", "Day", "Age", "What", ">Amount"]} rows={d.ours.map((o) => [<Link page="books" id={`entry-${o.entry}`}>{o.entry}</Link>, date(o.day), age(me.day, o.day), o.memo, full(o.amount)])} />
    <h2>Their open items</h2><Table heads={["Statement", "Line", "Day", "Age", "What they wrote", ">Amount"]} rows={d.theirs.map((t) => [t.stmt, t.n, date(t.day), age(me.day, t.day), `${t.kind} (${t.ref})`, full(t.amount)])} />
    {d.theirs[0] && <><Act type="match.hand" title="Match one of their lines with one of our entries" fields={[number("statement", "Statement", d.theirs[0].stmt), number("line", "Line", d.theirs[0].n), number("entry", "Our entry")]} />
      <Act type="match.book" title="Write one of their lines in our books" fields={[number("statement", "Statement", d.theirs[0].stmt), number("line", "Line", d.theirs[0].n), choice("to", "The other line of the books", lines(d.targets)), { name: "memo", label: "What it is" }]} /></>}
    <h2>Statements</h2><Table heads={["Number", "Day", ">Their balance", "Items", "Open", "Loaded by", "Reviewed by", ""]} rows={d.statements.map((s) => [s.id, date(s.day), full(s.closing), s.items, s.open, s.made_by, s.reviewed_by ? <>{s.reviewed_by}. <Act type="stmt.reopen" title="Open the review again" fixed={{ statement: s.id }} fields={[]} /></> : <Act type="stmt.review" title="Review" fixed={{ statement: s.id }} fields={[]} />, s.open === s.items ? <Act type="stmt.remove" title="Remove" fixed={{ statement: s.id }} fields={[]} /> : ""])} />
    <h2>Newest matches</h2><Table heads={["Statement", "Line", ">Amount", "Our entry", "How", ""]} rows={d.matched.map((m) => [m.stmt, m.n, full(m.amount), <Link page="books" id={`entry-${m.entry}`}>{m.entry}</Link>, m.how === "auto" ? "By the program" : "By hand", m.reviewed_by ? "Reviewed" : <Act type="match.undo" title="Take apart" fixed={{ statement: m.stmt, line: m.n }} fields={[]} />])} /></>;
}

interface UnclearData { items: { id: string; side: string; amount: number; memo: string; day: string; owner: string | null; cleared: string | null; age: number; note: string | null; warn: boolean; needsNote: boolean }[]; staff: { id: string; name: string }[]; targets: Name[] }
function Unclear(): ReactNode {
  const { data: d, error } = useBank<UnclearData>("unclear");
  if (!d) return <Load error={error} />;
  const open = d.items.filter((x) => !x.cleared), done = d.items.filter((x) => x.cleared), pick: Field = choice("item", "Item", open.map((x) => [x.id, `${x.id}, ${full(x.amount)}, ${x.memo}`]));
  return <><h2>Waiting now</h2><Table heads={["Item", "Way", ">Amount", "Why it is not clear", "Since", "Age", "Who looks after it", "Manager's note"]} rows={open.map((x) => [x.id, x.side === "in" ? "Money came in" : "Money went out", full(x.amount), x.memo, date(x.day), <span className={x.needsNote ? "tag fail" : x.warn ? "tag watch" : ""}>{x.age} days{x.needsNote ? ", needs a note" : ""}</span>, x.owner ?? "No one yet", x.note ?? ""])} />
    {open.length > 0 && <><Act type="unclear.clear" title="Move an item to its right account" fields={[pick, { name: "to", label: `Where it goes: a customer's account (like A-00012), "cash", or a line such as ${d.targets.slice(0, 1).map((t) => t.code).join("")}` }, { name: "memo", label: "What you found out" }]} />
      <Act type="unclear.assign" title="Give an item to a person" fields={[pick, choice("staff", "Who", d.staff.map((s) => [s.id, s.name]))]} />
      <Act type="unclear.note" title="Write a manager's note" fields={[pick, { name: "note", label: "Why it is still open" }]} /></>}
    <Act type="unclear.add" title="Park money that is not clear yet" fields={[choice("side", "Way", [["in", "Money came in"], ["out", "Money went out"]]), { name: "amount", label: "Amount", kind: "money" }, choice("through", "Through", [["fed", "Our Federal Reserve account"], ["cash", "Cash"]]), { name: "memo", label: "Why it is not clear" }]} />
    <h2>Lines that an item can move to</h2><details><summary>Show the lines</summary><Table heads={["Code", "Name"]} rows={d.targets.map((t) => [t.code, t.name])} /></details>
    <h2>Cleared</h2><Table heads={["Item", ">Amount", "Why", "Cleared"]} rows={done.slice(0, 30).map((x) => [x.id, full(x.amount), x.memo, date(x.cleared)])} /></>;
}

interface BillsData {
  vendors: { id: string; name: string; ok: boolean; routing: string | null; account: string | null; account_last4: string | null; new_routing: string | null; new_account: string | null; new_last4: string | null; call_note: string | null; asked_by: string | null; req: string | null }[];
  bills: { id: string; vendor: string; name: string; number: string; due: string; amount: number; line: string; line_name: string; dept: string | null; months: number; spread: number; paid: string | null; how: string | null; cashed: string | null }[];
  assets: { id: string; name: string; kind: string; cost: number; bought: string; months: number; worn: number; sold: string | null; price: number | null }[];
  jobs: { id: string; title: string; yearly: number; held_percent: string }[]; payRequests: { id: string; job: string; title: string; yearly: number; held_percent: string; asked_by: string; day: string }[]; payrunRequests: { id: string; period: string; total: number; held: number; paid: number; asked_by: string; day: string }[];
  payroll: { period: string; day: string; total: number; held: number; paid: number }[]; held: number; depts: string[]; lines: Name[];
}
const bankFields: Field[] = [{ name: "routing", label: "Routing number (made up, starts with 99)" }, { name: "account", label: "Account number" }];
function Bills(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<BillsData>("bills");
  if (!d) return <Load error={error} />;
  const vendors = d.vendors.map((v): [string, string] => [v.id, v.name]), open = d.bills.filter((b) => !b.paid), checks = d.bills.filter((b) => b.how === "check" && !b.cashed), owned = d.assets.filter((a) => !a.sold);
  return <><h2>Bills</h2><Table heads={["Number", "Vendor", "Their number", ">Amount", "Line", "Department", "Due", "State"]} rows={d.bills.map((b) => [b.id, b.name, b.number, full(b.amount), `${b.line} ${b.line_name}${b.months > 1 ? `, spread over ${b.months} months` : ""}`, b.dept ?? "", date(b.due), b.paid ? `Paid by ${b.how}${b.how === "check" && !b.cashed ? ", check not cashed yet" : ""}` : <span className={b.due <= me.day ? "tag watch" : ""}>To pay</span>])} />
    {vendors.length > 0 && <Act type="bill.add" title="Enter a bill" shape={skipEmpty} fields={[choice("vendor", "Vendor", vendors), { name: "number", label: "The number on their bill" }, { name: "amount", label: "Amount", kind: "money" }, choice("line", "Line of costs", lines(d.lines)), { name: "due", label: "Pay it by", kind: "date" }, { ...choice("dept", "Department", depts(d.depts)), optional: true }, { name: "months", label: "For how many months is it?", kind: "number", value: "1" }]} />}
    {open.length > 0 && <Act type="bill.pay" title="Pay a bill" fields={[choice("bill", "Bill", open.map((b) => [b.id, `${b.id}, ${b.name}, ${full(b.amount)}`])), choice("how", "How", [["transfer", "Transfer (pretend)"], ["check", "Check (pretend)"]])]} />}
    {checks.length > 0 && <Act type="bill.cashed" title="A check was cashed" fields={[choice("bill", "Bill", checks.map((b) => [b.id, `${b.id}, ${b.name}, ${full(b.amount)}`]))]} />}
    <h2>Vendors</h2><p>A new vendor, or new bank details, count only after a second person says yes. The second person sees the old and the new details in full.</p>
    <Table heads={["Number", "Name", "Routing", "Account", "State"]} rows={d.vendors.map((v) => [v.id, v.name, v.routing ?? "", v.account ?? "", !v.ok || v.new_account || v.new_routing ? <>{v.new_account || v.new_routing ? <>New routing: {v.new_routing}, new account: {v.new_account}. Call-back note: {v.call_note}. </> : "New vendor. "}Asked by {v.asked_by}.<Act type="vendor.ok" title="Approve" fixed={{ vendor: v.id, request: v.req ?? "" }} fields={[]} /></> : "Approved"])} />
    <Act type="vendor.add" title="Add a vendor" fields={[{ name: "name", label: "Name (made up)" }, ...bankFields]} />
    {vendors.length > 0 && <Act type="vendor.bank" title="Change bank details" fields={[choice("vendor", "Vendor", vendors), ...bankFields, { name: "callNote", label: "Who did you call back, at which known number, and what did they say?" }]} />}
    <h2>Buildings and equipment</h2><Table heads={["Number", "Name", "Bought", ">Cost", ">Wear so far", ">Worth in the books"]} rows={d.assets.map((a) => [a.id, `${a.name}${a.sold ? ` (sold ${date(a.sold)} for ${full(a.price ?? 0)})` : ""}`, date(a.bought), full(a.cost), full(a.worn), a.sold ? "" : full(a.cost - a.worn)])} />
    <Act type="asset.buy" title="Buy a building or equipment" fields={[{ name: "name", label: "What it is" }, choice("kind", "Kind", [["equipment", "Equipment"], ["building", "Building"]]), { name: "cost", label: "Cost", kind: "money" }, { name: "months", label: "Months of use", kind: "number", value: "60" }]} />
    {owned.length > 0 && <Act type="asset.sell" title="Sell or throw away" fields={[choice("asset", "Item", owned.map((a) => [a.id, a.name])), { name: "price", label: "Price that we get (0 if thrown away)", kind: "money" }]} />}
    <h2>Payroll</h2><p>Half a month at a time. No names of people, only jobs. Tax held and not yet sent: <b>{full(d.held)}</b>. A change of pay or a payroll run waits for a second person. The amount is shown only here.</p>
    <Table heads={["Job", "Title", ">Pay for a year", "Part held back for tax"]} rows={d.jobs.map((j) => [j.id, j.title, full(j.yearly), `${j.held_percent}%`])} />
    {d.payRequests.length > 0 && <><h3>Pay changes that wait</h3><Table heads={["Request", "Job", "Title", ">Pay for a year", "Part held back", "Asked by", ""]} rows={d.payRequests.map((r) => [r.id, r.job, r.title, full(r.yearly), `${r.held_percent}%`, r.asked_by, <Act type="payroll.person.ok" title="Approve" fixed={{ request: r.id }} fields={[]} />])} /></>}
    {d.payrunRequests.length > 0 && <><h3>Payroll that waits</h3><Table heads={["Request", "Half month", ">Total", ">Tax held", ">Paid to staff", "Asked by", ""]} rows={d.payrunRequests.map((r) => [r.id, r.period, full(r.total), full(r.held), full(r.paid), r.asked_by, <Act type="payroll.run.ok" title="Approve" fixed={{ request: r.id }} fields={[]} />])} /></>}
    <Table heads={["Half month", "Paid on", ">Total", ">Tax held", ">Paid to staff"]} rows={d.payroll.map((p) => [p.period, date(p.day), full(p.total), full(p.held), full(p.paid)])} />
    <Act type="payroll.run" title="Ask to pay the staff" fields={[{ name: "period", label: "Half month (2026-10-1 is the first half of October)", value: `${me.day.slice(0, 7)}-1` }]} />
    <Act type="payroll.taxpay" title="Send the held tax to the IRS" fields={[{ name: "amount", label: "Amount", kind: "money" }]} />
    <Act type="payroll.person" title="Ask for a change of pay for a job" fields={[{ name: "id", label: "Job number, like P-01" }, { name: "title", label: "Title" }, { name: "yearly", label: "Pay for a year", kind: "money" }, { name: "heldPercent", label: "Percent held back for tax" }]} /></>;
}

interface MonthData {
  month: string; over: boolean; closed: { staff: string; day: string } | null;
  steps: { step: string; what: string; done: { staff: string; day: string } | null }[];
  budget: { code: string; name: string; group: string; budget: number; actual: number }[];
  tax: { soFar: { taxable: number; lossUsed: number; state: number; federal: number; total: number }; owed: number; due: string } | null;
  owners: { room: { profits: number; recent: number; most: number }; dividends: { id: string; day: string; vote: string; vote_day: string; total: number; paid: string | null; owners: number }[] } | null;
}
interface LineRow { code: string; name: string; by_hand: boolean; active: boolean; under: string | null; main: boolean; used: boolean; balance: number | null }
function Lines(): ReactNode {
  const { data: d, error } = useBank<{ rows: LineRow[]; depts: string[] }>("book-lines");
  if (!d) return <Load error={error} />;
  const hand = lines(d.rows.filter((r) => r.by_hand && r.active)), main = lines(d.rows.filter((r) => r.main));
  return <><h2>Lines of the books</h2><p>{d.rows.length} lines. Staff may add lines below a main line, and turn off a line that was never used.</p>
    <details><summary>Show all lines</summary><Table heads={["Code", "Name", "By hand", "In use"]} rows={d.rows.map((r) => [r.code, `${r.name}${r.under ? ` (below ${r.under})` : ""}`, r.by_hand ? "Yes" : "", r.active ? "Yes" : "Off"])} /></details>
    <Act type="line.add" title="Add a line" fields={[{ name: "code", label: "Code, four digits" }, { name: "name", label: "Name" }, choice("under", "Below which main line", main)]} />
    <Act type="line.set" title="Turn a line off or on" shape={({ code, on }) => ({ code, on: on === "on" })} fields={[choice("code", "Line", lines(d.rows.filter((r) => !r.used && !r.main))), choice("on", "Set it", [["off", "Off"], ["on", "On"]])]} />
    <Act type="books.hand" title="Write in the books by hand, for a department" shape={({ memo, dept, from, to, amount }) => ({ memo, ...(dept ? { dept } : {}), lines: [{ account: to, amount }, { account: from, amount: -(amount as number) }] })} fields={[{ name: "memo", label: "What it is" }, { name: "amount", label: "Amount", kind: "money" }, choice("to", "Plus side", hand), choice("from", "Minus side", hand), { ...choice("dept", "Department", depts(d.depts)), optional: true }]} /></>;
}
function Month({ id }: { id: string }): ReactNode {
  const { me, go, url } = useApp(), { data: d, error } = useBank<MonthData>(`month${id ? `?month=${id}` : ""}`), report = useBank<{ rows: Name[] }>("book-lines");
  if (!d) return <Load error={error} />;
  const shift = (n: number): string => { const x = new Date(`${d.month}-15T12:00:00Z`); x.setUTCMonth(x.getUTCMonth() + n); return x.toISOString().slice(0, 7); };
  const budgetable = lines((report.data?.rows ?? []).filter((r) => r.code >= "4000"));
  return <><div className="yes"><button className="no" onClick={() => go("month", shift(-1))}>Month before</button><b>{d.month}</b><button className="no" onClick={() => go("month", shift(1))}>Month after</button></div>
    <h2>Month-end list</h2><p>{d.closed ? `This month was closed on ${date(d.closed.day)} by ${d.closed.staff}.` : d.over ? "This month is over. Do each step, then close it." : "This month is still running."}</p>
    <Table heads={["Step", "Done by", ""]} rows={d.steps.map((s) => [s.what, s.done ? `${s.done.staff}, ${date(s.done.day)}` : "Not yet", s.done || !d.over ? "" : <Act type="month.step" title="Done" fixed={{ month: d.month, step: s.step }} fields={[]} />])} />
    {!d.closed && d.over && <Act type="month.close" title={`Close ${d.month}`} fixed={{ month: d.month }} fields={[]} />}
    <h2>Actual against budget</h2><Table heads={["Code", "Line", ">Budget", ">Actual", ">Actual less budget"]} rows={d.budget.map((r) => [r.code, `${r.name} (${r.group === "income" ? "income" : "cost"})`, full(r.budget), full(r.actual), full(r.actual - r.budget)])} />
    <p><a href={`/api/${url(`reports/budget?csv&from=${d.month}-01&to=${new Date(Date.UTC(Number(d.month.slice(0, 4)), Number(d.month.slice(5)), 0)).toISOString().slice(0, 10)}`)}`}>Save for a spreadsheet</a></p>
    {budgetable.length > 0 && <Act type="budget.set" title="Set a budget" fields={[choice("line", "Line", budgetable), { name: "month", label: "First month, like 2026-10", value: d.month }, { name: "months", label: "For how many months", kind: "number", value: "1" }, { name: "amount", label: "Amount for each month", kind: "money" }]} />}
    <h2>Income tax</h2>{d.tax ? <><Table heads={["This year so far", ">Amount"]} rows={[["Taxable income (interest from local bonds left out)", full(d.tax.soFar.taxable)], ["Old losses used", full(d.tax.soFar.lossUsed)], ["Colorado", full(d.tax.soFar.state)], ["United States", full(d.tax.soFar.federal)], [<b>Both</b>, <b>{full(d.tax.soFar.total)}</b>], ["Booked and not paid", full(d.tax.owed)]]} /><p>The tax is booked at each month end. The next payment day is {date(d.tax.due)}. This is a simple form. It leaves out other differences between the books and a tax return.</p>
      <Act type="tax.pay" title="Pay income tax" fields={[{ name: "amount", label: "Amount", kind: "money" }]} /></> : <p>This kind of institution books no income tax here.</p>}
    <h2>Payments to owners</h2>{d.owners ? <><p>The law allows at most <b>{full(d.owners.room.most)}</b> today. The profit that was kept is {full(d.owners.room.profits)}. This year's profit and the two years before, less payments, are {full(d.owners.room.recent)}.</p>
      <Table heads={["Number", "Declared", "Board vote", "Owners", ">Total", "Paid"]} rows={d.owners.dividends.map((x) => [x.id, date(x.day), `${x.vote}, ${date(x.vote_day)}`, x.owners, full(x.total), x.paid ? date(x.paid) : <Act type="dividend.pay" title="Pay" fixed={{ dividend: x.id }} fields={[]} />])} />
      <Act type="dividend.declare" title="Declare a payment to the owners" shape={({ vote, voteDay, customer, amount }) => ({ vote, voteDay, payees: String(customer).split(",").map((c) => ({ customer: c.trim(), amount })) })} fields={[{ name: "vote", label: "Number of the board vote" }, { name: "voteDay", label: "Day of the vote", kind: "date", value: me.day }, { name: "customer", label: "Owners' customer numbers, with commas between" }, { name: "amount", label: "Amount for each owner", kind: "money" }]} />
      <p><Link page="reports" id="dividend-forms">Dividend tax forms (1099-DIV)</Link></p></> : <p>A credit union has no owners outside its members.</p>}
    <Lines /></>;
}

interface PastData { days: string[]; why: string | null; books: { day: string; other: string | null; rows: { code: string; name: string; group: string; amount: number; other: number | null }[] } | null; totals?: [string, number][] }
const GROUP: Record<string, string> = { asset: "What it owns", debt: "What it owes", equity: "Owners' money", income: "Earned", cost: "Spent" };
function Past(): ReactNode {
  const { url } = useApp(), [day, setDay] = useState(""), [other, setOther] = useState("");
  const { data: d, error } = useBank<PastData>(`past?day=${day}&other=${other}`);
  if (!d) return <Load error={error} />;
  const pick = (label: string, value: string, set: (v: string) => void, none: string): ReactNode => <label className="find">{label}<select value={value} onChange={(e) => set(e.target.value)}><option value="">{none}</option>{d.days.map((x) => <option key={x} value={x}>{date(x)}</option>)}</select></label>;
  const b = d.books;
  return <><div className="yes">{pick("Day", day, setDay, "The newest closed day")}{pick("Beside a second day", other, setOther, "No second day")}</div>
    {d.why && <p className="say wait">{d.why}</p>}
    {b && <><h2>At the end of {date(b.day)}{b.other ? `, beside ${date(b.other)}` : ""}</h2>
      {Object.entries(GROUP).map(([g, title]) => <section key={g}><h3>{title}</h3><Table className="bk" heads={b.other ? ["Line", `>${date(b.day)}`, `>${date(b.other)}`, ">Change"] : ["Line", ">Amount"]} rows={b.rows.filter((r) => r.group === g).map((r) => [`${r.code} ${r.name}`, full(r.amount), ...(b.other ? [full(r.other ?? 0), full(r.amount - (r.other ?? 0))] : [])])} /></section>)}
      <p><a href={`/api/${url(`reports/books-on-day?csv&to=${b.day}`)}`}>Save for a spreadsheet</a></p></>}</>;
}

const OFFICE = ["operations", "manager", "compliance", "auditor"];
export default webArea({
  id: "books",
  actions: {
    "line.add": "Add a line to the books", "line.set": "Turn a line off or on", "books.hand": "Entry by hand", "unclear.add": "Park unclear money", "unclear.assign": "Give an unclear item to a person", "unclear.note": "Note on an unclear item", "unclear.clear": "Move an unclear item",
    "stmt.load": "Load a statement", "match.hand": "Match by hand", "match.undo": "Take a match apart", "match.book": "Write a statement line in the books", "stmt.review": "Review a statement", "stmt.reopen": "Open a reviewed statement again", "stmt.remove": "Remove a statement",
    "vendor.add": "Add a vendor", "vendor.bank": "Change bank details of a vendor", "vendor.ok": "Approve a vendor", "bill.add": "Enter a bill", "bill.pay": "Pay a bill", "bill.cashed": "Check cashed", "asset.buy": "Buy a building or equipment", "asset.sell": "Sell a building or equipment",
    "payroll.person": "Ask for a change of pay", "payroll.person.ok": "Approve a change of pay", "payroll.run": "Ask to pay the staff", "payroll.run.ok": "Approve the payroll", "payroll.taxpay": "Send held tax", "tax.pay": "Pay income tax", "month.step": "Month-end step", "month.close": "Close a month", "budget.set": "Set a budget", "dividend.declare": "Declare a payment to owners", "dividend.pay": "Pay the owners",
  },
  pages: [
    { id: "match", group: "Books", name: "Match with outside", asks: "Do others see the same money as we do?", who: OFFICE, view: Match, explain: () => ({ what: "The pretend statement of the Federal Reserve, of other banks and of the card network, next to our own books.", why: "If money is missing or written twice, this is where it shows.", go: "As back office, get yesterday's statement and load it. Then change to manager and review it.", words: [["Statement", "The list that the other side sends: what came in and went out on one day."], ["Open item", "A line that one side has and the other does not have yet."], ["Match", "One of their lines and one of our entries that are the same money."]] }) },
    { id: "unclear", group: "Books", name: "Unclear items", asks: "Which money does not have its place yet?", who: [...OFFICE, "teller"], view: Unclear, explain: () => ({ what: "Money that came in or went out, and nobody knows yet where it belongs. Each item has its own account, an age and a person who looks after it.", why: "Money that waits unseen is how mistakes and theft hide.", go: "Move an item to its right account. A manager must say yes.", words: [["Unclear item", "Also called suspense: money that waits for its right account."], ["Age", "How many days the item waits. After 5 days it shows a warning. After 30 days without a recent note, a manager gets a late task and the month cannot close."]] }) },
    { id: "bills", group: "Books", name: "Bills and buildings", asks: "What does it pay for, and what does it own to work with?", who: OFFICE, view: Bills, explain: () => ({ what: "Vendors, bills, buildings and equipment, and payroll. All names are made up, and no money leaves this computer.", why: "False bills and changed bank details are common ways to steal. So two people look.", go: "Enter a bill as back office. Then say yes as manager, on the Second person page.", words: [["Vendor", "A company that sends us bills."], ["Wear", "A building or machine loses value as it is used. Each month a part of its cost becomes a cost."], ["Costs paid ahead", "Money paid now for later months, such as a year of insurance."]] }) },
    { id: "month", group: "Books", name: "Month end and budget", asks: "Is the month finished, and did we spend what we planned?", who: [...OFFICE, "board"], view: Month, explain: () => ({ what: "The list of month-end steps, actual numbers against the budget, income tax, payments to owners and the lines of the books.", why: "A month that is closed with care gives numbers that people can trust.", go: "Mark the steps of last month as done, then close it as manager.", words: [["Budget", "The plan: what we expect to earn and spend in a month."], ["Dividend", "A payment of profit to the owners."], ["Department", "A tag on an entry that says which part of the bank it is for."]] }) },
    { id: "past", group: "Books", name: "Books on a past day", asks: "What did the books say on an earlier day?", view: Past, explain: () => ({ what: "The total of each line as it was saved when a day closed. You can put two days side by side.", why: "An examiner or auditor often asks about a day that is long over.", go: "Choose a second day and look at the change.", words: [["Closed day", "A day that the bank has finished. Its totals were saved and do not change."]] }) },
  ],
});
