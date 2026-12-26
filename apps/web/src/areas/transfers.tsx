// The screens of transfers between banks: the list, what came back, company files, and the forms on an account.
import { useState } from "react";
import type { ReactNode } from "react";
import { date, full } from "../api.ts";
import { Act, Link, Load, Table, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";

const ST: Record<string, string> = { waiting: "Goes out tonight", sent: "On the way", settled: "Arrived", returned: "Came back", cancelled: "Stopped" };
const WAY: Record<string, string> = { in: "From other banks", out: "To other banks", returns: "Sent back and corrections by us" };
const WHY: Record<string, string> = { R01: "Not enough money", R02: "The account is closed", R03: "No such account", R13: "Wrong routing number", R16: "The account is blocked", R20: "This kind of account cannot take transfers", };
const PERSON: [string, string][] = [["R10", "I did not allow this at all"], ["R11", "I allowed it, but not this amount or day"], ["R07", "I took back my yes"], ["R05", "A business form was used on my account"]];
const amount: Field = { name: "amount", label: "Amount", kind: "money" };
const where: Field[] = [{ name: "name", label: "Name" }, { name: "routing", label: "Routing number", value: "990000990" }, { name: "account", label: "Account number at that bank" }, { name: "type", label: "Kind", kind: "choice", options: [["checking", "Checking"], ["savings", "Savings"]] }];
const yes: Field[] = [{ name: "consentWay", label: "How the person said yes", kind: "choice", options: [["paper", "Signed paper"], ["online", "Signed online"]] }, { name: "consent", label: "What they signed, in words" }];

interface List {
  routing: string; limit: number; windows: { n: number }[];
  transfers: { id: number; deposit: string; name: string; last4: string; amount: number; status: string; effective: string | null; why: string | null; same_day: boolean; source: string }[];
  files: { id: number; way: string; day: string; items: number; debit: number; credit: number }[];
  problems: { file: number; n: number; name: string; amount: number; result: string; day: string }[];
  notes: { file: number; n: number; name: string; company: string; note: string; amount: number; day: string }[];
}
export function Transfers(): ReactNode {
  const app = useApp(), { data: d, error } = useBank<List>("transfers"), [text, setText] = useState("");
  if (!d) return <Load error={error} />;
  const free = [1, 2, 3].filter((n) => !d.windows.some((w) => w.n >= n));
  return <><p>To send money, open an account and choose “Send money to another bank”. No real network is connected. <Link page="transfer-returns">Returned and corrected transfers</Link></p>
    {app.me.can.includes("ach.receive") && <><label className="find">Choose a transfer file<input type="file" onChange={(e) => { void e.target.files?.[0]?.text().then(setText); }} /></label>{text && <Act open key={text.length} type="ach.receive" title="Load this file" fixed={{ content: text }} fields={[]} />}</>}
    <h2>Same-day transfers</h2><p>A transfer marked “same day” can be up to {full(d.limit)}. There are three windows in a day. These are pretend: no clock and no network is connected.</p>
    {free.length > 0 && <Act type="ach.window" title="Send the same-day file now (pretend)" fields={[{ name: "window", label: "Window", kind: "choice", options: free.map((n) => [String(n), `Window ${n} (pretend)`]) }]} shape={(x) => ({ window: Number(x["window"]) })} />}
    <h2>Money that we sent</h2><Table heads={["Number", "From", "To", "State", ">Amount", ""]} rows={d.transfers.map((t) => [t.id, <Link page="people" id={t.deposit}>{t.deposit}</Link>, `${t.name}, account ends in ${t.last4}`, <>{ST[t.status]}{t.why ? `: ${WHY[t.why] ?? t.why}` : ""}{t.status === "sent" && t.effective ? `, arrives ${date(t.effective)}` : ""}{t.same_day ? ", same day" : ""}{t.source === "repeat" ? ", a repeat payment" : t.source === "payroll" ? ", company pay" : ""}</>, full(t.amount), t.status === "waiting" ? <Act type="transfer.cancel" title="Stop it" fixed={{ transfer: t.id }} fields={[]} /> : ""])} />
    <h2>Notes that came with payments</h2><Table heads={["Day", "Name", "From", "Note", ">Amount"]} rows={d.notes.map((n) => [date(n.day), n.name, n.company, n.note, full(n.amount)])} />
    <h2>Files</h2><Table heads={["Day", "Way", ">Transfers", ">Money out of accounts", ">Money into accounts", ""]} rows={d.files.map((f) => [date(f.day), WAY[f.way], f.items, full(f.debit), full(f.credit), <a href={`/api/${app.me.bank.id}/files/${f.id}`}>Save the file</a>])} />
    <h2>Could not be used</h2><Table heads={["Day", "Name", "Why", ">Amount"]} rows={d.problems.map((p) => [date(p.day), p.name, WHY[p.result] ?? "A person must look at this", full(p.amount)])} /></>;
}

interface Returns {
  reasons: { code: string; name: string; days: number; count: "bank" | "calendar" }[]; changes: Record<string, string>; plain: string[];
  tasks: { id: number; text: string; made: string }[];
  out: { id: number; reason: string; day: string; sent: number | null; name: string; amount: number }[];
  in: { id: number; name: string; amount: number; reason: string }[];
  recent: { file: number; n: number; name: string; company: string; amount: number; code: number; day: string; deposit: string }[];
  notices: { id: number; way: "in" | "out"; change: string; day: string; sent: number | null; used: string | null; name: string }[];
}
function SendBack({ e, reasons, plain }: { e: Returns["recent"][number]; reasons: Returns["reasons"]; plain: string[] }): ReactNode {
  const debit = e.code % 10 >= 6, fixed = { file: e.file, n: e.n };
  return <>{debit && <Act type="ach.dispute" title="The customer did not allow it" fixed={fixed} fields={[{ name: "reason", label: "What the customer says", kind: "choice", options: [...PERSON, ["R29", "A business: we did not allow this"]] }, { name: "way", label: "The written statement came as", kind: "choice", options: [["paper", "A paper"], ["text", "A text message"]] }, { name: "statement", label: "What the statement says" }]} />}
    <Act type="ach.return" title="Send it back for another reason" fixed={fixed} fields={[{ name: "reason", label: "Reason", kind: "choice", options: reasons.filter((r) => plain.includes(r.code)).map((r) => [r.code, `${r.code} ${r.name}`]) }]} /></>;
}
function ReturnsPage(): ReactNode {
  const { data: d, error } = useBank<Returns>("transfer-returns");
  if (!d) return <Load error={error} />;
  const name = (code: string): string => d.reasons.find((r) => r.code === code)?.name ?? code;
  return <><h2>Waits for a person</h2><Table heads={["Since", "What", ""]} rows={d.tasks.map((t) => [date(t.made), t.text, <Act type="transfer.task-done" title="Done" fixed={{ task: t.id }} fields={[]} />])} />
    <h2>Received in the last 60 days</h2><p>A debit takes money from a customer. A customer who did not allow one gets the money back at once, after giving a written statement.</p>
    <Table heads={["Day", "Account", "From", "Way", ">Amount", ""]} rows={d.recent.map((e) => [date(e.day), <Link page="people" id={e.deposit}>{e.deposit}</Link>, e.company, e.code % 10 >= 6 ? "Money out" : "Money in", full(e.amount), <SendBack e={e} reasons={d.reasons} plain={d.plain} />])} />
    <h2>Sent back by us</h2><Table heads={["Day", "Name", "Why", "State", ">Amount"]} rows={d.out.map((r) => [date(r.day), r.name, `${r.reason} ${name(r.reason)}`, r.sent ? "Sent" : "Goes out tonight", full(r.amount)])} />
    <h2>Came back to us</h2><Table heads={["Number", "Name", "Why", ">Amount"]} rows={d.in.map((r) => [r.id, r.name, `${r.reason} ${name(r.reason)}`, full(r.amount)])} />
    <h2>Notices of change</h2><p>A notice of change says: the entry worked, but correct your facts for next time.</p><Table heads={["Day", "Way", "Name", "What is wrong", "What happened"]} rows={d.notices.map((x) => [date(x.day), x.way === "in" ? "To us" : "From us", x.name, `${x.change} ${d.changes[x.change] ?? ""}`, x.way === "in" ? x.used : x.sent ? "Sent" : "Goes out tonight"])} />
    <h2>All reasons to send back</h2><Table heads={["Code", "What it means", "Time to send it back"]} rows={d.reasons.map((r) => [r.code, r.name, r.days ? `${r.days} ${r.count === "bank" ? "banking" : "calendar"} days` : "No set limit here"])} /></>;
}

interface Companies {
  companies: { id: number; name: string; holder: string; deposit: string; pays: boolean; collects: boolean; file_limit: number; day_limit: number; stopped: string | null }[];
  batches: { id: number; way: "pay" | "collect"; total: number; items: number; status: string; why: string | null; made: string; company: string }[];
  lines: { batch: number; n: number; name: string; last4: string; amount: number }[];
}
const BATCH: Record<string, string> = { preview: "Shown, not sent", approved: "Goes out tonight", sent: "Sent", held: "Held back", cancelled: "Stopped" };
function Upload({ companies }: { companies: Companies["companies"] }): ReactNode {
  const app = useApp(), [text, setText] = useState(""), [row, setRow] = useState({ name: "", routing: "990000990", account: "", type: "checking", amount: "" });
  if (!app.me.can.includes("batch.make") || !companies.length) return null;
  const box = (k: "name" | "routing" | "account" | "amount", label: string): ReactNode => <label>{label}<input type="text" value={row[k]} onChange={(e) => setRow({ ...row, [k]: e.target.value })} autoComplete="off" /></label>;
  return <section><h2>Make a company file</h2><p>Upload a CSV file, or add people one at a time. Each line has: name, routing number, account number, checking or savings, amount.</p>
    <label className="find">Choose a CSV file<input type="file" accept=".csv,text/csv,text/plain" onChange={(e) => { void e.target.files?.[0]?.text().then(setText); }} /></label>
    <details><summary>Add one line by hand</summary><form onSubmit={(e) => { e.preventDefault(); setText(`${text}${text && !text.endsWith("\n") ? "\n" : ""}${row.name},${row.routing},${row.account},${row.type},${row.amount}\n`); setRow({ ...row, name: "", account: "", amount: "" }); }}>
      {box("name", "Name")}{box("routing", "Routing number")}{box("account", "Account number")}<label>Kind<select value={row.type} onChange={(e) => setRow({ ...row, type: e.target.value })}><option value="checking">Checking</option><option value="savings">Savings</option></select></label>{box("amount", "Amount, like 1250.00")}<button className="no">Add the line</button></form></details>
    <label>The list<textarea rows={6} value={text} onChange={(e) => setText(e.target.value)} style={{ width: "100%" }} /></label>
    {text.trim() && <Act open type="batch.make" title="Show what is in it" fixed={{ csv: text }} fields={[{ name: "company", label: "Company", kind: "choice", options: companies.map((c) => [String(c.id), c.name]) }, { name: "way", label: "What it does", kind: "choice", options: [["pay", "Pay people"], ["collect", "Collect money from people"]] }, { name: "secc", label: "The people are", kind: "choice", options: [["PPD", "Persons"], ["CCD", "Businesses"]] }]} shape={(x) => ({ ...x, company: Number(x["company"]) })} />}
  </section>;
}
function CompaniesPage(): ReactNode {
  const { data: d, error } = useBank<Companies>("companies");
  if (!d) return <Load error={error} />;
  const live = d.companies.filter((c) => !c.stopped);
  return <><h2>Agreements</h2><Table heads={["Company", "Account", "May", ">Limit for each file", ">Limit for each day", ""]} rows={d.companies.map((c) => [`${c.name} (${c.holder})`, <Link page="people" id={c.deposit}>{c.deposit}</Link>, [c.pays && "pay", c.collects && "collect"].filter(Boolean).join(" and "), full(c.file_limit), full(c.day_limit), c.stopped ? `Stopped ${date(c.stopped)}` : <Act type="company.stop" title="Stop the agreement" fixed={{ company: c.id }} fields={[]} />])} />
    <Act type="company.add" title="Make a new agreement" fields={[{ name: "customer", label: "Customer number of the business" }, { name: "deposit", label: "Its account" }, { name: "name", label: "Short name on the transfers (16 letters)" }, { name: "pays", label: "It may pay people", kind: "check" }, { name: "collects", label: "It may collect money", kind: "check" }, { name: "fileLimit", label: "Limit for each file", kind: "money" }, { name: "dayLimit", label: "Limit for each day", kind: "money" }, { name: "agreement", label: "What the company signed" }]} />
    <Upload companies={live} />
    <h2>Company files</h2><p>The first file of a company, and a file above its limit, need a second person at the bank.</p>
    <Table heads={["Number", "Company", "What", "State", ">People", ">Total", ""]} rows={d.batches.map((b) => [b.id, b.company, b.way === "pay" ? "Pay" : "Collect", <>{BATCH[b.status]}{b.why ? `: ${b.why}` : ""}</>, b.items, full(b.total), <>{["preview", "held"].includes(b.status) && <Act type="batch.send" title="Send it" fixed={{ batch: b.id }} fields={[]} />}{["preview", "held", "approved"].includes(b.status) && <Act type="batch.cancel" title="Stop it" fixed={{ batch: b.id }} fields={[]} />}</>])} />
    {d.batches.filter((b) => ["preview", "held", "approved"].includes(b.status)).map((b) => <details key={b.id}><summary>Preview of file {b.id} of {b.company}</summary><Table heads={["Line", "Name", "Account ends in", ">Amount"]} rows={d.lines.filter((l) => l.batch === b.id).map((l) => [l.n, l.name, l.last4, full(l.amount)])} /></details>)}</>;
}

interface Mine {
  repeats: { id: number; name: string; last4: string; amount: number; every: string; next_due: string; end_day: string | null; status: string; skips: string[] | null }[];
  permissions: { id: number; name: string; last4: string; purpose: string; loan: string | null; status: string; ready_on: string | null; why: string | null }[];
  pulls: { id: number; name: string; amount: number; status: string; free_on: string | null }[];
  waiting: { id: number; name: string; amount: number }[];
}
const EVERY: Record<string, string> = { once: "One time", week: "Every week", "two-weeks": "Every two weeks", month: "Every month" };
function OnAccount({ id }: { id: string }): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<Mine>(`account-transfers/${id}`);
  if (!d) return <Load error={error} />;
  const fixed = { deposit: id };
  return <><h2>Repeat payments to other banks</h2>
    <Table heads={["To", "How often", "Next", ">Amount", ""]} rows={d.repeats.map((r) => [`${r.name}, ends in ${r.last4}`, `${EVERY[r.every]}${r.end_day ? `, until ${date(r.end_day)}` : ""}`, r.status === "on" ? `${date(r.next_due)}${r.skips?.includes(r.next_due) ? " (stopped for this day)" : ""}` : r.status === "done" ? "Finished" : "Stopped", full(r.amount), r.status === "on" ? <Act type="repeat.stop" title="Stop" fixed={{ repeat: r.id }} fields={[{ name: "date", label: "Only the payment of this day (skip to stop all)", kind: "date", optional: true }]} /> : ""])} />
    <p className="note">To stop a payment, the customer must say it at least three business days before.</p>
    <Act type="repeat.add" title="Set up a repeat payment" fixed={fixed} fields={[...where, amount, { name: "every", label: "How often", kind: "choice", options: Object.entries(EVERY) }, { name: "first", label: "First payment", kind: "date", value: me.day }, { name: "end", label: "No payment after", kind: "date", optional: true }, ...yes]} />
    {d.waiting.map((t) => <Act key={t.id} type="transfer.cancel" title={`Stop ${full(t.amount)} to ${t.name} before it goes`} fixed={{ transfer: t.id }} fields={[]} />)}
    <h2>Money from an account at another bank</h2><p>First the person signs a yes. Then a test entry with no money goes out. After that money can be taken. It stays on hold until the time for a return has passed.</p>
    <Table heads={["Permission", "From", "For", "State", ""]} rows={d.permissions.map((p) => [p.id, `${p.name}, ends in ${p.last4}`, p.purpose === "loan" ? `Loan ${p.loan}` : "This account", p.status === "stopped" ? `Stopped: ${p.why ?? ""}` : !p.ready_on ? "The test goes out tonight" : p.ready_on > me.day ? `Test out, ready ${date(p.ready_on)}` : "Ready",
      p.status === "active" ? <><Act type="pull.take" title="Take money" fixed={{ permission: p.id }} fields={[amount]} /><Act type="pull.stop" title="End the permission" fixed={{ permission: p.id }} fields={[]} /></> : ""])} />
    <Table heads={["From", "State", "Free on", ">Amount"]} rows={d.pulls.map((p) => [p.name, ST[p.status], p.free_on ? date(p.free_on) : "", full(p.amount)])} />
    <Act type="pull.add" title="Record a yes to take money" fixed={fixed} fields={[...where, { name: "purpose", label: "What the money is for", kind: "choice", options: [["deposit", "To put in this account"], ["loan", "To pay a loan"]] }, { name: "loan", label: "Loan number", optional: true }, ...yes]} /></>;
}

export default webArea({
  id: "transfers",
  account: OnAccount,
  pages: [
    { id: "transfer-returns", group: "Money that moves", name: "Returned and corrected", asks: "Which transfers came back, or need a correction?", view: ReturnsPage, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"], explain: () => ({
      what: "Transfers that were sent back, by us or to us, and notices that our facts were wrong.", why: "A return has a time limit. After it, the bank may have to pay the loss itself.", go: "Look at what was received. As a teller, record that a customer did not allow a debit.",
      words: [["Return", "A transfer that goes back to the bank that sent it, with a code that says why."], ["Debit", "A transfer that takes money out of an account."], ["Notice of change", "The other bank says: it worked, but correct the number for next time."]] }) },
    { id: "companies", group: "Money that moves", name: "Company payments", asks: "Which businesses pay staff or collect bills through us?", view: CompaniesPage, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"], kinds: ["bank", "cu", "npo"], explain: () => ({
      what: "Businesses send a list of people to pay, or to collect from. The bank turns it into transfers.", why: "A wrong list moves a lot of money at once. So there are limits, a preview and sometimes a second person.", go: "Look at the company file that waits. Enter as a manager and answer it on the Approvals page.",
      words: [["Payroll", "The list of pay for the people who work at a company."], ["CSV", "A simple list in text, with commas between the parts."], ["Limit", "The most that one file, or one day, may hold without a second person."]] }) },
  ],
  actions: {
    "transfer.cancel": "Stop a transfer before it goes", "ach.window": "Send the same-day file (pretend)", "ach.dispute": "A customer did not allow a debit", "ach.return": "Send a received entry back", "transfer.task-done": "Mark a transfer task done",
    "repeat.add": "Set up a repeat payment", "repeat.stop": "Stop a repeat payment", "pull.add": "Record a yes to take money", "pull.take": "Take money from another bank", "pull.stop": "End a permission to take money",
    "company.add": "Make a company agreement", "company.stop": "Stop a company agreement", "batch.make": "Load a company file", "batch.send": "Send a company file", "batch.cancel": "Stop a company file",
  },
});
