// Screens for crime checks: work list, sanctions, large cash, secret cases and fraud.
import { useState } from "react";
import type { ReactNode } from "react";
import { call, date, full, newKey } from "../api.ts";
import type { Outcome } from "../api.ts";
import { Act, Find, ICON, Link, Load, Table, Tile, useApp, useBank } from "../parts.tsx";
import { webArea } from "../registry.ts";
import type { Explainer, Kind } from "../words.ts";

const sayOutcome = (o: Outcome, ok: string): { cls: string; text: string } => (o.status === "done" ? { cls: "", text: ok } : o.status === "waiting" ? { cls: "wait", text: `It waits for a second person. ${o.why ?? ""}` } : { cls: "fail", text: `Not done. ${o.error ?? ""}` });

interface CrimeTask { id: number; text: string; due: string | null; about: string | null; page: string }
interface AlertRow { id: number; rule: string; rule_name: string; customer: string | null; customer_name: string | null; deposit: string | null; day: string; facts: string; amount: number; status: string; owner: string | null; owner_name: string | null; result: string | null; case_id: number | null; notes: { day: string; staff_name: string | null; note: string }[] }
interface AlertRule { id: string; name: string; plain: string; on_off: boolean; settings: Record<string, number | boolean> }
interface RiskDue { customer: string; name: string; level: string; next_review: string; extra_due: string | null; extra_done: string | null }
interface CrimeData { day: string; tasks: CrimeTask[]; rules: AlertRule[]; alerts: AlertRow[]; riskDue: RiskDue[]; counts: { ctr: number; sanctions: number; fraud: number; sar: number; requests: number } }

function RuleForm({ rule }: { rule: AlertRule }): ReactNode {
  const app = useApp(), [on, setOn] = useState(rule.on_off), [vals, setVals] = useState<Record<string, string>>(Object.fromEntries(Object.entries(rule.settings).map(([k, v]) => [k, String(v)]))), [say, setSay] = useState<{ cls: string; text: string } | null>(null), [busy, setBusy] = useState(false);
  if (!app.me.can.includes("alert.settings")) return <p className="note">{rule.name}: {on ? "on" : "off"} {Object.entries(rule.settings).map(([k, v]) => `${k} ${String(v)}`).join(", ")}</p>;
  const send = async (): Promise<void> => {
    setBusy(true); setSay(null);
    const settings = Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, Number(v)]));
    try { const o = await call<Outcome>(app.url("commands"), { key: newKey(), type: "alert.settings", input: { rule: rule.id, on, settings } }); setSay(sayOutcome(o, "Saved.")); if (o.status === "done") app.changed(); }
    catch (e) { setSay({ cls: "fail", text: (e as Error).message }); }
    setBusy(false);
  };
  return <section><h3>{rule.name}</h3><p>{rule.plain}</p><label className="check"><input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />On</label>
    <div className="formline">{Object.entries(vals).map(([k, v]) => <label key={k}>{k}<input type="number" value={v} onChange={(e) => setVals({ ...vals, [k]: e.target.value })} /></label>)}<button className="go" disabled={busy} onClick={() => void send()}>Save rule</button></div>{say && <p className={`say ${say.cls}`} role="status">{say.text}</p>}</section>;
}

export function Crime(): ReactNode {
  const app = useApp(), { data: d, error } = useBank<CrimeData>("crime");
  if (!d) return <Load error={error} />;
  const can = (t: string): boolean => app.me.can.includes(t);
  return <>
    <div className="tiles"><Tile label="Open large cash reports" value={String(d.counts.ctr)} /><Tile label="Open alerts" value={String(d.alerts.length)} /><Tile label="Open sanctions cases" value={String(d.counts.sanctions)} /><Tile label="Open SARs / name requests" value={`${d.counts.sar} / ${d.counts.requests}`} /></div>
    <p>{app.me.role === "compliance" && <><Link page="cases">Open the secret cases page</Link> · </>}<Link page="sanctions">Sanctions list</Link> · <Link page="large-cash">Large cash</Link> · <Link page="fraud">Fraud work list</Link></p>
    <h2>Work with a clock</h2>
    <Table heads={["Due", "Work", ""]} rows={d.tasks.map((t) => [t.due ? <span className={t.due < d.day ? "fail" : undefined}>{date(t.due)}{t.due < d.day ? " (late)" : ""}</span> : "No date", t.text, <Link page={t.page}>Open</Link>])} />
    <h2>Alerts to look at</h2>
    <Table heads={["Day", "Rule", "Customer", "What happened", ">Amount", "Owner", "State", "Notes / actions"]} rows={d.alerts.map((a) => [
      date(a.day), a.rule_name, a.customer ? <Link page="people" id={a.customer}>{a.customer_name ?? a.customer}</Link> : "—", a.facts, full(a.amount), a.owner_name ?? "nobody", a.status,
      <div key={a.id} className="stack">
        {a.notes.length > 0 && <details><summary>{a.notes.length} note{a.notes.length === 1 ? "" : "s"}</summary><ul>{a.notes.map((n, i) => <li key={i}>{date(n.day)} {n.staff_name ?? ""}: {n.note}</li>)}</ul></details>}
        {a.case_id && <Link page="cases" id={`case-${a.case_id}`}>Case {a.case_id}</Link>}
        <Act type="alert.take" title="Take this alert" button="Take it" fixed={{ alert: a.id }} fields={[]} />
        <Act type="alert.note" title="Add a note" button="Save note" fixed={{ alert: a.id }} fields={[{ name: "note", label: "Note" }]} />
        <Act type="alert.finish" title="Finish this alert" button="Finish" fixed={{ alert: a.id }} fields={[{ name: "result", label: "What we found", kind: "choice", options: [["nothing", "Nothing found"], ["case", "Open a case"]] }, { name: "note", label: "What we did" }]} />
      </div>])} />
    <h2>Risk reviews and extra checks</h2>
    <Table heads={["Customer", "Level", "Next review", "Extra check", ""]} rows={d.riskDue.map((r) => [<Link page="people" id={r.customer}>{r.name}</Link>, r.level, date(r.next_review), r.level === "high" ? (r.extra_done ? `Done ${date(r.extra_done)}` : `Due ${r.extra_due ? date(r.extra_due) : "soon"}`) : "—", <span key={r.customer}>{r.level === "high" && !r.extra_done && <Act type="risk.extra" title="Record the extra check" button="Save" fixed={{ customer: r.customer }} fields={[{ name: "note", label: "What we checked" }]} />}</span>])} />
    {can("risk.scan") && <Act type="risk.scan" title="Set risk levels for customers who have none" button="Run" fields={[]} />}
    {can("risk.assess") && <Act type="risk.assess" title="Set a customer's risk level" button="Save level" fields={[{ name: "customer", label: "Customer number, like C-00012" }, { name: "country", label: "Country", kind: "choice", optional: true, options: [["", "Keep current (or United States)"], ["United States", "United States"], ["Low-risk country", "Low-risk country"], ["Other country", "Other country"], ["High-risk country", "High-risk country"]] }, { name: "cashUse", label: "Cash use", kind: "choice", optional: true, options: [["", "Keep current (or low)"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]] }, { name: "businessType", label: "Business type", kind: "choice", optional: true, options: [["", "Keep current (or none)"], ["none", "None or ordinary"], ["cash business", "Cash business"], ["money services", "Money services"], ["nonprofit", "Nonprofit"]] }]} />}
    <h2>Alert rules</h2><p className="note">These run each night over the last days of the ledger only. Each setting is a number.</p>
    <div className="cards">{d.rules.map((r) => <RuleForm key={r.id} rule={r} />)}</div>
  </>;
}

interface SanctionsData {
  list: { version: number; loaded: string; source: string; count: number } | null; threshold: number;
  entries: { ent_num: string; name: string; sdn_type: string | null; program: string | null }[];
  checks: { id: number; day: string; version: number; what: string; name: string; score: number | null; entry_name: string | null; result: string; case_id: number | null }[];
  blocked: { id: number; case_id: number; name: string; customer: string | null; customer_name: string | null; amount: number; blocked_day: string; report_due: string; reported_day: string | null; note: string | null }[];
  blocks: { id: number; deposit: string; customer: string | null; customer_name: string | null; way: string; kind: string; why: string; from_day: string; until: string | null }[];
  annual: { held: string; due: string; year: number; rows: { id: number; name: string; customer: string | null; customer_name: string | null; amount: number; blocked_day: string; report_due: string; reported_day: string | null }[]; sent: { sent_day: string; sent_by: string | null; note: string | null } | null };
}
function LoadSanctions(): ReactNode {
  const app = useApp(), [text, setText] = useState(""), [source, setSource] = useState("sdn.csv"), [say, setSay] = useState<{ cls: string; text: string } | null>(null), [busy, setBusy] = useState(false);
  if (!app.me.can.includes("sanctions.load")) return null;
  const send = async (): Promise<void> => {
    if (!text.trim()) { setSay({ cls: "fail", text: "Choose a CSV file or paste the list." }); return; }
    setBusy(true); setSay(null);
    try { const o = await call<Outcome>(app.url("commands"), { key: newKey(), type: "sanctions.load", input: { csv: text, source: source || "sdn.csv" } }); setSay(sayOutcome(o, `Loaded. ${JSON.stringify(o.result ?? {})}`)); if (o.status === "done") app.changed(); }
    catch (e) { setSay({ cls: "fail", text: (e as Error).message }); }
    setBusy(false);
  };
  return <details className="act"><summary>Load a new sanctions list (OFAC sdn.csv form)</summary>
    <label className="find">Choose a CSV file<input type="file" accept=".csv,text/csv,text/plain" onChange={(e) => { void e.target.files?.[0]?.text().then(setText); }} /></label>
    <label>Where it came from<input value={source} onChange={(e) => setSource(e.target.value)} /></label>
    <label>Or paste the CSV text<textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} /></label>
    <button className="go" disabled={busy} onClick={() => void send()}>{busy ? "Working…" : "Load the list and check all customers again"}</button>
    {say && <p className={`say ${say.cls}`} role={say.cls === "fail" ? "alert" : "status"}>{say.text}</p>}
  </details>;
}

export function Sanctions(): ReactNode {
  const app = useApp(), { data: d, error } = useBank<SanctionsData>("sanctions"), [find, setFind] = useState("");
  if (!d) return <Load error={error} />;
  const entries = d.entries.filter((e) => !find || e.name.toLowerCase().includes(find.toLowerCase()) || e.ent_num === find).slice(0, 200);
  return <>
    <div className="tiles"><Tile label="List version" value={d.list ? String(d.list.version) : "none"} note={d.list ? `${d.list.count} names, loaded ${date(d.list.loaded)}` : "Load a list to check names"} /><Tile label="Match score cut-off" value={d.threshold.toFixed(2)} note="A name at or above this score needs a check" /><Tile label="Blocked property" value={String(d.blocked.length)} note={`Yearly report covers property held ${d.annual.held}, due ${d.annual.due}`} /></div>
    <p className="note">The real OFAC list is public. This prototype uses a made-up list in the same 12-column form as OFAC's sdn.csv. A near match stops the action with “This needs a check by the rules officer.” and opens a case. <Link page="cases">Clear or block cases on the secret cases page</Link>.</p>
    <Act type="sanctions.threshold" title="Change the match score cut-off" fields={[{ name: "value", label: "Cut-off from 0.5 to 1, like 0.88", kind: "number" }]} />
    <LoadSanctions />
    <h2>Names on the current list</h2><Find label="Find a name or number on the list" value={find} set={setFind} />
    <Table heads={["Number", "Name", "Type", "Program"]} rows={entries.map((e) => [e.ent_num, e.name, e.sdn_type ?? "company", e.program ?? ""])} />
    <h2>Recent name checks</h2><p className="note">Every check is kept with the day and the list version.</p>
    <Table heads={["Day", "Version", "Check", "Name", "Score", "List name", "Result", ""]} rows={d.checks.map((c) => [date(c.day), c.version, c.what, c.name, c.score === null ? "" : c.score.toFixed(3), c.entry_name ?? "", c.result, c.case_id ? <Link page="cases" id={`case-${c.case_id}`}>Case {c.case_id}</Link> : ""])} />
    <h2>Blocked property</h2>
    <Table heads={["Blocked", "Name", "Customer", ">Amount", "Report due", "Report sent", "Note"]} rows={d.blocked.map((b) => [date(b.blocked_day), b.name, b.customer ? <Link page="people" id={b.customer}>{b.customer_name ?? b.customer}</Link> : "—", full(b.amount), date(b.report_due), b.reported_day ? date(b.reported_day) : "not yet", b.note ?? ""])} />
    {d.blocked.some((b) => !b.reported_day) && app.me.can.includes("blocked.report") && <Act type="blocked.report" title="Mark a blocked property report as sent" fields={[{ name: "blocked", label: "Blocked property number", kind: "number" }, { name: "note", label: "What was sent and to whom" }]} />}
    <h2>Yearly blocked property report ({d.annual.year})</h2>
    <p className="note">Property held on {d.annual.held} is reported on the yearly report, due {d.annual.due} (31 CFR 501.603(b)(2)(i)). {d.annual.sent ? `Report sent ${date(d.annual.sent.sent_day)}${d.annual.sent.note ? `: ${d.annual.sent.note}` : ""}.` : "Not sent yet."}</p>
    <Table heads={["Name", "Customer", ">Amount", "Blocked", "Report due", "Report sent"]} rows={d.annual.rows.map((b) => [b.name, b.customer ? <Link page="people" id={b.customer}>{b.customer_name ?? b.customer}</Link> : "—", full(b.amount), date(b.blocked_day), date(b.report_due), b.reported_day ? date(b.reported_day) : "not yet"])} />
    {app.me.can.includes("blocked.annual") && d.annual.rows.length > 0 && <Act type="blocked.annual" title="Mark the yearly blocked property report as sent" fields={[{ name: "year", label: "Report year (June 30 of that year)", kind: "number", value: String(d.annual.year) }, { name: "note", label: "What was sent and to whom" }]} />}
    <h2>Blocks on accounts</h2>
    <p className="note">A sanctions block can be released only with an OFAC licence or a compliance release for a mistaken match (31 CFR 501.801, 501.806). Release needs a second person and a reason.</p>
    <Table heads={["Block", "Account", "Customer", "Kind", "Stops", "Why", "From", "Until", ""]} rows={d.blocks.map((b) => [b.id, b.deposit, b.customer ? <Link page="people" id={b.customer}>{b.customer_name ?? b.customer}</Link> : "—", b.kind, b.way, b.why, date(b.from_day), b.until ? date(b.until) : "no end", app.me.can.includes("block.release") && <Act key={b.id} type="block.release" title="Release this block" button="Release" fixed={{ block: b.id }} fields={[{ name: "reason", label: "Why" }, ...(b.kind === "sanctions" ? [{ name: "licence", label: "OFAC licence or release reference", optional: false }] : [])]} />])} />
  </>;
}

interface CtrView { id: number; day: string; due_day: string; customer: string; customer_name: string | null; conductor: string | null; id_type: string | null; id_last4: string | null; on_behalf: string | null; status: string; filed_day: string | null; keep_until: string | null; dismissed_day: string | null; dismiss_reason: string | null; cash_in: number; cash_out: number; moves: number; same_conductor: number }
interface LargeCashData { day: string; rows: CtrView[]; exempt: { customer: string; customer_name: string | null; reason: string; since: string; reviewed: string; next_review: string; active: boolean }[] }
export function LargeCash(): ReactNode {
  const app = useApp(), { data: d, error } = useBank<LargeCashData>("large-cash");
  if (!d) return <Load error={error} />;
  const can = (t: string): boolean => app.me.can.includes(t), ID_TYPES: [string, string][] = [["driver's license", "Driver's license"], ["state id", "State ID"], ["passport", "Passport"], ["alien registration", "Alien registration"], ["other", "Other ID"]], REASONS: [string, string][] = [["Government", "Government"], ["Bank", "Bank"], ["Listed company", "Listed company"], ["Business for at least 2 months", "Business for at least 2 months"], ["Payroll customer", "Payroll customer"]];
  return <>
    <p className="note">Cash above $10,000 in one day, for the account owner and for the person who brought it, counts together (31 CFR 1010.311, 1010.313). A report is due within 15 days (31 CFR 1010.306). The XML is a draft, not for filing.</p>
    <h2>Reports to fill or send</h2>
    <Table heads={["Report", "Day", "Due", "Owner", "Cash in", "Cash out", "Moves", "Who brought it", "ID ends in", "For whom", "State", "Actions"]} rows={d.rows.map((r) => [
      r.id, date(r.day), <span key={r.id} className={r.due_day < d.day && r.status === "open" ? "fail" : undefined}>{date(r.due_day)}</span>, r.customer_name ? <Link page="people" id={r.customer}>{r.customer_name}</Link> : r.customer, full(r.cash_in), full(r.cash_out), r.moves, <>{r.conductor ?? "not filled"}{r.same_conductor > 0 && <><br /><small className="fail">Also on {r.same_conductor} other report{r.same_conductor === 1 ? "" : "s"} today</small></>}</>, r.id_last4 ?? "—", r.on_behalf ?? "—", r.status === "filed" ? `Filed ${date(r.filed_day)}, keep until ${date(r.keep_until)}` : r.status === "dismissed" ? `Dismissed ${date(r.dismissed_day ?? "")}: ${r.dismiss_reason ?? ""}` : "Open",
      <div key={r.id} className="stack">
        {r.status === "open" && <Act type="ctr.fill" title="Fill in the rest of this report" fixed={{ ctr: r.id }} fields={[{ name: "conductor", label: "Name of the person who brought the cash", value: r.conductor ?? "" }, { name: "idType", label: "Kind of ID", kind: "choice", options: ID_TYPES }, { name: "idNumber", label: "ID number (only the last four show later)" }, { name: "onBehalf", label: "For whom was the cash", value: r.on_behalf ?? "" }]} />}
        {r.status === "open" && can("ctr.file") && <Act type="ctr.file" title="Mark this report as filed" button="Mark as filed" fixed={{ ctr: r.id }} fields={[]} />}
        {r.status === "open" && can("ctr.dismiss") && <Act type="ctr.dismiss" title="Dismiss this report" button="Dismiss" fixed={{ ctr: r.id }} fields={[{ name: "reason", label: "Why no report is needed" }]} />}
        {can("ctr.file") && <a href={`/api/${app.me.bank.id}/large-cash/${r.id}/xml`}>Download draft XML</a>}
      </div>])} />
    <h2>Excused customers</h2>
    <p className="note">A bank does not report cash for an exempt person (31 CFR 1020.315). Only banks, governments, listed companies and certain businesses with a transaction account at the bank for at least two months qualify. A natural person cannot be excused. Each one is reviewed at least once a year.</p>
    <Table heads={["Customer", "Why excused", "On the list", "Last review", "Next review", "Active"]} rows={d.exempt.map((e) => [<Link key={e.customer} page="people" id={e.customer}>{e.customer_name ?? e.customer}</Link>, e.reason, date(e.since), date(e.reviewed), date(e.next_review), e.active ? "Yes" : "No"])} />
    {can("exempt.add") && <Act type="exempt.add" title="Excuse a customer from large cash reports" button="Add to excused list" fields={[{ name: "customer", label: "Customer number, like C-00012" }, { name: "reason", label: "Why excused", kind: "choice", options: REASONS }]} />}
    {can("exempt.review") && <Act type="exempt.review" title="Review an excused customer" button="Save review" fields={[{ name: "customer", label: "Customer number" }, { name: "keep", label: "Keep on the excused list", kind: "check", value: "yes" }, { name: "reason", label: "Note", optional: true }]} />}
  </>;
}

interface CaseRow { id: number; kind: string; subject: string | null; customer: string | null; customer_name: string | null; name: string | null; summary: string | null; status: string; decision: string | null; reason: string | null; decided_day: string | null; decided_by: string | null; opened: string; opened_by: string | null; list_version: number | null; entry_ent_num: string | null; entry_name: string | null; score: number | null; amount: number | null }
interface SarRow { id: number; case_id: number; customer: string | null; customer_name: string | null; opened_day: string; detected_day: string; due_day: string; has_suspect: boolean; status: string; category: string; amount: number; filed_day: string | null; bsa_id: string | null; keep_until: string | null; review_due: string | null; reviewed_day: string | null; review_note: string | null }
interface ReqRow { id: number; agency: string; posted_day: string; due_day: string; status: string; answered_day: string | null; note: string | null; names: number; matched_names: number; matches: number }
interface CasesData { day: string; cases: CaseRow[]; sars: SarRow[]; requests: ReqRow[]; boardCount: number }
interface CaseDetail extends CaseRow { alert: { id: number; rule: string; facts: string; day: string; status: string } | null }
interface SarDetail extends SarRow { narrative: string; people: string; decision: string | null; reason: string | null; decided_day: string | null; decided_by: string | null; filed_by: string | null; customer_address: string | null }
interface ReqDetailReal { id: number; agency: string; posted_day: string; due_day: string; status: string; answered_day: string | null; note: string | null; answer: string | null; answered_by: string | null; names: { n: number; name: string; matched: boolean }[]; matches: { id: number; name: string; matched_name: string | null; kind: string; customer: string | null; customer_name: string | null; deposit: string | null; entry: number | null; day: string | null; amount: number | null; detail: string | null }[] }

function CaseView({ id }: { id: number }): ReactNode {
  const app = useApp(), { data: c, error } = useBank<CaseDetail>(`cases/${id}`);
  if (!c) return <Load error={error} />;
  return <><button className="back" onClick={() => app.go("cases")}>Back to all cases</button><h2>Case {c.id}: {c.kind} for {c.customer_name ?? c.name ?? c.subject ?? "unknown"}</h2>
    <dl className="facts"><div><dt>Opened</dt><dd>{date(c.opened)} by {c.opened_by}</dd></div><div><dt>Status</dt><dd>{c.status}</dd></div>{c.entry_name && <div><dt>List name</dt><dd>{c.entry_name} (score {c.score?.toFixed(3)})</dd></div>}{c.list_version && <div><dt>List version</dt><dd>{c.list_version}</dd></div>}{c.amount !== null && <div><dt>Amount</dt><dd>{full(c.amount)}</dd></div>}{c.decision && <div><dt>Decision</dt><dd>{c.decision} by {c.decided_by} on {date(c.decided_day)}: {c.reason}</dd></div>}</dl>
    <p>{c.summary}</p>
    {c.alert && <p className="note">Alert rule {c.alert.rule}, day {date(c.alert.day)}: {c.alert.facts}</p>}
    {c.status === "open" && c.kind === "sanctions" && <Act type="case.decide" title="Decide this sanctions case" button="Save decision" fixed={{ case: c.id }} fields={[{ name: "decision", label: "Decision", kind: "choice", options: [["clear", "Clear: false alarm, allow the action"], ["block", "Block: it is a match, block the money"]] }, { name: "reason", label: "Why" }]} />}
    {c.status === "open" && c.kind !== "sanctions" && <Act type="case.decide" title="Close this case" button="Close case" fixed={{ case: c.id, decision: "close" }} fields={[{ name: "reason", label: "Why" }]} />}
  </>;
}

function SarView({ id }: { id: number }): ReactNode {
  const app = useApp(), { data: s, error } = useBank<SarDetail>(`sars/${id}`);
  if (!s) return <Load error={error} />;
  const days = (due: string): string => { const n = Math.round((Date.parse(`${due}T12:00:00Z`) - Date.parse(`${app.me.day}T12:00:00Z`)) / 86_400_000); return n < 0 ? `${-n} days late` : `${n} days left`; };
  return <><button className="back" onClick={() => app.go("cases")}>Back to all cases</button><h2>Suspicious activity report {s.id}</h2>
    <div className="tiles"><Tile label="Customer" value={s.customer_name ?? s.customer ?? "unknown"} /><Tile label="Clock" value={s.status === "open" ? days(s.due_day) : s.status} note={`First seen ${date(s.detected_day)}, due ${date(s.due_day)}`} /><Tile label="Amount" value={full(s.amount)} /><Tile label="Storage" value={s.keep_until ? `Keep until ${date(s.keep_until)}` : "5 years after filing"} /></div>
    <p><b>People:</b> {s.people}</p><p><b>Text:</b> {s.narrative}</p>
    <p className="note">Type: {s.category}. Suspect known: {s.has_suspect ? "yes" : "no"}. {s.status === "filed" ? `Filed ${date(s.filed_day)}${s.bsa_id ? `, BSA ID ${s.bsa_id}` : ""}.` : ""}</p>
    {s.review_due && <p className="note">Repeat review due {date(s.review_due)}{s.reviewed_day ? `, last done ${date(s.reviewed_day)}` : ""}{s.review_note ? `: ${s.review_note}` : ""}.</p>}
    <p><a href={`/api/${app.me.bank.id}/sars/${s.id}/xml`}>Download draft SAR XML</a></p>
    {s.status === "open" && <>
      <Act type="sar.update" title="Change the case text or amount" fields={[{ name: "narrative", label: "New text", optional: true }, { name: "amount", label: "New amount", kind: "money", optional: true }, { name: "people", label: "People", optional: true }]} shape={(x) => ({ ...x, sar: s.id })} />
      <Act type="sar.decide" title="Decide this report" button="Save decision" fields={[{ name: "action", label: "Decision", kind: "choice", options: [["file", "File the report"], ["no-file", "Do not file"]] }, { name: "reason", label: "Why" }, { name: "bsaId", label: "BSA ID if filing", optional: true }]} shape={({ action, ...x }) => ({ ...x, sar: s.id, file: action === "file" })} />
    </>}
    {s.status === "filed" && <Act type="sar.review" title="Record the 90-day review" button="Save review" fields={[{ name: "continued", label: "Activity continued", kind: "check" }, { name: "note", label: "What we found" }]} shape={(x) => ({ ...x, sar: s.id })} />}
  </>;
}

function RequestView({ id }: { id: number }): ReactNode {
  const app = useApp(), { data: g, error } = useBank<ReqDetailReal>(`requests/${id}`);
  if (!g) return <Load error={error} />;
  return <><button className="back" onClick={() => app.go("cases")}>Back to all cases</button><h2>Government name request {g.id}</h2>
    <dl className="facts"><div><dt>Agency</dt><dd>{g.agency}</dd></div><div><dt>Posted</dt><dd>{date(g.posted_day)}</dd></div><div><dt>Answer due</dt><dd>{date(g.due_day)}</dd></div><div><dt>Status</dt><dd>{g.status}{g.answered_day ? ` on ${date(g.answered_day)}` : ""}</dd></div></dl>
    {g.note && <p className="note">{g.note}</p>}
    <h2>Names asked about</h2><Table heads={["Number", "Name", "Matched"]} rows={g.names.map((n) => [n.n, n.name, n.matched ? "yes" : "no"])} />
    <h2>Matches</h2><Table heads={["Name", "Matched customer", "Kind", "Ref", "Day", ">Amount", "Detail"]} rows={g.matches.map((m) => [m.name, m.customer ? <Link page="people" id={m.customer}>{m.customer_name ?? m.customer}</Link> : "", m.kind, m.deposit ?? (m.entry ? `Entry ${m.entry}` : ""), date(m.day), m.amount === null ? "" : full(m.amount), m.detail ?? ""])} />
    {g.status === "open" && <Act type="request.answer" title="Record the answer sent" button="Save answer" fixed={{ request: g.id }} fields={[{ name: "answer", label: "What was sent and when" }]} />}
    {g.answer && <p className="note">Answer: {g.answer} ({g.answered_by})</p>}
  </>;
}

function ReqLoad({ day }: { day: string }): ReactNode {
  const app = useApp(), [agency, setAgency] = useState("Made-up Law Enforcement Office"), [posted, setPosted] = useState(day), [names, setNames] = useState(""), [note, setNote] = useState(""), [say, setSay] = useState<{ cls: string; text: string } | null>(null), [busy, setBusy] = useState(false);
  if (!app.me.can.includes("request.load")) return null;
  const send = async (): Promise<void> => {
    const list = names.split("\n").map((x) => x.trim()).filter(Boolean);
    if (!list.length) { setSay({ cls: "fail", text: "Write at least one name, one on each line." }); return; }
    setBusy(true); setSay(null);
    try { const o = await call<Outcome>(app.url("commands"), { key: newKey(), type: "request.load", input: { agency, posted: posted || undefined, note: note || undefined, names: list } }); setSay(sayOutcome(o, `Loaded. ${JSON.stringify(o.result ?? {})}`)); if (o.status === "done") app.changed(); }
    catch (e) { setSay({ cls: "fail", text: (e as Error).message }); }
    setBusy(false);
  };
  return <details className="act"><summary>Load a government name request (314(a))</summary>
    <label>Agency<input value={agency} onChange={(e) => setAgency(e.target.value)} /></label>
    <label>Posted day<input type="date" value={posted} onChange={(e) => setPosted(e.target.value)} /></label>
    <label>Names, one on each line<textarea rows={3} value={names} onChange={(e) => setNames(e.target.value)} /></label>
    <label>Note<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
    <button className="go" disabled={busy} onClick={() => void send()}>{busy ? "Working…" : "Load and search 12 months of accounts and 6 months of transactions"}</button>
    {say && <p className={`say ${say.cls}`} role="status">{say.text}</p>}
  </details>;
}

export function Cases({ id }: { id: string }): ReactNode {
  if (id.startsWith("case-")) return <CaseView id={Number(id.slice(5))} />;
  if (id.startsWith("sar-")) return <SarView id={Number(id.slice(4))} />;
  if (id.startsWith("req-")) return <RequestView id={Number(id.slice(4))} />;
  return <CasesList />;
}
function CasesList(): ReactNode {
  const app = useApp(), { data: d, error } = useBank<CasesData>("cases");
  if (!d) return <Load error={error} />;
  return <>
    <p className="say wait">Secret. Only the rules officer can open this page. Other jobs get “there is nothing here”. The board sees only the count: {d.boardCount} report{d.boardCount === 1 ? "" : "s"} filed.</p>
    <h2>Suspicious activity report clocks</h2>
    <Act type="sar.open" title="Open a suspicious activity report case" button="Open case" fields={[{ name: "customer", label: "Customer number, like C-00012" }, { name: "detected", label: "First day the bank saw the facts", kind: "date", value: d.day }, { name: "hasSuspect", label: "A suspect is known", kind: "check", value: "yes" }, { name: "category", label: "Kind of activity", kind: "choice", options: [["structuring", "Structuring"], ["money-laundering", "Money laundering"], ["fraud", "Fraud"], ["other", "Other"]] }, { name: "narrative", label: "What happened" }, { name: "amount", label: "Amount involved", kind: "money" }, { name: "people", label: "People involved" }]} />
    <Table heads={["SAR", "Customer", "First seen", "Due", "Suspect", "State", ">Amount", "Filed", "Review due", ""]} rows={d.sars.map((s) => [s.id, s.customer_name ?? s.customer ?? "—", date(s.detected_day), date(s.due_day), s.has_suspect ? "known" : "none", s.status, full(s.amount), s.filed_day ? date(s.filed_day) : "", s.review_due ? date(s.review_due) : "", <Link key={s.id} page="cases" id={`sar-${s.id}`}>Open</Link>])} />
    <h2>Government name requests (314(a))</h2>
    <ReqLoad day={d.day} />
    <Table heads={["Request", "Agency", "Posted", "Due", "Names", "Matches", "State", ""]} rows={d.requests.map((g) => [g.id, g.agency, date(g.posted_day), date(g.due_day), `${g.matched_names} of ${g.names}`, g.matches, g.status, <Link key={g.id} page="cases" id={`req-${g.id}`}>Open</Link>])} />
    <h2>Sanctions and alert cases</h2>
    <Table heads={["Case", "Kind", "Person", "Opened", "Summary", "State", "Decision", ""]} rows={d.cases.filter((c) => c.kind !== "sar").map((c) => [c.id, c.kind, c.customer_name ?? c.name ?? c.subject ?? "—", date(c.opened), c.summary ?? "", c.status, c.decision ? `${c.decision}: ${c.reason ?? ""}` : "", <Link key={c.id} page="cases" id={`case-${c.id}`}>Open</Link>])} />
  </>;
}

interface FraudRow { id: number; day: string; customer: string | null; customer_name: string | null; deposit: string | null; source: string; kind: string; summary: string; amount: number; status: string; owner: string | null; owner_name: string | null; closed_day: string | null; outcome: string | null; hold_kind: string | null; hold_ref: number | null; block_ref: number | null; hold_amount: number | null; hold_until: string | null; loss: number; recovered: number; notes: { day: string; staff_name: string | null; note: string }[]; postings: { day: string; kind: string; amount: number; entry: number }[] }
interface FraudData { day: string; rows: FraudRow[]; totals: { loss: number; recovered: number } }
export function Fraud(): ReactNode {
  const app = useApp(), { data: d, error } = useBank<FraudData>("fraud");
  if (!d) return <Load error={error} />;
  return <>
    <div className="tiles"><Tile label="Total loss" value={full(d.totals.loss)} /><Tile label="Money that came back" value={full(d.totals.recovered)} /><Tile label="Net loss" value={full(d.totals.loss - d.totals.recovered)} /><Tile label="Open alerts" value={String(d.rows.filter((r) => r.status !== "closed").length)} /></div>
    {app.me.can.includes("fraud.open") && <Act type="fraud.open" title="Report a fraud alert" button="Open alert" fields={[{ name: "customer", label: "Customer number, like C-00012", optional: true }, { name: "deposit", label: "Account number, like A-00012", optional: true }, { name: "kind", label: "Kind, like forged check" }, { name: "summary", label: "What happened" }, { name: "amount", label: "Amount", kind: "money" }]} />}
    <Table heads={["Alert", "Day", "Customer", "Source", "What", ">Amount", ">Loss", ">Back", "State", "Notes / actions"]} rows={d.rows.map((f) => [
      f.id, date(f.day), f.customer_name ? <Link page="people" id={f.customer ?? ""}>{f.customer_name}</Link> : "—", f.source, `${f.kind}: ${f.summary}`, full(f.amount), full(f.loss), full(f.recovered), `${f.status}${f.outcome ? `: ${f.outcome}` : ""}${f.hold_kind === "hold" ? ` · hold ${full(f.hold_amount ?? 0)} until ${date(f.hold_until)}` : f.hold_kind === "block" ? ` · account blocked until ${date(f.hold_until)}` : ""}${f.owner_name ? ` · ${f.owner_name}` : ""}`,
      <div key={f.id} className="stack">
        {f.notes.length > 0 && <details><summary>{f.notes.length} note{f.notes.length === 1 ? "" : "s"}</summary><ul>{f.notes.map((n, i) => <li key={i}>{date(n.day)} {n.staff_name ?? ""}: {n.note}</li>)}</ul></details>}
        {f.postings.length > 0 && <details><summary>Money moved</summary><ul>{f.postings.map((p, i) => <li key={i}>{date(p.day)} {p.kind} {full(p.amount)} (<Link page="books" id={`entry-${p.entry}`}>entry {p.entry}</Link>)</li>)}</ul></details>}
        {f.status !== "closed" && <>
          <Act type="fraud.take" title="Take this alert" button="Take it" fixed={{ fraud: f.id }} fields={[]} />
          <Act type="fraud.note" title="Add a note" button="Save note" fixed={{ fraud: f.id }} fields={[{ name: "note", label: "Note" }]} />
          {f.deposit && <Act type="fraud.hold" title="Hold the money" button="Hold" fixed={{ fraud: f.id }} fields={[{ name: "mode", label: "Kind of hold", kind: "choice", options: [["amount", "Hold an amount"], ["account", "Block the whole account"]] }, { name: "amount", label: "Amount (for an amount hold)", kind: "money", optional: true }, { name: "until", label: "Hold ends on", kind: "date", optional: true }, { name: "why", label: "Why" }]} />}
          <Act type="fraud.loss" title="Record a loss (needs a second person)" button="Record loss" fixed={{ fraud: f.id }} fields={[{ name: "amount", label: "Amount", kind: "money" }, { name: "payTo", label: "Pay to cash, or an account like A-00012", value: "cash" }]} />
          <Act type="fraud.recover" title="Record money that came back" button="Record recovery" fixed={{ fraud: f.id }} fields={[{ name: "amount", label: "Amount", kind: "money" }, { name: "from", label: "From: bank (another bank sent it), cash, or an account like A-00012", value: "bank" }]} />
          <Act type="fraud.close" title="Close this alert" button="Close" fixed={{ fraud: f.id }} fields={[{ name: "outcome", label: "What happened in the end" }]} />
          {f.hold_kind === "block" && f.block_ref && <Act type="block.release" title="Release the account block now" button="Release block" fixed={{ block: f.block_ref }} fields={[{ name: "reason", label: "Why" }]} />}
          {f.hold_kind === "hold" && f.hold_ref && <Act type="hold.release" title="Release the hold now" button="Release hold" fixed={{ hold: f.hold_ref }} fields={[{ name: "reason", label: "Why" }]} />}
        </>}
      </div>])} />
  </>;
}

export function FraudReport({ deposit }: { deposit: string }): ReactNode {
  const app = useApp();
  if (!app.me.can.includes("fraud.open")) return null;
  return <Act type="fraud.open" title="Report a fraud alert on this account" button="Open fraud alert" fixed={{ deposit }} fields={[{ name: "kind", label: "Kind, like forged check" }, { name: "summary", label: "What happened" }, { name: "amount", label: "Amount", kind: "money" }]} />;
}

export function CustomerRisk({ id }: { id: string }): ReactNode {
  const { me } = useApp();
  return ["compliance", "auditor"].includes(me.role) ? <CustomerRiskData id={id} /> : null;
}
function CustomerRiskData({ id }: { id: string }): ReactNode {
  const app = useApp(), { data: d, error } = useBank<{ id: string; name: string; kind: string; since: string; risk: { points: number; level: string; country: string; cash_use: string; business_type: string; reasons: { text: string; points: number }[]; next_review: string; extra_due: string | null; extra_done: string | null; extra_note: string | null } | null }>(`risk/${id}`);
  if (error) return null;
  if (!d) return <Load error={null} />;
  return <><h2>Risk level</h2>{d.risk ? <><p><b>{d.risk.level}</b> ({d.risk.points} points). Next review {date(d.risk.next_review)}. {d.risk.level === "high" ? (d.risk.extra_done ? `Extra check done ${date(d.risk.extra_done)}: ${d.risk.extra_note ?? ""}` : `Extra check due ${d.risk.extra_due ? date(d.risk.extra_due) : "soon"}.`) : ""}</p><ul>{d.risk.reasons.map((r) => <li key={r.text}>{r.text}: {r.points} points</li>)}</ul></> : <p className="note">No risk level yet. <Link page="crime">Run a risk level on the Crime checks page</Link>.</p>}
    {app.me.can.includes("risk.assess") && <Act type="risk.assess" title="Set this customer's risk level" button="Save level" fixed={{ customer: id }} fields={[{ name: "country", label: "Country", kind: "choice", optional: true, options: [["", `Keep current (${d.risk?.country ?? "United States"})`], ["United States", "United States"], ["Low-risk country", "Low-risk country"], ["Other country", "Other country"], ["High-risk country", "High-risk country"]] }, { name: "cashUse", label: "Cash use", kind: "choice", optional: true, options: [["", `Keep current (${d.risk?.cash_use ?? "low"})`], ["low", "Low"], ["medium", "Medium"], ["high", "High"]] }, { name: "businessType", label: "Business type", kind: "choice", optional: true, options: [["", `Keep current (${d.risk?.business_type ?? "none"})`], ["none", "None or ordinary"], ["cash business", "Cash business"], ["money services", "Money services"], ["nonprofit", "Nonprofit"]] }]} />}
  </>;
}

const explainCrime = (page: string, kind: Kind): Explainer => {
  const it = kind === "cu" ? "credit union" : "bank";
  const all: Record<string, Explainer> = {
    crime: { what: `The rules officer's work list at this ${it}.`, why: "Some cash and some patterns must be looked at by a person. The program finds them each night and puts them in one list with a due day.", go: "Take an alert, write a note, and finish it. Change a rule setting and close the day to see a new alert.", words: [["Alert", "A pattern that the program found and a person must look at."], ["Sanctions list", "Names of people and companies that the government says a bank must not serve."], ["Risk level", "How much care a customer needs: low, medium or high."], ["Second person", "Another staff member must say yes before a big action."]] },
    sanctions: { what: `The made-up sanctions list, the name checks that were done, and blocked property at this ${it}.`, why: "A bank must not serve a person on the government list. Every name check is kept with the day and the list version.", go: "Look at the list and the recent checks. Load a new list to check every customer name again.", words: [["Sanctions list", "Names of people and companies with whom a bank may not do business."], ["Blocked property", "Money that a bank must hold because a person is on the sanctions list."], ["Near match", "A name that is very close to a list name, but may be a different person."]] },
    "large-cash": { what: `Cash over $10,000 in one day at this ${it}, and the customers that do not need a report.`, why: "The law says a bank must report large cash. Several moves in one day count together. A report is due within 15 days.", go: "Open a report and fill in who brought the cash and the ID. Then download the draft XML.", words: [["Large cash report", "A form to the government about cash over $10,000 in one day. Banks call it a CTR."], ["Excused customer", "A government, bank or business that does not need a large cash report."], ["Draft", "A practice file. A person must check it before any real filing."]] },
    cases: { what: `Secret cases at this ${it}: suspicious activity reports, government name requests and matches.`, why: "The law says only the people who need it may see these files. Other staff must not even know that a case exists. The board sees only a count.", go: "Open a case, read the facts and record the decision with a reason. Check the 30-day clock on a suspicious activity report.", words: [["Suspicious activity report", "A secret report to the government about activity that may be a crime. Banks call it a SAR."], ["314(a) request", "A list of names from the government. A bank must search 12 months of accounts and 6 months of transactions."], ["Clock", "The days left before a report must be filed."]] },
    fraud: { what: `Fraud alerts at this ${it}, money on hold, losses and money that came back.`, why: "A loss must be written in the books. A second person must say yes, so one person alone cannot move money.", go: "Take an alert, hold money on the account, and record a loss. A manager must say yes to the loss.", words: [["Fraud", "A crime that takes money by lying or stealing."], ["Hold", "Money that a customer cannot use for a time."], ["Loss", "Money the bank does not expect to get back."]] },
  };
  return all[page]!;
};

export default webArea({
  id: "crime",
  pages: [
    { id: "crime", group: "Safety and rules", name: "Crime checks", asks: "What crime checks need a person today?", explain: (k) => explainCrime("crime", k), view: () => <Crime />, who: ["compliance", "auditor"] },
    { id: "sanctions", group: "Safety and rules", name: "Sanctions list", asks: "Do any names match the sanctions list?", explain: (k) => explainCrime("sanctions", k), view: () => <Sanctions />, who: ["compliance", "auditor"] },
    { id: "large-cash", group: "Safety and rules", name: "Large cash", asks: "Who moved more than $10,000 in cash in one day?", explain: (k) => explainCrime("large-cash", k), view: () => <LargeCash />, who: ["compliance", "auditor"] },
    { id: "cases", group: "Safety and rules", name: "Cases (secret)", asks: "What secret cases wait for the rules officer?", explain: (k) => explainCrime("cases", k), view: ({ id }) => <Cases id={id} />, who: ["compliance"] },
    { id: "fraud", group: "Safety and rules", name: "Fraud", asks: "What fraud alerts are open, and what did we lose?", explain: (k) => explainCrime("fraud", k), view: () => <Fraud />, who: ["compliance", "auditor", "manager"] },
  ],
  actions: {
    "sanctions.load": "Load a sanctions list", "sanctions.threshold": "Set the sanctions match score", "case.decide": "Decide a case", "blocked.report": "Mark a blocked property report as sent", "blocked.annual": "Record the yearly blocked property report", "block.release": "Release a block on an account", "hold.release": "Release a hold on an account",
    "ctr.fill": "Fill in a large cash report", "ctr.file": "Mark a large cash report as filed", "ctr.dismiss": "Dismiss a large cash report that is no longer needed", "exempt.add": "Excuse a customer from large cash reports", "exempt.review": "Review an excused customer",
    "alert.settings": "Change an alert rule", "alert.take": "Take an alert", "alert.note": "Add a note to an alert", "alert.finish": "Finish an alert",
    "sar.open": "Open a suspicious activity report case", "sar.update": "Change a suspicious activity report case", "sar.decide": "Decide a suspicious activity report case", "sar.review": "Record the 90-day review of a report",
    "request.load": "Load a government name request", "request.answer": "Record the answer to a government name request",
    "risk.scan": "Set risk levels for customers", "risk.assess": "Set the risk level of a customer", "risk.extra": "Record the extra check for a high-risk customer",
    "fraud.open": "Report a fraud alert", "fraud.take": "Take a fraud alert", "fraud.note": "Add a note to a fraud alert", "fraud.hold": "Hold money for a fraud alert", "fraud.loss": "Record a fraud loss", "fraud.recover": "Record money that came back after a fraud", "fraud.close": "Close a fraud alert",
  },
  customer: ({ id }) => <CustomerRisk id={id} />,
  account: ({ id }) => <FraudReport deposit={id} />,
});
