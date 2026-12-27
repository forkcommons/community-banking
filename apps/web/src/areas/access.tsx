// The screens of staff rights: who may do what, what changed, and the extra parts on the customer, account and loan pages.
import { useState } from "react";
import type { ReactNode } from "react";
import { call, date, full, newKey } from "../api.ts";
import type { ApiError, Outcome } from "../api.ts";
import { Act, Link, Load, Table, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";
import { AskReason, because } from "../pages.tsx";
import { ROLES } from "../words.ts";
import { NAICS } from "../naics.ts";

const JOBS: [string, string][] = [["teller", "Teller"], ["lender", "Lender"], ["manager", "Manager"], ["operations", "Back office"], ["compliance", "Rules officer"], ["board", "Board member"], ["auditor", "Auditor"], ["admin", "Admin"]];
const jobName = (r: string): string => JOBS.find(([k]) => k === r)?.[1] ?? (r === "board" ? "Board" : r);
interface Person { id: string; name: string; role: string; active: boolean; off: string | null; lock_from: string | null; lock_to: string | null; customer: string | null }
interface Access { staff: Person[]; jobLimits: { job: string; what: string; amount: number }[]; staffLimits: { staff: string; what: string; amount: number }[]; tellerLimit: number; what: Record<string, string> }
interface Waiting { rows: { id: string; borrower: string; purpose: string; own_part: number; rate: string; insider: boolean; board: string | null; boardDone: boolean; votes: string[]; yes: string[]; bought?: boolean }[]; boardAmount: number; insiderFrom: number }
interface Rights { year: number; commands: { id: string; title: string; who: string[]; second: boolean; yes: string[] }[]; reads: { path: string; who: string[] | "all" }[]; signed: { by: string; role: string; day: string; current: boolean }[] }

/** A button for one action without fields. */
function Do({ type, input, label }: { type: string; input: object; label: string }): ReactNode {
  const app = useApp(), [say, setSay] = useState("");
  if (!app.me.can.includes(type)) return null;
  const go = (): void => { void call<Outcome>(app.url("commands"), { key: newKey(), type, input }).then((o) => { setSay(o.status === "done" ? "Done." : o.status === "waiting" ? "It waits for a second person." : `Not done. ${o.error ?? ""}`); app.changed(); }, (e: ApiError) => setSay(e.message)); };
  return <><button className="link" onClick={go}>{label}</button>{say && <small role="status"> {say}</small>}</>;
}

function Rights(): ReactNode {
  const { me } = useApp(), sees = ["manager", "board", "auditor", "compliance", "admin"].includes(me.role);
  return <>{sees ? <><Staff /><Limits /><RightsList /></> : <p className="say wait">Enter as a manager, admin or auditor to see the staff rights.</p>}
    {["manager", "lender", "board", "auditor"].includes(me.role) && <LargeLoans />}
    {["manager", "compliance", "auditor"].includes(me.role) && <Looks />}
    <h2>Your own password</h2><Password /></>;
}
export function Password(): ReactNode { return <Act type="staff.password" title="Change your password" fields={[{ name: "old", label: "Old password", kind: "password" }, { name: "password", label: "New password, at least 12 letters", kind: "password" }]} />; }

function Staff(): ReactNode {
  const { data: d, error } = useBank<Access>("access");
  if (!d) return <Load error={error} />;
  const people: [string, string][] = d.staff.map((s) => [s.id, `${s.name} (${s.id})`]), who: Field = { name: "staff", label: "Person", kind: "choice", options: people };
  return <><h2>People</h2><Table heads={["Sign-in name", "Name", "Job", "State", "Own customer number"]} rows={d.staff.map((s) => [s.id, s.name, jobName(s.role), s.off ? `Turned off ${date(s.off)}` : s.lock_from ? `Locked ${date(s.lock_from)} to ${date(s.lock_to)}` : s.active ? "Works" : "Waits for a second person", s.customer ? <Link page="people" id={s.customer}>{s.customer}</Link> : ""])} />
    <Act type="staff.off" title="Turn a person off" fields={[who, { name: "why", label: "Why" }]} />
    <Act type="staff.on" title="Turn a person on again" fields={[who]} />
    <Act type="staff.job" title="Change a person's job" fields={[who, { name: "role", label: "New job", kind: "choice", options: JOBS }]} />
    <Act type="staff.lock" title="Lock a person for a vacation" fields={[who, { name: "from", label: "First day", kind: "date" }, { name: "to", label: "Last day", kind: "date" }]} />
    <Act type="staff.unlock" title="Take a lock away" fields={[who]} />
    <Act type="staff.phone" title="Give a new phone code" fields={[who]} />
    <Act type="staff.link" title="Say which customer a person is" fields={[who, { name: "customer", label: "Customer number, like C-00012. Leave empty for none", optional: true }]} shape={(x) => ({ customer: null, ...x })} /></>;
}
function Limits(): ReactNode {
  const { data: d, error } = useBank<Access>("access");
  if (!d) return <Load error={error} />;
  const what = Object.entries(d.what), name = (k: string): string => d.what[k] ?? k;
  return <><h2>Limits in dollars</h2><p>Above the limit, a second person must say yes. A loan above it needs two other managers. Cash, transfers and late fees count for the whole day. The person who says yes needs a limit as large; a manager with no line for cash or transfers may say yes to any amount. The limit of the job “Board” is the loan amount above which the board votes too. Cash and transfers without a line use {full(d.tellerLimit)}.</p>
    <Table heads={["Job", "For", ">Limit"]} rows={d.jobLimits.map((l) => [jobName(l.job), name(l.what), full(l.amount)])} />
    <h3>People with their own limit</h3><Table heads={["Person", "For", ">Limit"]} rows={d.staffLimits.map((l) => [l.staff, name(l.what), full(l.amount)])} />
    <Act type="limit.set" title="Set the limit of one person" fields={[{ name: "staff", label: "Person", kind: "choice", options: d.staff.map((s) => [s.id, s.name]) }, { name: "what", label: "For", kind: "choice", options: what }, { name: "amount", label: "Limit. Leave empty to use the limit of the job", kind: "money", optional: true }]} shape={(x) => ({ amount: null, ...x })} />
    <Act type="job.limit" title="Set the limit of a job" fields={[{ name: "job", label: "Job", kind: "choice", options: [...JOBS.slice(0, 4), ["board", "Board"]] }, { name: "what", label: "For", kind: "choice", options: what }, { name: "amount", label: "Limit", kind: "money" }]} /></>;
}
function LargeLoans(): ReactNode {
  const { data: d, error } = useBank<Waiting>("access/loans");
  if (!d) return <Load error={error} />;
  return <><h2>Loan applications that wait</h2><p>The board votes on a loan above {full(d.boardAmount)}, and on a loan to an insider who then owes more than {full(d.insiderFrom)}.</p>
    <Table heads={["Loan", "Borrower", ">Our part", "Insider", "Committee yes", "Board", ""]} rows={d.rows.map((l) => [l.bought ? <Link page="shared">{l.id}</Link> : <Link page={l.id.startsWith("R-") ? "lines" : "loans"} id={l.id}>{l.id}</Link>, l.borrower, full(l.own_part), l.insider ? "Yes" : "", l.votes.join(", "), l.board ? (l.boardDone ? `Said yes: ${l.yes.join(", ")}` : "Must say yes") : "Not needed", <><Do type="loan.vote" input={{ loan: l.id }} label="Vote yes" />{l.board && !l.boardDone && <Do type="board.yes" input={{ about: l.id }} label="Yes for the board" />}</>])} /></>;
}
function Looks(): ReactNode {
  const { data: d, error } = useBank<{ people: { staff: string; opened: number; lists: number; staff_accounts: number; downloads: number }[]; unusual: { at: string; staff: string; what: string; about: string | null }[]; reviews: { day: string; by: string; note: string | null }[] }>("access/looks");
  if (!d) return <Load error={error} />;
  return <><h2>Who looked, in the last seven days</h2><Table heads={["Person", ">Records opened", ">Lists seen", ">Staff accounts opened", ">Files taken"]} rows={d.people.map((p) => [p.staff, p.opened, p.lists, p.staff_accounts, p.downloads])} />
    <h3>Looks to check</h3><Table heads={["When", "Who", "What", "About and reason"]} rows={d.unusual.map((x) => [x.at.slice(0, 16).replace("T", " "), x.staff, x.what, x.about ?? ""])} />
    <p className="note">{d.reviews[0] ? `Last read by ${d.reviews[0].by} on ${date(d.reviews[0].day)}.` : "No manager marked this list as read yet."}</p>
    <Act type="looks.review" title="Mark this week's list as read" fields={[{ name: "note", label: "Note", optional: true }]} /></>;
}
function RightsList(): ReactNode {
  const { data: d, error } = useBank<Rights>("access/rights");
  if (!d) return <Load error={error} />;
  const jobs = (w: string[] | "all"): string => (w === "all" ? "Every job" : w.map((r) => ROLES.find((x) => x.role === r)?.name ?? jobName(r)).join(", "));
  const signed = (role: string): string => { const s = d.signed.filter((x) => x.role === role && x.current).at(-1); return s ? `${s.by}, ${date(s.day)}` : "not signed"; };
  return <><h2>Who can do what</h2><p>The program makes this list from its own code. A manager and a board member sign it each year. A change of the list, of a limit or of a job makes the signature old.</p>
    <dl className="facts"><div><dt>Year</dt><dd>{d.year}</dd></div><div><dt>Manager</dt><dd>{signed("manager")}</dd></div><div><dt>Board</dt><dd>{signed("board")}</dd></div></dl>
    <Act type="rights.sign" title="Sign this list" fields={[]} />
    <details><summary>Actions ({d.commands.length})</summary><Table heads={["Action", "Who may", "Second person"]} rows={d.commands.map((c) => [c.title, jobs(c.who), c.second ? `When needed: ${jobs(c.yes)}` : ""])} /></details>
    <details><summary>Pages of data ({d.reads.length})</summary><Table heads={["Data", "Who may read it"]} rows={d.reads.map((r) => [r.path, jobs(r.who)])} /></details></>;
}

function Changes(): ReactNode {
  const { me } = useApp(), [day, setDay] = useState(""), { data: d, error } = useBank<{ days: { day: string; changes: number; reviewed: string | null }[]; rows: { n: number; what: string; id: string; field: string; old: string | null; new: string | null; day: string; who: string | null; second: string | null }[] }>(`access/changes${day ? `?day=${day}` : ""}`);
  if (!["manager", "compliance", "auditor"].includes(me.role)) return <p className="say wait">Enter as a manager, rules officer or auditor to see this list.</p>;
  if (!d) return <Load error={error} />;
  const shown = d.rows[0]?.day;
  return <><h2>Days</h2><Table heads={["Day", ">Changes", "Looked at by"]} rows={d.days.map((x) => [<button className="link" onClick={() => setDay(x.day)}>{date(x.day)}</button>, x.changes, x.reviewed ?? "no one yet"])} />
    {shown && <><h2>Changes of {date(shown)}</h2><Table heads={["Kind", "Of", "Detail", "Before", "After", "Who", "Second person"]} rows={d.rows.map((r) => [r.what, r.id, r.field, r.old ?? "", r.new ?? "", r.who ?? "the program", r.second ?? ""])} />
      <Do type="change.review" input={{ day: shown }} label={`Mark ${date(shown)} as looked at`} /></>}
    <p><a href={`/api/${me.bank.id}/reports/changed-details?csv&from=${me.day.slice(0, 4)}-01-01`}>Save all of this year for a spreadsheet</a></p></>;
}

function CustomerExtra({ id }: { id: string }): ReactNode {
  const same: [string, string] = ["", "No change"], fields: Field[] = [{ name: "name", label: "New name", optional: true }, { name: "address", label: "New address", optional: true }, { name: "phone", label: "New phone", optional: true }, { name: "email", label: "New email", optional: true }, { name: "born", label: "Birth date", kind: "date", optional: true }, { name: "kind", label: "Kind", kind: "choice", options: [same, ["person", "Person"], ["business", "Business"], ["nonprofit", "Nonprofit"], ["government", "Government"]], optional: true },
    { name: "naics", label: "Kind of business (NAICS two-digit sector), for a business", kind: "choice", options: [same, ...NAICS], optional: true },
    { name: "taxId", label: "New tax number, made up, nine digits", optional: true }, { name: "insider", label: "Insider (director, officer or large owner)", kind: "choice", options: [same, ["yes", "Yes"], ["no", "No"]], optional: true }, { name: "linkedTo", label: "Counts together with customer number", optional: true }, { name: "clear", label: "Take a detail away", kind: "choice", options: [["", "Nothing"], ["address", "The address"], ["phone", "The phone"], ["email", "The email"], ["naics", "The kind of business"], ["born", "The birth date"], ["linkedTo", "The link to another customer"]], optional: true }];
  return <Act type="customer.change" title="Correct the details" fixed={{ customer: id }} fields={fields} shape={({ insider, clear, ...x }) => ({ ...x, ...(insider ? { insider: insider === "yes" } : {}), ...(clear ? { [String(clear)]: null } : {}) })} />;
}
function Certificate({ id }: { id: string }): ReactNode {
  const [why, setWhy] = useState(""), { data: d, error } = useBank<{ opened: string; term_start: string | null; matures: string; at_end: string; end_to: string | null; terms: { from_day: string; rate: string }[]; others: { id: string; name: string }[] }>(`access/certificate/${id}${because(why)}`);
  const { me } = useApp();
  // Not every account is a certificate. Only a staff account asks for a reason here.
  if (["board", "admin"].includes(me.role)) return null;
  if (!d) return error?.message.startsWith("Staff account") ? <AskReason error={error} set={setWhy} /> : null;
  const word = d.at_end === "renew" ? "It starts again" : d.at_end === "move" ? `It stops and the money goes to ${d.end_to}` : "It stops and the money waits, with no penalty";
  return <><h2>When this certificate ends</h2><dl className="facts"><div><dt>First opened</dt><dd>{date(d.opened)}</dd></div><div><dt>This term started</dt><dd>{date(d.term_start ?? d.opened)}</dd></div><div><dt>Ends</dt><dd>{date(d.matures)}</dd></div><div><dt>Then</dt><dd>{word}</dd></div></dl>
    <p>A letter goes out 30 days before the end. After it starts again, there are 10 days to close it without a penalty.</p>
    <Act type="cert.end" title="Choose what happens at the end" fixed={{ deposit: id }} fields={[{ name: "choice", label: "At the end", kind: "choice", options: [["renew", "Start again"], ["move", "Stop, and move the money"], ["wait", "Stop, and let the money wait"]] }, ...(d.others.length ? [{ name: "to", label: "Move the money to", kind: "choice" as const, options: d.others.map((o): [string, string] => [o.id, `${o.id}, ${o.name}`]) }] : [])]} shape={({ to, ...x }) => ({ ...x, ...(x["choice"] === "move" ? { to } : {}) })} />
    <h3>Terms so far</h3><Table heads={["From", ">Rate"]} rows={d.terms.map((t) => [date(t.from_day), `${t.rate}%`])} /></>;
}
function LoanExtra({ id }: { id: string }): ReactNode {
  const { me } = useApp(), { data: d } = useBank<Waiting>("access/loans"), l = d?.rows.find((x) => x.id === id);
  if (!["manager", "lender", "board", "auditor"].includes(me.role)) return null;
  // A new rate for an insider with no loan to compare with needs the board first.
  const rate = me.role === "board" ? <Act type="board.yes" title="Say yes for the board to a new rate" fields={[{ name: "rate", label: "The new rate, percent" }]} shape={(x) => ({ about: `${id} rate ${Number(x["rate"])}` })} /> : null;
  if (!l) return rate;
  return <><h2>Votes</h2><p>Committee yes: {l.votes.join(", ") || "none yet"}. {l.board ? `${l.board} ${l.boardDone ? "The board said yes." : "The board did not say yes yet."}` : "The board need not vote."}</p>
    <Do type="loan.vote" input={{ loan: id }} label="Vote yes in the committee" />{l.board && !l.boardDone && <Do type="board.yes" input={{ about: id }} label="Say yes for the board" />}
    {l.insider && <><p>When no loan to another person compares with this one, the yes needs a written reason and the board.</p><Act type="loan.decide" title="Say yes with a written reason" fixed={{ loan: id, yes: true }} fields={[{ name: "why", label: "Why this rate is right" }]} />{!l.board && <Do type="board.yes" input={{ about: id }} label="Say yes for the board" />}</>}</>;
}

export default webArea({
  id: "access",
  actions: { "customer.change": "Change a customer", "staff.off": "Turn a person off", "staff.on": "Turn a person on again", "staff.job": "Change a job", "staff.lock": "Lock for a vacation", "staff.unlock": "Take a lock away", "staff.password": "Change own password", "staff.phone": "New phone code", "staff.link": "Link a staff member to a customer", "limit.set": "Limit of a person", "job.limit": "Limit of a job", "loan.vote": "Loan committee vote", "board.yes": "Board says yes", "change.review": "Mark changes as looked at", "looks.review": "Mark looks as read", "rights.sign": "Sign the rights list", "cert.end": "What happens when a certificate ends" },
  customer: CustomerExtra, account: Certificate, loan: LoanExtra,
  pages: [
    { id: "access", group: "House", name: "Staff rights", asks: "Who may do what, and how much?", view: Rights, explain: () => ({ what: "Every person who works here, the limit of each, large loans that wait, who looked at records, and the full list of rights.", why: "A thief inside the bank is stopped by limits, by a second person and by knowing that someone reads who looked.", go: "Enter as an admin and set a limit for one person. Then change to manager and say yes on the page “Second person”.", words: [["Second person", "Another staff member who must agree before the action happens."], ["Insider", "A director, officer or large owner. Their loans have their own law."]] }) },
    { id: "changes", group: "Safety and rules", name: "Changed details", asks: "What changed, and who changed it?", view: Changes, explain: () => ({ what: "Each changed name, address, limit, rate and staff member, with the old and the new value.", why: "A quiet change of an address is how much theft starts. A second person reads the list.", go: "Change a phone number on a customer page. Then enter as the rules officer and look at the day after it is closed.", words: [["Looked at", "A person who did not make the changes read the list of that day."]] }) },
  ],
});
