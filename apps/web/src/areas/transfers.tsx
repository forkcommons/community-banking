// The screens of transfers between banks: the list, what came back, company files, and the forms on an account.
import { useReasoned } from "../pages.tsx";
import { useState } from "react";
import type { ReactNode } from "react";
import { date, full, toCents } from "../api.ts";
import { Act, Find, Link, Load, More, Table, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";

const ST: Record<string, string> = { waiting: "Goes out tonight", sent: "On the way", settled: "Arrived", returned: "Came back", cancelled: "Stopped" };
const WAY: Record<string, string> = { in: "From other banks", out: "To other banks", returns: "Sent back and corrections by us" };
const WHY: Record<string, string> = { R01: "Not enough money", R02: "The account is closed", R03: "No such account", R13: "Wrong routing number", R16: "The account is blocked", R20: "This kind of account cannot take transfers", };
const PERSON: [string, string][] = [["R10", "I did not allow this at all"], ["R11", "I allowed it, but not this amount or day"], ["R07", "I took back my yes"], ["R05", "A business form was used on my account"]];
const amount: Field = { name: "amount", label: "Amount", kind: "money" };
const where: Field[] = [{ name: "name", label: "Name" }, { name: "routing", label: "Routing number", value: "990000990" }, { name: "account", label: "Account number at that bank" }, { name: "type", label: "Kind", kind: "choice", options: [["checking", "Checking"], ["savings", "Savings"]] }];
const yes: Field[] = [{ name: "consentWay", label: "How the person said yes", kind: "choice", options: [["paper", "Signed paper"], ["online", "Signed online"]] }, { name: "consent", label: "What they signed, in words" }];
const CAN_FILES = ["manager", "operations", "auditor"];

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
  const free = [1, 2, 3].filter((n) => !d.windows.some((w) => w.n >= n)), canFiles = CAN_FILES.includes(app.me.role);
  return <><p>To send money, open an account and choose “Send money to another bank”. No real network is connected. <Link page="transfer-returns">Returned and corrected transfers</Link></p>
    {app.me.can.includes("ach.receive") && <><label className="find">Choose a transfer file<input type="file" onChange={(e) => { void e.target.files?.[0]?.text().then(setText); }} /></label>{text && <Act open key={text.length} type="ach.receive" title="Load this file" fixed={{ content: text }} fields={[]} />}</>}
    <h2>Same-day transfers</h2><p>A transfer marked “same day” can be up to {full(d.limit)}. There are three windows in a day. These are pretend: no clock and no network is connected.</p>
    {free.length > 0 && <Act type="ach.window" title="Send the same-day file now (pretend)" fields={[{ name: "window", label: "Window", kind: "choice", options: free.map((n) => [String(n), `Window ${n} (pretend)`]) }]} shape={(x) => ({ window: Number(x["window"]) })} />}
    <h2>Money that we sent</h2><Table heads={["Number", "From", "To", "State", ">Amount", ""]} rows={d.transfers.map((t) => [t.id, <Link page="people" id={t.deposit}>{t.deposit}</Link>, `${t.name}, account ends in ${t.last4}`, <>{ST[t.status]}{t.why ? `: ${WHY[t.why] ?? t.why}` : ""}{t.status === "sent" && t.effective ? `, arrives ${date(t.effective)}` : ""}{t.same_day ? ", same day" : ""}{t.source === "repeat" ? ", a repeat payment" : t.source === "payroll" ? ", company pay" : ""}</>, full(t.amount), t.status === "waiting" ? <Act type="transfer.cancel" title="Stop it" fixed={{ transfer: t.id }} fields={[]} /> : ""])} />
    <h2>Notes that came with payments</h2><Table heads={["Day", "Name", "From", "Note", ">Amount"]} rows={d.notes.map((n) => [date(n.day), n.name, n.company, n.note, full(n.amount)])} />
    <h2>Files</h2><Table heads={["Day", "Way", ">Transfers", ">Money out of accounts", ">Money into accounts", ""]} rows={d.files.map((f) => [date(f.day), WAY[f.way], f.items, full(f.debit), full(f.credit), canFiles ? <a href={`/api/${app.me.bank.id}/files/${f.id}`}>Save the file</a> : ""])} />
    <h2>Could not be used</h2><Table heads={["Day", "Name", "Why", ">Amount"]} rows={d.problems.map((p) => [date(p.day), p.name, WHY[p.result] ?? "A person must look at this", full(p.amount)])} /></>;
}

interface Answerable { file: number; n: number; name: string; amount: number; reason: string; day: string }
interface Returns {
  dishonorReasons: [string, string][]; contestReasons: [string, string][]; toDishonor: Answerable[]; toContest: Answerable[];
  reasons: { code: string; name: string; days: number; count: "bank" | "calendar" | "file" }[]; changes: Record<string, string>; plain: string[]; total: number;
  tasks: { id: number; text: string; made: string }[];
  waiting: { file: number; n: number; name: string; company: string; amount: number; code: number; why: string | null; day: string }[];
  out: { id: number; reason: string; day: string; sent: number | null; name: string; amount: number }[];
  in: { id: number; name: string; amount: number; reason: string }[];
  recent: { file: number; n: number; name: string; company: string; amount: number; code: number; day: string; deposit: string }[];
  notices: { id: number; way: "in" | "out"; change: string; day: string; sent: number | null; used: string | null; target: string | null; old_account: string | null; old_routing: string | null; old_code: number | null; new_account: string | null; new_routing: string | null; new_code: number | null; applied: string | null; name: string }[];
}
const DISPUTE = ["R05", "R07", "R10", "R11", "R29"];
function Answer({ type, title, e, reasons }: { type: string; title: string; e: Answerable; reasons: [string, string][] }): ReactNode {
  return <Act type={type} title={title} fixed={{ file: e.file, n: e.n }} fields={[{ name: "reason", label: "Reason", kind: "choice", options: reasons.map(([code, name]) => [code, `${code} ${name}`]) }, { name: "why", label: "Why" }]} />;
}
function SendBack({ e, reasons }: { e: Returns["recent"][number]; reasons: Returns["reasons"] }): ReactNode {
  const debit = e.code % 10 >= 6, fixed = { file: e.file, n: e.n };
  return <>{debit && <Act type="ach.dispute" title="The customer did not allow it" fixed={fixed} fields={[{ name: "reason", label: "What the customer says", kind: "choice", options: [...PERSON, ["R29", "A business: we did not allow this"]] }, { name: "way", label: "The written statement came as", kind: "choice", options: [["paper", "A paper"], ["text", "A text message"]] }, { name: "statement", label: "What the statement says" }]} />}
    <Act type="ach.return" title="Send it back for another reason" fixed={fixed} fields={[{ name: "reason", label: "Reason", kind: "choice", options: reasons.filter((r) => !DISPUTE.includes(r.code)).map((r) => [r.code, `${r.code} ${r.name}`]) }, { name: "request", label: "What the other bank asked in writing (needed for R06 and R31)", optional: true }]} /></>;
}
function ReturnsPage(): ReactNode {
  const [customer, setCustomer] = useState(""), [account, setAccount] = useState(""), [amount, setAmount] = useState(""), [from, setFrom] = useState(""), [to, setTo] = useState(""), [skip, setSkip] = useState(0);
  const cents = amount.trim() ? toCents(amount) : null, q = `?customer=${encodeURIComponent(customer)}&account=${encodeURIComponent(account)}&amount=${cents ?? ""}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&skip=${skip}`;
  const { data: d, error } = useBank<Returns>(`transfer-returns${q}`);
  if (!d) return <Load error={error} />;
  const name = (code: string): string => d.reasons.find((r) => r.code === code)?.name ?? code;
  const facts = (a: string | null, r: string | null, c: number | null): string => [a, r, c === null ? null : c < 30 ? "checking" : "savings"].filter((x) => x !== null && x !== "").join(", ");
  return <><h2>Waits for a person</h2><Table heads={["Since", "What", ""]} rows={d.tasks.map((t) => [date(t.made), t.text, <Act type="transfer.task-done" title="Done" fixed={{ task: t.id }} fields={[]} />])} />
    <h2>Entries that wait for a person</h2><p>Money that could not be put in an account waits in the unclear line. Send it back, or book it to the right account. Booking needs a second person.</p>
    <Table heads={["Day", "Name", "From", "Why", ">Amount", ""]} rows={d.waiting.map((e) => [date(e.day), e.name, e.company, e.why ?? "", full(e.amount), <>{[22, 27, 32, 37].includes(e.code) && <Act type="ach.wait-return" title="Send it back" fixed={{ file: e.file, n: e.n }} fields={[{ name: "reason", label: "Reason", kind: "choice", options: d.reasons.filter((r) => !DISPUTE.includes(r.code)).map((r) => [r.code, `${r.code} ${r.name}`]) }, { name: "request", label: "What the other bank asked in writing (needed for R06 and R31)", optional: true }]} />}<Act type="ach.wait-book" title="Book it to an account" fixed={{ file: e.file, n: e.n }} fields={[{ name: "to", label: "Account number, like A-00012" }]} /></>])} />
    <h2>Received payments</h2><p>A debit takes money from a customer. A customer who did not allow one gets the money back at once, after giving a written statement. The 60 days count from the day it settled.</p>
    <Find label="Find a customer" value={customer} set={(v) => { setCustomer(v); setSkip(0); }} />
    <Find label="Find an account" value={account} set={(v) => { setAccount(v); setSkip(0); }} />
    <Find label="Find an amount, like 125.50" value={amount} set={(v) => { setAmount(v); setSkip(0); }} />
    <div className="law"><label>From<input type="date" value={from} onChange={(e) => { setFrom(e.target.value); setSkip(0); }} /></label><label>To<input type="date" value={to} onChange={(e) => { setTo(e.target.value); setSkip(0); }} /></label></div>
    <Table heads={["Day", "Account", "From", "Way", ">Amount", ""]} rows={d.recent.map((e) => [date(e.day), <Link page="people" id={e.deposit}>{e.deposit}</Link>, e.company, e.code % 10 >= 6 ? "Money out" : "Money in", full(e.amount), <SendBack e={e} reasons={d.reasons} />])} />
    <More skip={skip} total={d.total} set={setSkip} />
    <h2>Sent back by us</h2><Table heads={["Day", "Name", "Why", "State", ">Amount"]} rows={d.out.map((r) => [date(r.day), r.name, `${r.reason} ${name(r.reason)}`, r.sent ? "Sent" : "Goes out tonight", full(r.amount)])} />
    <h2>Came back to us</h2><Table heads={["Number", "Name", "Why", ">Amount"]} rows={d.in.map((r) => [r.id, r.name, `${r.reason} ${name(r.reason)}`, full(r.amount)])} />
    <h2>Returns that we can refuse</h2><p>The other bank sent our transfer back. If that was wrong (too late, a second copy, the wrong bank), we can refuse the return. We have 5 banking days.</p>
    <Table heads={["Day", "Name", "Why it came back", ">Amount", ""]} rows={d.toDishonor.map((e) => [date(e.day), e.name, `${e.reason} ${name(e.reason)}`, full(e.amount), <Answer type="ach.dishonor" title="Refuse this return" e={e} reasons={d.dishonorReasons} />])} />
    <h2>Our returns that the other bank refused</h2><p>If our return was right, we can say so. We have 2 banking days.</p>
    <Table heads={["Day", "Name", "Why it was refused", ">Amount", ""]} rows={d.toContest.map((e) => [date(e.day), e.name, `${e.reason} ${d.dishonorReasons.find(([c]) => c === e.reason)?.[1] ?? ""}`, full(e.amount), <Answer type="ach.contest" title="Say our return was right" e={e} reasons={d.contestReasons} />])} />
    <h2>Notices of change</h2><p>A notice of change says: the entry worked, but correct your facts for next time. A person must say yes before we use it.</p>
    <Table heads={["Day", "Way", "Name", "What is wrong", "Old facts", "New facts", "What happened"]} rows={d.notices.map((x) => [date(x.day), x.way === "in" ? "To us" : "From us", x.name, `${x.change} ${d.changes[x.change] ?? ""}`, facts(x.old_account, x.old_routing, x.old_code), facts(x.new_account, x.new_routing, x.new_code), x.way === "in" ? <>{x.used}{!x.applied && x.target && <Act type="ach.noc-approve" title="Use this change" fixed={{ notice: x.id }} fields={[]} />}</> : x.sent ? "Sent" : "Goes out tonight"])} />
    <h2>All reasons to send back</h2><Table heads={["Code", "What it means", "Time to send it back"]} rows={d.reasons.map((r) => [r.code, r.name, r.days ? `${r.days} ${r.count === "bank" ? "banking" : "calendar"} days` : r.count === "file" ? "With the next file" : "No set limit here"])} /></>;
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
    <h2>Company files</h2><p>The first file of a company, and a file above its limit, need a second person at the bank. The limit for each day counts the files that leave on the same day.</p>
    <Table heads={["Number", "Company", "What", "State", ">People", ">Total", ""]} rows={d.batches.map((b) => [b.id, b.company, b.way === "pay" ? "Pay" : "Collect", <>{BATCH[b.status]}{b.why ? `: ${b.why}` : ""}</>, b.items, full(b.total), <>{["preview", "held"].includes(b.status) && <Act type="batch.send" title="Send it" fixed={{ batch: b.id }} fields={[]} />}{["preview", "held", "approved"].includes(b.status) && <Act type="batch.cancel" title="Stop it" fixed={{ batch: b.id }} fields={[]} />}</>])} />
    {d.batches.filter((b) => ["preview", "held", "approved"].includes(b.status)).map((b) => <details key={b.id}><summary>Preview of file {b.id} of {b.company}</summary><Table heads={["Line", "Name", "Account ends in", ">Amount"]} rows={d.lines.filter((l) => l.batch === b.id).map((l) => [l.n, l.name, l.last4, full(l.amount)])} /></details>)}</>;
}

interface Mine {
  reasons: Returns["reasons"]; plain: string[];
  repeats: { id: number; name: string; last4: string; amount: number; every: string; next_due: string; end_day: string | null; status: string; skips: string[] | null }[];
  permissions: { id: number; name: string; last4: string; purpose: string; loan: string | null; status: string; ready_on: string | null; why: string | null; day_limit: number }[];
  pulls: { id: number; name: string; amount: number; status: string; free_on: string | null }[];
  waiting: { id: number; name: string; amount: number }[];
  recent: Returns["recent"];
}
const EVERY: Record<string, string> = { once: "One time", week: "Every week", "two-weeks": "Every two weeks", month: "Every month" };
/** The signed paper or recorded yes for a pull permission. */
function PullAdd({ id }: { id: string }): ReactNode {
  const [doc, setDoc] = useState<{ name: string; type: string; data: string } | null>(null);
  const read = (f: File | undefined): void => {
    if (!f) { setDoc(null); return; }
    const r = new FileReader();
    r.onload = () => setDoc({ name: f.name, type: f.type || "text/plain", data: String(r.result).split(",")[1] ?? "" });
    r.readAsDataURL(f);
  };
  return <><label className="find">Attach the signed paper or recorded yes<input type="file" accept="application/pdf,image/png,image/jpeg,text/plain" onChange={(e) => read(e.target.files?.[0])} /></label>
    <Act type="pull.add" title="Record a yes to take money" fixed={{ deposit: id, ...(doc ? { document: doc.data, docName: doc.name, docType: doc.type } : {}) }} fields={[...where, { name: "purpose", label: "What the money is for", kind: "choice", options: [["deposit", "To put in this account"], ["loan", "To pay a loan"]] }, { name: "loan", label: "Loan number", optional: true }, { name: "dayLimit", label: "Limit for each day", kind: "money" }, ...yes]} /></>;
}
/** On the customer page: a new account whose first money comes from the person's account at another bank. */
function OpenByPull({ id }: { id: string }): ReactNode {
  const { me } = useApp(), { data: p, error } = useBank<{ id: string; name: string; type: string }[]>("products");
  if (!me.can.includes("deposit.open-pull")) return null;
  if (!p) return <Load error={error} />;
  const kinds = p.filter((x) => x.type !== "certificate" && !(me.bank.kind === "cu" && x.id === "share")).map((x): [string, string] => [x.id, x.name]);
  return <><h2>New account, first money from another bank</h2>
    <p className="note">The account opens empty. A test entry goes to the other bank first. Then the money is taken, and it stays on hold until the time for a return has passed.</p>
    <Act type="deposit.open-pull" title="Open an account with money from another bank" fixed={{ customer: id }} fields={[{ name: "product", label: "Kind of account", kind: "choice", options: kinds }, ...where, { name: "amount", label: "First deposit", kind: "money" }, ...yes]} /></>;
}
function OnAccount({ id }: { id: string }): ReactNode {
  const { me } = useApp(), { data: d, ask } = useReasoned<Mine>(`account-transfers/${id}`, id);
  if (!d) return ask;
  const fixed = { deposit: id };
  return <><h2>Repeat payments to other banks</h2>
    <Table heads={["To", "How often", "Next", ">Amount", ""]} rows={d.repeats.map((r) => [`${r.name}, ends in ${r.last4}`, `${EVERY[r.every]}${r.end_day ? `, until ${date(r.end_day)}` : ""}`, r.status === "on" ? `${date(r.next_due)}${r.skips?.includes(r.next_due) ? " (stopped for this day)" : ""}` : r.status === "done" ? "Finished" : "Stopped", full(r.amount), r.status === "on" ? <Act type="repeat.stop" title="Stop" fixed={{ repeat: r.id }} fields={[{ name: "date", label: "Only the payment of this day (skip to stop all)", kind: "date", optional: true }]} /> : ""])} />
    <p className="note">To stop a payment, the customer must say it at least three business days before.</p>
    <Act type="repeat.add" title="Set up a repeat payment" fixed={fixed} fields={[...where, amount, { name: "every", label: "How often", kind: "choice", options: Object.entries(EVERY) }, { name: "first", label: "First payment", kind: "date", value: me.day }, { name: "end", label: "No payment after", kind: "date", optional: true }, ...yes]} />
    {d.waiting.map((t) => <Act key={t.id} type="transfer.cancel" title={`Stop ${full(t.amount)} to ${t.name} before it goes`} fixed={{ transfer: t.id }} fields={[]} />)}
    <h2>Money from an account at another bank</h2><p>First the person signs a yes. Keep the signed paper or the recorded yes, and the limit for each day. Then a test entry with no money goes out. After that money can be taken. It stays on hold until the time for a return has passed.</p>
    <Table heads={["Permission", "From", "For", "State", ""]} rows={d.permissions.map((p) => [p.id, `${p.name}, ends in ${p.last4}`, p.purpose === "loan" ? `Loan ${p.loan}` : `This account, up to ${full(p.day_limit)} each day`, p.status === "stopped" ? `Stopped: ${p.why ?? ""}` : !p.ready_on ? "The test goes out tonight" : p.ready_on > me.day ? `Test out, ready ${date(p.ready_on)}` : "Ready",
      p.status === "active" ? <><Act type="pull.take" title="Take money" fixed={{ permission: p.id }} fields={[amount]} /><Act type="pull.stop" title="End the permission" fixed={{ permission: p.id }} fields={[]} /></> : ""])} />
    <Table heads={["From", "State", "Free on", ">Amount"]} rows={d.pulls.map((p) => [p.name, ST[p.status], p.free_on ? date(p.free_on) : "", full(p.amount)])} />
    <PullAdd id={id} />
    <h2>Payments received into this account</h2><p>If a customer says they did not allow a debit, use its button here. <Link page="transfer-returns">Find an older payment</Link></p>
    <Table heads={["Day", "From", "Way", ">Amount", ""]} rows={d.recent.map((e) => [date(e.day), e.company, e.code % 10 >= 6 ? "Money out" : "Money in", full(e.amount), <SendBack e={e} reasons={d.reasons} />])} /></>;
}

export default webArea({
  id: "transfers",
  customer: ({ id }) => <OpenByPull id={id} />,
  account: OnAccount,
  pages: [
    { id: "transfer-returns", group: "Money that moves", name: "Returned and corrected", asks: "Which transfers came back, or need a correction?", view: ReturnsPage, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"], explain: () => ({
      what: "Transfers that were sent back, by us or to us, and notices that our facts were wrong.", why: "A return has a time limit. After it, the bank may have to pay the loss itself.", go: "Look at what was received. As a teller, record that a customer did not allow a debit.",
      words: [["Return", "A transfer that goes back to the bank that sent it, with a code that says why."], ["Debit", "A transfer that takes money out of an account."], ["Notice of change", "The other bank says: it worked, but correct the number for next time."], ["Unclear item", "Money that waits for its right account, with an owner and an age."]] }) },
    { id: "companies", group: "Money that moves", name: "Company payments", asks: "Which businesses pay staff or collect bills through us?", view: CompaniesPage, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"], kinds: ["bank", "cu", "npo"], explain: () => ({
      what: "Businesses send a list of people to pay, or to collect from. The bank turns it into transfers.", why: "A wrong list moves a lot of money at once. So there are limits, a preview and sometimes a second person.", go: "Look at the company file that waits. Enter as a manager and answer it on the Approvals page.",
      words: [["Payroll", "The list of pay for the people who work at a company."], ["CSV", "A simple list in text, with commas between the parts."], ["Limit", "The most that one file, or one day, may hold without a second person."]] }) },
  ],
  actions: {
    "transfer.cancel": "Stop a transfer before it goes", "ach.window": "Send the same-day file (pretend)", "ach.dispute": "A customer did not allow a debit", "ach.return": "Send a received entry back", "ach.wait-return": "Send a waiting entry back", "ach.wait-book": "Book a waiting entry to an account", "ach.noc-approve": "Use a change notice", "ach.dishonor": "Refuse a return", "ach.contest": "Say that our return was right", "transfer.task-done": "Mark a transfer task done",
    "repeat.add": "Set up a repeat payment", "repeat.stop": "Stop a repeat payment", "pull.add": "Record a yes to take money", "deposit.open-pull": "Open an account with money from another bank", "pull.take": "Take money from another bank", "pull.stop": "End a permission to take money",
    "company.add": "Make a company agreement", "company.stop": "Stop a company agreement", "batch.make": "Load a company file", "batch.send": "Send a company file", "batch.cancel": "Stop a company file",
  },
});
