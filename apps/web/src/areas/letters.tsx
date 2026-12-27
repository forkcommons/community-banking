// Letters, statements, "this is wrong" cases, complaints and tax forms.
import { useReasoned } from "../pages.tsx";
import { useState } from "react";
import type { ReactNode } from "react";
import { date, full } from "../api.ts";
import { Act, Find, Link, Load, More, Table, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";
import "./letters.css";

const WAYS: [string, string][] = [["mail", "By mail"], ["window", "Handed over at the window"], ["online", "Online"]];
const way = (w: string | null): string => WAYS.find(([k]) => k === w)?.[1].toLowerCase() ?? "";
const LANGS: [string, string][] = [["en", "English"], ["es", "Spanish"]], YES: [string, string][] = [["no", "No"], ["yes", "Yes"]];
const customerField: Field = { name: "customer", label: "Customer number, like C-00012" };
const depositField: Field = { name: "deposit", label: "Account number, like A-00012" };

/** A list with a search box, fifty at a time. */
function useList<T>(path: string, more = ""): { data: T | null; error: ReturnType<typeof useBank>["error"]; box: ReactNode; skip: number; setSkip: (n: number) => void } {
  const [find, setFind] = useState(""), [skip, setSkip] = useState(0), r = useBank<T>(`${path}?find=${encodeURIComponent(find)}&skip=${skip}${more}`);
  return { data: r.data, error: r.error, skip, setSkip, box: <Find label="Find a name or number" value={find} set={(v) => { setFind(v); setSkip(0); }} /> };
}
/** Lines that start with "|" make a table. Its first line holds the headings. */
function Paragraphs({ body }: { body: string[] }): ReactNode {
  const out: ReactNode[] = [];
  for (let i = 0; i < body.length; i++) {
    if (!body[i]!.startsWith("|")) { out.push(<p key={i}>{body[i]}</p>); continue; }
    const rows: string[][] = [];
    for (; i < body.length && body[i]!.startsWith("|"); i++) rows.push(body[i]!.split("|").slice(1, -1).map((c) => c.trim()));
    i--;
    out.push(<table key={i} aria-label={rows[0]!.join(", ")}><thead><tr>{rows[0]!.map((h, k) => <th key={k} scope="col">{h}</th>)}</tr></thead><tbody>{rows.slice(1).map((r, k) => <tr key={k}>{r.map((c, j) => (j === 0 ? <th key={j} scope="row">{c}</th> : <td key={j}>{c}</td>))}</tr>)}</tbody></table>);
  }
  return out;
}
function PrintBar({ back, large, setLarge }: { back: () => void; large: boolean; setLarge: (x: boolean) => void }): ReactNode {
  return <div className="pick noprint"><button className="back" onClick={back}>Back to the list</button><button className="go" onClick={() => print()}>Print</button><label className="check"><input type="checkbox" checked={large} onChange={(e) => setLarge(e.target.checked)} />Large print</label></div>;
}

interface LetterLine { id: number; kind: string; title: string; day: string; sent: string | null; way: string | null; customer: string | null; name: string | null; total: number }
interface LetterPage { id: number; kind: string; title: string; day: string; sent: string | null; way: string | null; customer: string | null; lang: string; large: boolean; bank: string; bankAddress: string; name: string; address: string; opening: string; body: string[]; closing: string; sign: string; insured: string; sha256: string | null; version: number | null; english: { title: string; opening: string; body: string[]; closing: string } | null }
function Letters({ id }: { id: string }): ReactNode { return id ? <OneLetter key={id} id={id} /> : <LetterList />; }
function LetterList(): ReactNode {
  const [show, setShow] = useState(""), l = useList<{ rows: LetterLine[]; waiting: number }>("letters", `&show=${show}`);
  return <>
    <Act type="letter.send-all" title="Send all letters that wait" fields={[{ name: "way", label: "How", kind: "choice", options: WAYS }]} />
    <Act type="letter.write" title="Write a letter" fields={[customerField, { name: "title", label: "Title" }, { name: "text", label: "Text" }]} />
    <div className="pick" role="group" aria-label="Which letters">{([["", "All"], ["waiting", `Waiting${l.data ? ` (${l.data.waiting.toLocaleString()})` : ""}`], ["sent", "Sent"]] as const).map(([k, n]) => <button key={k} className="no" aria-pressed={show === k} onClick={() => { setShow(k); l.setSkip(0); }}>{n}</button>)}</div>
    {l.box}
    {l.data ? <><Table heads={["Letter", "To", "Made", "Sent"]} rows={l.data.rows.map((x) => [<Link page="letters" id={String(x.id)}>{x.title}</Link>, x.name ?? "No customer", date(x.day), x.sent ? `${date(x.sent)}, ${way(x.way)}` : <span className="tag watch">Waits</span>])} /><More skip={l.skip} total={l.data.rows[0]?.total ?? 0} set={l.setSkip} /></> : <Load error={l.error} />}
    <Templates />
  </>;
}
function Templates(): ReactNode {
  const { data: d } = useBank<{ settings: Record<string, string>; templates: { kind: string; lang: string; version: number; opening: string; closing: string }[]; kinds: string[] }>("letter-setup");
  if (!d) return null;
  return <><h2>First and last lines, and the bank's own facts</h2>
    <p className="note">A manager can change the first and last lines of each kind of letter. Use {"{name}"}, {"{bank}"}, {"{phone}"} and {"{date}"}. A second person must say yes. Letters that went out keep the lines that they went out with.</p>
    <Table heads={["Kind of letter", "Language", "Version", "First line", "Last lines"]} rows={d.templates.map((t) => [t.kind === "*" ? "All kinds" : t.kind, t.lang === "es" ? "Spanish" : "English", t.version, t.opening, t.closing])} />
    <Act type="letter.template" title="Change the first and last lines" fields={[{ name: "kind", label: "Kind of letter", kind: "choice", options: [["*", "All kinds"], ...d.kinds.map((k): [string, string] => [k, k])] }, { name: "lang", label: "Language", kind: "choice", options: LANGS }, { name: "opening", label: "First line", value: "Dear {name}," }, { name: "closing", label: "Last lines", value: "If you have a question, call us at {phone}. Sincerely, {bank}" }]} />
    <Act type="letter.settings" title="Change the address, the telephone, or what we share" fields={[{ name: "address", label: `Address for errors, now ${d.settings["address"]}`, optional: true }, { name: "phone", label: `Telephone, now ${d.settings["phone"]}`, optional: true }, { name: "marketing", label: `Share for our own marketing, now ${d.settings["marketing"]}`, kind: "choice", options: [["", "Leave as it is"], ...YES], optional: true }, { name: "joint", label: `Share for joint marketing, now ${d.settings["joint"]}`, kind: "choice", options: [["", "Leave as it is"], ...YES], optional: true }]} /></>;
}
function OneLetter({ id }: { id: string }): ReactNode {
  const { go } = useApp(), { data: p, ask } = useReasoned<LetterPage>(`letters/${id}`, `letter-${id}`), [large, setLarge] = useState<boolean | null>(null), [english, setEnglish] = useState(false);
  if (!p) return ask;
  const big = large ?? p.large, inEnglish = english && !!p.english, t = inEnglish ? p.english! : p;
  return <><PrintBar back={() => go("letters")} large={big} setLarge={setLarge} />
    {p.english && <p className="noprint"><button type="button" className="no" aria-pressed={english} onClick={() => setEnglish(!english)}>In English</button></p>}
    <article className={big ? "paper large" : "paper"} lang={inEnglish ? "en" : p.lang}>
      <strong>{p.bank}</strong><br /><small>{p.bankAddress}</small>
      <p>{date(p.day)}</p><address>{`${p.name}\n${p.address.replace(", ", "\n")}`}</address>
      <h2>{t.title}</h2><p>{t.opening}</p><Paragraphs body={t.body} /><p>{t.closing}</p>
      <p className="sign">{p.sign}</p><p><small lang={p.lang}>{p.insured}</small></p>
    </article>
    <p className="note noprint">{p.sent ? `Sent ${date(p.sent)}, ${way(p.way)}. Proof: fingerprint ${p.sha256?.slice(0, 16) ?? ""}… of the words and the address as they went out${p.version ? `, wording version ${p.version}` : ""}.` : "It has not gone out yet."}</p>
    <div className="noprint">{!p.sent && <Act type="letter.send" title="Send this letter" fixed={{ letter: p.id }} fields={[{ name: "way", label: "How", kind: "choice", options: WAYS }]} />}
      {p.sent && <Act type="letter.again" title="Send it again, as a new letter" fixed={{ letter: p.id }} fields={[]} />}</div></>;
}

interface StatementLine { id: number; customer: string; name: string; from_day: string; to_day: string; account: string; accounts: number; sent: string | null; way: string | null; total: number }
interface AccountFacts { id: string; number: string; product: string; opening: number; closing: number; lines: { entry: number; day: string; memo: string; amount: number; balance: number }[]; interest: number; average: number; apy: string; fees: { name: string; amount: number }[]; overdraft: { period: number; year: number }; returned: { period: number; year: number } }
interface Facts { bank: string; address: string; phone: string; customer: { name: string; address: string }; from: string; to: string; days: number; lang: "en" | "es"; accounts: AccountFacts[] }
const WORDS = {
  en: { title: "Account statement", from: "From", to: "to", days: "days", account: "Account", opening: "Balance at the start", closing: "Balance at the end", day: "Day", what: "What", amount: "Amount", balance: "Balance", none: "No money moved in this time.", interest: "Interest earned", apy: "Annual percentage yield earned", average: "Average balance", fees: "Fees", noFees: "No fees.", fee: "Fee", period: "This statement", year: "This year", od: "Total Overdraft Fees", back: "Total Returned Item Fees", errors: "Direct inquiries to" },
  es: { title: "Estado de cuenta", from: "Del", to: "al", days: "días", account: "Cuenta", opening: "Saldo inicial", closing: "Saldo final", day: "Fecha", what: "Concepto", amount: "Cantidad", balance: "Saldo", none: "No hubo movimientos en este período.", interest: "Interés ganado", apy: "Rendimiento porcentual anual ganado", average: "Saldo promedio", fees: "Cargos", noFees: "No hay cargos.", fee: "Cargo", period: "Este estado", year: "Este año", od: "Total de cargos por sobregiro", back: "Total de cargos por pagos devueltos", errors: "Para preguntas o errores, comuníquese con" },
};
function Statements({ id }: { id: string }): ReactNode { return id ? <OneStatement key={id} id={id} /> : <StatementList />; }
function StatementList(): ReactNode {
  const l = useList<{ rows: StatementLine[] }>("statements");
  return <><Act type="statement.make" title="Make a statement up to the last closed day" fields={[depositField]} /><Act type="statement.send-all" title="Send all statements that wait" fields={[{ name: "way", label: "How", kind: "choice", options: WAYS }]} />{l.box}
    {l.data ? <><Table heads={["Statement", "Customer", "Accounts", "Time", "Sent"]} rows={l.data.rows.map((x) => [<Link page="statements" id={String(x.id)}>Number {x.id}</Link>, x.name, x.accounts > 1 ? `${x.accounts} accounts` : x.account, `${date(x.from_day)} to ${date(x.to_day)}`, x.sent ? `${date(x.sent)}, ${way(x.way)}` : "Not yet"])} /><More skip={l.skip} total={l.data.rows[0]?.total ?? 0} set={l.setSkip} /></> : <Load error={l.error} />}</>;
}
function OneStatement({ id }: { id: string }): ReactNode {
  const { go } = useApp(), { data: s, ask } = useReasoned<{ id: number; facts: Facts; sent: string | null; way: string | null; large: boolean; unchecked: string }>(`statements/${id}`, `statement-${id}`), [large, setLarge] = useState<boolean | null>(null);
  if (!s) return ask;
  const f = s.facts, w = WORDS[f.lang], big = large ?? s.large;
  return <><PrintBar back={() => go("statements")} large={big} setLarge={setLarge} />
    <article className={big ? "paper large" : "paper"} lang={f.lang}>
      <strong>{f.bank}</strong>
      <address>{`${f.customer.name}\n${f.customer.address.replace(", ", "\n")}`}</address>
      <h2>{w.title}</h2><p>{w.from} {date(f.from)} {w.to} {date(f.to)}, {f.days} {w.days}.</p>
      {f.accounts.map((a) => <section key={a.id}><h2>{w.account} {a.number}, {a.product}</h2>
        <p>{w.opening}: <b>{full(a.opening)}</b>. {w.closing}: <b>{full(a.closing)}</b>.</p>
        {a.lines.length ? <table aria-label={`${w.account} ${a.number}`}><thead><tr><th scope="col">{w.day}</th><th scope="col">{w.what}</th><th scope="col" className="n">{w.amount}</th><th scope="col" className="n">{w.balance}</th></tr></thead><tbody>{a.lines.map((l) => <tr key={l.entry}><td>{date(l.day)}</td><td>{l.memo}</td><td className="n">{full(l.amount)}</td><td className="n">{full(l.balance)}</td></tr>)}</tbody></table> : <p>{w.none}</p>}
        <p>{w.interest}: {full(a.interest)}. {w.apy}: {a.apy}%. {w.average}: {full(a.average)}.</p>
        <p>{w.fees}: {a.fees.length ? a.fees.map((x) => `${x.name} ${full(x.amount)}`).join(", ") : w.noFees}</p>
        <table aria-label={w.fees}><thead><tr><th scope="col">{w.fee}</th><th scope="col" className="n">{w.period}</th><th scope="col" className="n">{w.year}</th></tr></thead><tbody><tr><th scope="row">{w.od}</th><td className="n">{full(a.overdraft.period)}</td><td className="n">{full(a.overdraft.year)}</td></tr><tr><th scope="row">{w.back}</th><td className="n">{full(a.returned.period)}</td><td className="n">{full(a.returned.year)}</td></tr></tbody></table>
      </section>)}
      <p><b>{w.errors}:</b> {f.address}. {f.phone}.</p>
      {f.lang === "es" && <p><small>{s.unchecked}</small></p>}
    </article>
    <div className="noprint">{s.sent ? <p className="note">Sent {date(s.sent)}, {way(s.way)}.</p> : <Act type="statement.send" title="Send this statement" fixed={{ statement: s.id }} fields={[{ name: "way", label: "How", kind: "choice", options: WAYS }]} />}</div></>;
}

interface CaseLine { id: string; kind: string; name: string; deposit: string | null; loan: string | null; amount: number; happened: string; reported: string; status: string; decide_by: string | null; long_by: string | null; max_loss: number; credited: number; take_on: string | null; takeback_entry: number | null; late_report: boolean; what: string; why: string | null; outside: string | null; total: number }
const caseState = (c: CaseLine): ReactNode => c.status === "open" ? <span className="tag watch">Decide or give money back by {date(c.decide_by)}</span> : c.status === "credited" ? <span className="tag watch">Money given back for now. Decide by {date(c.long_by)}</span>
  : c.status === "right" ? "The customer was right" : c.status === "wrong" ? `No error found${c.take_on && !c.takeback_entry ? `. Money is taken back on ${date(c.take_on)}` : ""}` : c.status === "answered" ? "Answered" : `Worked on at the card pages, ${c.outside ?? ""}`;
function Disputes(): ReactNode {
  const { me } = useApp(), l = useList<{ rows: CaseLine[] }>("disputes"), money = (name: string, label: string): Field => ({ name, label, kind: "money" });
  const openCases: [string, string][] = (l.data?.rows ?? []).filter((c) => c.kind !== "home-loan" && (c.status === "open" || c.status === "credited")).map((c) => [c.id, `${c.id}, ${c.name}`]);
  return <>
    <Act type="dispute.open" title="A customer says a payment is wrong" fields={[depositField, { name: "entry", label: "Ledger entry number of the payment", kind: "number" }, money("amount", "Amount of the payment"), { name: "happened", label: "Day of the payment", kind: "date", value: me.day }, { name: "kind", label: "Kind of payment", kind: "choice", options: [["transfer", "Transfer"], ["card", "Card"], ["other", "Other electronic"]] }, { name: "how", label: "How they told us", kind: "choice", options: [["person", "In person"], ["phone", "Telephone"], ["writing", "In writing"]] }, { name: "what", label: "What they say" }, { name: "unauthorized", label: "They say that they did not allow it", kind: "check" }, { name: "device", label: "A card or code was lost or stolen", kind: "check" }, { name: "learned", label: "Day they learned of the loss", kind: "date", optional: true }, { name: "earlier", label: "Day of an earlier payment like this that they did not report", kind: "date", optional: true }, { name: "abroad", label: "It started outside the country", kind: "check" }]} />
    {openCases.length > 0 && <><Act type="dispute.credit" title="Give the money back for now" fields={[{ name: "case", label: "Case", kind: "choice", options: openCases }, money("withhold", "Held back, at most $50, only if not allowed (0 for none)")]} />
      <Act type="dispute.decide" title="Decide a case" fields={[{ name: "case", label: "Case", kind: "choice", options: openCases }, { name: "result", label: "Result", kind: "choice", options: [["right", "The customer is right"], ["wrong", "We found no error"]] }, { name: "why", label: "What we found" }]} /></>}
    <Act type="dispute.loan" title="A home loan borrower says something is wrong" fields={[{ name: "loan", label: "Loan number, like L-00012" }, { name: "what", label: "What they say" }]} />
    <Act type="dispute.loan-answer" title="Answer a home loan case" fields={[{ name: "case", label: "Case number" }, { name: "fixed", label: "We found an error and corrected it", kind: "check" }, { name: "answer", label: "Our answer" }]} />
    {l.box}
    {l.data ? <><Table heads={["Case", "Customer", "What they say", "Payment", ">Amount", ">Customer can lose", "Now"]} rows={l.data.rows.map((c) => [c.id, c.name, <>{c.what}{c.late_report && <small> (reported late)</small>}</>, c.kind === "home-loan" ? `Home loan ${c.loan}` : <Link page="people" id={c.deposit!}>{c.deposit} on {date(c.happened)}</Link>, c.amount ? full(c.amount) : "", c.amount ? full(c.max_loss) : "", caseState(c)])} /><More skip={l.skip} total={l.data.rows[0]?.total ?? 0} set={l.setSkip} /></> : <Load error={l.error} />}</>;
}

interface Complaint { id: string; customer: string | null; name: string; day: string; how: string; about: string; what: string; owner: string | null; due: string; longest: string; fair: boolean; closed: string | null; outcome: string | null; answer: string | null; total: number }
const ABOUT: [string, string][] = [["account", "An account"], ["loan", "A loan"], ["card", "A card"], ["payment", "A payment"], ["fee", "A fee"], ["staff", "Our staff"], ["other", "Something else"]];
function Complaints(): ReactNode {
  const l = useList<{ rows: Complaint[]; today: string }>("complaints");
  const open: [string, string][] = (l.data?.rows ?? []).filter((c) => !c.closed).map((c) => [c.id, `${c.id}, ${c.name}`]);
  return <>
    <Act type="complaint.add" title="Write down a complaint" fields={[{ name: "customer", label: "Customer number", optional: true }, { name: "name", label: "Name, if not a customer", optional: true }, { name: "note", label: "Number of the complaint note on the customer, if there is one", kind: "number", optional: true }, { name: "how", label: "How it came", kind: "choice", options: [["person", "In person"], ["phone", "Telephone"], ["writing", "In writing"], ["online", "Online"], ["regulator", "From a government office"]] }, { name: "about", label: "About", kind: "choice", options: ABOUT }, { name: "what", label: "What they say" }, { name: "owner", label: "Who answers (sign-in name)", optional: true }, { name: "fair", label: "It is about fair treatment", kind: "check" }]} />
    {open.length > 0 && <><Act type="complaint.close" title="Answer and close" fields={[{ name: "complaint", label: "Complaint", kind: "choice", options: open }, { name: "outcome", label: "Was the customer right?", kind: "choice", options: [["agreed", "Yes"], ["partly", "In part"], ["not agreed", "No"]] }, { name: "answer", label: "Our answer" }]} />
      <Act type="complaint.longer" title="We need more time" fields={[{ name: "complaint", label: "Complaint", kind: "choice", options: open }, { name: "why", label: "Why" }]} />
      <Act type="complaint.assign" title="Give it to a person" fields={[{ name: "complaint", label: "Complaint", kind: "choice", options: open }, { name: "owner", label: "Sign-in name" }]} />
      <Act type="complaint.fair" title="Mark fair treatment" fields={[{ name: "complaint", label: "Complaint", kind: "choice", options: open }, { name: "fair", label: "It is about fair treatment", kind: "check" }, { name: "why", label: "Why" }]} /></>}
    <p><Link page="reports" id="complaints">Patterns by month, for the board</Link></p>
    {l.box}
    {l.data ? <><Table heads={["Number", "From", "About", "What they say", "Who answers", "Answer by", "Now"]} rows={l.data.rows.map((c) => [c.id, c.name, <>{c.about}{c.fair && <span className="tag watch"> Fair treatment</span>}</>, c.what, c.owner ?? "Nobody yet", date(c.due), c.closed ? `Closed ${date(c.closed)}, customer right: ${c.outcome === "agreed" ? "yes" : c.outcome === "partly" ? "in part" : "no"}` : <span className="tag watch">{c.due < l.data!.today ? "Late" : "Open"}</span>])} /><More skip={l.skip} total={l.data.rows[0]?.total ?? 0} set={l.setSkip} /></> : <Load error={l.error} />}</>;
}

interface TaxData {
  year: number; today: string; preview: { type: string; customer: string; name: string; about: string; boxes: [string, string, string][] }[]; counts: { type: string; n: number }[];
  made: { id: number; type: string; customer: string; name: string; about: string; version: number; letter: number; made: string }[]; held: { customer: string; name: string; reason: string; notice_day: string; starts: string; stopped: string | null; tax: number }[];
  unpaid: number; forgiven: { loan: string; name: string; day: string; amount: number; code: string }[]; files: { key: string; type: string; year: string; corrected: string; made_by: string }[];
}
const REASON: Record<string, string> = { "no-number": "No tax number", "b-first": "First notice from the IRS", "b-second": "Second notice from the IRS" };
const TYPE_OPTIONS: [string, string][] = [["1099-INT", "1099-INT, interest"], ["1098", "1098, home loan interest"], ["1099-C", "1099-C, forgiven debt"], ["1099-DIV", "1099-DIV, dividends to owners"], ["1099-R", "1099-R, retirement money paid out"], ["5498", "5498, retirement account"]];
const TYPE_WORD: Record<string, string> = { "1099-INT": "Interest", "1098": "Home loan interest", "1099-C": "Forgiven debt", "1099-DIV": "Dividends to owners", "1099-R": "Retirement money paid out", "5498": "Retirement accounts" };
function TaxForms(): ReactNode {
  const { me } = useApp(), [year, setYear] = useState(me.day.slice(0, 4)), { data: d, error } = useBank<TaxData>(`tax-forms?year=${year}`);
  const last = String(Number(me.day.slice(0, 4)) - 1);
  return <>
    <label className="find">Year<input type="number" value={year} onChange={(e) => setYear(e.target.value)} /></label>
    <Act type="tax.make" title="Make the forms of a year, or correct them" fields={[{ name: "year", label: "Year (after it has ended)", kind: "number", value: last }]} />
    <Act type="tax.file" title="Ask for the file for the IRS" fields={[{ name: "year", label: "Year", kind: "number", value: last }, { name: "type", label: "Form", kind: "choice", options: TYPE_OPTIONS }, { name: "corrected", label: "The corrected forms", kind: "check" }]} />
    <Act type="tax.b-notice" title="The IRS says that a tax number is wrong" fields={[customerField, { name: "noticeDay", label: "Day of the IRS notice", kind: "date", value: me.day }]} />
    <Act type="tax.cure" title="Stop holding tax back" fields={[customerField, { name: "how", label: "What the customer brought", kind: "choice", options: [["w9", "A signed Form W-9"], ["ssa", "Social Security card or IRS letter"]] }, { name: "taxId", label: "Tax number, if we had none (made up, nine digits)", optional: true }]} />
    <Act type="held-tax.pay" title="Send the held-back tax to the IRS (pretend)" fields={[]} />
    <Act type="tax.forgive" title="Forgive a written-off debt" fields={[{ name: "loan", label: "Loan or line number" }, { name: "amount", label: "Amount", kind: "money" }, { name: "code", label: "Reason code", kind: "choice", options: [["F", "F, we agreed"], ["G", "G, we stopped collecting"], ["A", "A, bankruptcy"], ["B", "B, court"], ["C", "C, too old to collect"], ["D", "D, foreclosure"], ["E", "E, probate"], ["H", "H, other"]] }, { name: "what", label: "What the debt was", value: "Personal loan" }]} />
    {!d ? <Load error={error} /> : <>
      {d.files.filter((f) => f.made_by === me.id).map((f) => <p key={f.key}><a href={`/api/${me.bank.id}/tax-files/${f.key}`}>Save the {f.type} file for {f.year}{f.corrected === "true" ? ", corrected" : ""} (draft)</a></p>)}
      <h2>Forms that were made for {d.year}</h2>
      <Table heads={["Form", "Customer", "Kind", "Copy for the customer"]} rows={d.made.map((f) => [f.type, f.name, f.version > 1 ? `Corrected, ${date(f.made)}` : `First, ${date(f.made)}`, <Link page="letters" id={String(f.letter)}>Open</Link>])} />
      <h2>What the forms would say now</h2>
      <p className="note">{d.counts.map((c) => `${c.n.toLocaleString()} of form ${c.type}, ${TYPE_WORD[c.type] ?? ""}`).join("; ")}. The list shows at most 100. {d.today <= `${d.year}-12-31` ? "The year has not ended, so the numbers still change." : ""}</p>
      <Table heads={["Form", "Customer", "Boxes"]} rows={d.preview.map((f) => [f.type, <>{f.name} <small>{f.customer} {f.about}</small></>, f.boxes.map((b) => `Box ${b[0]}, ${b[1]}: ${b[2]}`).join("; ")])} />
      <h2>Tax held back (24%)</h2><p>Waiting to be sent to the IRS: <b>{full(d.unpaid)}</b></p>
      <Table heads={["Customer", "Why", "Notice", "Starts", "Now", ">Held so far"]} rows={d.held.map((h) => [h.name, REASON[h.reason]!, date(h.notice_day), date(h.starts), h.stopped ? `Stopped ${date(h.stopped)}` : h.starts <= d.today ? "Holding" : "Not yet", full(h.tax)])} />
      <h2>Forgiven debts</h2><Table heads={["Loan", "Borrower", "Day", ">Amount", "Code"]} rows={d.forgiven.map((f) => [f.loan, f.name, date(f.day), full(f.amount), f.code])} />
    </>}</>;
}

function CustomerExtra({ id }: { id: string }): ReactNode {
  const { data: p } = useReasoned<{ language: string; large: boolean; combined: boolean }>(`letter-prefs/${id}`, id);
  return <><h2>Letters</h2>{p && <p>Language: {p.language === "es" ? "Spanish" : "English"}. Large print: {p.large ? "yes" : "no"}. One statement for all accounts: {p.combined ? "yes" : "no"}.</p>}
    {p && <Act key={JSON.stringify(p)} type="letter.prefs" title="Change how this customer gets letters" fixed={{ customer: id }} fields={[{ name: "language", label: "Language", kind: "choice", options: LANGS, value: p.language }, { name: "large", label: "Large print", kind: "check", value: p.large ? "yes" : "" }, { name: "combined", label: "One statement for all accounts", kind: "check", value: p.combined ? "yes" : "" }]} />}
    <Act type="opening.give" title="Make an opening paper" fixed={{ customer: id }} fields={[{ name: "paper", label: "Paper", kind: "choice", options: [["paper-rates", "Rates and fees"], ["paper-funds", "When you can use your money"], ["paper-electronic", "Electronic payments"], ["paper-privacy", "Privacy"]] }, { name: "product", label: "Kind of account, for rates (like checking)", optional: true }]} /></>;
}
const AccountExtra = ({ id }: { id: string }): ReactNode => <><h2>Statement</h2><Act type="statement.make" title="Make a statement up to the last closed day" fixed={{ deposit: id }} fields={[]} /><p><Link page="statements">All statements</Link></p></>;

const everyone = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
export default webArea({
  id: "letters",
  pages: [
    { id: "letters", group: "Customers", name: "Letters", asks: "What did we write to our customers, and did it go out?", view: Letters, who: everyone,
      explain: () => ({ what: "Every letter that the program or the staff wrote. Open one to print it.", why: "The law asks for many letters. A bank must be able to show what it sent, and when.", go: "Open a letter that waits. Send it. Then look at the proof below it.", words: [["Proof of sending", "The day, the way it went, and a fingerprint: a short code of the exact words. A changed word gives a different code."], ["Opening papers", "Papers that a customer gets with a new account: rates, fees, when money is free, rights and privacy."]] }) },
    { id: "statements", group: "Customers", name: "Statements", asks: "What does each customer see at the end of the month?", view: Statements, who: everyone,
      explain: () => ({ what: "Statements of accounts. They are made at the end of each month with electronic payments, else at the end of each quarter. They never change.", why: "A customer finds mistakes on a statement. The time to report one starts when it is sent.", go: "Open one and print it. Then try Large print.", words: [["Annual percentage yield earned", "What the interest of this time would be for a whole year, as a percent of the average balance."], ["Electronic transfer", "Money that moves without paper, such as a transfer or a card payment."]] }) },
    { id: "disputes", group: "Customers", name: "This is wrong", asks: "Who says a payment is wrong, and how much time is left?", view: Disputes, who: everyone,
      explain: () => ({ what: "Cases where a customer says that an electronic payment is wrong.", why: "The law sets the time: 10 business days to decide, or give the money back for now and take up to 45 or 90 days.", go: "As back office, give the money back for now on an open case. Then decide it.", words: [["Money given back for now", "The bank puts the money back while it looks. If it finds no error, it takes it back after telling the customer."], ["Business day", "Monday to Friday, without bank holidays."], ["Customer can lose", "The most of a payment that was not allowed that stays the customer's loss, set by how soon they reported it."]] }) },
    { id: "complaints", group: "Customers", name: "Complaints", asks: "Who is unhappy, and who answers them?", view: Complaints, who: everyone,
      explain: () => ({ what: "A list of complaints, with the person who answers and the day by which.", why: "Complaints show where the bank does harm. The board looks for patterns.", go: "Write one down. Then answer it and close it.", words: [["Fair treatment", "A complaint that says someone was treated worse because of who they are. It gets a closer look."]] }) },
    { id: "tax-forms", group: "Reports and board", name: "Tax forms", asks: "What must the bank tell the IRS about each customer?", view: TaxForms, who: ["manager", "operations", "compliance", "auditor"],
      explain: () => ({ what: "Forms about interest, home loan interest, forgiven debt, dividends to owners (1099-DIV) and retirement accounts (1099-R and 5498), and the tax held back from interest.", why: "Wrong or missing forms cost money. Customers need the copy for their own tax return. A credit union reports dividends on shares as interest on Form 1099-INT.", go: "Look at what the forms would say now.", words: [["IRS", "The tax office of the United States."], ["Tax held back", "24% of interest that the bank must send to the IRS when a customer's tax number is missing or wrong."], ["Draft file", "A file in the shape that the IRS takes. It was never sent to the IRS. The banks are made up."], ["1099-R", "The form for money paid out of a retirement account."], ["5498", "The form that shows what went into a retirement account and what it was worth at the end of the year."], ["1099-DIV", "The form for dividends paid to the owners of a bank."]] }) },
  ],
  actions: {
    "letter.send": "Send a letter", "letter.send-all": "Send all waiting letters", "letter.again": "Send a letter again", "letter.write": "Write a letter", "letter.template": "Change the words of letters", "letter.settings": "Change facts for letters", "letter.prefs": "Set how a customer gets letters", "opening.give": "Make an opening paper",
    "statement.make": "Make a statement", "statement.send": "Send a statement", "statement.send-all": "Send all waiting statements", "dispute.open": "Open a case", "dispute.credit": "Give money back for now", "dispute.decide": "Decide a case", "dispute.loan": "Home loan error notice", "dispute.loan-answer": "Answer a home loan notice",
    "complaint.add": "Write down a complaint", "complaint.assign": "Give a complaint to a person", "complaint.longer": "Complaint needs more time", "complaint.fair": "Mark fair treatment", "complaint.close": "Close a complaint",
    "tax.make": "Make tax forms", "tax.forgive": "Forgive a debt", "tax.b-notice": "Record an IRS notice", "tax.cure": "Stop holding tax back", "held-tax.pay": "Send held tax to the IRS", "tax.file": "Make a tax file",
  },
  customer: CustomerExtra,
  account: AccountExtra,
});
