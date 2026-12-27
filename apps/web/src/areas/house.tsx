// House pages: building and safety, staff files and training, suppliers, records, safety watch and attacks, and speak up.
import { useState } from "react";
import type { ReactNode } from "react";
import { call, date, newKey } from "../api.ts";
import type { Outcome } from "../api.ts";
import { Act, ICON, Load, More, Table, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";
import type { Explainer, Kind } from "../words.ts";
import { consentLabel, fileLaw, fileResult, fileShort, insuranceSign, securityExplain, securityLaw } from "./houseText.ts";

const STEPS = ["outside look", "all-clear sign", "alarm", "vault", "lights", "cameras"];
const COURSE_ROLES = ["teller", "lender", "manager", "operations", "compliance", "auditor", "board", "admin"];
const ROLE_LABEL: Record<string, string> = { teller: "Tellers", lender: "Lenders", manager: "Managers", operations: "Back office", compliance: "Rules officer", auditor: "Auditor", board: "Board", admin: "Admin" };
const RISK_LABEL: Record<string, string> = { low: "Low", medium: "Medium", high: "High", critical: "Critical" };
const stamp = (x: string | null | undefined): string => (x ? new Date(x).toLocaleString("en-US") : "");
const explain = (what: string, why: string, go: string, words: [string, string][]): Explainer => ({ what, why, go, words });
const firstPlace = (xs: { name: string }[]): string => xs[0]?.name ?? "Main office";

/** The official deposit insurance sign for each kind of institution. A city bank has none: its insurance is an open question. */
export function InsuranceSign({ kind, demo, where = "screen" }: { kind: Kind; demo?: boolean; where?: "screen" | "window" }): ReactNode {
  const s = insuranceSign(kind, demo, where);
  if (!s) return null;
  return <div className="law" role="note" lang="en" aria-label={s.aria}><span>{s.top}</span><p><b className={`agency ${s.agency.toLowerCase()}`}>{s.agency}</b></p>{s.lines.map((l, i) => l.italic ? <p key={i}><i>{l.text}</i></p> : <p key={i}>{l.text}</p>)}{s.pretend && <p><b>Pretend: this is a prototype.</b></p>}</div>;
}

interface BuildingData {
  day: string; steps: string[]; testKinds: string[]; places: { name: string }[];
  checks: { place: string; kind: string; step: string; by_staff: string; by_name: string; at_time: string }[];
  confirms: { place: string; kind: string; by_name: string }[];
  tests: { id: number; day: string; place: string; kind: string; ok: boolean; note: string | null; by_name: string }[];
  keys: { id: number; kind: string; name: string; holder: string; holder_name: string; given: string; returned: string | null; holder_active: boolean }[];
  codes: { id: number; day: string; kind: string; name: string; why: string; by_name: string; second_name: string | null }[];
  visits: { id: number; day: string; place: string; name: string; company: string | null; what: string; in_time: string; out_time: string | null; by_name: string }[];
  shred: { id: number; day: string; what: string; by_name: string; with_name: string; at_time: string }[];
  desk: { id: number; day: string; place: string; ok: boolean; note: string | null; by_name: string }[];
  plans: { name: string; title: string; body: string; version: number; day: string; made_by: string; yes: { version: number; by_name: string; day: string } | null }[];
  drills: { id: number; day: string; kind: string; people: string; note: string | null; by_name: string }[];
  calls: { id: number; name: string; what: string; phone: string; position: number }[];
  robbery: { teller: string; teller_name: string; day: string; body: string }[];
  tellers: { id: string; name: string; form: boolean }[];
  staff: { id: string; name: string; role: string }[];
  windows: { id: number; place: string; name: string; checked: string; ok: boolean; note: string | null; by_name: string }[];
}
function Building(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<BuildingData>("house/building");
  if (!d) return <Load error={error} />;
  const demo = (me.bank as { demo?: boolean }).demo, placeChoices: [string, string][] = d.places.map((p) => [p.name, p.name]);
  const staffChoices: [string, string][] = d.staff.map((s) => [s.id, `${s.name} (${s.id})`]);
  const tellerChoices: [string, string][] = d.tellers.map((s) => [s.id, s.name]);
  const check = (place: string, kind: string, step: string) => d.checks.find((c) => c.place === place && c.kind === kind && c.step === step);
  return <>
    <section><h2>Insurance signs at teller windows</h2>
      {me.bank.kind === "city" ? <p>No insurance sign. Federal deposit insurance for a city-owned bank is an open question. A city bank must not show a sign until that is settled.</p> : <><InsuranceSign kind={me.bank.kind} demo={demo} where="window" /><p className="note">A bank shows the FDIC official sign (12 CFR 328). A credit union shows the NCUA official sign (12 CFR 740).</p></>}
      <Act type="sign.check" title="Record a sign check at a window" fields={[{ name: "place", label: "Place", value: firstPlace(d.places) }, { name: "name", label: "Window, like Teller window 1" }, { name: "ok", label: "The sign is there and right", kind: "check" }, { name: "note", label: "Note", optional: true }]} />
      <Table heads={["Place", "Window", "Checked", "OK", "By", "Note"]} rows={d.windows.map((w) => [w.place, w.name, date(w.checked), <b className={w.ok ? "pass" : "fail"}>{w.ok ? ICON.pass : ICON.fail}</b>, w.by_name, w.note ?? ""])} />
    </section>
    <section><h2>Open and close the building</h2>
      <p className="note">The bank day is {date(d.day)}. One person opens and a different person closes. Each step has a time. When a list is finished, another person confirms it, so that each step is seen by two people. When two people shared the steps, each one confirms. A missing step or confirmation makes a task for the manager.</p>
      <Act type="building.place" title="Add a place" fields={[{ name: "name", label: "Name of the place, like Main office" }]} />
      <Act type="building.check" title="Record open or close steps" fields={[{ name: "place", label: "Place", kind: "choice", options: placeChoices }, { name: "kind", label: "Open or close", kind: "choice", options: [["open", "Open"], ["close", "Close"]] }, { name: "day", label: "Day of the check", kind: "date", value: d.day }, { name: "atTime", label: "Time, like 08:15", value: "08:15" }, ...STEPS.map((s): Field => ({ name: s, label: s, kind: "check" }))]} shape={({ place, kind, day, atTime, ...rest }) => ({ place, kind, day, atTime, steps: STEPS.filter((s) => rest[s] === true) }) } />
      <Act type="building.confirm" title="Confirm a finished list" fields={[{ name: "place", label: "Place", kind: "choice", options: placeChoices }, { name: "kind", label: "Open or close", kind: "choice", options: [["open", "Open"], ["close", "Close"]] }, { name: "day", label: "Day of the check", kind: "date", value: d.day }]} />
      <Act type="building.test" title="Record a monthly test" fields={[{ name: "place", label: "Place", kind: "choice", options: placeChoices }, { name: "kind", label: "Test", kind: "choice", options: [["alarm", "Alarm"], ["vault_light", "Vault light"], ["locks", "Locks"]] }, { name: "ok", label: "It works", kind: "check" }, { name: "note", label: "Note", optional: true }]} />
      {d.places.map((p) => <div key={p.name} className="stack"><h3>{p.name}</h3><p>{["open", "close"].map((k) => `${k === "open" ? "Opening" : "Closing"} confirmed by ${d.confirms.filter((x) => x.place === p.name && x.kind === k).map((x) => x.by_name).join(" and ") || "nobody yet"}`).join(". ")}.</p><Table heads={["Step", "Open", "By", "Time", "Close", "By", "Time"]} rows={STEPS.map((s) => { const o = check(p.name, "open", s), c = check(p.name, "close", s); return [s, o ? <b className="pass">{ICON.pass}</b> : <b className="fail">{ICON.fail}</b>, o?.by_name ?? "", o?.at_time ?? "", c ? <b className="pass">{ICON.pass}</b> : <b className="fail">{ICON.fail}</b>, c?.by_name ?? "", c?.at_time ?? ""]; })} /></div>)}
      <Table heads={["Day", "Place", "Test", "OK", "By", "Note"]} rows={d.tests.map((x) => [date(x.day), x.place, x.kind === "vault_light" ? "vault light" : x.kind, <b className={x.ok ? "pass" : "fail"}>{x.ok ? ICON.pass : ICON.fail}</b>, x.by_name, x.note ?? ""])} />
    </section>
    <section><h2>Keys and codes</h2>
      <p className="note">The program keeps who holds a key or a code. It never keeps the code itself.</p>
      <Act type="key.give" title="Give out a key or a code" fields={[{ name: "kind", label: "Kind", kind: "choice", options: [["key", "Key"], ["code", "Code"]] }, { name: "name", label: "What it opens, not the code" }, { name: "holder", label: "Who holds it", kind: "choice", options: staffChoices }]} />
      <Act type="key.back" title="Record a key or code coming back" fields={[{ name: "id", label: "Number in the list", kind: "number" }]} />
      <Table heads={["Number", "Kind", "What it opens", "Holder", "Given", "Back"]} rows={d.keys.map((k) => [k.id, k.kind, k.name, `${k.holder_name}${k.holder_active ? "" : " (does not work here now)"}`, date(k.given), k.returned ? date(k.returned) : "Still out"])} />
      <h3>Changed codes and combinations</h3>
      <p className="note">Write down that a door code, alarm code or safe combination was changed: which one and why. Never write the code. A second person says yes. When a person who knew it leaves, the manager gets a task to change it.</p>
      <Act type="code.changed" title="Write down a changed code or combination" fields={[{ name: "kind", label: "Kind", kind: "choice", options: [["door", "Door code"], ["alarm", "Alarm code"], ["safe", "Safe combination"]] }, { name: "name", label: "Which one, like Back door (not the code)" }, { name: "why", label: "Why it was changed" }]} />
      <Table heads={["Day", "Kind", "Which", "Why", "By", "Second person"]} rows={d.codes.map((c) => [date(c.day), c.kind, c.name, c.why, c.by_name, c.second_name ?? ""])} />
      <h3>Visitors and cleaners after hours</h3>
      <Act type="visitor.in" title="Sign a visitor in" fields={[{ name: "name", label: "Name" }, { name: "company", label: "Company", optional: true }, { name: "what", label: "Why they are here" }, { name: "place", label: "Place", value: firstPlace(d.places) }, { name: "inTime", label: "Time in, like 18:30", value: "18:30" }]} />
      <Act type="visitor.out" title="Sign a visitor out" fields={[{ name: "id", label: "Number in the list", kind: "number" }, { name: "outTime", label: "Time out, like 20:15", value: "20:15" }]} />
      <Table heads={["Number", "Day", "Name", "Company", "Why", "In", "Out", "Place"]} rows={d.visits.map((v) => [v.id, date(v.day), v.name, v.company ?? "", v.what, v.in_time, v.out_time ?? "Still in", v.place])} />
    </section>
    <section><h2>Shredding and clean desks</h2>
      <Act type="shred.log" title="Write in the shredding log" fields={[{ name: "what", label: "What was shredded" }, { name: "with", label: "Second person", kind: "choice", options: staffChoices }, { name: "atTime", label: "Time, like 16:00", value: "16:00" }]} />
      <Table heads={["Number", "Day", "What", "By", "With", "Time"]} rows={d.shred.map((s) => [s.id, date(s.day), s.what, s.by_name, s.with_name, s.at_time])} />
      <Act type="desk.check" title="Do the weekly clean desk check" fields={[{ name: "place", label: "Place", value: firstPlace(d.places) }, { name: "ok", label: "All desks are clean", kind: "check" }, { name: "note", label: "Note", optional: true }]} />
      <Table heads={["Day", "Place", "Clean", "By", "Note"]} rows={d.desk.map((x) => [date(x.day), x.place, <b className={x.ok ? "pass" : "fail"}>{x.ok ? ICON.pass : ICON.fail}</b>, x.by_name, x.note ?? ""])} />
    </section>
    <section><h2>Robbery and disaster steps</h2>
      <p className="note">{securityLaw(me.bank.kind)}</p>
      <Act type="plan.write" title="Write a new version of a plan" fields={[{ name: "name", label: "Short name, like robbery or no-computers", value: "robbery" }, { name: "title", label: "Title" }, { name: "body", label: "Steps" }]} />
      <Act type="plan.yes" title="Say yes to a plan this year" fields={[{ name: "name", label: "Plan", kind: "choice", options: d.plans.map((p) => [p.name, p.title]) }]} />
      {d.plans.length === 0 && <p>No plan is written yet.</p>}
      {d.plans.map((p) => <details key={p.name}><summary>{p.title} (version {p.version}) {p.yes?.version === p.version ? <b className="pass">✓ yes for this year</b> : <b className="watch">! needs a yes this year</b>}</summary><p className="note">Written {date(p.day)}. {p.yes?.version === p.version ? `Yes by ${p.yes.by_name} on ${date(p.yes.day)}.` : "A manager or the board must say yes."}</p><p style={{ whiteSpace: "pre-wrap" }}>{p.body}</p></details>)}
      <h3>Drills</h3>
      <Act type="drill.log" title="Record a drill" fields={[{ name: "kind", label: "Kind, like robbery drill or fire drill" }, { name: "people", label: "People there" }, { name: "note", label: "Note", optional: true }]} />
      <Table heads={["Day", "Kind", "People", "Note", "By"]} rows={d.drills.map((x) => [date(x.day), x.kind, x.people, x.note ?? "", x.by_name])} />
      <h3>Call list</h3>
      <Act type="call.add" title="Add a person to the call list" fields={[{ name: "name", label: "Name" }, { name: "what", label: "Why to call" }, { name: "phone", label: "Phone, made up" }, { name: "position", label: "Order, 1 first", kind: "number", value: "1" }]} />
      <Act type="call.drop" title="Take a person off the call list" fields={[{ name: "id", label: "Number in the list", kind: "number" }]} />
      <Table heads={["Order", "Name", "Why", "Phone", "Number"]} rows={d.calls.map((c) => [c.position, c.name, c.what, c.phone, c.id])} />
      <h3>Robbery form for each teller</h3>
      <Act type="robbery.form" title="Give a teller a robbery form" fields={[{ name: "teller", label: "Teller", kind: "choice", options: tellerChoices }]} />
      <Table heads={["Teller", "Form", "Day"]} rows={d.tellers.map((t) => [t.name, <b className={t.form ? "pass" : "fail"}>{t.form ? ICON.pass : ICON.fail}</b>, d.robbery.find((r) => r.teller === t.id)?.day ? date(d.robbery.find((r) => r.teller === t.id)!.day) : ""])} />
      {d.robbery.map((r) => <details key={r.teller}><summary>Robbery form: {r.teller_name}</summary><p style={{ whiteSpace: "pre-wrap" }}>{r.body}</p></details>)}
      <h3>Plan for a day without computers</h3>
      {d.plans.find((p) => p.name === "no-computers") ? <p>The plan is under “A day without computers” above. It has version {d.plans.find((p) => p.name === "no-computers")!.version}.</p> : <p className="say fail" role="alert">There is no plan for a day without computers. Write one with the short name no-computers.</p>}
    </section>
  </>;
}

interface TrainingData {
  day: string; year: number;
  courses: { id: number; name: string; roles: string[]; every_months: number; made: string }[];
  staff: { id: string; name: string; role: string; active: boolean }[];
  training: { staff: string; staffName: string; role: string; course: number; courseName: string; last: string | null; due: string | null; late: boolean }[];
  away: { id: number; staff: string; staff_name: string; year: number; start_day: string; end_day: string }[];
  awayMissing: { id: string; name: string; role: string }[];
  files: { staff: string; staff_name: string; checked: string; result: string; note: string | null; day: string }[];
}
function Training(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<TrainingData>("house/training");
  if (!d) return <Load error={error} />;
  const canFiles = ["manager", "operations", "compliance", "auditor", "admin"].includes(me.role);
  const ids: [string, string][] = d.staff.filter((s) => s.active).map((s) => [s.id, `${s.name} (${s.id})`]);
  const courseChoices: [string, string][] = d.courses.map((c) => [String(c.id), c.name]);
  const late = d.training.filter((x) => x.late);
  return <>
    <section><h2>Courses and who must take them</h2>
      <Act type="course.add" title="Add a course" fields={[{ name: "name", label: "Course name" }, { name: "everyMonths", label: "Take it again after how many months", kind: "number", value: "12" }, ...COURSE_ROLES.map((r): Field => ({ name: `role_${r}`, label: ROLE_LABEL[r]!, kind: "check" }))]} shape={(x) => ({ name: x["name"], everyMonths: x["everyMonths"], roles: COURSE_ROLES.filter((r) => x[`role_${r}`] === true) })} />
      <Table heads={["Course", "Jobs that must take it", "Again after", "Number"]} rows={d.courses.map((c) => [c.name, c.roles.map((r) => ROLE_LABEL[r] ?? r).join(", "), `${c.every_months} months`, c.id])} />
      <Act type="course.done" title="Record a course that a person did" fields={[{ name: "course", label: "Course", kind: "choice", options: courseChoices }, { name: "staff", label: "Person", kind: "choice", options: ids }, { name: "on", label: "Day it was done", kind: "date", optional: true }, { name: "note", label: "Note", optional: true }]} shape={(x) => ({ ...x, course: Number(x["course"]) })} />
    </section>
    <section><h2>Late list</h2>
      {late.length === 0 ? <p className="yes"><b className="pass">{ICON.pass}</b> Nobody is late.</p> : <Table heads={["Person", "Job", "Course", "Last done", "Due"]} rows={late.map((x) => [x.staffName, ROLE_LABEL[x.role] ?? x.role, x.courseName, x.last ? date(x.last) : "Never", x.due ? date(x.due) : "Now"])} />}
      <details><summary>All courses for all staff</summary><Table heads={["Person", "Course", "Last done", "Due", "State"]} rows={d.training.map((x) => [x.staffName, x.courseName, x.last ? date(x.last) : "Never", x.due ? date(x.due) : "", <b className={x.late ? "fail" : "pass"}>{x.late ? "Late" : "OK"}</b>])} /></details>
    </section>
    <section><h2>Two weeks away each year, in one block</h2>
      <p className="note">Each person takes 14 days in a row, once each year. This list shows who has not booked {d.year} yet.</p>
      <Act type="away.add" title="Book two weeks away" fields={[{ name: "staff", label: "Person", kind: "choice", options: ids }, { name: "start", label: "First day", kind: "date" }, { name: "end", label: "Last day, 13 days after the first", kind: "date" }]} />
      {d.awayMissing.length ? <><p className="say wait" role="status">Has not booked two weeks in {d.year}: {d.awayMissing.map((s) => s.name).join(", ")}.</p></> : <p className="yes"><b className="pass">{ICON.pass}</b> Everyone has booked two weeks.</p>}
      <Table heads={["Person", "Year", "From", "To"]} rows={d.away.map((a) => [a.staff_name, a.year, date(a.start_day), date(a.end_day)])} />
    </section>
    <section><h2>Staff files: background check</h2>
      <p>{fileLaw(me.bank.kind)} Keep only the date and the result. Do not keep ID numbers or criminal records in this program.</p>
      <Act type="stafffile.set" title="Record a background check date" fields={[{ name: "staff", label: "Person", kind: "choice", options: ids }, { name: "checked", label: "Date checked", kind: "date" }, { name: "result", label: "Result", kind: "choice", options: [["clear", "Clear"], ["needs consent", consentLabel(me.bank.kind)], ["waiting", "Waiting"]] }, { name: "note", label: "Note, no private details", optional: true }]} />
      {canFiles ? <Table heads={["Person", "Checked", "Result", "Note"]} rows={d.staff.filter((s) => s.role !== "system").map((s) => { const f = d.files.find((x) => x.staff === s.id); return [s.name, f ? date(f.checked) : "No date", f ? fileResult(f.result, me.bank.kind) : "", f?.note ?? ""]; })} /> : <p className="note">Only a manager, the back office, the rules officer, the auditor or the admin can see background check dates.</p>}
    </section>
  </>;
}

interface SupplierData {
  day: string;
  suppliers: { id: number; name: string; what: string; risk: string; contract_end: string; notice_days: number; exit_plan: string; yearly_check: string | null; soc_doc: number | null; soc_day: string | null; doc_name: string | null; doc_type: string | null; doc_size: number | null; doc_day: string | null; doc_sha: string | null; doc_keep: string | null; socDeleted: boolean; noticeBy: string; checkDue: string }[];
}
function SocUpload({ suppliers }: { suppliers: { id: number; name: string }[] }): ReactNode {
  const app = useApp(), [id, setId] = useState(String(suppliers[0]?.id ?? "")), [file, setFile] = useState<File | null>(null), [say, setSay] = useState<{ cls: string; text: string } | null>(null), [busy, setBusy] = useState(false);
  if (!app.me.can.includes("supplier.soc")) return null;
  const send = async (): Promise<void> => {
    if (!file || !id) { setSay({ cls: "fail", text: "Choose a supplier and a file." }); return; }
    setBusy(true); setSay(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let bin = ""; for (const b of bytes) bin += String.fromCharCode(b);
      const o = await call<Outcome>(app.url("commands"), { key: newKey(), type: "supplier.soc", input: { id: Number(id), name: file.name, type: file.type || "text/plain", data: btoa(bin) } });
      setSay(o.status === "done" ? { cls: "", text: "Saved the safety report as a paper." } : { cls: "fail", text: `Not done. ${o.error ?? ""}` });
      if (o.status === "done") app.changed();
    } catch (e) { setSay({ cls: "fail", text: (e as Error).message }); }
    setBusy(false);
  };
  return <details className="act"><summary>Keep a supplier's safety report (SOC)</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void send(); }}>
    <label>Supplier<select value={id} onChange={(e) => setId(e.target.value)}>{suppliers.map((s) => <option key={s.id} value={String(s.id)}>{s.name}</option>)}</select></label>
    <label>File, PDF, PNG, JPEG or text, up to 4 MB<input type="file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
    <button className="go" disabled={busy}>{busy ? "Working…" : "Keep the paper"}</button>
    {say && <p className={`say ${say.cls}`} role={say.cls === "fail" ? "alert" : "status"}>{say.text}</p>}
  </form></details>;
}
function Suppliers(): ReactNode {
  const { data: d, error } = useBank<SupplierData>("house/suppliers");
  if (!d) return <Load error={error} />;
  const choices: [string, string][] = d.suppliers.map((s) => [String(s.id), `${s.id}. ${s.name}`]);
  return <>
    <section><h2>Suppliers</h2>
      <p className="note">The 2023 interagency guidance on third-party relationships (SR 23-4 / OCC Bulletin 2023-17) asks a bank to plan, check the company, write the contract, watch the company and have a way out.</p>
      <Act type="supplier.add" title="Add a supplier" fields={[{ name: "name", label: "Name, made up" }, { name: "what", label: "What it does for the bank" }, { name: "risk", label: "Risk", kind: "choice", options: [["low", "Low"], ["medium", "Medium"], ["high", "High"], ["critical", "Critical"]] }, { name: "contractEnd", label: "Contract ends", kind: "date" }, { name: "noticeDays", label: "Days of notice to end it", kind: "number", value: "30" }, { name: "exitPlan", label: "How we leave" }]} />
      <Act type="supplier.exit" title="Change the exit plan" fields={[{ name: "id", label: "Supplier", kind: "choice", options: choices }, { name: "exitPlan", label: "How we leave" }]} shape={(x) => ({ ...x, id: Number(x["id"]) })} />
      <Act type="supplier.check" title="Record the yearly check" fields={[{ name: "id", label: "Supplier", kind: "choice", options: choices }]} shape={(x) => ({ ...x, id: Number(x["id"]) })} />
      <SocUpload suppliers={d.suppliers} />
      <Table heads={["Number", "Name", "What it does", "Risk", "Contract ends", "Give notice by", "Yearly check due", "Safety report (SOC)", "Exit plan"]} rows={d.suppliers.map((s) => [s.id, s.name, s.what, RISK_LABEL[s.risk] ?? s.risk, date(s.contract_end), date(s.noticeBy), s.yearly_check ? `Checked ${date(s.yearly_check)}, next ${date(s.checkDue)}` : "Never checked", s.soc_doc ? (s.socDeleted ? "deleted" : `${s.doc_name} (${s.doc_type}, ${date(s.doc_day)}, ${s.doc_size} bytes, ${s.doc_sha?.slice(0, 12)}…)`) : "None", s.exit_plan])} />
      <p className="note">The yearly check is due 365 days after the last check. A task shows on the first page when it is due.</p>
    </section>
  </>;
}

interface RecordsData {
  day: string;
  keep: { kind: string; years: number | null; months: number | null; from_event: string; source: string; url: string }[];
  holds: { id: number; why: string; scope: string; from_day: string; released: string | null; made_by_name: string }[];
  purges: { id: number; day: string; papers: number; letters: number; forms: number; files: number; paper_from: string | null; paper_to: string | null; logs: number; log_from: string | null; log_to: string | null; made_by_name: string }[];
  documents: { id: number; about: string | null; name: string; day: string; type: string; size: number; sha256: string; keep_until: string | null; deleted: boolean }[];
  counts: { entries: number; lines: number; days: number };
  deleted: { purge: number; letter: number; kind: string; customer: string | null; day: string; sent: string; keep_until: string }[];
}
function Records(): ReactNode {
  const { data: d, error } = useBank<RecordsData>("house/records");
  if (!d) return <Load error={error} />;
  const hold = d.holds.find((h) => h.released === null);
  return <>
    <section><h2>How long we keep records</h2>
      <Table heads={["Kind of record", "Keep for", "From which event", "Source"]} rows={d.keep.map((k) => [k.kind, k.years ? `${k.years} years` : `${k.months} months`, k.from_event, <a href={k.url} target="_blank" rel="noopener noreferrer">{k.source}</a>])} />
      <p className="note">A paper with a keep-until day can be deleted after that day. A paper with no keep-until day stays.</p>
    </section>
    <section><h2>The books are never deleted</h2>
      <p>The books are the record of every dollar. The database refuses to change or delete an entry or a line. No command can delete them, and this page cannot either. At present the books hold {d.counts.entries.toLocaleString()} entries, {d.counts.lines.toLocaleString()} lines and {d.counts.days.toLocaleString()} closed days. They stay forever.</p>
      <p>Deleting records removes only three things: the data inside papers whose keep-until day has passed, the words of letters that went out and whose keep-until day has passed, and old look logs. A deleted letter keeps its row with its kind and dates, and its name and words become “deleted”. A deleted paper keeps its row with its day and fingerprint. Its data becomes one byte and its name becomes “deleted”.</p>
    </section>
    <section><h2>Legal hold</h2>
      {hold ? <p className="say wait" role="status">A legal hold is on: {hold.why}. No record can be deleted until it is lifted.</p> : <p className="yes"><b className="pass">{ICON.pass}</b> No legal hold is on.</p>}
      <Act type="hold.start" title="Start a legal hold" fields={[{ name: "why", label: "Why, like a court case" }, { name: "scope", label: "What it covers", kind: "choice", options: [["all", "Everything"], ["documents", "Papers"], ["log", "Look log"]] }]} />
      <Act type="hold.end" title="Lift a legal hold" fields={[{ name: "id", label: "Hold number", kind: "number" }]} />
      <Table heads={["Number", "Why", "Covers", "From", "Lifted", "By"]} rows={d.holds.map((h) => [h.id, h.why, h.scope, date(h.from_day), h.released ? date(h.released) : "Still on", h.made_by_name])} />
    </section>
    <section><h2>Delete records past their date</h2>
      <p>This deletes the data of old papers, the words of old letters, old stored files and reports (transfers, checks, bureau, unclaimed money, quarterly and loss reports), and old look logs. It needs two people. It keeps only the count and the oldest and newest day of what was deleted.</p>
      <Act type="records.purge" title="Delete papers, letters and old look logs past their date" fields={[]} button="Ask a second person" />
      <Table heads={["Number", "Day", "Asked by", ">Papers", "Oldest paper", "Newest paper", ">Letters", ">Online forms", ">Stored files", ">Logs", "Oldest log", "Newest log"]} rows={d.purges.map((p) => [p.id, date(p.day), p.made_by_name, p.papers, p.paper_from ? date(p.paper_from) : "", p.paper_to ? date(p.paper_to) : "", p.letters, p.forms, p.files, p.logs, p.log_from ? date(p.log_from) : "", p.log_to ? date(p.log_to) : ""])} />
      <h3>Letters whose words were deleted</h3>
      <Table heads={["In deletion", "Letter", "Kind", "Whose", "Written", "Sent", "Kept until"]} rows={d.deleted.map((x) => [x.purge, x.letter, x.kind, x.customer ?? "", date(x.day), date(x.sent), date(x.keep_until)])} />
    </section>
    <section><h2>Papers</h2>
      <Table heads={["Number", "About", "Name", "Day", "Type", "Size", "Keep until", "Fingerprint"]} rows={d.documents.map((x) => [x.id, x.about ?? "", x.deleted ? <span className="gone">deleted</span> : x.name, date(x.day), x.type, x.size, x.keep_until ? date(x.keep_until) : "No date", x.sha256.slice(0, 16) + "…"])} />
    </section>
  </>;
}

interface SafetyData {
  day: string;
  backups: { lastGood: string | null; lastTest: string | null; problems: { about: string; say: string }[] };
  settings: { key: string; value: string; what: string }[];
  thresholds: { look: number; refused: number; nightStart: number; nightEnd: number };
  failed: { id: number; at: string; staff: string | null; who: string }[];
  failedBy: { staff: string | null; who: string; n: number; last: string }[];
  locks: { id: string; name: string; failed: number; locked_until: string | null }[];
  strange: { at: string; staff: string | null; who: string | null; hour: number }[];
  looks: { staff: string | null; who: string; n: number; last: string }[];
  refused: { made_by: string; who: string; n: number; last: string }[];
  copies: { made_by: string; who: string; decided_by: string | null; decider: string | null; made_at: string; decided_at: string | null; why: string | null }[];
  parts: { name: string; version: string; license: string }[];
  updates: { id: number; day: string; version: string; what: string; made_by_name: string }[];
  outside: { id: number; day: string; who: string; what: string; result: string; made_by_name: string }[];
  incidents: { id: number; what: string; found_at: string; found_by_name: string; decision: string | null; decision_why: string | null; decided_by_name: string | null; decided_at: string | null; told_to: string | null; told_how: string | null; notice: string | null; told_at: string | null; closed_at: string | null; close_note: string | null; elapsed_hours: number | null; late: boolean }[];
  incidentHours: number;
  incidentCite: string;
}
function Safety(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<SafetyData>("house/safety");
  if (!d) return <Load error={error} />;
  const incChoices: [string, string][] = d.incidents.map((i) => [String(i.id), `#${i.id}: ${i.what.slice(0, 40)}`]);
  const setChoices: [string, string][] = d.settings.map((s) => [s.key, s.what]);
  const defaultRegulator = me.bank.kind === "cu" ? "NCUA" : "FDIC";
  return <>
    <section><h2>Backups</h2>
      {d.backups.problems.map((p) => <p key={p.about} className="say fail" role="alert">Look at this: {p.say}.</p>)}
      <p>Last good backup: {d.backups.lastGood ? stamp(d.backups.lastGood) : "none written down"}. Last good load test: {d.backups.lastTest ? stamp(d.backups.lastTest) : "none written down"}.</p>
    </section>
    <section><h2>Signals from the database</h2>
      <p>These lists come from the action log and the look log. Times use the real clock.</p>
      <h3>Failed sign-ins in the last 7 days</h3>
      {d.failed.length === 0 ? <p>None.</p> : <><Table heads={["Time", "Who", "Count"]} rows={d.failedBy.map((x) => [stamp(x.last), x.who, x.n])} /><details><summary>See each try</summary><Table heads={["Time", "Who"]} rows={d.failed.map((x) => [stamp(x.at), x.who])} /></details></>}
      <h3>Locked sign-in names</h3>
      {d.locks.length === 0 ? <p>None.</p> : <Table heads={["Sign-in name", "Name", "Mistakes", "Locked until"]} rows={d.locks.map((x) => [x.id, x.name, x.failed, x.locked_until ? stamp(x.locked_until) : ""])} />}
      <h3>Sign-in at strange hours ({d.thresholds.nightStart}:00 to {d.thresholds.nightEnd}:00)</h3>
      {d.strange.length === 0 ? <p>None in the last 30 days.</p> : <Table heads={["Time", "Who", "Hour"]} rows={d.strange.map((x) => [stamp(x.at), x.who ?? x.staff ?? "unknown", x.hour])} />}
      <h3>Many looks by one person (at least {d.thresholds.look} in 24 hours)</h3>
      {d.looks.length === 0 ? <p>None.</p> : <Table heads={["Who", "Looks", "Last"]} rows={d.looks.map((x) => [x.who, x.n, stamp(x.last)])} />}
      <h3>Many refused commands (at least {d.thresholds.refused} in 7 days)</h3>
      {d.refused.length === 0 ? <p>None.</p> : <Table heads={["Who", "Refused", "Last"]} rows={d.refused.map((x) => [x.who, x.n, stamp(x.last)])} />}
      <h3>Large copies of all data</h3>
      {d.copies.length === 0 ? <p>None.</p> : <Table heads={["Asked by", "Second person", "Asked", "Decided", "Why"]} rows={d.copies.map((x) => [x.who, x.decider ?? "", stamp(x.made_at), stamp(x.decided_at), x.why ?? ""])} />}
    </section>
    <section><h2>Settings</h2>
      <Act type="safety.set" title="Change a setting" fields={[{ name: "key", label: "Setting", kind: "choice", options: setChoices }, { name: "value", label: "New number" }]} />
      <Table heads={["Setting", "Value", "What it does"]} rows={d.settings.map((s) => [s.key, s.value, s.what])} />
    </section>
    <section><h2>Parts of this program</h2>
      <p className="note">This list is made by scripts/parts.ts from pnpm-lock.yaml. It shows {d.parts.length} parts with version and licence.</p>
      <details><summary>See the list of {d.parts.length} parts</summary><Table heads={["Part", "Version", "Licence"]} rows={d.parts.map((p) => [p.name, p.version, p.license])} /></details>
    </section>
    <section><h2>Update log</h2>
      <Act type="update.add" title="Add a line to the update log" fields={[{ name: "version", label: "Version" }, { name: "what", label: "What changed" }]} />
      <Table heads={["Day", "Version", "What changed", "By"]} rows={d.updates.map((u) => [date(u.day), u.version, u.what, u.made_by_name])} />
    </section>
    <section><h2>Outside security test</h2>
      {d.outside.length === 0 ? <p className="say fail" role="alert">No outside security test has been done. Before a real bank uses this program, people who did not build it must test it.</p> : <Table heads={["Day", "Who", "What", "Result", "Recorded by"]} rows={d.outside.map((o) => [date(o.day), o.who, o.what, o.result, o.made_by_name])} />}
      <Act type="house.outside.add" title="Record an outside security test" fields={[{ name: "who", label: "Who did the test" }, { name: "what", label: "What they tested" }, { name: "result", label: "Result" }]} />
    </section>
    <section><h2>Report a computer attack</h2>
      <p>{d.incidentCite}. The clock uses the real clock and starts when the bank decides that a computer incident is a notification incident. A bank must tell its regulator as soon as possible, and no later than {d.incidentHours} hours after that decision. The clock stops when the notice is sent.</p>
      <Act type="incident.open" title="Open a computer incident" fields={[{ name: "what", label: "What happened" }]} />
      <Act type="incident.decide" title="Decide if it must be reported" fields={[{ name: "incident", label: "Incident", kind: "choice", options: incChoices }, { name: "decision", label: "Decision", kind: "choice", options: [["report", "Report it to the regulator"], ["not reportable", "Not reportable"]] }, { name: "why", label: "Why" }]} shape={(x) => ({ ...x, incident: Number(x["incident"]) })} />
      <Act type="incident.tell" title="Tell the regulator" fields={[{ name: "incident", label: "Incident", kind: "choice", options: incChoices }, { name: "toldTo", label: "Who was told", value: defaultRegulator }, { name: "how", label: "How", kind: "choice", options: [["email", "Email"], ["phone", "Phone"], ["other", "Other"]] }, { name: "notice", label: "Text of the notice" }]} shape={(x) => ({ ...x, incident: Number(x["incident"]) })} />
      <Act type="incident.close" title="Close an incident" fields={[{ name: "incident", label: "Incident", kind: "choice", options: incChoices }, { name: "note", label: "Note", optional: true }]} shape={(x) => ({ ...x, incident: Number(x["incident"]) })} />
      <Table heads={["Number", "What", "Found", "Hours", "Decision", "Told", "Notice", "State"]} rows={d.incidents.map((i) => {
        const closed = i.closed_at ? `Closed ${stamp(i.closed_at)}${i.close_note ? `: ${i.close_note}` : ""}` : "";
        const state = closed || (i.told_at ? "Notice sent" : i.decision === "report" ? "Clock is running" : "Open");
        return [i.id, i.what, `${stamp(i.found_at)} by ${i.found_by_name}`, i.decision === "report" && i.elapsed_hours !== null ? `${i.elapsed_hours} of ${d.incidentHours}` : "", i.decision ? `${i.decision === "report" ? "Report" : "Not reportable"}: ${i.decision_why ?? ""}${i.decided_at ? ` (${stamp(i.decided_at)})` : ""}` : "Not decided yet", i.told_to ? `${i.told_to} by ${i.told_how} at ${stamp(i.told_at)}` : "", i.notice ?? "", <>{state}{i.late && <b className="fail"> Late notice.</b>}</>];
      })} />
    </section>
  </>;
}

function SpeakBox({ bank }: { bank: string }): ReactNode {
  const [what, setWhat] = useState(""), [about, setAbout] = useState(""), [code, setCode] = useState(""), [say, setSay] = useState<{ cls: string; text: string } | null>(null), [busy, setBusy] = useState(false);
  const send = async (): Promise<void> => {
    if (!what.trim()) { setSay({ cls: "fail", text: "Write what happened." }); return; }
    setBusy(true); setSay(null);
    try {
      const r = await call<{ code: string }>(`${bank}/speak-up`, { what, ...(about.trim() ? { about } : {}) });
      setCode(r.code); setWhat(""); setAbout(""); setSay({ cls: "", text: "Sent. Keep the code word. Use it to read the answer later." });
    } catch (e) { setSay({ cls: "fail", text: (e as Error).message }); }
    setBusy(false);
  };
  return <section><h2>Send a report</h2>
    <p>No sign-in name is asked. The program does not keep who sent this report, and it writes no log line when you send it. Only the auditor and board jobs can read the list.</p>
    <form onSubmit={(e) => { e.preventDefault(); if (!busy) void send(); }}>
      <label>What happened<br /><textarea value={what} onChange={(e) => setWhat(e.target.value)} rows={4} maxLength={5000} style={{ width: "100%", font: "inherit" }} /></label>
      <label>Where or who (you can skip this)<br /><input value={about} onChange={(e) => setAbout(e.target.value)} maxLength={200} style={{ width: "100%", font: "inherit" }} /></label>
      <button className="go" disabled={busy}>{busy ? "Sending…" : "Send it"}</button>
    </form>
    {say && <p className={`say ${say.cls}`} role={say.cls === "fail" ? "alert" : "status"}>{say.text}</p>}
    {code && <p className="say" role="status">Your code word is <b>{code}</b>. Write it down. The program cannot find it again for you.</p>}
  </section>;
}
function CheckBox({ bank }: { bank: string }): ReactNode {
  const [code, setCode] = useState(""), [out, setOut] = useState<{ what: string; about: string | null; answered: boolean; reply: string | null; answered_day: string | null } | null>(null), [err, setErr] = useState(""), [busy, setBusy] = useState(false);
  const check = async (): Promise<void> => {
    setBusy(true); setErr(""); setOut(null);
    try { setOut(await call(`${bank}/speak-up/${encodeURIComponent(code.trim())}`)); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  return <section><h2>Read an answer by code word</h2>
    <form onSubmit={(e) => { e.preventDefault(); if (!busy && code.trim()) void check(); }}>
      <label>Code word<br /><input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" /></label>
      <button className="go" disabled={busy || !code.trim()}>{busy ? "Looking…" : "Check for an answer"}</button>
    </form>
    {err && <p className="say fail" role="alert">{err}</p>}
    {out && <p className="say" role="status">You sent: “{out.what}”. {out.answered ? `Answer: ${out.reply}` : "No answer yet."}</p>}
  </section>;
}
function SpeakUpOutside({ bank, name }: { bank: string; name: string }): ReactNode {
  return <div className="shell" style={{ display: "block" }}><main>
    <h1>Report a wrong without fear</h1>
    <p className="lead">{name}. A private way to the audit committee. No sign-in is needed.</p>
    <SpeakBox bank={bank} /><CheckBox bank={bank} />
    <p className="next"><button className="go" onClick={() => { location.hash = "/"; }}>Back to the start</button></p>
  </main></div>;
}
function ConcernList(): ReactNode {
  const [skip, setSkip] = useState(0), { data: d, error } = useBank<{ rows: { id: number; what: string; about: string | null; made_day: string; reply: string | null; answered: string | null }[]; total: number }>(`house/concerns?skip=${skip}`);
  if (!d) return <Load error={error} />;
  return <section><h2>Reports for the auditor and board</h2>
    <Act type="concern.answer" title="Answer a report" fields={[{ name: "id", label: "Number in the list", kind: "number" }, { name: "reply", label: "Answer" }]} />
    <Table heads={["Number", "What happened", "Where", "Sent", "Answer"]} rows={d.rows.map((x) => [x.id, x.what, x.about ?? "", date(x.made_day), x.reply ? `${x.reply} (${date(x.answered)})` : "No answer yet"])} />
    <More skip={skip} total={d.total} set={setSkip} />
  </section>;
}

const pageWhoSafety = ["manager", "compliance", "auditor", "admin", "board"];
export default webArea({
  id: "house",
  actions: {
    "building.place": "Add a place to open and close", "building.check": "Do a step to open or close a place", "building.confirm": "Confirm a finished opening or closing list", "building.test": "Record a monthly safety test",
    "key.give": "Give out a key or a code", "key.back": "Take back a key or a code", "code.changed": "Write down a changed code or combination", "visitor.in": "Sign a visitor in", "visitor.out": "Sign a visitor out",
    "shred.log": "Write in the shredding log", "desk.check": "Do the weekly clean desk check",
    "plan.write": "Write a new version of a safety plan", "plan.yes": "Say yes to a safety plan this year", "drill.log": "Record a drill", "call.add": "Add a person to the call list", "call.drop": "Take a person off the call list", "robbery.form": "Give a teller a robbery form",
    "course.add": "Add a training course", "course.done": "Record a course that a person did", "away.add": "Book two weeks away", "stafffile.set": "Record a background check date",
    "supplier.add": "Add a supplier", "supplier.exit": "Change a supplier's exit plan", "supplier.check": "Record the yearly supplier check", "supplier.soc": "Keep a supplier's safety report (SOC)",
    "hold.start": "Start a legal hold", "hold.end": "Lift a legal hold", "records.purge": "Delete papers, letters and old look logs past their date",
    "concern.answer": "Answer a report from the code word",
    "sign.check": "Check an insurance sign at a window",
    "safety.set": "Change a safety watch setting", "update.add": "Add a line to the update log", "house.outside.add": "Record an outside security test",
    "incident.open": "Open a computer incident", "incident.decide": "Decide if a computer incident must be reported", "incident.tell": "Tell the regulator about a computer incident", "incident.close": "Close a computer incident",
  },
  pages: [
    { id: "building", group: "House", name: "Building and safety", asks: "Is the building safe to open, and who holds the keys?", view: Building,
      explain: (k) => explain("The list to open and close each place, the keys, visitors after hours, shredding, robbery plans and insurance signs.",
        securityExplain(k),
        "Use the checklist to open “Main office” as a teller. Then change to the manager and close it. Try to close it as the same person: the program says no.",
        [["Place", "A branch or office that opens and closes. The branch list comes from another area, so here it is just a name."], ["All-clear sign", "A sign or message that says the building is safe. The first person looks outside and gives it before the second person comes in."], ["Shredding log", "A list of papers destroyed, with two people named."], ["SOC report", "A report from an outside company that says its computer controls were checked."]]) },
    { id: "training", group: "House", name: "Staff files and training", asks: "Did every person learn what the job needs, and take time away?", view: Training,
      explain: (k) => explain("Courses by job, when each person did them, the late list, two weeks away each year, and the background check date.",
        "People forget safety steps. A dated list shows who needs the course again. Two weeks away in one block catches mistakes that hide in a job done every day.",
        "Look at the late list. Record a course for the person who is late. Book two weeks away for the person who has not booked it.",
        [["Late", "The course must be done again, and the day has passed."], ["Background check date", fileShort(k)]]) },
    { id: "suppliers", group: "House", name: "Suppliers", asks: "Which outside companies touch our money or data, and how do we leave them?", view: Suppliers,
      explain: (k) => explain("Companies that work for the bank, what they do, their risk, when the contract ends, the yearly check and their safety report.",
        "The 2023 interagency guidance on third-party relationships asks a bank to check a company before it signs, watch it each year, and have a way out.",
        "Open “Prairie Cloud Hosting”. Look at its contract end, its safety report and its exit plan. Upload a small text file as a safety report.",
        [["Supplier", "An outside company the bank pays for a service."], ["Risk", "How much harm a failure at that company could do."], ["SOC report", "A report from an outside company that says its computer controls were checked."]]) },
    { id: "records", group: "House", name: "How long we keep things", asks: "What must stay, for how long, and what may be deleted?", view: Records,
      explain: (k) => explain("A table of keep times from the law, a legal hold, papers, look logs and the books that never change.",
        "The law sets different times for different records. A legal hold stops deletion for a court case. The books stay forever so every dollar can be traced.",
        "Look at the keep times. Start a legal hold and try to delete records: the program says no. Lift the hold, then ask to delete records and let a second person say yes.",
        [["Keep-until day", "The first day that a record may be deleted."], ["Legal hold", "A notice that a record must not be deleted, often for a court case."], ["Fingerprint", "A short code made from a file. If one byte changes, the code changes. It stays after the paper data is deleted."]]) },
    { id: "safety", group: "Safety and rules", name: "Safety watch and attacks", asks: "Is someone trying to break in, and what must we report?", view: Safety, who: pageWhoSafety,
      explain: (k) => explain("Signals from the logs, the settings for them, the parts of the program, updates, outside tests and a clock for computer attacks.",
        "An examiner expects a bank to watch its own systems and to tell its regulator fast after a computer attack: 36 hours for banks, 72 hours for credit unions.",
        "Look at the incident list. Open a small incident, decide that it is not reportable, and see it stay open for follow-up.",
        [["Signal", "A pattern in the logs that may show a problem, such as many failed sign-ins."], ["Notification incident", "A computer problem that badly stops the bank from working."], ["Parts list", "Every package that the program uses, with its version and licence."]]) },
    { id: "concerns", group: "House", name: "Reports to the auditor and board", asks: "What did people report without a name, and what did we answer?", view: ConcernList, who: ["auditor", "board"],
      explain: (k) => explain("A list of reports that people sent with no name and a code word, and the answers.",
        "Only the auditor and board can read these reports. The person who sent a report uses the code word to read the answer.",
        "Read a report and write an answer. The person can then read the answer with the code word.",
        [["Code word", "A group of 16 letters and digits given when a report is sent. The program keeps only a hash of it, not the code word."], ["Auditor", "A person who checks the bank and can change nothing."]]) },
  ],
  outside: { id: "speak-up", name: "Report a wrong without fear", view: (p) => <SpeakUpOutside bank={p.bank} name={p.name} /> },
});
