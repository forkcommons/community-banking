import { useState } from "react";
import type { ReactNode } from "react";
import { date, full } from "../api.ts";
import { Act, Link, Load, Table, Tile, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";
import "./returns.css";
import type { AreaPage } from "../registry.ts";

type Unit = "cents" | "percent" | "count" | "yesno" | "text" | "date";
interface QEarlier { value: number | null; text: string | null; day: string; made_by: string | null }
interface QLine { code: string; schedule: string; line: string; name: string; how: string | null; why: string | null; unit: Unit; state: "filled" | "zero" | "unknown"; value: number | null; text?: string | null; history?: QEarlier[]; note?: string; zeroRule?: string; typed_by?: string | null; typed_day?: string | null }
interface QCheck { id: string; name: string; pass: boolean | null; text: string ; kind?: string; result?: string; hand?: { how: string; note: string; by: string; second_by: string | null; day: string } }
interface QReport { noPlace?: { id: string; purpose: string }[];  form: string; title: string; source: string; period: string; day: string; schedules: { id: string; name: string }[]; lines: QLine[]; checks: QCheck[]; unplaced?: { code: string; name: string; balance: number }[]; counts: { filled: number; zero: number; unknown: number } }
interface QuarterData { period: string; form: string; title: string; formTitle: string; preview: boolean; lastEnded: string; due: string; unit: string; officialChecks?: number; officialHeld: number; officialTotal: number; notHeld: Record<string, number>; reasons: Record<string, string>; isCu: boolean; charter: { charter: string; lowIncome: boolean } | null; xbrl?: boolean; sendFormat?: { accepted: string; public: string; missing: string } | null; periods: { period: string; ended: boolean; saved: boolean; signed: boolean; version: number | null }[]; versions: { id: number; version: number; signed_by: string | null; signed_day: string | null; second_by: string | null; amends: number | null }[]; report: QReport; saved: boolean; id: number | null; signed_by: string | null; signed_day: string | null; second_by: string | null; amends: number | null; fingerprint: string; changed?: string[] }
const show = (unit: Unit, value: number | null, text?: string | null): string => unit === "text" ? text ?? "" : unit === "date" ? date(text) : value === null ? "" : unit === "cents" ? full(value) : unit === "percent" ? `${value}%` : unit === "yesno" ? (value ? "Yes" : "No") : value.toLocaleString("en-US");
const empty = (l: QLine): boolean => l.value === null && !l.text;
const val = (l: QLine): string => (l.state === "zero" ? (l.unit === "yesno" ? "No (we do not do this)" : "0 (we do not do this)") : l.how === "typed" && empty(l) ? "still to type" : l.state === "unknown" || empty(l) ? "not known" : show(l.unit, l.value, l.text));
/** The saved value as a person would type it. */
const resultOf = (c: QCheck): string => (c.result ? c.result : c.pass === true ? "OK" : c.pass === null ? "Not checked" : c.hand?.how === "passed" ? "Not OK, passed by hand" : c.kind === "warning" ? (c.hand ? "Explained" : "To explain") : "Not OK");
/** A warning takes a written explanation; a failed check can be passed by hand by two officers. Signing waits for this. */
function CheckNotes({ report, checks, reasons }: { report: number; checks: QCheck[]; reasons: Record<string, string> }): ReactNode {
  const open = checks.filter((c) => c.pass === false && c.kind !== "summary");
  const pick = (list: QCheck[]): Field => ({ name: "check", label: "Check", kind: "choice", options: list.map((c) => [c.id, c.name] as [string, string]) });
  const warnings = open.filter((c) => c.kind === "warning"), errors = open.filter((c) => c.kind !== "warning");
  return <>{warnings.length > 0 && <Act type="quarter.explain" title="Explain a warning" fixed={{ report }} fields={[pick(warnings), ...(Object.keys(reasons).length ? [{ name: "code", label: "Reason code the FFIEC gives", kind: "choice" as const, options: Object.entries(reasons), value: "8" }] : []), { name: "explanation", label: "Why the figure is right" }]} shape={(x) => ({ ...x, ...(x["code"] ? { code: Number(x["code"]) } : {}) })} />}
    {errors.length > 0 && <Act type="quarter.pass" title="Pass a failed check by hand (a second officer must say yes)" fixed={{ report }} fields={[pick(errors), { name: "reason", label: "Why the check does not apply or is read wrongly" }]} />}</>;
}
const inputOf = (l: QLine): string => l.text ?? (l.value === null ? "" : l.unit === "cents" ? (l.value / 100).toFixed(2) : l.unit === "yesno" ? (l.value ? "yes" : "no") : String(l.value));
const HOW_TO: Record<Unit, string> = { cents: "an amount in dollars, like 125.50", percent: "a percent, like 4.5", count: "a count, like 3", yesno: "yes or no", text: "words", date: "a date" };

/** The form always belongs to the line that is shown: it is made again when the line or its value changes. */
function TypeLine({ period, lines }: { period: string; lines: QLine[] }): ReactNode {
  const [code, setCode] = useState("");
  const line = lines.find((l) => l.code === code) ?? lines[0];
  if (!line) return <p className="note">No line that a person types matches.</p>;
  const key = `${period} ${line.code} ${inputOf(line)}`, label = `${line.code}: ${HOW_TO[line.unit]}`;
  return <>
    <p><label>Line that a person types <select value={line.code} onChange={(e) => setCode(e.target.value)}>{lines.map((l) => <option key={l.code} value={l.code}>{l.code}{empty(l) ? " (still to type)" : ""}: {l.name}</option>)}</select></label></p>
    <p className="note">{line.name}. Saved now: {empty(line) ? "nothing" : `${show(line.unit, line.value, line.text)}, by ${line.typed_by} on ${date(line.typed_day)}`}.{line.history && line.history.length > 0 && ` Before: ${line.history.map((h) => `${h.value === null && h.text === null ? "cleared" : show(line.unit, h.value, h.text)} (${h.made_by}, ${date(h.day)})`).join("; ")}.`}</p>
    <Act key={key} type="quarter.typed" title={`Type the value of ${line.code}`} button="Save the value" fixed={{ period, code: line.code }}
      fields={[line.unit === "yesno" ? { name: "value", label, kind: "choice", options: [["", "Choose yes or no"], ["yes", "Yes"], ["no", "No"]], value: inputOf(line) } : { name: "value", label, kind: line.unit === "date" ? "date" : "text", value: inputOf(line) }]} />
    {!empty(line) && <Act key={`clear ${key}`} type="quarter.typed" title={`Clear the value of ${line.code}`} button="Clear the value" fixed={{ period, code: line.code, value: "" }} fields={[]} />}
  </>;
}
const sourceOf = (l: QLine): string => l.how === "typed" ? (l.typed_by ? `a person types it: ${l.typed_by} on ${date(l.typed_day)}` : "a person types it") : l.how && l.how !== "fn:" && !l.how.startsWith("fn:") && !l.how.startsWith("gl:") ? l.how : l.how?.startsWith("gl:") ? `books line ${l.how.slice(3)}` : l.how?.startsWith("fn:") ? "worked out from the books" : l.how?.startsWith("bank:") ? "from the bank's settings" : l.why ? `${l.why}${l.zeroRule ? `. ${l.zeroRule}` : ""}` : l.state === "zero" ? `we do not do this${l.zeroRule ? `. ${l.zeroRule}` : ""}` : "not known";

const PLACE = { name: "place", label: "Place", kind: "choice" as const, options: [["first", "First loan on the house"], ["junior", "Junior, behind another loan"]] as [string, string][] };
function Quarter({ id }: { id: string }): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<QuarterData>(`returns/quarter${id ? `?period=${encodeURIComponent(id)}` : ""}`);
  const [pick, setPick] = useState(""), [find, setFind] = useState(""), [todo, setTodo] = useState(false);
  if (!d) return <Load error={error} />;
  const r = d.report, signed = d.signed_by !== null;
  const shown = r.schedules.find((s) => s.id === pick) ?? r.schedules[0];
  const search = find.trim().toLowerCase();
  const lines = r.lines.filter((l) => shown && l.schedule === shown.id).filter((l) => !search || l.code.toLowerCase().includes(search) || l.name.toLowerCase().includes(search)).filter((l) => !todo || (l.how === "typed" && empty(l)));
  const typedHere = r.lines.filter((l) => shown && l.schedule === shown.id && l.how === "typed");
  const toType = typedHere.filter(empty);
  const choices = [...toType, ...typedHere.filter((l) => !empty(l))].filter((l) => !search || l.code.toLowerCase().includes(search) || l.name.toLowerCase().includes(search));
  return <>
    <h2>Quarters</h2>
    <p>{d.periods.map((p) => p.period === d.period ? <b key={p.period}>{date(p.period)}</b> : <span key={p.period}> <Link page="quarter" id={p.period}>{date(p.period)}{p.ended ? "" : " (preview)"}</Link> </span>)}</p>
    <div className="tiles"><Tile label="Report date" value={date(d.period)} /><Tile label="Due" value={date(d.due)} /><Tile label="Form" value={d.formTitle} /><Tile label="Lines filled" value={String(r.counts.filled)} /><Tile label="Zero because we do not do it" value={String(r.counts.zero)} /><Tile label="Not known" value={String(r.counts.unknown)} /></div>
    <p className="note">{d.title}. {d.formTitle} has {r.lines.length} lines in this table. {d.form === "051" ? "The draft files are a plain CSV with code, value and unit, and an XBRL file for the quarters whose public FFIEC taxonomy the program has. Money in the CSV is in whole thousands of dollars." : "The NCUA files are sent through CUOnline; this file is a plain CSV draft with code, value and unit. Money is in whole dollars."} A quarterly report is due 30 calendar days after the quarter ends. Official checks held: {d.officialHeld.toLocaleString("en-US")} of {d.officialTotal.toLocaleString("en-US")} published. The program also has {(d.officialChecks ?? 0) - d.officialHeld} checks of its own.</p>
    {d.officialTotal > d.officialHeld && <p className="note">Not held, and why: {Object.entries(d.notHeld).map(([why, n]) => `${n.toLocaleString("en-US")} ${why.startsWith("uses") ? why : `name ${why}`}`).join("; ")}. Each one is listed with its reason in the program's file data/call-report-051-checks-not-held.csv.</p>}
    {d.form === "051" && <><p className="note">The FDIC certificate number on the cover is a made-up stand-in (no real bank has it). Descriptions of the largest "other" items (RC-F, RC-G and RC-L) are typed by a person, as their amounts are.</p>
      <Act type="quarter.cert" title="Record the FDIC certificate number" fields={[{ name: "cert", label: "Certificate number (made up)", kind: "number" }]} /></>}
    {d.isCu && <><p className="note">Kind of charter: {d.charter ? `${({ FCU: "federal", FISCU: "state, federally insured", NFICU: "state, not federally insured" } as Record<string, string>)[d.charter.charter]}${d.charter.lowIncome ? ", low-income" : ""}` : "not recorded, so the NCUA checks for one kind of charter are not run"}. A corporate credit union files a different report.</p>
      <Act type="quarter.charter" title="Record the kind of charter" fields={[{ name: "charter", label: "Charter", kind: "choice", options: [["FCU", "Federal"], ["FISCU", "State, federally insured"], ["NFICU", "State, not federally insured"]], value: d.charter?.charter ?? "FCU" }, { name: "lowIncome", label: "Designated low-income", kind: "check" }]} /></>}
    {d.sendFormat && <p className="note">File to send. Accepted: {d.sendFormat.accepted} Public: {d.sendFormat.public} Missing: {d.sendFormat.missing}</p>}
    {d.preview && <p className="say wait">This is a preview for the quarter that is still running. It uses today's books. Nobody can sign it.</p>}
    {!d.preview && !d.saved && <p className="say wait">This is a draft from the books at the end of {date(d.period)}. It is not saved yet. Make the draft to keep it and sign it.</p>}
    {d.saved && (signed ? <p className="say">Version {d.versions[0]?.version ?? 1} is signed by {d.signed_by} on {date(d.signed_day)}, with {d.second_by} as the second person. It cannot change. Make an amended report to change it.</p> : <p className="say wait">Version {d.versions[0]?.version ?? 1} is a saved draft. It can change until a manager signs it with a second person.</p>)}
    {d.changed && d.changed.length > 0 && <p className="say wait">This draft changed since it was saved: {d.changed.slice(0, 12).join(", ")}{d.changed.length > 12 ? ` and ${d.changed.length - 12} more` : ""}. Refresh the draft before anyone signs it.</p>}
    {!d.preview && <Act type="quarter.make" title={signed ? "Make an amended draft" : d.saved ? "Refresh this draft from the quarter's books" : "Make the draft"} fields={[{ name: "period", label: "Report date (quarter end)", kind: "date", value: d.period }]} />}
    {!d.preview && d.saved && !signed && d.id !== null && <Act type="quarter.sign" title="Sign this report" button="Ask to sign" fixed={{ report: d.id, fingerprint: d.fingerprint }} fields={[]} />}
    {!d.preview && d.saved && d.id !== null && <p><a href={`/api/${me.bank.id}/returns/quarter/${d.id}/draft.csv`}>Save the draft file (CSV: code, value, unit; money in {d.unit})</a></p>}
    {!d.preview && d.saved && d.id !== null && d.xbrl && <p><a href={`/api/${me.bank.id}/returns/quarter/${d.id}/draft.xbrl`}>Save the draft as an XBRL file (FFIEC 051 taxonomy of this quarter; not checked by the CDR; its RSSD number is a stand-in, not a real one)</a></p>}
    {!d.preview && d.saved && d.form === "051" && !d.xbrl && <p className="note">No XBRL file for this quarter: the program holds the public FFIEC 051 taxonomy for September 30 and December 31, 2026 only.</p>}
    {r.noPlace && r.noPlace.length > 0 && <><h2>Write down the place for these loans</h2>
      <p>The report splits home loans into first loans on the house and junior loans (another loan on the same house is paid first). Nobody has written it down for {r.noPlace.length} of ours, so those lines are still empty.</p>
      <Table heads={["Loan", "For"]} rows={r.noPlace.map((l) => [l.id, l.purpose])} />
      <Act type="home.place" title="Write down first or junior" fields={[{ name: "loan", label: "Loan", kind: "choice", options: r.noPlace.map((l) => [l.id, l.id] as [string, string]) }, PLACE]} /></>}
    {r.unplaced && r.unplaced.length > 0 && <><h2>Lines that fit nowhere (not placed)</h2><Table heads={["Line of the books", "Name", ">Balance"]} rows={r.unplaced.map((u) => [u.code, u.name || "(no name)", full(u.balance)])} /></>}
    <h2>Edit checks</h2>
    <Table heads={["Check", "Result", "What it found"]} rows={r.checks.map((c) => [c.name, resultOf(c), c.hand ? <>{c.text}<br /><small>{c.hand.how === "passed" ? "Passed by hand" : "Explained"} by {c.hand.by}{c.hand.second_by ? ` and ${c.hand.second_by}` : ""} on {date(c.hand.day)}: {c.hand.note}</small></> : c.text])} />
    {!d.preview && d.saved && !signed && d.id !== null && <CheckNotes report={d.id} checks={r.checks} reasons={d.reasons} />}
    <h2>Lines of the report</h2>
    <p><label>Schedule <select value={shown?.id ?? ""} onChange={(e) => setPick(e.target.value)}>{r.schedules.map((s) => <option key={s.id} value={s.id}>{s.id}: {s.name} ({r.lines.filter((l) => l.schedule === s.id).length} lines)</option>)}</select></label>{" "}
      <label>Search by code or name <input type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="like RCON 2170" /></label>{" "}
      <label className="check"><input type="checkbox" checked={todo} onChange={(e) => setTodo(e.target.checked)} />Still to type</label></p>
    <p className="note">Showing {lines.length} of {r.lines.filter((l) => shown && l.schedule === shown.id).length} lines in this schedule. {typedHere.length} lines are typed by a person; {toType.length} are still to type.</p>
    {shown && <Table heads={["Code", "Line", "Name", ">Value", "Where it comes from"]} rows={lines.map((l) => [l.code, l.line, <>{l.name}{l.note ? <><br /><small>{l.note}</small></> : null}</>, val(l), sourceOf(l)])} />}
    {!d.preview && !signed && <TypeLine period={d.period} lines={choices} />}
    {d.versions.length > 0 && <><h2>Versions of this report</h2><Table heads={["Version", "Signed", "Second person", "Amends", "File"]} rows={d.versions.map((v) => [v.version, v.signed_by ? `${v.signed_by}, ${date(v.signed_day)}` : "draft", v.second_by ?? "", v.amends ?? "", <a key={v.id} href={`/api/${me.bank.id}/returns/quarter/${v.id}/draft.csv`}>Save the CSV file (money in {d.unit})</a>])} /></>}
    <p className="note">Where a code came from: {r.source}</p>
  </>;
}

interface CPlace { id: string; name: string; income: string; incomeLabel: string }
interface CommunityData {
  area: string; rule: string; day: string; places: CPlace[];
  people: { place: string; placeName: string; income: string; customers: number; deposits: number; loans: number }[];
  businesses: { place: string; placeName: string; revenue: string; customers: number; deposits: number; loans: number; smallCount: number; small: number }[];
  byIncome: { income: string; label: string; customers: number; deposits: number; loans: number }[];
  byPlace: { place: string; name: string; income: string; customers: number; deposits: number; loans: number; smallCount: number; small: number }[];
  small: { count: number; amount: number; limit: number; byRevenue: { revenue: string; label: string; count: number; amount: number }[]; rows: { id: string; customer: string; kind: string; place: string; purpose: string; original: number; owed: number; revenue: string }[] };
  totals: { assets: number; deposits: number; loans: number; govDeposits: number; loanToDeposit: number | null };
  size: { small: number; intermediate: number; cite: string; url: string; assets: (number | null)[]; class: "small" | "intermediate" | "large" | "unknown"; note: string } | null;
  services: { id: number; kind: string; name: string; place: string; day: string; note: string | null }[];
  comments: { id: number; day: string; who: string; text: string; about: string | null; answer: string | null; answered: string | null }[];
  publicFile: { item: string; status: string; detail: string }[];
  products: string[];
}
const KIND_WORD: Record<string, string> = { branch: "Branch", class: "Class", counseling: "Advice", volunteer: "Volunteer", other: "Other" };
const FILE_STATE: Record<string, string> = { here: "Here", empty: "Empty", missing: "Missing", "not known": "Not known" };
function Community(): ReactNode {
  const { data: d, error } = useBank<CommunityData>("returns/community");
  if (!d) return <Load error={error} />;
  const places = d.places.map((p) => [p.id, p.name] as [string, string]);
  const sizeText = d.size ? (d.size.class === "small" ? `Small bank: assets below ${full(d.size.small)} on at least one of the two prior December 31 dates` : d.size.class === "intermediate" ? `Intermediate small bank: assets at least ${full(d.size.intermediate)} on both prior December 31 dates and below ${full(d.size.small)} on one` : d.size.class === "large" ? `Large bank: assets at or above ${full(d.size.small)} on both prior December 31 dates` : "Size class not known: we do not have both prior December 31 balance sheets") : "Size class not known";
  return <>
    <div className="tiles"><Tile label="Deposits from people and businesses" value={full(d.totals.deposits)} note={`Government deposits left out: ${full(d.totals.govDeposits)}`} /><Tile label="Loans in the area" value={full(d.totals.loans)} /><Tile label="Loans divided by deposits" value={d.totals.loanToDeposit === null ? "Not known" : `${d.totals.loanToDeposit}%`} /><Tile label="Small business loans" value={`${d.small.count}`} note={`${full(d.small.amount)} owed, up to ${full(d.small.limit)} when made`} /></div>
    <p>{sizeText}.{d.size && <> <a href={d.size.url} target="_blank" rel="noopener noreferrer">{d.size.cite}</a></>}</p>
    {d.size && <p className="note">{d.size.note}</p>}
    <h2>Our made-up map</h2><p className="note">{d.area}. {d.rule}</p>
    <Table heads={["Place", "Income level"]} rows={d.places.map((p) => [p.name, p.incomeLabel])} />
    <h2>People: loans and deposits by place and income of the place</h2>
    <Table heads={["Place", "Income of the place", ">People", ">Deposits", ">Loans"]} rows={d.people.map((r) => [r.placeName, r.income, r.customers, full(r.deposits), full(r.loans)])} />
    <h3>All people by income of the place</h3><Table heads={["Income of the place", ">People", ">Deposits", ">Loans"]} rows={d.byIncome.map((r) => [r.label, r.customers, full(r.deposits), full(r.loans)])} />
    <h2>Businesses: loans and deposits by place and revenue size</h2>
    <Table heads={["Place", "Revenue band", ">Businesses", ">Deposits", ">Loans", ">Small business loans", ">Small amount"]} rows={d.businesses.map((r) => [r.placeName, r.revenue, r.customers, full(r.deposits), full(r.loans), r.smallCount, full(r.small)])} />
    <h2>All loans and deposits by place</h2>
    <Table heads={["Place", ">Customers", ">Deposits", ">Loans", ">Small business loans", ">Small amount"]} rows={d.byPlace.map((r) => [r.name, r.customers, full(r.deposits), full(r.loans), r.smallCount, full(r.small)])} />
    <h2>Small business loans (business loans of {full(d.small.limit)} or less when made)</h2>
    <Table heads={["Revenue band", ">Loans", ">Still owed"]} rows={d.small.byRevenue.map((r) => [r.label, r.count, full(r.amount)])} />
    <details><summary>See the small business loans ({d.small.rows.length} shown)</summary><Table heads={["Loan", "Customer", "Place", "For", "Revenue band", ">When made", ">Still owed"]} rows={d.small.rows.map((s) => [s.id, s.customer, s.place, s.purpose, s.revenue, full(s.original), full(s.owed)])} /></details>
    <Act type="community.income" title="Set a borrower's income level or revenue band" fields={[{ name: "customer", label: "Customer number, like C-00012" }, { name: "income", label: "Income level", kind: "choice", options: [["low", "Low income"], ["moderate", "Moderate income"], ["middle", "Middle income"], ["upper", "Upper income"], ["unknown", "Not known"]] }, { name: "revenue", label: "Business revenue band", kind: "choice", options: [["under250k", "$250,000 or less"], ["250k_to_1m", "Over $250,000 to $1 million"], ["over1m", "Over $1 million"], ["unknown", "Not known"]] }]} />
    <h2>Services in the community</h2>
    <Table heads={["Day", "Kind", "Name", "Place", "Note"]} rows={d.services.map((s) => [date(s.day), KIND_WORD[s.kind] ?? s.kind, s.name, d.places.find((p) => p.id === s.place)?.name ?? s.place, s.note ?? ""])} />
    <Act type="community.service" title="Add a community service" fields={[{ name: "kind", label: "Kind", kind: "choice", options: Object.entries(KIND_WORD) }, { name: "name", label: "Name" }, { name: "place", label: "Place", kind: "choice", options: places }, { name: "note", label: "Note", optional: true }]} />
    <h2>Comments from the public</h2>
    <Table heads={["Day", "Who", "Comment", "About", "Our answer"]} rows={d.comments.map((c) => [date(c.day), c.who, c.text, c.about ?? "", c.answer ? `${c.answer} (${date(c.answered)})` : "No answer yet"])} />
    {d.comments.filter((c) => !c.answer).map((c) => <Act key={c.id} type="community.answer" title={`Answer comment ${c.id} from ${c.who}`} fixed={{ comment: c.id }} fields={[{ name: "answer", label: "Our answer" }]} />)}
    <Act type="community.comment" title="Add a written comment from the public" fields={[{ name: "who", label: "Name of the person or group" }, { name: "text", label: "The comment" }, { name: "about", label: "What it is about", optional: true }]} />
    <h2>Public file</h2>
    <Table heads={["What the public file needs", "State", "Details"]} rows={d.publicFile.map((p) => [p.item, FILE_STATE[p.status] ?? p.status, p.detail])} />
    <p className="note">The public file list follows 12 CFR 25.43. A bank must keep it on its website or at its offices. This prototype has no examination yet.</p>
  </>;
}

type OForm = "Y-6" | "Y-9SP" | "Y-10";
/** One field at a time, so an old open page cannot write over the other fields. */
function FillField({ form, period, fields, rows }: { form: OForm; period: string; fields: { name: string; label: string; worked: boolean; repeats?: boolean }[]; rows: { name?: string; value: string; source: string }[] }): ReactNode {
  const [name, setName] = useState(""), [pick, setEntry] = useState("");
  const open = fields.filter((f) => !f.worked), field = open.find((f) => f.name === name) ?? open[0];
  if (!field) return null;
  // A shareholder, insider or company is one entry. The next free number starts a new one.
  const entries = [...new Set(rows.flatMap((r) => (field.repeats && r.name?.startsWith(`${field.name}#`) ? [r.name.slice(field.name.length + 1)] : [])))];
  const next = String(1 + Math.max(0, ...entries.map((e) => Number(e) || 0))), entry = pick || entries[0] || next, key = field.repeats ? `${field.name}#${entry}` : field.name;
  const row = rows.find((r) => r.name === key), now = row?.source === "typed by staff" ? row.value : "";
  const shape = (x: Record<string, unknown>): object => ({ form, period, values: { [key]: String(x["value"] ?? "") } });
  return <div className="noprint">
    <p><label>Item of {form} to fill <select value={field.name} onChange={(e) => setName(e.target.value)}>{open.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}</select></label>
      {field.repeats && <> <label>Entry <select value={entry} onChange={(e) => setEntry(e.target.value)}>{entries.map((e, i) => <option key={e} value={e}>{i + 1}</option>)}{!entries.includes(next) && <option value={next}>A new one</option>}</select></label></>}</p>
    <Act key={`${form} ${period} ${key} ${now}`} type="parent.fill" title={`Fill or correct this item of ${form}`} button="Save the item" shape={shape} fields={[{ name: "value", label: form === "Y-9SP" ? `${field.label} (amounts in thousands of dollars)` : field.label, value: now }]} />
    {now && <Act key={`clear ${form} ${period} ${key}`} type="parent.fill" title={`Clear this item of ${form}`} button="Clear the item" shape={shape} fields={[]} />}
  </div>;
}
interface ParentData {
  day: string; owner: string; example: boolean; ownerKind: string; assets: number; equity: number; income: number; underLimit: boolean | null; limit: number | null; needsAudit: boolean | null; audit: number | null; overdue: number;
  forms: { id: string; name: string; who: string; frequency: string; clock: string; next: { asOf: string; due: string; daysLeft: number } | null; items: string[]; have: string[]; itemCount?: number }[];
  numbers: { form: string; item: string; value: number; cents: boolean; note: string }[];
  notHeld: string[];
  cityBank?: boolean;
  periods: string[];
  papers: Record<OForm, { title: string; period: string; draft: string; basis: string; filed?: { day: string; by: string | null }; rows: { name?: string; label: string; value: string; source: string; by?: string | null; day?: string | null }[]; checks?: { id: string; text: string; pass: boolean | null; detail: string }[] }>;
  parentFields: Record<OForm, { name: string; label: string; worked: boolean; repeats?: boolean }[]>;
  events: { id: number; kind: string; label: string; name: string; day: string; due: string; note: string | null; filed: string | null; filed_by: string | null; daysLeft: number; state: string }[];
  eventKinds: [string, string][];
}
const EV_STATE: Record<string, string> = { filed: "Sent", overdue: "Overdue", open: "Open" };
function Parent({ id }: { id: string }): ReactNode {
  const { data: d, error } = useBank<ParentData>(`returns/parent${id ? `?period=${encodeURIComponent(id)}` : ""}`);
  if (!d) return <Load error={error} />;
  const y9 = d.forms.find((f) => f.id === "Y-9SP"), y6 = d.forms.find((f) => f.id === "Y-6");
  return <>
    <div className="tiles"><Tile label="Owner company" value={d.owner} note={d.example ? "A made-up example; this bank has no owner company in the prototype" : "Owns this bank"} /><Tile label="Bank total assets" value={full(d.assets)} note={d.limit === null ? undefined : `${d.underLimit ? "Below" : "At or above"} the FR Y-9SP limit of ${full(d.limit)}`} /><Tile label="Next FR Y-6" value={y6?.next ? date(y6.next.due) : "Not known"} note={y6?.next ? `${y6.next.daysLeft} days after ${date(d.day)}` : undefined} /><Tile label="Next FR Y-9SP" value={y9?.next ? date(y9.next.due) : "Not known"} note={y9?.next ? `As of ${date(y9.next.asOf)}, ${y9.next.daysLeft} days left` : undefined} /></div>
    <p>{d.ownerKind} {d.needsAudit === true ? `The owner is at or above ${full(d.audit!)} in assets, so FR Y-6 instructions ask for an annual audit.` : d.needsAudit === false ? `The owner is below ${full(d.audit!)} in assets, so the FR Y-6 audit requirement does not apply.` : ""}{d.overdue > 0 && <b> {d.overdue} FR Y-10 task is overdue.</b>}</p>
    <h2>The forms the Federal Reserve asks</h2>
    <Table heads={["Form", "Who must file", "How often", "Clock", "Next date", "What we have"]} rows={d.forms.map((f) => [<><b>{f.name}</b><br /><small>{f.items.join("; ")}</small></>, f.who, f.frequency, f.clock, f.next ? `${date(f.next.asOf)} report; due ${date(f.next.due)} (${f.next.daysLeft} days)` : "After an event", <ul key="x">{f.have.map((x) => <li key={x}>{x}</li>)}</ul>])} />
    <h2>Numbers that we have</h2>
    <Table heads={["Form", "Item", ">Value", "From our books"]} rows={d.numbers.map((n) => [n.form, n.item, full(n.value), n.note])} />
    <h2>What we do not have</h2><ul>{d.notHeld.map((x) => <li key={x}>{x}</li>)}</ul>
    <h2>Changes that need FR Y-10 within 30 days</h2>
    <p className="note">A top-tier holding company files FR Y-10 within 30 calendar days after one of these events. The list is from the FR Y-10 instructions.</p>
    <Table heads={["Event", "What happened", "Day", "Due", "Days left", "State", "Its FR Y-10", ""]} rows={d.events.map((e) => [e.label, e.name + (e.note ? ` (${e.note})` : ""), date(e.day), date(e.due), e.filed ? "" : e.daysLeft, EV_STATE[e.state] ?? e.state, <Link key="y10" page="parent" id={`E${e.id}`}>{e.filed ? "Paper as sent" : "Fill and print"}</Link>, e.filed ? `${e.filed_by ?? "someone"} sent it ${date(e.filed)}` : <Act key={e.id} type="parent.filed" title={`Mark event ${e.id} as sent`} fixed={{ event: e.id }} fields={[]} button="Mark as sent" />])} />
    <Act type="parent.event" title="Record a change in the owner company" fields={[{ name: "kind", label: "Kind of change", kind: "choice", options: d.eventKinds }, { name: "name", label: "What happened" }, { name: "day", label: "Day", kind: "date", value: d.day }, { name: "note", label: "Note", optional: true }]} />
    {d.cityBank ? null : <>
      <h2>A paper of each form to print (draft)</h2>
      <p className="note">Each paper lists every item of the form in the order of the form. The program fills what it knows; staff type the rest. A paper for a period that has ended uses the books of its last day.</p>
      <p>Period: {d.periods.map((p) => <span key={p}>{" "}<Link page="parent" id={p}>{date(p)}</Link></span>)}</p>
      {(["Y-6", "Y-9SP", "Y-10"] as const).map((f) => { const p = d.papers[f]; return <details key={`${f} ${p.period}`} open={id.startsWith("E") ? f === "Y-10" : f === "Y-6"}>
        <summary>{p.title} ({p.period})</summary>
        <article className="paper">
          <p className="say wait">{p.draft}</p>
          <h2>{p.title}</h2><p>Period: {p.period}. Numbers come from {p.basis}.{f === "Y-9SP" && " Dollar amounts are in thousands."}</p>
          <Table heads={["Item", "What it says", "Where it came from"]} rows={p.rows.map((r) => [r.label, r.value, r.by ? `${r.source}: ${r.by} on ${date(r.day)}` : r.source])} />
          {p.checks && p.checks.length > 0 && <><h3>Checks named in the instructions ({p.checks.length})</h3><Table heads={["Check", "Result", "What it found"]} rows={p.checks.map((c) => [c.text, c.pass === true ? "OK" : c.pass === false ? "Not OK" : "Not checked", c.detail])} /></>}
          <p className="noprint"><button className="go" onClick={() => window.print()}>Print this draft</button></p>
        </article>
        {!p.filed && <FillField form={f} period={p.period} fields={d.parentFields[f]} rows={p.rows} />}
        {!p.filed && f !== "Y-10" && p.period < d.day && <Act key={`send ${f} ${p.period}`} type="parent.send" title={`Mark ${f} of ${p.period} as filed`} button="Mark as filed" fixed={{ form: f, period: p.period }} fields={[]} />}
      </details>; })}
    </>}
  </>;
}

interface LoadRep { day: string; ok: boolean; files: { file: string; rows: number; failed: number }[]; totals: Record<string, { oldCount: number; loadedCount: number; oldCents: number | null; loadedCents: number | null }>; failures: { file: string; row: number; key: string; why: string }[]; proof: string[] }
interface CmpRep { day: string; first: string; last: string; ok: boolean; days: number; rows: number; mismatches: number; failures: { file: string; row: number; key: string; why: string }[]; lines: { day: string; account: string; ourAccount: string; oldBalance: number; ourBalance: number; oldInterest: number; ourInterest: number; match: boolean }[]; proof: string[] }
interface MovingData {
  day: string; bankId: string; mapping: { file: string; required: boolean; columns: { ours: string; theirs: string }[] }[];
  load: { id: number; at: string; day: string; ok: boolean; made_by: string | null; report: LoadRep } | null;
  compare: { id: number; at: string; day: string; ok: boolean; made_by: string | null; report: CmpRep } | null;
  runs: { id: number; at: string; day: string; what: string; ok: boolean; made_by: string | null }[];
  historyCount: number; sample: string; files: { file: string; required: boolean; compare: boolean; columns: string[] }[]; note: string;
}
function Moving(): ReactNode {
  const { data: d, error } = useBank<MovingData>("returns/moving");
  if (!d) return <Load error={error} />;
  const l = d.load?.report, c = d.compare?.report;
  return <>
    <div className="tiles"><Tile label="Last load" value={d.load ? (d.load.ok ? "OK" : "Not OK") : "None yet"} note={d.load ? `Day ${date(d.load.day)}, by ${d.load.made_by ?? "the program"}` : undefined} /><Tile label="Last compare" value={d.compare ? (d.compare.ok ? "Matches" : "Differences") : "None yet"} note={c ? `${c.days} days, ${c.mismatches} differences` : undefined} /><Tile label="History rows kept" value={String(d.historyCount)} /><Tile label="Column maps saved" value={String(d.mapping.reduce((n, f) => n + f.columns.filter((x) => x.ours !== x.theirs).length, 0))} /></div>
    <h2>The common export set</h2><p className="note">{d.note}</p>
    <Table heads={["File", "Needed", "Columns"]} rows={d.files.map((f) => [`${f.file}.csv`, f.required ? "Yes" : f.file === "daily" ? "For compare" : "Optional", f.columns.join(", ")])} />
    <h2>Column map: their name to our name</h2>
    <Table heads={["File", "Our name", "Name in the old system"]} rows={d.mapping.flatMap((f) => f.columns.map((c) => [`${f.file}.csv`, c.ours, c.theirs]))} />
    <Act type="moving.map" title="Change a column name" fields={[{ name: "file", label: "File", kind: "choice", options: d.files.map((f) => [f.file, `${f.file}.csv`]) }, { name: "theirs", label: "Name in the old system" }, { name: "ours", label: "Our name (one of the columns above for that file)" }]} />
    <h2>Run the load</h2><p>Run this in the server folder. It makes a new empty database and loads the files there. Add <code>--report-to {d.bankId}</code> to show the report on this page. Add <code>--map-from {d.bankId}</code> to use the column map above.</p>
    <pre className="returns-cmd"><code>{d.sample} --report-to {d.bankId}</code></pre>
    <h2>Last load report</h2>
    {!l ? <p>No load report yet.</p> : <>
      <p>{l.ok ? "The load worked: no row failed, the totals match and the books match." : "The load did not work cleanly. See the rows that failed and the totals below."}</p>
      <Table heads={["File", ">Rows", ">Failed"]} rows={l.files.map((f) => [`${f.file}.csv`, f.rows, f.failed])} />
      <Table heads={["Kind", ">Old count", ">Old money", ">Loaded count", ">Loaded money"]} rows={Object.entries(l.totals).map(([k, t]) => [k, t.oldCount, t.oldCents === null ? "" : full(t.oldCents), t.loadedCount, t.loadedCents === null ? "" : full(t.loadedCents)])} />
      <h3>Rows that failed</h3><Table heads={["File", ">Line", "Key", "Why"]} rows={l.failures.map((f) => [`${f.file}.csv`, f.row, f.key, f.why])} />
      {l.proof.length > 0 && <p className="say fail">{l.proof.join(" ")}</p>}
    </>}
    <h2>Last compare by day (run beside the old one)</h2>
    {!c ? <p>No compare report yet. Add <code>--compare data/old-system/daily.csv</code> to the command.</p> : <>
      <p>{c.ok ? "Every day matches: balances and interest are the same as the old system." : `${c.mismatches} differences in ${c.days} days and ${c.rows} account-days.`} From {date(c.first)} to {date(c.last)}.</p>
      {c.failures.length > 0 && <><h3>Rows that failed</h3><Table heads={["File", ">Line", "Key", "Why"]} rows={c.failures.map((f) => [`${f.file}.csv`, f.row, f.key, f.why])} /></>}
      <details open={c.mismatches > 0}><summary>Days and accounts ({c.lines.length} rows)</summary>
        <Table heads={["Day", "Old account", "Our account", ">Their balance", ">Our balance", ">Their interest", ">Our interest", "Match"]} rows={c.lines.slice(0, 200).map((x) => [date(x.day), x.account, x.ourAccount, full(x.oldBalance), full(x.ourBalance), full(x.oldInterest), full(x.ourInterest), x.match ? "Yes" : "No"])} />
        {c.lines.length > 200 && <p className="note">These are the first 200 of {c.lines.length}.</p>}
      </details>
      {c.proof.length > 0 && <p className="say fail">{c.proof.join(" ")}</p>}
    </>}
    {d.runs.length > 0 && <><h2>Recent runs</h2><Table heads={["Date", "Kind", "Day", "Result", "By"]} rows={d.runs.map((r) => [date(r.at.slice(0, 10)), r.what, date(r.day), r.ok ? "OK" : "Not OK", r.made_by ?? ""])} /></>}
  </>;
}

const pages: AreaPage[] = [
  { id: "quarter", group: "Reports and board", name: "Quarterly report", asks: "What must we send to the government this quarter, and does it add up?", who: ["manager", "operations", "compliance", "auditor", "board"], kinds: ["bank", "npo", "cu"], view: Quarter,
    explain: (kind) => ({ what: kind === "cu" ? "The NCUA 5300 Call Report lines, filled from our books." : "The FFIEC 051 Call Report lines, filled from our books.", why: "A quarterly report must be right and must be signed. A second person checks it. Once signed it cannot change; a correction is an amended report.", go: "Make the draft. Read the edit checks. Enter as a manager and ask to sign. Then change to the second manager and say yes.", words: [["Call Report", "The main report on a bank's money that goes to the government four times a year."], ["MDRM code", "The short code that the government gives to one line of the form."], ["Amended report", "A new version that replaces a signed report."]] }) },
  { id: "community", group: "Reports and board", name: "Lending in our community", asks: "Where do we lend and take deposits, and who does it help?", who: ["teller", "lender", "manager", "operations", "compliance", "auditor"], kinds: ["bank", "npo"], view: Community,
    explain: () => ({ what: "A made-up map of places with income levels, our loans and deposits by place and income of the place, small business loans, services, comments and the public file.", why: "The community lending rule (CRA) asks a bank to show that it helps the whole community. A small bank is judged on its loan-to-deposit ratio, where its loans are and who gets them.", go: "Look at the table of people by place and income. Add a service, or answer the open comment. Set a business revenue band.", words: [["CRA", "The Community Reinvestment Act. It asks banks to meet the credit needs of the whole community."], ["Assessment area", "The places that the bank serves and that the government reviews."], ["Public file", "Papers about community lending that a bank must show to anyone who asks."]] }) },
  { id: "parent", group: "Reports and board", name: "Reports of the owner company", asks: "What must the company that owns this bank tell the Federal Reserve?", who: ["manager", "operations", "compliance", "auditor", "board"], kinds: ["bank", "npo"], view: Parent,
    explain: () => ({ what: "The Federal Reserve forms for the company that owns a bank: FR Y-6, FR Y-9SP and FR Y-10, with the numbers we have and the day each one is due.", why: "The owner company reports on its own money and on changes in its structure. Some changes need a report within 30 days.", go: "Read the three forms. Record a change in the owner company and see its 30-day clock. Mark the open FR Y-10 as sent.", words: [["Holding company", "A company that owns a bank. Bankers call it a bank holding company."], ["FR Y-9SP", "A short money report that a small holding company sends twice a year."], ["FR Y-10", "The report of a change in the company's structure."]] }) },
  { id: "moving", group: "House", name: "Moving from an old system", asks: "Can we bring our old system's files in, and do the numbers match day by day?", who: ["operations", "manager", "admin", "auditor", "compliance"], view: Moving,
    explain: () => ({ what: "A common CSV export from an old system, a column map from their names to ours, the last load report and a compare by day against the old system for a month.", why: "A bank must be able to leave its old software. A load must show every row it could not use and must prove the totals match.", go: "Look at the column map. Run the command with the sample files. Read the rows that failed and why.", words: [["Column map", "A list that says which column in the old file is which column for us."], ["Run beside", "Keep the old and new systems going together for a time and compare their numbers each day."], ["Opening balance", "The amount in an account on the day that it moves to the new system."]] }) }
];
function HomePlace({ id }: { id: string }): ReactNode {
  const { data: d } = useBank<{ home: boolean; place: "first" | "junior" | null }>(`returns/home-place/${id}`);
  if (!d?.home) return null;
  return <section><h2>Place of this loan on the house</h2>
    <p>{d.place === "first" ? "It is the first loan on the house." : d.place === "junior" ? "It is a junior loan: another loan on the same house is paid first." : "Not written down yet. The quarterly report needs it."}</p>
    <Act type="home.place" title="Write down first or junior" fixed={{ loan: id }} fields={[PLACE]} /></section>;
}
export default webArea({
  loan: HomePlace,
  id: "returns", pages,
  actions: { "quarter.explain": "Explain a check of the quarterly report", "quarter.pass": "Pass a check of the quarterly report by hand", "quarter.charter": "Kind of charter for the quarterly report", "quarter.cert": "FDIC certificate number for the quarterly report",
    "quarter.make": "Make the quarterly report draft", "quarter.sign": "Sign the quarterly report", "quarter.typed": "Type a line of the quarterly report", "community.income": "Set a borrower's income level",
    "community.service": "Add a community service", "community.comment": "Add a public comment", "community.answer": "Answer a public comment",
    "parent.event": "Record a change in the owner company", "parent.filed": "Mark the FR Y-10 as sent", "parent.fill": "Fill the owner company form", "parent.send": "Mark an owner company paper as filed", "moving.map": "Set an old-system column name", "home.place": "Write down the place of a home loan"
  }
});
