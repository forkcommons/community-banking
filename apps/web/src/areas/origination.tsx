// Lending papers: the loan desk, what protects the loans, fair treatment, home loan data, and the panel on the loan page.
import { SaveFile, useReasoned } from "../pages.tsx";
import { useState } from "react";
import type { ReactNode } from "react";
import { date, full } from "../api.ts";
import { Act, Link, Load, Table, Tile, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";

const REASONS: [string, string][] = [["", "Choose"], ["incomplete", "Application not complete"], ["income-low", "Income too low for the amount"], ["debts-high", "Debts too high for the income"], ["income-unknown", "Could not check income"], ["job-irregular", "Temporary or irregular work"], ["job-unknown", "Could not check employment"], ["job-short", "Length of employment"], ["history-short", "Little credit experience"], ["no-file", "No credit file"], ["bad-with-us", "Poor payment record with us"], ["late-others", "Late on debts to others"], ["collection", "Collection or court judgment"], ["garnish", "Wages or property taken by a court"], ["foreclosure", "Foreclosure or repossession"], ["bankruptcy", "Bankruptcy"], ["inquiries", "Many recent credit requests"], ["collateral", "What protects the loan is not enough"], ["home-short", "Length of residence"], ["home-temporary", "Temporary residence"], ["home-unknown", "Could not check residence"], ["few-refs", "Not enough credit references"], ["bad-refs", "Type of references not accepted"], ["refs-unknown", "Could not check references"], ["other", "Other (say what)"]];
const PAPERS: Record<string, string> = { id: "Proof of who they are", income: "Proof of income", debts: "List of other debts", statements: "Business statements", tax: "Business tax returns", appraisal: "House value report", title: "Ownership papers" };
export const reasonFields: Field[] = [1, 2, 3, 4].map((n) => ({ name: `r${n}`, label: `Main reason ${n}`, kind: "choice", options: REASONS, optional: n > 1 }));
export const reasonsOf = ({ r1, r2, r3, r4, ...x }: Record<string, unknown>): object => ({ ...x, reasons: [r1, r2, r3, r4].filter(Boolean) });
const checks = (names: string[], prefix: string): Field[] => names.map((p) => ({ name: prefix + p, label: PAPERS[p]!, kind: "check" }));
const picked = (x: Record<string, unknown>, prefix: string): string[] => Object.keys(PAPERS).filter((p) => x[prefix + p] === true);
const rest = (x: Record<string, unknown>, prefix: string): Record<string, unknown> => Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith(prefix)));
const RACES = [["native", "American Indian or Alaska Native"], ["asian", "Asian"], ["black", "Black or African American"], ["pacific", "Native Hawaiian or other Pacific Islander"], ["white", "White"]] as const;
const ETH_SUBS = [["mexican", "Mexican"], ["puerto-rican", "Puerto Rican"], ["cuban", "Cuban"], ["other-hispanic", "Other Hispanic or Latino"]] as const;
const RACE_SUBS = [["asian-indian", "Asian Indian"], ["chinese", "Chinese"], ["filipino", "Filipino"], ["japanese", "Japanese"], ["korean", "Korean"], ["vietnamese", "Vietnamese"], ["other-asian", "Other Asian"], ["native-hawaiian", "Native Hawaiian"], ["guamanian", "Guamanian or Chamorro"], ["samoan", "Samoan"], ["other-pacific", "Other Pacific Islander"]] as const;
const WORDS = [["ethnicityText", "Ethnicity in the applicant's words"], ["tribe", "Name of the American Indian or Alaska Native tribe"], ["asianText", "Other Asian race, in words"], ["pacificText", "Other Pacific Islander race, in words"]] as const;
const answerFields = (p: string, who: string): Field[] => [
  { name: `${p}taken`, label: `${who}How the application was taken`, kind: "choice", options: [["remote", "By mail, internet or telephone"], ["in-person", "In person, or by video"]] },
  { name: `${p}ethnicity`, label: `${who}Ethnicity`, kind: "choice", options: [["not-given", "Did not want to say"], ["hispanic", "Hispanic or Latino"], ["not-hispanic", "Not Hispanic or Latino"], ["both", "Both"]] },
  { name: `${p}race`, label: `${who}Race`, kind: "choice", options: [["not-given", "Did not want to say"], ...RACES.map(([v, l]): [string, string] => [v, l]), ["more", "More than one"]] },
  ...RACES.map(([name, label]): Field => ({ name: `${p}r_${name}`, label: `${who}If more than one: ${label}`, kind: "check" })),
  { name: `${p}sex`, label: `${who}Sex`, kind: "choice", options: [["not-given", "Did not want to say"], ["female", "Female"], ["male", "Male"], ["both", "Both"]] },
  ...[...ETH_SUBS, ...RACE_SUBS].map(([name, label]): Field => ({ name: `${p}s_${name}`, label: `${who}The applicant chose: ${label}`, kind: "check" })),
  ...WORDS.map(([name, label]): Field => ({ name: `${p}w_${name}`, label: `${who}${label}`, optional: true })),
  { name: `${p}seen_ethnicity`, label: `${who}In person and not said: I noted the ethnicity by sight or surname`, kind: "check" },
  { name: `${p}seen_race`, label: `${who}In person and not said: I noted the race by sight or surname`, kind: "check" },
  { name: `${p}seen_sex`, label: `${who}In person and not said: I noted the sex by sight or surname`, kind: "check" },
];
const answersOf = (x: Record<string, unknown>, p: string): Record<string, unknown> => {
  const races = RACES.map(([v]) => v).filter((v) => x[`${p}r_${v}`] === true), seen = ["ethnicity", "race", "sex"].filter((v) => x[`${p}seen_${v}`] === true);
  return { taken: x[`${p}taken`], ethnicity: x[`${p}ethnicity`], race: x[`${p}race`], sex: x[`${p}sex`], ...(x[`${p}race`] === "more" && races.length ? { races } : {}), ...(seen.length ? { seen } : {}),
    ...Object.fromEntries([["ethnicitySubs", ETH_SUBS], ["raceSubs", RACE_SUBS]].map(([key, list]) => [key, (list as typeof ETH_SUBS | typeof RACE_SUBS).map(([v]) => v).filter((v) => x[`${p}s_${v}`] === true)]).filter(([, v]) => v!.length)),
    ...Object.fromEntries(WORDS.map(([name]) => [name, x[`${p}w_${name}`]]).filter(([, v]) => v)) };
};
/** The fair-treatment questions, also for the first co-applicant when the application has one. */
export const fairFields = (co: boolean): Field[] => [...answerFields("", ""), { name: "marital", label: "Marital status", kind: "choice", options: [["not-given", "Did not want to say"], ["married", "Married"], ["unmarried", "Not married"], ["separated", "Separated"]] }, ...(co ? answerFields("co_", "Co-applicant: ") : [])];
export const fairShape = (x: Record<string, unknown>, co: boolean): Record<string, unknown> => ({ ...Object.fromEntries(Object.entries(x).filter(([k]) => !/^(co_)?(taken|ethnicity|race|sex|r_|s_|w_|seen_)/.test(k))), ...answersOf(x, ""), ...(co ? { co: answersOf(x, "co_") } : {}) });
const YESNO = (name: string, label: string): Field => ({ name, label, kind: "check" });

/** Saying no needs the real reasons, because they go into the letter to the borrower. */
export const Decline = ({ loan }: { loan: string }): ReactNode => <Act type="loan.decide" title="Say no to this loan" button="Say no" fixed={{ loan, yes: false }} fields={[...reasonFields, { name: "why", label: "In your own words" }]} shape={reasonsOf} />;

export interface Thing { id: number; kind: string; what: string; owner_name: string; value: number; valued: string; valued_by: string; owed: number; ltv: string; limit: number; loans: string[]; insured_by: string | null; insured_until: string | null; insured: number | null; claim_no: string | null; claim_until: string | null; flood_zone: string | null; flood_told: string | null; forced: string | null; released: string | null }
const insurance = (t: Thing): string => (t.insured_until ? `${t.insured_by}, ${full(t.insured ?? 0)}, ends ${date(t.insured_until)}${t.forced ? " (we bought it)" : ""}` : "None");
export function Things({ rows }: { rows: Thing[] }): ReactNode {
  return <Table heads={["No.", "What", "Owner", ">Value", ">Owed", ">Loan to value", "Insurance", "Our claim", "Flood map (pretend)", "Loans"]} rows={rows.map((t) => [t.id, `${t.what}${t.released ? " (released)" : ""}`, t.owner_name, full(t.value), full(t.owed), t.ltv === null ? "" : `${t.ltv}% of at most ${t.limit}%`, insurance(t), t.claim_no ? `${t.claim_no}${t.claim_until ? `, ends ${date(t.claim_until)}` : ""}` : "None", t.flood_zone === "AE" ? "Flood zone" : t.flood_zone ? "Not a flood zone" : "No building", <>{t.loans.map((l) => <Link key={l} page={l.startsWith("R-") ? "lines" : "loans"} id={l}>{l}</Link>)}</>])} />;
}
const ThingActions = (): ReactNode => <>
  <Act type="col.insure" title="Write down new insurance" fields={[{ name: "collateral", label: "Number of the thing", kind: "number" }, { name: "by", label: "Insurer" }, { name: "until", label: "Ends on", kind: "date" }, { name: "amount", label: "Amount covered", kind: "money" }]} />
  <Act type="col.value" title="Write down a new value" fields={[{ name: "collateral", label: "Number of the thing", kind: "number" }, { name: "value", label: "Value", kind: "money" }, { name: "valuedBy", label: "Who valued it" }]} />
  <Act type="col.claim" title="File or continue our claim" fields={[{ name: "collateral", label: "Number of the thing", kind: "number" }, { name: "claimNo", label: "Filing number" }]} />
  <Act type="col.pledge" title="Use a thing for one more loan" fields={[{ name: "collateral", label: "Number of the thing", kind: "number" }, { name: "loan", label: "Loan number" }]} />
  <Act type="col.release" title="Release our claim after payoff" fields={[{ name: "collateral", label: "Number of the thing", kind: "number" }]} />
</>;

export interface Letter { id: number; kind: string; title: string; body: string; day: string; sent: string | null; way: string | null }
interface LoanFile {
  loan: string; status: string; kind: string; missing: string[]; reasons: string[]; clocks: { text: string; due: string | null }[]; parties: { customer: string; name: string; role: string; share: string; spouse: boolean; joint: boolean }[]; letters: Letter[]; things: Thing[];
  file: null | { use: string | null; score: number | null; dti: string | null; dscr: string | null; mapr: string | null; military: boolean; summary: string | null; exceptions: { what: string; why: string }[]; warnings: string[]; income: number | null; debts: number | null; signed: string | null };
}
export function Papers({ letters }: { letters: Letter[] }): ReactNode {
  return <>{letters.map((l) => <details key={l.id} className="act"><summary>{l.title}, {date(l.day)}{l.sent ? `, given ${date(l.sent)}` : ", not given yet"}</summary>
    <div style={{ whiteSpace: "pre-wrap" }}>{l.body}</div>
    <p className="yes"><button className="no" onClick={(e) => { const w = window.open("", "_blank"); if (!w) return; const pre = w.document.createElement("pre"); pre.style.whiteSpace = "pre-wrap"; pre.textContent = `${l.title}\n\n${(e.currentTarget.closest("details")?.querySelector("div")?.textContent) ?? ""}`; w.document.body.append(pre); w.print(); }}>Print</button></p>
    {!l.sent && <Act type="papers.give" title="Give it to the borrower" button="It was given" fixed={{ letter: l.id }} fields={[{ name: "way", label: "How", kind: "choice", options: [["window", "By hand"], ["online", "Online"], ["mail", "By mail"]] }]} />}
  </details>)}</>;
}
function Panel({ id }: { id: string }): ReactNode {
  const { data: d, error, ask } = useReasoned<LoanFile>(`loan-file/${id}`, id);
  if (!d) return error?.status === 403 && !error.message.startsWith("Staff account") ? null : ask;
  const f = d.file, asked = d.status === "asked", open = asked || d.status === "approved", person = d.kind === "person", L = { loan: id };
  return <>
    {(d.missing.length > 0 || d.clocks.length > 0) && <><h2>Still to do</h2><ul>{d.missing.map((m) => <li key={m}>{m}</li>)}{d.clocks.map((c) => <li key={c.text}>{c.text}{c.due ? `, by ${date(c.due)}` : ""}</li>)}</ul></>}
    {f?.warnings.map((w) => <p key={w} className="say wait">{w}</p>)}
    {d.reasons.length > 0 && <p>Reasons given: {d.reasons.join("; ")}.</p>}
    <h2>People on this loan</h2><Table heads={["Person", "Part they play", ">Share", "Note"]} rows={d.parties.map((p) => [<Link page="people" id={p.customer}>{p.name}</Link>, p.role === "co" ? "Borrows too" : "Promises to pay", `${Number(p.share)}%`, p.spouse ? (p.joint ? "Spouse, applied together" : "Spouse") : ""])} />
    {asked && <><Act type="app.party.add" title="Add a co-borrower or a guarantor" fixed={L} fields={[{ name: "customer", label: "Customer number" }, { name: "role", label: "As", kind: "choice", options: [["co", "Borrows too"], ["guarantor", "Promises to pay"]] }, { name: "share", label: "Their share, percent", kind: "number", value: "100" }, YESNO("benefit", "They get the money"), YESNO("common", "They pay from the same source of money"), YESNO("spouse", "Husband or wife of the borrower"), YESNO("joint", "They asked for the loan together")]} />
      {d.parties.length > 0 && <Act type="app.party.remove" title="Take a person off" fixed={L} fields={[{ name: "customer", label: "Customer number" }]} />}</>}
    <h2>The numbers behind the yes</h2>
    {f ? <dl className="facts"><div><dt>Credit score (pretend bureau)</dt><dd>{f.score ?? "none"}</dd></div><div><dt>Debts against income</dt><dd>{f.dti ? `${f.dti}%` : "not worked out"}</dd></div>{f.dscr && <div><dt>Cash flow against payments</dt><dd>{f.dscr} times</dd></div>}<div><dt>Total cost rate with all fees</dt><dd>{f.mapr ? `${Number(f.mapr).toFixed(2)}%` : "none"}</dd></div>{f.military && <div><dt>Military list (pretend)</dt><dd>On the list</dd></div>}<div><dt>Summary</dt><dd>{f.summary ?? "none yet"}</dd></div>{f.exceptions.map((e) => <div key={e.what}><dt>Exception</dt><dd>{e.why}</dd></div>)}</dl> : <p>Nothing yet.</p>}
    {asked && <Act type="app.numbers" title="Enter the numbers" fixed={L} fields={[{ name: "use", label: "What kind of loan", kind: "choice", options: [["personal", "Personal"], ["car", "Car, secured by the car"], ["buy-home", "Buy the home to live in"], ["refinance-home", "Refinance the home"], ["home-equity", "Borrow against the home"], ["business", "Business"]] }, { name: "income", label: "Income each month", kind: "money" }, { name: "debts", label: "Other debt payments each month", kind: "money" }, { name: "businessCash", label: "Business cash flow in a year", kind: "money", optional: true }, { name: "addOns", label: "Extra charges, such as credit insurance", kind: "money", optional: true }, { name: "summary", label: "Why this is a good or bad loan" },
      { name: "xs", label: "Exception: the score is below policy. Why it is fine", optional: true }, { name: "xd", label: "Exception: debts are high. Why it is fine", optional: true }, { name: "xc", label: "Exception: cash flow is thin. Why it is fine", optional: true }, { name: "xv", label: "Exception: the loan is large against the security. Why it is fine", optional: true }, ...checks(person ? ["id", "income", "debts", "appraisal", "title"] : ["id", "statements", "tax"], "p_")]}
      shape={(x) => ({ ...rest(rest(x, "p_"), "x"), papers: picked(x, "p_"), exceptions: ([["score", x["xs"]], ["debt", x["xd"]], ["cash", x["xc"]], ["value", x["xv"]]] as [string, unknown][]).filter(([, why]) => why).map(([what, why]) => ({ what, why })) })} />}
    <h2>What protects the loan</h2><Things rows={d.things} />
    {(open || d.status === "active") && <Act type="col.add" title="Add a house, car, machine, deposit or other thing" fixed={L} fields={[{ name: "kind", label: "Kind", kind: "choice", options: [["house", "House"], ["land", "Land"], ["car", "Car"], ["machine", "Machine"], ["stock", "Goods in stock"], ["deposit", "Money in an account here"]] }, { name: "what", label: "What it is, with the address for a building" }, { name: "value", label: "Value", kind: "money" }, { name: "valuedBy", label: "Who valued it" }, { name: "claimNo", label: "Filing number of our claim", optional: true }, { name: "building", label: "Value of the building on it (0 if none; you must answer for a house or land)", kind: "money", optional: true }, { name: "insuredBy", label: "Insurer", optional: true }, { name: "insuredUntil", label: "Insurance ends", kind: "date", optional: true }, { name: "insured", label: "Amount covered", kind: "money", optional: true }, { name: "deposit", label: "Account number, for a deposit", optional: true }, { name: "owner", label: "Owner, if not the borrower", optional: true }]} />}
    {d.things.length > 0 && <ThingActions />}
    <h2>Papers</h2>{d.letters.length ? <Papers letters={d.letters} /> : <p>No papers yet.</p>}
    {asked && <><Decline loan={id} />
      <Act type="app.counter" title="Offer other terms" fixed={L} fields={[{ name: "amount", label: "Amount we can lend", kind: "money" }, { name: "rate", label: "Rate, percent" }, { name: "count", label: "Number of monthly payments", kind: "number" }, ...reasonFields, { name: "why", label: "Other reason, in your own words", optional: true }]} shape={reasonsOf} />
      <Act type="app.incomplete" title="Ask for missing papers" fixed={L} fields={[{ name: "days", label: "Days to answer, 10 to 60", kind: "number", value: "30" }, ...checks(Object.keys(PAPERS), "n_")]} shape={(x) => ({ ...rest(x, "n_"), need: picked(x, "n_") })} /></>}
    {d.status === "approved" && !f?.signed && <Act type="papers.sign" title="The note is signed" fixed={L} fields={[]} button="Record the signing" />}
    {d.status === "approved" && <Act type="papers.again" title="Work out the cost papers again for the payout date" fixed={L} fields={[]} button="Work them out" />}
    {(f?.use === "buy-home" || f?.use === "refinance-home" || f?.use === "home-equity") && <Act type="fair.answers" title="Fair-treatment questions (the person who decides does not see the answers)" fixed={L} shape={(x) => fairShape(x, d.parties.some((p) => p.role === "co"))} fields={fairFields(d.parties.some((p) => p.role === "co"))} />}
    {d.status === "active" && person && <Act type="loan.service-rate" title="Lower the rate to 6 percent for military service" fixed={L} fields={[{ name: "from", label: "First day of service", kind: "date" }]} />}
  </>;
}

interface Desk { day: string; rows: { id: string; status: string; borrower: string; purpose: string; amount: number; asked: string; score: number | null; missing: string[]; outcome: string | null; clock: { text: string; due: string } | null }[] }
function Applications(): ReactNode {
  const { data: d, error } = useBank<Desk>("applications");
  if (!d) return <Load error={error} />;
  return <><Table heads={["Loan", "Borrower", "For", ">Amount", "State", "Missing", "Clock"]} rows={d.rows.map((r) => [<Link page="loans" id={r.id}>{r.id}</Link>, r.borrower, r.purpose, full(r.amount), r.status === "approved" ? "Approved, not paid out" : r.status === "declined" ? (r.outcome === "no" ? "Denied, letter to give" : "Withdrawn") : r.outcome === "counter" ? "We offered other terms" : r.outcome === "incomplete" ? "Waits for papers" : "Waits for an answer", r.missing.length ? r.missing.join("; ") : "Nothing", r.clock ? <span className={r.clock.due < d.day ? "tag watch" : undefined}>{r.clock.text}, by {date(r.clock.due)}</span> : ""])} />
    <p className="note">Open a loan to add people, numbers, protection and papers.</p></>;
}
function Protection(): ReactNode {
  const { data: d, error } = useBank<{ rows: Thing[] }>("collateral");
  return d ? <><Things rows={d.rows} /><ThingActions /></> : <Load error={error} />;
}
interface Fair { small: number; test: { must: boolean; lines: { text: string; ok: boolean }[] }; groups: { by: string; group: string; applications: number; yes: number; no: number; days: number | null; rate: number | null; lineRate: number | null; spread: number | null; costs: number | null; charges: number | null; small: boolean }[] }
function Fairness(): ReactNode {
  const { data: d, error } = useBank<Fair>("fair");
  if (!d) return <Load error={error} />;
  return <><h2>Home loan applications by group</h2><Table heads={["By", "Group", ">Applications", ">Yes", ">No", ">Days to answer", ">Average loan rate", ">Average line rate", ">Average rate spread", ">Average total loan costs", ">Average origination charges", "Warning"]} rows={d.groups.map((g) => [g.by, g.group, g.applications, g.yes, g.no, g.days ?? "", g.rate === null ? "" : `${g.rate}%`, g.lineRate === null ? "" : `${g.lineRate}%`, g.spread ?? "", g.costs === null ? "" : full(Math.round(g.costs)), g.charges === null ? "" : full(Math.round(g.charges)), g.small ? `Fewer than ${d.small}: a difference may be chance` : ""])} />
    <h2>Must this lender report home loan data?</h2><ul className="todo">{d.test.lines.map((l) => <li key={l.text}><b className={l.ok ? "pass" : "fail"}>{l.ok ? "✓" : "✕"}</b><div>{l.text}</div></li>)}</ul><p>{d.test.must ? "Yes, as far as our books show." : "No, or our books cannot show it yet."} The lines themselves are under Reports, “Home loan data (HMDA) lines”.</p></>;
}

interface HmdaData {
  day: string; year: number; from: string; to: string; heads: string[]; rows: (string | number | null)[][];
  checks: { id: string; name: string; pass: boolean | null; text: string }[]; counts: { lines: number; filed: number; missing: number };
  partial: { applies: boolean; closed: number[]; open: number[]; limitClosed: number; limitOpen: number; closedExempt: boolean; openExempt: boolean; cite: string; url: string; note: string };
  setup: { lei: string; contact: string; phone: string; email: string; street: string; city: string; state: string; zip: string; agency: string };
}
function Hmda(): ReactNode {
  const { me } = useApp(), [year, setYear] = useState(me.day.slice(0, 4)), { data: d, error } = useBank<HmdaData>(`hmda?year=${year}`);
  if (!d) return <Load error={error} />;
  const loanOpts: [string, string][] = d.rows.filter((r) => r[1] !== "open").map((r) => [String(r[0]), `${r[0]} (${r[1] === "1" ? "loan made" : `action ${r[1]}`})`]);
  const tri = (name: string, label: string): Field => ({ name, label, kind: "choice", options: [["", "No change"], ["yes", "Yes"], ["no", "No"]], optional: true });
  return <>
    <label className="find">Year<input type="number" value={year} onChange={(e) => setYear(e.target.value)} /></label>
    <p><SaveFile href={`/api/${me.bank.id}/hmda/file?year=${d.year}`} name={`hmda-lar-${d.year}-draft.txt`}>Save the home loan data file (pipe layout, draft)</SaveFile></p>
    <div className="tiles"><Tile label="Rows in the year" value={String(d.counts.lines)} /><Tile label="With a final action" value={String(d.counts.filed)} /><Tile label="Still missing a field" value={String(d.counts.missing)} /><Tile label="Small lender part-exemption" value={d.partial.applies ? "May apply" : "Does not apply"} note="12 CFR 1003.3(d)" /></div>
    <p>{d.partial.note} Closed-end home loans made in the two years before: {d.partial.closed.join(" and ")} (limit {d.partial.limitClosed}). Open-end lines: {d.partial.open.join(" and ")} (limit {d.partial.limitOpen}). <a href={d.partial.url} target="_blank" rel="noopener noreferrer">{d.partial.cite}</a></p>
    <h2>Checks</h2>
    <Table heads={["Check", "Result", "What it found"]} rows={d.checks.map((c) => [c.name, c.pass === true ? "OK" : c.pass === false ? "Not OK" : "Not checked", c.text])} />
    <h2>Rows for {d.year}</h2>
    <Table heads={d.heads.map((h) => (h.startsWith("$") ? `>${h.slice(1)}` : h))} rows={d.rows.map((r) => r.map((v) => (typeof v === "number" ? full(v) : String(v ?? ""))))} />
    <h2>The bank's details for the file</h2>
    <p className="note">LEI {d.setup.lei}. Contact {d.setup.contact}, {d.setup.phone}, {d.setup.email}. Office {d.setup.street}, {d.setup.city}, {d.setup.state} {d.setup.zip}. Federal agency code {d.setup.agency}. All made up except what staff typed.</p>
    <Act type="hmda.setup" title="Change the bank's details for the file" fields={[
      { name: "lei", label: "LEI, 20 letters and numbers (made up)", value: d.setup.lei }, { name: "contact", label: "Person to contact", value: d.setup.contact }, { name: "phone", label: "Telephone, like 303-555-0100", value: d.setup.phone }, { name: "email", label: "Email", value: d.setup.email },
      { name: "street", label: "Office street", value: d.setup.street }, { name: "city", label: "Office city", value: d.setup.city }, { name: "state", label: "Office state, two letters", value: d.setup.state }, { name: "zip", label: "Office ZIP code", value: d.setup.zip },
      { name: "agency", label: "Federal agency", kind: "choice", options: [["3", "FDIC"], ["5", "NCUA"], ["2", "Federal Reserve"], ["1", "OCC"], ["7", "HUD"], ["9", "CFPB"]], value: d.setup.agency },
    ]} />
    <h2>Write the home loan data of one loan or application</h2>
    {loanOpts.length ? <Act type="hmda.set" title="Write home loan data" fields={[
      { name: "loan", label: "Loan", kind: "choice", options: loanOpts },
      { name: "propertyStreet", label: "Property street address" }, { name: "propertyCity", label: "Property city" }, { name: "propertyState", label: "Property state, two letters", value: "CO" }, { name: "propertyZip", label: "Property ZIP code" },
      { name: "county", label: "County FIPS code, five digits" }, { name: "censusTract", label: "Census tract, 11 digits" }, { name: "occupancy", label: "Occupancy", kind: "choice", options: [["", "Choose"], ["1", "Principal residence"], ["2", "Second residence"], ["3", "Investment property"]], optional: true },
      { name: "rateSpread", label: "Rate spread, percent (for a loan made or approved)", optional: true },
      { name: "totalCosts", label: "Total loan costs", kind: "money", optional: true }, { name: "originationCharges", label: "Origination charges", kind: "money", optional: true }, { name: "discountPoints", label: "Discount points", kind: "money", optional: true }, { name: "lenderCredits", label: "Lender credits", kind: "money", optional: true }, { name: "propertyValue", label: "Property value", kind: "money", optional: true },
      { name: "loanType", label: "Loan type", kind: "choice", options: [["", "Conventional"], ["1", "Conventional"], ["2", "FHA"], ["3", "VA"], ["4", "USDA"]], optional: true },
      { name: "purpose", label: "Loan purpose", kind: "choice", options: [["", "From the application"], ["1", "Home purchase"], ["2", "Home improvement"], ["31", "Refinancing"], ["32", "Cash-out refinancing"], ["4", "Other purpose"], ["5", "Not applicable"]], optional: true },
      { name: "lien", label: "Lien", kind: "choice", options: [["", "First lien (or second for home equity)"], ["1", "First lien"], ["2", "Second lien"]], optional: true },
      { name: "construction", label: "Construction method", kind: "choice", options: [["", "Site-built"], ["1", "Site-built"], ["2", "Manufactured home"]], optional: true },
      { name: "preapproval", label: "Preapproval", kind: "choice", options: [["", "Not requested"], ["1", "Requested"], ["2", "Not requested"]], optional: true },
      { name: "nmlsr", label: "Originator NMLSR number, 4 to 12 digits", optional: true },
      { name: "creditModel", label: "Credit scoring model code", optional: true }, { name: "creditModelText", label: "Name of another scoring model, if code 8", optional: true },
      { name: "term", label: "Loan term, months", kind: "number", optional: true }, { name: "introMonths", label: "Months until the rate can change", kind: "number", optional: true }, { name: "units", label: "Total units", kind: "number", optional: true },
      { name: "aus", label: "Automated underwriting system", kind: "choice", options: [["", "Not applicable"], ["1", "Desktop Underwriter"], ["2", "Loan Prospector"], ["3", "TOTAL Scorecard"], ["4", "GUS"], ["5", "Other"], ["6", "Not applicable"], ["7", "Internal system"]], optional: true },
      { name: "ausResult", label: "Automated underwriting result code", optional: true },
      tri("balloon", "Balloon payment"), tri("interestOnly", "Interest-only payments"), tri("negativeAmort", "Negative amortization"), tri("otherNonAmort", "Other non-amortizing feature"),
      tri("reverse", "Reverse mortgage"), tri("openEnd", "Open-end line of credit"), tri("business", "Business or commercial purpose"),
    ]} shape={(x) => { const out: Record<string, unknown> = { ...x }; for (const k of ["balloon", "interestOnly", "negativeAmort", "otherNonAmort", "reverse", "openEnd", "business"]) { const v = x[k]; if (v === "yes") out[k] = true; else if (v === "no") out[k] = false; else delete out[k]; } return out; }} /> : <p>No home loan applications with a final action in {d.year}.</p>}
  </>;
}

export default webArea({
  id: "origination",
  loan: Panel,
  pages: [
    { id: "applications", group: "Lending", name: "Loan desk", asks: "Which applications wait, and for what?", view: Applications, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"],
      explain: () => ({ what: "Each application that is not paid out yet, with what is missing and the date by which we must act.", why: "The law gives a lender 30 days to answer. A home loan has more clocks. A missed one is a broken law.", go: "Open one. Enter the numbers, add what protects it, and say yes or no.", words: [["Application", "A request for a loan."], ["Clock", "The last day on which something must happen."]] }) },
    { id: "collateral", group: "Lending", name: "What protects our loans", asks: "If a borrower cannot pay, what can we take, and is it insured?", view: Protection, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"],
      explain: () => ({ what: "Houses, cars, machines and deposits that protect loans.", why: "An uninsured house that burns leaves the loan unprotected.", go: "Find one with insurance that ends soon and write down the new insurance.", words: [["Collateral", "A thing the lender may take if the loan is not paid."], ["Claim", "A public record that says we have a right to the thing."], ["Loan to value", "What is owed compared with what the thing is worth."]] }) },
    { id: "fair", group: "Safety and rules", name: "Fair treatment", asks: "Do we treat groups of people the same?", view: Fairness, who: ["compliance", "auditor"],
      explain: () => ({ what: "Yes, no, time and price for home loans, by group.", why: "A lender may not treat people worse because of who they are. The figures show where to look.", go: "Enter as compliance and compare the groups. Small groups have a warning.", words: [["HMDA", "A law that makes larger lenders report their home loans."]] }) },
    { id: "hmda", group: "Reports and board", name: "Home loan data (HMDA)", asks: "What home loan data must we send, is it complete, and where is the draft file?", view: Hmda, who: ["lender", "manager", "operations", "compliance", "auditor"],
      explain: () => ({ what: "Each home loan application and loan, the fields of the official HMDA loan/application register, the checks, the small lender part-exemption, and the draft pipe file.", why: "Regulation C (12 CFR 1003.4) asks for these facts about home loans. A lender that does not send right data can be fined.", go: "Write the missing fields for one loan, such as the property place, county, census tract and rate spread. Then run the checks and save the draft file.", words: [["HMDA", "The Home Mortgage Disclosure Act. It makes lenders report home loans."], ["ULI", "Universal Loan Identifier. The bank's LEI, the loan number and two check digits."], ["Census tract", "An area of about 4,000 people that the Census Bureau numbers."], ["Part-exemption", "A small lender need not collect some home loan data. It may still report all of it."]] }) },
  ],
  actions: { "app.require": "Turn the numbers rule on or off", "app.numbers": "Enter the numbers for a loan", "app.party.add": "Add a person to a loan", "app.party.remove": "Take a person off a loan", "app.incomplete": "Ask for missing papers", "app.counter": "Offer other terms", "papers.give": "Give a lending paper", "papers.sign": "Record a signed note", "papers.again": "Work out the cost papers again", "loan.service-rate": "Lower a rate for military service", "col.add": "Add what protects a loan", "col.pledge": "Use a thing for one more loan", "col.value": "Write a new value", "col.insure": "Write down insurance", "col.claim": "File a claim", "col.release": "Release a claim", "fair.answers": "Write fair-treatment answers", "line.numbers": "Write the numbers of a home equity line", "line.answers": "Write fair-treatment answers of a home equity line", "hmda.setup": "Set the bank's details for the home loan data file", "hmda.set": "Write home loan data for the official file" },
});
