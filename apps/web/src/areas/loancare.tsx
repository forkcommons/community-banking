// Screens for loan care: late loans, risk grades and reviews, property taken back, and the loan panel.
import type { ReactNode } from "react";
import { SaveFile, useReasoned } from "../pages.tsx";
import { date, full } from "../api.ts";
import { Act, Link, Load, Table, Tile, useApp, useBank } from "../parts.tsx";
import { webArea } from "../registry.ts";
import type { AreaPage } from "../registry.ts";

interface LetterLine { id: number; kind: string; title: string; body: string; day: string; sent: string | null }
const Letters = ({ letters }: { letters: LetterLine[] }): ReactNode => <div className="stack">{letters.map((l) => <details key={l.id} className="act"><summary>{l.title}{l.sent ? ` — sent ${date(l.sent)}` : " — waits to go out"}</summary><p className="note">Letter {l.id}, made {date(l.day)}, kind: {l.kind}.</p>{l.body.split("\n\n").map((p, i) => <p key={i} style={{ whiteSpace: "pre-wrap" }}>{p}</p>)}</details>)}{!letters.length && <p className="note">No letters yet.</p>}</div>;

interface CallRow { loan: string; customer: string; borrower: string; purpose: string; daysLate: number; pastDue: number; payoff: number; owner: string | null; lawyer: string | null; legalStage: string | null; repoStep: string | null; lastNote: { day: string; time: string | null; kind: string; note: string; warning: string | null } | null; promise: { id: number; due: string; amount: number } | null; home: boolean }
interface CollectData {
  day: string; rows: CallRow[];
  notes: { id: number; loan: string; borrower: string; day: string; time: string | null; kind: string; note: string; by: string; warning: string | null }[];
  promises: { id: number; loan: string; borrower: string; made: string; due: string; amount: number; status: string; note: string | null; checked: string | null }[];
  repos: { loan: string; borrower: string; day: string; step: string; earliest_sale: string | null; proceeds: number | null; note: string | null; by: string }[];
  legal: { loan: string; borrower: string; day: string; stage: string; note: string | null; by: string }[];
  cures: { loan: string; borrower: string; day: string; deadline: string; amount: number }[];
  cases: { loan: string; borrower: string; owner: string | null; lawyer: string | null; legal_stage: string | null; opened: string | null }[];
  letters: { id: number; about: string | null; borrower: string | null; kind: string; title: string; body: string; day: string; sent: string | null }[];
  staff: { id: string; name: string }[];
  rules: { cureDefault: number; cureDays: number; callFrom: number; callTo: number; callWeek: number; repoNotice: number; smallServicer: number; forecloseWait: number };
}
function Collect(): ReactNode {
  const { data: d, error } = useBank<CollectData>("loancare/collect");
  if (!d) return <Load error={error} />;
  const r = d.rules, openPromises = d.promises.filter((p) => p.status === "open");
  return <>
    <div className="tiles"><Tile label="Late loans today" value={String(d.rows.length)} /><Tile label="Past due" value={full(d.rows.reduce((t, x) => t + x.pastDue, 0))} /><Tile label="Open promises" value={String(openPromises.length)} /><Tile label="Call hours" value={`${r.callFrom}:00 to ${r.callTo}:00`} note={`${r.callWeek} calls in 7 days`} /></div>
    <p className="note">Calls before {r.callFrom}:00 or after {r.callTo}:00 get a warning (12 CFR 1006.6). More than {r.callWeek} calls in seven days gets a warning too (12 CFR 1006.14). These rules are written for debt collectors; here they warn the collector.</p>
    <p className="note">Home loans: a large servicer must try live contact by day 36 and send a written notice by day 45 (12 CFR 1024.39). A small servicer with {r.smallServicer.toLocaleString()} or fewer mortgage loans, all that it owns, is excused from 1024.39 (12 CFR 1024.30(b)(1)). It is not excused from the {r.forecloseWait}-day wait before foreclosure in 12 CFR 1024.41(f) and (j). This prototype is a small servicer.</p>
    <h2>Today&apos;s calls</h2>
    <Table heads={["Loan or line", "Borrower", "Days late", ">Past due", ">Payoff", "Owner", "Last contact", "Promise", "Steps"]} rows={d.rows.map((x) => [
      <Num id={x.loan} />, x.borrower + (x.home ? ", home" : ""), x.daysLate, full(x.pastDue), full(x.payoff), x.owner ?? "no owner yet",
      x.lastNote ? <>{date(x.lastNote.day)} {x.lastNote.time} {x.lastNote.note}{x.lastNote.warning && <><br /><span className="tag watch">Warning: {x.lastNote.warning}</span></>}</> : "no contact yet",
      x.promise ? `${date(x.promise.due)}: ${full(x.promise.amount)}` : "none",
      [x.repoStep && `repo: ${x.repoStep}`, x.legalStage && `legal: ${x.legalStage}`, x.lawyer && `lawyer: ${x.lawyer}`].filter(Boolean).join(", ") || "none",
    ])} />
    <div className="cols"><section>
      <Act type="collect.owner" title="Give a late loan to a collector" fields={[{ name: "loan", label: "Loan or line number" }, { name: "owner", label: "Collector", kind: "choice", options: d.staff.map((s) => [s.id, s.name]) }]} />
      <Act type="collect.note" title="Write a note about a contact" fields={[{ name: "loan", label: "Loan or line number" }, { name: "kind", label: "Kind", kind: "choice", options: [["call", "Call"], ["visit", "Visit"], ["letter", "Letter"], ["email", "Email"], ["other", "Other"]] }, { name: "time", label: "Time, like 09:30", value: "10:00" }, { name: "note", label: "What happened" }]} />
      <Act type="promise.add" title="Record a promise to pay" fields={[{ name: "loan", label: "Loan or line number" }, { name: "due", label: "Day promised", kind: "date" }, { name: "amount", label: "Amount", kind: "money" }, { name: "note", label: "Note", optional: true }]} />
      <Act type="collect.cure" title="Send a notice of right to cure" fields={[{ name: "loan", label: "Loan or line number" }]} />
      <p className="note">Colorado C.R.S. 5-5-110: after {r.cureDefault} days late, a consumer loan may get a notice of right to cure. C.R.S. 5-5-111: wait {r.cureDays} days after the notice before taking collateral or filing a lawsuit. A home loan must be more than {r.forecloseWait} days late before a foreclosure filing (12 CFR 1024.41(f), (j); small servicers are not excused from this wait).</p>
    </section><section>
      <Act type="repo.step" title="Record a repossession step" fields={[{ name: "loan", label: "Loan or line number" }, { name: "step", label: "Step", kind: "choice", options: [["order", "Order to repossess"], ["taken", "We took the collateral"], ["notice", "Send notice of sale"], ["sale", "Sale done"]] }, { name: "thing", label: "Thing number, if more than one protects it", kind: "number", optional: true }, { name: "payee", label: "Buyer who paid the sale money (sale only)", optional: true }, { name: "note", label: "What it is or note", optional: true }, { name: "proceeds", label: "Sale money (sale only)", kind: "money", optional: true }]} />
      <Act type="repo.surplus" title="Pay the borrower extra money from a collateral sale" fields={[{ name: "loan", label: "Loan or line number" }]} />
      <p className="note">A home loan must be more than {r.forecloseWait} days late before a foreclosure filing or taking real estate (12 CFR 1024.41(f), (j)).</p>
      <p className="note">UCC 4-9-610: sell in a commercially reasonable way. UCC 4-9-611: send written notice of the sale. Colorado UCC 4-9-612(b): {r.repoNotice} days is timely for a business loan; consumer goods need a reasonable time.</p>
      <Act type="collect.legal" title="Record a legal step" fields={[{ name: "loan", label: "Loan or line number" }, { name: "stage", label: "Stage", kind: "choice", options: [["demand", "Demand letter"], ["lawsuit", "Lawsuit"], ["judgment", "Judgment"], ["garnishment", "Garnishment"], ["closed", "Closed"]] }, { name: "note", label: "Note", optional: true }]} />
      <Act type="collect.lawyer" title="Name the lawyer" fields={[{ name: "loan", label: "Loan or line number" }, { name: "lawyer", label: "Lawyer or firm" }]} />
    </section></div>
    <h2>Promises to pay</h2>
    <Table heads={["Loan or line", "Borrower", "Made", "Due", ">Amount", "State", "Checked", "Note"]} rows={d.promises.map((p) => [<Num id={p.loan} />, p.borrower, date(p.made), date(p.due), full(p.amount), p.status, p.checked ? date(p.checked) : "", p.note ?? ""])} />
    <h2>Contact notes</h2>
    <Table heads={["Day", "Time", "Loan or line", "Borrower", "Kind", "Note", "By", "Warning"]} rows={d.notes.map((n) => [date(n.day), n.time ?? "", <Num id={n.loan} />, n.borrower, n.kind, n.note, n.by, n.warning ?? ""])} />
    <h2>Right-to-cure notices</h2>
    <Table heads={["Loan or line", "Borrower", "Sent", "Pay by", ">Amount to cure"]} rows={d.cures.map((c) => [<Num id={c.loan} />, c.borrower, date(c.day), date(c.deadline), full(c.amount)])} />
    <h2>Repossession steps</h2>
    <Table heads={["Loan", "Borrower", "Day", "Step", "Sale on or after", ">Sale money", "Note", "By"]} rows={d.repos.map((x) => [<Num id={x.loan} />, x.borrower, date(x.day), x.step, x.earliest_sale ? date(x.earliest_sale) : "", x.proceeds !== null ? full(x.proceeds) : "", x.note ?? "", x.by])} />
    <h2>Legal steps</h2>
    <Table heads={["Loan or line", "Borrower", "Day", "Stage", "Note", "By"]} rows={d.legal.map((x) => [<Num id={x.loan} />, x.borrower, date(x.day), x.stage, x.note ?? "", x.by])} />
    <h2>Letters</h2>
    <Letters letters={d.letters} />
  </>;
}

interface GradeRow { loan: string; customer: string; borrower: string; purpose: string; principal: number; status: string; daysLate: number; grade: number | null; gradeDay: string | null; reason: string | null; by: string | null; missing: number; oldFinancial: string | null }
interface GradesData {
  day: string; rows: GradeRow[]; watch: GradeRow[]; limit: number; names: Record<string, string>; plain: Record<string, string>;
  papers: { id: number; loan: string; borrower: string; name: string; kind: string; as_of: string | null; missing: boolean; got: string | null }[];
  help: { id: number; old_loan: string; new_loan: string; borrower: string; day: string; rate_before: string; rate_after: string; extend_months: number; skip_payments: number; forgiven: number }[];
  bureau: {
    files: { id: number; day: string; month: string; items: number; status: string; ack: string | null; sent: string | null }[];
    fixes: { id: number; loan: string; day: string; field: string; new_value: string; why: string; file: number | null }[];
    disputes: { id: number; loan: string; borrower: string; day: string; what: string; due: string; status: string; result: string | null; closed: string | null }[];
  };
  small: number; delinquent: number;
}
/** A line number opens the line page, a loan number the loan page. */
const Num = ({ id }: { id: string }): ReactNode => <Link page={id.startsWith("R-") ? "lines" : "loans"} id={id}>{id}</Link>;
const gradeShow = (g: number | null, plain: Record<string, string>, names: Record<string, string>): string => (g === null ? "Not graded" : `${g}: ${plain[String(g)] ?? ""} (${names[String(g)] ?? ""})`);
const BUREAU_FIELDS = ["Account Status", "Payment Rating", "Current Balance", "Amount Past Due", "High Credit", "Scheduled Monthly Payment Amount", "Date Opened", "Date of First Delinquency", "Terms Duration"];
function Grades(): ReactNode {
  const app = useApp(), { data: d, error } = useBank<GradesData>("loancare/grades");
  if (!d) return <Load error={error} />;
  const gradeChoices: [string, string][] = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => [String(n), `${n} — ${d.plain[String(n)]} (${d.names[String(n)]})`]);
  const missing = d.papers.filter((p) => p.missing), old = d.rows.filter((r) => r.oldFinancial);
  return <>
    <div className="tiles"><Tile label="Loans with a grade" value={String(d.rows.filter((r) => r.grade !== null).length)} note={`${d.rows.length} loans open or written off`} /><Tile label="Watch list" value={String(d.watch.length)} note="Grade 4 or worse" /><Tile label="Missing papers" value={String(missing.length)} /><Tile label="Yearly review above" value={full(d.limit)} note="Original loan amount" /></div>
    <p className="note">Grades run from 1 (strongest) to 8 (loss). The usual bank names are in “Words on this page”. A grade that gets better needs a second person. At 90 days late the loan drops to grade 6 (substandard) by itself. An original loan above {full(d.limit)} gets a yearly review task.</p>
    <h2>Watch list</h2>
    <Table heads={["Loan or line", "Borrower", "Grade", "Days late", "Reason", "Reviewed", ">Still owed"]} rows={d.watch.map((x) => [<Num id={x.loan} />, x.borrower, gradeShow(x.grade, d.plain, d.names), x.daysLate, x.reason ?? "", x.gradeDay ? date(x.gradeDay) : "", full(x.principal)])} />
    <h2>All loans</h2>
    <Table heads={["Loan or line", "Borrower", "For", "Grade", "Days late", "Last review", "Missing papers", "Old financial statement"]} rows={d.rows.slice(0, 150).map((x) => [<Num id={x.loan} />, x.borrower, x.purpose, gradeShow(x.grade, d.plain, d.names), x.daysLate, x.gradeDay ? date(x.gradeDay) : "", x.missing || "", x.oldFinancial ? `Dated ${date(x.oldFinancial)}` : ""])} />
    {d.rows.length > 150 && <p className="note">These are the first 150 of {d.rows.length}. Open a loan to see its grade.</p>}
    <div className="cols"><section>
      <Act type="grade.set" title="Give a loan a risk grade" fields={[{ name: "loan", label: "Loan or line number" }, { name: "grade", label: "Grade", kind: "choice", options: gradeChoices }, { name: "reason", label: "Why" }]} />
      <Act type="grade.limit" title="Set the loan size that needs a yearly review" fields={[{ name: "amount", label: "Amount", kind: "money", value: (d.limit / 100).toFixed(2) }]} />
      <Act type="paper.need" title="List a missing paper" fields={[{ name: "loan", label: "Loan or line number" }, { name: "name", label: "Paper" }, { name: "kind", label: "Kind", kind: "choice", options: [["financial", "Financial statement"], ["tax", "Tax return"], ["insurance", "Insurance"], ["appraisal", "Appraisal"], ["other", "Other"]] }]} />
      <Act type="paper.get" title="Record a paper we received" fields={[{ name: "paper", label: "Paper number", kind: "number" }, { name: "asOf", label: "Date on the paper", kind: "date", optional: true }]} />
    </section><section>
      <h2>Missing papers and old financial statements</h2>
      <Table heads={["Loan or line", "Borrower", "Paper", "Kind", "Missing", "Date on paper", "Got"]} rows={d.papers.slice(0, 80).map((p) => [<Num id={p.loan} />, p.borrower, `${p.name} (#${p.id})`, p.kind, p.missing ? "yes" : "", p.as_of ? date(p.as_of) : "", p.got ? date(p.got) : ""])} />
      <p className="note">Financial statements older than one year are listed as old. Missing papers and old statements make tasks for the lender.</p>
      {old.length > 0 && <p className="note">Old financial statements: {old.map((x) => `${x.loan} (${date(x.oldFinancial)})`).join(", ")}.</p>}
    </section></div>
    <h2>Modifications to borrowers in financial trouble</h2>
    <p className="note">Since 2023 (ASU 2022-02), a loan changed for a borrower in financial trouble keeps this mark. The report “Modifications to borrowers in financial trouble” shows how each loan pays for 12 months.</p>
    <Table heads={["Old loan", "New loan", "Borrower", "Day", "Rate before", "Rate after", "Months added", "Skipped", ">Forgiven"]} rows={d.help.map((h) => [<Link page="loans" id={h.old_loan}>{h.old_loan}</Link>, <Link page="loans" id={h.new_loan}>{h.new_loan}</Link>, h.borrower, date(h.day), h.rate_before === null ? "" : `${h.rate_before}%`, h.rate_after === null ? "" : `${h.rate_after}%`, h.extend_months, h.skip_payments, full(h.forgiven)])} />
    <h2>Credit bureau files</h2>
    <p className="say wait">Pretend form: this is not the Metro 2 format. Metro 2 is a paid standard. The field names come from public CFPB and CDIA descriptions. No real credit bureau is connected.</p>
    <p className="note">A file is made at each month end from our own loan records. Corrections change the next file. A dispute must be answered within 30 days (15 USC 1681s-2). A written notice goes to the customer within 30 days after we report negative information (15 USC 1681s-2(a)(7)).</p>
    <Table heads={["File", "Month", "Day", ">Accounts", "State", "Ack", "Download"]} rows={d.bureau.files.map((f) => [f.id, f.month, date(f.day), f.items, f.status, f.ack ?? "", ["manager", "operations", "auditor", "lender", "compliance"].includes(app.me.role) ? <SaveFile href={`/api/${app.me.bank.id}/loancare/bureau-files/${f.id}`} name={`credit-report-${f.month}.txt`}>Save the file</SaveFile> : ""])} />
    <div className="cols"><section>
      <Act type="bureau.make" title="Make this month's credit report file" fields={[]} />
      <Act type="bureau.send" title="Send a file to the pretend bureau" fields={[{ name: "file", label: "File number", kind: "number" }]} />
      <Act type="bureau.correct" title="Correct a field in the next file" fields={[{ name: "loan", label: "Loan or line number" }, { name: "field", label: "Field", kind: "choice", options: BUREAU_FIELDS.map((f) => [f, f]) }, { name: "value", label: "Right value" }, { name: "why", label: "Why" }]} />
      <Act type="bureau.dispute" title="Record a credit report dispute" fields={[{ name: "loan", label: "Loan or line number" }, { name: "what", label: "What the customer says is wrong" }]} />
      <Act type="bureau.resolve" title="Finish a credit report dispute" fields={[{ name: "dispute", label: "Dispute number", kind: "number" }, { name: "result", label: "What we found" }]} />
    </section><section>
      <h2>Corrections</h2>
      <Table heads={["Loan or line", "Day", "Field", "New value", "Why", "File"]} rows={d.bureau.fixes.map((f) => [<Num id={f.loan} />, date(f.day), f.field, f.new_value, f.why, f.file ?? "next file"])} />
      <h2>Disputes</h2>
      <Table heads={["#", "Loan or line", "Borrower", "Opened", "Answer by", "State", "What is wrong", "Result"]} rows={d.bureau.disputes.map((x) => [x.id, <Num id={x.loan} />, x.borrower, date(x.day), date(x.due), x.status, x.what, x.result ?? ""])} />
    </section></div>
  </>;
}

interface TakenData {
  day: string;
  rows: { id: string; loan: string; customer: string; borrower: string; kind: string; what: string; taken: string; value_start: number; book: number; surplus: number; surplus_paid: number; balance: number; status: string; sold: string | null; sold_price: number | null; gain: number | null; limit_date: string; by: string }[];
  moves: { id: number; property: string; day: string; kind: string; acct: number; amount: number; entry: number; memo: string }[];
  rules: { realYears: number; otherYears: number };
}
function Taken(): ReactNode {
  const { data: d, error } = useBank<TakenData>("loancare/taken");
  if (!d) return <Load error={error} />;
  const held = d.rows.filter((r) => r.status === "held"), sold = d.rows.filter((r) => r.status === "sold");
  return <>
    <div className="tiles"><Tile label="Property held" value={String(held.length)} note={full(held.reduce((t, x) => t + x.book, 0))} /><Tile label="Sold" value={String(sold.length)} /><Tile label="Real estate limit" value={`${d.rules.realYears} years`} /><Tile label="Other property limit" value={`${d.rules.otherYears} years`} /></div>
    <p className="note">Each property has its own account in the books (P-00001) on the taken-back line. It starts at fair value less cost to sell; the difference goes to the reserve for bad loans. A later lower value goes to losses. Costs add to the book, rent is income, and a sale posts a gain or a loss.</p>
    <p className="note">Real estate: 12 USC 29 lets a national bank hold real estate 5 years, plus up to 5 more with approval; Colorado lets state banks hold it 15 years (C.R.S. 11-105-401(1)(b)). We warn at {d.rules.realYears} years. Other property must be sold within {d.rules.otherYears} years (C.R.S. 11-105-401(1)(c)).</p>
    <Table heads={["Property", "Loan", "Borrower", "What", "Kind", "Taken", "Sell by", ">Value at start", ">Book now", ">Owed to borrower", ">Surplus paid", ">Ledger balance", "State", "Sold", ">Price", ">Gain or loss"]} rows={d.rows.map((t) => [t.id, <Num id={t.loan} />, t.borrower, t.what, t.kind === "real_estate" ? "real estate" : "other", date(t.taken), date(t.limit_date), full(t.value_start), full(t.book), full(t.surplus), full(t.surplus_paid), full(t.balance), t.status, t.sold ? date(t.sold) : "", t.sold_price !== null ? full(t.sold_price) : "", t.gain !== null ? full(t.gain) : ""])} />
    <div className="cols"><section>
      <Act type="taken.take" title="Take back property for a lost or late loan" fields={[{ name: "loan", label: "Loan or line number" }, { name: "collateral", label: "Thing number, if more than one protects it", kind: "number", optional: true }, { name: "kind", label: "Kind", kind: "choice", options: [["real_estate", "Real estate"], ["other", "Other property"]] }, { name: "what", label: "What it is" }, { name: "value", label: "Fair value", kind: "money" }, { name: "costToSell", label: "Cost to sell", kind: "money", value: "0.00" }, { name: "why", label: "Why", optional: true }]} />
      <Act type="taken.cost" title="Pay a cost on the property" fields={[{ name: "property", label: "Property, like P-00001" }, { name: "payee", label: "Who is paid" }, { name: "amount", label: "Amount", kind: "money" }, { name: "what", label: "What it was for" }]} />
      <Act type="taken.value" title="Write down the property to a lower value" fields={[{ name: "property", label: "Property, like P-00001" }, { name: "value", label: "New value", kind: "money" }, { name: "why", label: "Why" }]} />
    </section><section>
      <Act type="taken.rent" title="Record rent from the property" fields={[{ name: "property", label: "Property, like P-00001" }, { name: "payee", label: "Who paid the rent" }, { name: "amount", label: "Rent", kind: "money" }]} />
      <Act type="taken.sell" title="Sell the property" fields={[{ name: "property", label: "Property, like P-00001" }, { name: "payee", label: "Buyer" }, { name: "price", label: "Sale price", kind: "money" }, { name: "note", label: "Note", optional: true }]} />
      <Act type="taken.surplus" title="Pay the borrower the extra value" fields={[{ name: "property", label: "Property, like P-00001" }]} />
    </section></div>
    <h2>What happened to the property</h2>
    <Table heads={["Day", "Property", "Kind", ">Change to account", ">Money", "Entry", "Note"]} rows={d.moves.map((m) => [date(m.day), m.property, m.kind, full(m.acct), full(m.amount), m.entry ? <Link page="books" id={`entry-${m.entry}`}>Entry {m.entry}</Link> : "", m.memo])} />
  </>;
}

interface PanelData {
  day: string;
  loan: { id: string; customer: string; borrower: string; purpose: string; status: string; principal: number; rate: string; daysLate: number; payoff: number };
  bills: { due: string; day: string; amount: number; letter: number }[];
  billDays: number;
  letters: LetterLine[];
  contacts: {
    kase: { owner: string | null; lawyer: string | null; legal_stage: string | null; opened: string | null } | null;
    notes: { id: number; day: string; time: string | null; kind: string; note: string; by: string; warning: string | null }[];
    promises: { id: number; made: string; due: string; amount: number; status: string; note: string | null; checked: string | null }[];
    cures: { day: string; deadline: string; amount: number }[];
    repos: { day: string; step: string; earliest_sale: string | null; proceeds: number | null; note: string | null }[];
    legal: { day: string; stage: string; note: string | null }[];
  };
  grade: { current: { grade: number; day: string; reason: string; by: string } | null; history: { id: number; day: string; grade: number; reason: string; by: string }[]; papers: { id: number; name: string; kind: string; as_of: string | null; got: string | null; missing: boolean }[] };
  help: { rows: { id: number; old_loan: string; new_loan: string; day: string; rate_before: string; rate_after: string; extend_months: number; skip_payments: number; forgiven: number; note: string | null }[] };
  escrow: { row: { id: string; loan: string; customer: string; monthly: number; repay: number; cushion_months: number; opened: string; closed: string | null; status: string } | null; balance: number; items: { id: number; what: string; payee: string; amount: number; due: string; active: boolean }[]; paid: { what: string; due: string; paid: string; amount: number }[]; months: { month: string; day: string; amount: number; deposit: string; entry: number }[]; checks: { day: string; year: number; start_balance: number; target: number; surplus: number; shortage: number; refund: number; new_monthly: number; deficiency: number; refund_pending: number }[]; misses: { month: string; first_day: string; last_try: string; tries: number }[] };
  setoffs: { day: string; deposit: string; amount: number; protected_amount: number; letter: number }[];
  rules: { cureDefault: number; cureDays: number; repoNotice: number; forecloseWait: number };
}
const GRADE_PLAIN_WEB: Record<number, string> = { 1: "Strongest", 2: "Strong", 3: "Good", 4: "Watch", 5: "Watch closely", 6: "Poor", 7: "Very poor", 8: "Lost" };
const GRADE_NAME_WEB: Record<number, string> = { 1: "Strong", 2: "Good", 3: "Satisfactory", 4: "Watch", 5: "Special mention", 6: "Substandard", 7: "Doubtful", 8: "Loss" };
function Contacts({ id, what, active, contacts }: { id: string; what: string; active: boolean; contacts: PanelData["contacts"] }): ReactNode {
  const d = { contacts };
  return <>
    <h2>Collections and contacts</h2>
    <p className="note">{d.contacts.kase?.owner ? `Collector: ${d.contacts.kase.owner}. ` : "No collector yet. "}{d.contacts.kase?.lawyer ? `Lawyer: ${d.contacts.kase.lawyer}. ` : ""}{d.contacts.kase?.legal_stage ? `Legal stage: ${d.contacts.kase.legal_stage}.` : ""}</p>
    <Table heads={["Day", "Time", "Kind", "Note", "By", "Warning"]} rows={d.contacts.notes.map((n) => [date(n.day), n.time ?? "", n.kind, n.note, n.by, n.warning ?? ""])} />
    <Table heads={["Promised", "Due", ">Amount", "State", "Note"]} rows={d.contacts.promises.map((p) => [date(p.made), date(p.due), full(p.amount), p.status, p.note ?? ""])} />
    {d.contacts.cures.length > 0 && <Table heads={["Notice sent", "Pay by", ">Amount to cure"]} rows={d.contacts.cures.map((c) => [date(c.day), date(c.deadline), full(c.amount)])} />}
    {d.contacts.repos.length > 0 && <Table heads={["Day", "Step", "Sale on or after", ">Sale money", "Note"]} rows={d.contacts.repos.map((x) => [date(x.day), x.step, x.earliest_sale ? date(x.earliest_sale) : "", x.proceeds !== null ? full(x.proceeds) : "", x.note ?? ""])} />}
    {d.contacts.legal.length > 0 && <Table heads={["Day", "Legal stage", "Note"]} rows={d.contacts.legal.map((x) => [date(x.day), x.stage, x.note ?? ""])} />}
    {active && <div className="cols"><section>
      <Act type="collect.owner" title={`Give this ${what} to a collector`} fixed={{ loan: id }} fields={[{ name: "owner", label: "Collector sign-in name, like demo-lender" }]} />
      <Act type="collect.note" title="Write a note about a contact" fixed={{ loan: id }} fields={[{ name: "kind", label: "Kind", kind: "choice", options: [["call", "Call"], ["visit", "Visit"], ["letter", "Letter"], ["email", "Email"], ["other", "Other"]] }, { name: "time", label: "Time, like 09:30", value: "10:00" }, { name: "note", label: "What happened" }]} />
      <Act type="promise.add" title="Record a promise to pay" fixed={{ loan: id }} fields={[{ name: "due", label: "Day promised", kind: "date" }, { name: "amount", label: "Amount", kind: "money" }, { name: "note", label: "Note", optional: true }]} />
      <Act type="collect.cure" title="Send a notice of right to cure (Colorado)" fixed={{ loan: id }} fields={[]} />
    </section><section>
      <Act type="repo.step" title="Record a repossession step" fixed={{ loan: id }} fields={[{ name: "step", label: "Step", kind: "choice", options: [["order", "Order to repossess"], ["taken", "We took the collateral"], ["notice", "Send notice of sale"], ["sale", "Sale done"]] }, { name: "thing", label: "Thing number, if more than one protects it", kind: "number", optional: true }, { name: "payee", label: "Buyer who paid the sale money (sale only)", optional: true }, { name: "note", label: "What it is or note", optional: true }, { name: "proceeds", label: "Sale money (sale only)", kind: "money", optional: true }]} /><Act type="repo.surplus" title="Pay the borrower extra money from a collateral sale" fixed={{ loan: id }} fields={[]} />
      <Act type="collect.legal" title="Record a legal step" fixed={{ loan: id }} fields={[{ name: "stage", label: "Stage", kind: "choice", options: [["demand", "Demand letter"], ["lawsuit", "Lawsuit"], ["judgment", "Judgment"], ["garnishment", "Garnishment"], ["closed", "Closed"]] }, { name: "note", label: "Note", optional: true }]} />
      <Act type="collect.lawyer" title="Name the lawyer" fixed={{ loan: id }} fields={[{ name: "lawyer", label: "Lawyer or firm" }]} />
    </section></div>}
  </>;
}
function Grade({ id, what, grade }: { id: string; what: string; grade: Pick<PanelData["grade"], "current" | "history"> }): ReactNode {
  const d = { grade }, gradeChoices: [string, string][] = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => [String(n), `${n} — ${GRADE_PLAIN_WEB[n]} (${GRADE_NAME_WEB[n]})`]);
  return <>
    <h2>Risk grade</h2>
    <p>{d.grade.current ? `${d.grade.current.grade}: ${GRADE_PLAIN_WEB[d.grade.current.grade]} (${GRADE_NAME_WEB[d.grade.current.grade]}). ${d.grade.current.reason}. Given ${date(d.grade.current.day)} by ${d.grade.current.by}.` : `This ${what} has no grade yet.`}</p>
    <Table heads={["Day", "Grade", "Reason", "By"]} rows={d.grade.history.map((g) => [date(g.day), `${g.grade}: ${GRADE_PLAIN_WEB[g.grade]}`, g.reason, g.by])} />
    <Act type="grade.set" title={`Give this ${what} a risk grade`} fixed={{ loan: id }} fields={[{ name: "grade", label: "Grade", kind: "choice", options: gradeChoices }, { name: "reason", label: "Why" }]} />
  </>;
}
/** The same contacts, steps and grade on the screen of a credit line. */
export function LineCare({ id, open }: { id: string; open: boolean }): ReactNode {
  const { data: d, ask } = useReasoned<Pick<PanelData, "contacts" | "grade">>(`loancare/line/${id}`, id);
  if (!d) return ask;
  return <><Contacts id={id} what="line" active={open} contacts={d.contacts} /><Grade id={id} what="line" grade={d.grade} /></>;
}
function LoanCare({ id }: { id: string }): ReactNode {
  const { data: d, ask } = useReasoned<PanelData>(`loancare/loan/${id}`, id);
  if (!d) return ask;
  const e = d.escrow, active = d.loan.status === "active";
  return <>
    <h2>Bills and statements</h2>
    <p className="note">This loan makes a bill {d.billDays} days before each payment is due. Home loans get the parts of a 12 CFR 1026.41 periodic statement; a small servicer is excused and the letter says so. At the end of the year a statement shows the interest paid. A payoff letter adds the interest for each day to a later date.</p>
    <Table heads={["Due", "Bill made", ">Amount", "Letter"]} rows={d.bills.map((b) => [date(b.due), date(b.day), full(b.amount), `#${b.letter}`])} />
    {active && <><Act type="bill.set" title="Set when this loan's bill is made" fixed={{ loan: id }} fields={[{ name: "days", label: "Days before the due day", kind: "number", value: String(d.billDays) }]} /><Act type="loan.payoffLetter" title="Write a payoff letter for a later day" fixed={{ loan: id }} fields={[{ name: "on", label: "Payoff day", kind: "date" }]} /></>}
    <details><summary>Letters for this loan ({d.letters.length})</summary><Letters letters={d.letters} /></details>
    <Contacts id={id} what="loan" active={active} contacts={d.contacts} />
    <Grade id={id} what="loan" grade={d.grade} />
    <h3>Papers</h3>
    <Table heads={["#", "Paper", "Kind", "Date on paper", "Missing", "Got"]} rows={d.grade.papers.map((p) => [p.id, p.name, p.kind, p.as_of ? date(p.as_of) : "", p.missing ? "yes" : "", p.got ? date(p.got) : ""])} />
    <div className="cols"><section><Act type="paper.need" title="List a missing paper" fixed={{ loan: id }} fields={[{ name: "name", label: "Paper" }, { name: "kind", label: "Kind", kind: "choice", options: [["financial", "Financial statement"], ["tax", "Tax return"], ["insurance", "Insurance"], ["appraisal", "Appraisal"], ["other", "Other"]] }]} /></section>
      <section><Act type="paper.get" title="Record a paper we received" fields={[{ name: "paper", label: "Paper number", kind: "number" }, { name: "asOf", label: "Date on the paper", kind: "date", optional: true }]} /></section></div>
    <h3>Help for a borrower in trouble</h3>
    {d.help.rows.length > 0 && <><p className="say wait">Marked as a modification to a borrower in financial trouble (ASU 2022-02, since 2023).</p><Table heads={["Old loan", "New loan", "Day", "Rate", "Months added", "Skipped", ">Forgiven", "Note"]} rows={d.help.rows.map((h) => [<Link page="loans" id={h.old_loan}>{h.old_loan}</Link>, <Link page="loans" id={h.new_loan}>{h.new_loan}</Link>, date(h.day), `${h.rate_before}% to ${h.rate_after}%`, h.extend_months, h.skip_payments, full(h.forgiven), h.note ?? ""])} /></>}
    {active && <Act type="help.terms" title="Give new terms (a new loan pays off this one)" fixed={{ loan: id }} fields={[{ name: "rate", label: "Lower rate, percent", optional: true }, { name: "extendMonths", label: "More monthly payments", kind: "number", optional: true }, { name: "skipPayments", label: "Payments skipped and added at the end", kind: "number", optional: true }, { name: "forgive", label: "Part forgiven", kind: "money", optional: true }, { name: "note", label: "Note", optional: true }]} />}
    <h2>Escrow for taxes and insurance</h2>
    {!e.row ? (active && <><p className="note">No escrow account on this loan. An escrow account collects the tax and insurance money each month with the loan payment (12 CFR 1024.17).</p><Act type="escrow.open" title="Open an escrow account (home loans)" fixed={{ loan: id }} fields={[{ name: "cushionMonths", label: "Cushion months, 0 to 2", kind: "number", value: "2" }]} /></>)
      : <><div className="tiles"><Tile label="Escrow account" value={e.row.id} note={e.row.status} /><Tile label="Monthly escrow part" value={full(e.row.monthly)} note="Taken with the loan payment from the same account" /><Tile label="Money held" value={full(-e.balance)} note={`Cushion ${e.row.cushion_months} month(s)`} /></div>
        <Table heads={["Bill #", "Bill", "Payee", ">Yearly amount", "Next due", "Active"]} rows={e.items.map((i) => [i.id, i.what, i.payee, full(i.amount), date(i.due), i.active ? "yes" : "no"])} />
        {e.misses.length > 0 && <Table heads={["Missed month", "First try", "Last try", "Tries"]} rows={e.misses.map((m) => [m.month, date(m.first_day), date(m.last_try), m.tries])} />}
        {e.row.status === "open" && <><Act type="escrow.item" title="Add a tax or insurance bill" fixed={{ escrow: e.row.id }} fields={[{ name: "what", label: "What it is" }, { name: "payee", label: "Who is paid" }, { name: "amount", label: "Yearly amount", kind: "money" }, { name: "due", label: "Next due day", kind: "date" }]} />
          <Act type="escrow.pay" title="Take an escrow payment at the window" fixed={{ escrow: e.row.id }} fields={[{ name: "amount", label: "Amount", kind: "money" }, { name: "from", label: "From cash, or an account like A-00012", value: "cash" }]} />
          <Act type="escrow.item.edit" title="Correct a bill" fields={[{ name: "item", label: "Bill number", kind: "number" }, { name: "what", label: "What it is", optional: true }, { name: "payee", label: "Who is paid", optional: true }, { name: "amount", label: "Yearly amount", kind: "money", optional: true }, { name: "due", label: "Next due day", kind: "date", optional: true }]} />
          <Act type="escrow.item.end" title="Take a bill off the account" fields={[{ name: "item", label: "Bill number", kind: "number" }]} /></>}
        {e.paid.length > 0 && <Table heads={["Bill", "Due", "Paid", ">Amount"]} rows={e.paid.map((p) => [p.what, date(p.due), date(p.paid), full(p.amount)])} />}
        {e.months.length > 0 && <Table heads={["Month", "Day", ">Amount", "From account", "Entry"]} rows={e.months.map((m) => [m.month, date(m.day), full(m.amount), m.deposit, <Link page="books" id={`entry-${m.entry}`}>Entry {m.entry}</Link>])} />}
        {e.checks.length > 0 && <Table heads={["Check day", "Year", ">Balance", ">Target", ">Surplus", ">Shortage", ">Deficiency", ">Refunded", ">Refund waits", ">New monthly"]} rows={e.checks.map((c) => [date(c.day), c.year, full(c.start_balance), full(c.target), full(c.surplus), full(c.shortage), full(c.deficiency), full(c.refund), full(c.refund_pending), full(c.new_monthly)])} />}
        <p className="note">Each year the account is checked. The monthly part is one-twelfth of the year's bills. A surplus of $50 or more goes back within 30 days. A shortage is paid over 12 monthly payments. The cushion is at most two months of the bills (12 CFR 1024.17). When the loan ends, the account closes and the rest goes back within 20 business days after payoff (12 CFR 1024.34(b)).</p></>}
    <h2>Money taken from an account (setoff)</h2>
    {active && d.loan.daysLate > 0 && <><p className="note">A manager must say yes. Not for a consumer credit card. Not for protected benefits. A letter goes out after the money is taken.</p><Act type="setoff.run" title="Take money from the borrower's own account" fixed={{ loan: id }} fields={[{ name: "deposit", label: "Account, like A-00012" }, { name: "amount", label: "Amount (leave empty for all it can take)", kind: "money", optional: true }]} /></>}
    {d.setoffs.length > 0 && <Table heads={["Day", "Account", ">Taken", ">Protected left", "Letter"]} rows={d.setoffs.map((s) => [date(s.day), <Link page="people" id={s.deposit}>{s.deposit}</Link>, full(s.amount), full(s.protected_amount), `#${s.letter}`])} />}
  </>;
}

const collectExplain = (): AreaPage["explain"] => () => ({
  what: "The late loans of the day, in one list: who is late, how much, who owns the loan, the last contact, and any promise to pay.",
  why: "A late loan is easier to fix early. The law also sets limits: call hours, notice before a sale of collateral, and a notice of right to cure in Colorado. Home loans have early contact rules for large servicers.",
  go: "Give a late loan to a collector, write a note about a call, and record a promise to pay. Watch a promise turn kept or broken after its day.",
  words: [
    ["Promise to pay", "A day and an amount the borrower says they will pay. The program checks it after that day."],
    ["Right to cure", "A written notice in Colorado (C.R.S. 5-5-110) that tells a consumer how much to pay and by what day to catch up."],
    ["Repossession", "Taking back collateral after a default. Colorado UCC 4-9-610 and 4-9-611 require a commercially reasonable sale and written notice."],
    ["Large servicer", "A mortgage servicer with more than 5,000 mortgage loans. Only a large servicer must follow 12 CFR 1024.39. A small servicer is excused."],
  ],
});
const gradesExplain = (): AreaPage["explain"] => () => ({
  what: "A risk grade from 1 to 8 for each loan, the history and reason, a watch list, missing papers, old financial statements, and the credit bureau files.",
  why: "Examiners read the grade and the reason. A grade that gets better needs a second person, and a loan 90 days late drops to substandard by itself. The monthly credit bureau file tells the bureaus how borrowers pay.",
  go: "Give a loan a grade and a reason. Try a better grade and see the second-person rule. Open a loan 90 days late and see the automatic grade.",
  words: [
    ["Grade", "A number from 1 to 8. 1 is the strongest and 8 means the bank expects a loss."],
    ["Strong, Good, Satisfactory, Watch", "The four pass grades in the usual bank words: 1 Strong, 2 Good, 3 Satisfactory, 4 Watch."],
    ["Special mention", "Grade 5. The loan has possible weaknesses that need close attention."],
    ["Substandard", "Grade 6. The loan has a clear weakness. 90 days late moves a loan to grade 6 by itself."],
    ["Doubtful", "Grade 7. Full payment is very unlikely."],
    ["Loss", "Grade 8. The bank expects to lose money on the loan."],
    ["Modification to a borrower in financial trouble", "Since 2023 (ASU 2022-02) examiners want to see loans whose terms were changed for a borrower in trouble and how those loans paid for 12 months."],
    ["Credit bureau file", "A monthly list of our loans sent to credit reporting companies. This prototype uses a pretend form, not the paid Metro 2 format."],
  ],
});
const takenExplain = (): AreaPage["explain"] => () => ({
  what: "Property the bank took back from a lost or late loan, its own line in the books, its value now, costs, rent and the sale.",
  why: "Taken property is real money on the books. It must be valued at fair value less cost to sell, written down when it loses value, and sold within the law's time limit.",
  go: "Take back property for a lost or late loan. Then write it down, record rent, and sell it for a gain or a loss. The books still match.",
  words: [
    ["Taken back", "Property the bank got when a loan was not paid. Banks call this other real estate owned."],
    ["Fair value less cost to sell", "What the property would sell for today, less what it will cost to sell it."],
    ["Reserve for bad loans", "Money the bank has set aside for loans that may not be paid back."],
    ["Gain or loss on sale", "The sale price less the book value of the property."],
  ],
});

export default webArea({
  id: "loancare",
  pages: [
    { id: "collect", group: "Lending", name: "Late loans", asks: "Who is late today, and what did we do about it?", explain: collectExplain(), view: () => <Collect /> },
    { id: "grades", group: "Lending", name: "Risk grades and reviews", asks: "How safe is each loan, and what needs a check?", explain: gradesExplain(), view: () => <Grades /> },
    { id: "taken", group: "Lending", name: "Property we took back", asks: "What property did we take back, and what is it worth now?", explain: takenExplain(), view: () => <Taken /> },
  ],
  loan: ({ id }) => <LoanCare id={id} />,
  actions: {
    "bill.set": "Set when a loan's bill is made", "loan.payoffLetter": "Write a payoff letter for a later day",
    "collect.owner": "Give a late loan to a collector", "collect.lawyer": "Name the lawyer for a loan", "collect.note": "Write a note about a contact", "promise.add": "Record a promise to pay", "collect.cure": "Send a notice of right to cure", "repo.step": "Record a repossession step", "collect.legal": "Record a legal step",
    "grade.set": "Give a loan a risk grade", "grade.limit": "Set the loan size that needs a yearly review", "paper.need": "List a missing paper for a loan", "paper.get": "Record a paper we received",
    "help.terms": "Give a borrower in trouble new terms",
    "bureau.make": "Make this month's credit report file", "bureau.send": "Send a credit report file to the pretend bureau", "bureau.correct": "Correct a field in the next credit report file", "bureau.dispute": "Record a credit report dispute", "bureau.resolve": "Finish a credit report dispute",
    "taken.take": "Take back property for a lost or late loan", "taken.cost": "Pay a cost on taken property", "taken.value": "Write down taken property to a lower value", "taken.rent": "Record rent from taken property", "taken.sell": "Sell taken property", "taken.surplus": "Pay the borrower the extra value from taken property", "repo.surplus": "Pay the borrower the extra money from a collateral sale",
    "escrow.open": "Open an escrow account for a home loan", "escrow.item": "Add a tax or insurance bill to an escrow account", "escrow.item.edit": "Correct a tax or insurance bill in an escrow account", "escrow.item.end": "Take a bill off an escrow account", "escrow.pay": "Take an escrow payment at the window",
    "setoff.run": "Take money from the borrower's account for a late loan",
  },
});
