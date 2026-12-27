// Screens of the customers area: identity, court orders, insurance, and parts of the customer, account and loan pages.
import { reasonOf, useReasoned } from "../pages.tsx";
import { useState } from "react";
import type { ReactNode } from "react";
import { call, date, full, newKey } from "../api.ts";
import type { Outcome } from "../api.ts";
import { Act, Link, Load, Table, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";

const GROUPS: Record<string, string> = { single: "Own name", joint: "Joint accounts", trust: "With beneficiaries", retirement: "Retirement", business: "Business", "government-checking": "Government, checking", "government-savings": "Government, savings" };
const WAYS: [string, string][] = [["mail", "By mail"], ["online", "Online"], ["window", "At the window"]];
const WHY: Field = { name: "why", label: "Why" };
const num = (x: Record<string, unknown>, ...names: string[]): Record<string, unknown> => ({ ...x, ...Object.fromEntries(names.map((n) => [n, Number(x[n])])) });
const C: Field = { name: "customer", label: "Customer number, like C-00012" };

interface Paper { id: number; name: string; type: string; size: number; day: string; keep_until: string | null }
const PaperTable = ({ rows, of }: { rows: Paper[]; of: string }): ReactNode => {
  const { url } = useApp();
  return <Table heads={["Number", "Name", "Added", "Keep until", ""]} rows={rows.map((p) => [p.id, p.name, date(p.day), p.keep_until ? date(p.keep_until) : "Not set", <a href={`/api/${url(`cust/paper/${p.id}${reasonOf(of)}`)}`}>Open</a>])} />;
};
/** A form that sends one file. The browser turns the file into text (base64) first. */
function Upload({ owner }: { owner: { customer: string } | { about: string } }): ReactNode {
  const app = useApp(), [file, setFile] = useState<File | null>(null), [keep, setKeep] = useState(""), [say, setSay] = useState(""), [busy, setBusy] = useState(false);
  if (!app.me.can.includes("paper.add")) return null;
  const send = async (f: File): Promise<void> => {
    setBusy(true); setSay("");
    try {
      if (f.size > 4_000_000) throw new Error("The file is larger than 4 MB.");
      const data = await new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1] ?? ""); r.onerror = () => no(new Error("The file could not be read.")); r.readAsDataURL(f); });
      const o = await call<Outcome>(app.url("commands"), { key: newKey(), type: "paper.add", input: { ...owner, name: f.name.slice(0, 200), type: f.type || "text/plain", data, ...(keep ? { keepUntil: keep } : {}) } });
      setSay(o.status === "done" ? "Kept." : `Not done. ${o.error ?? ""}`);
      if (o.status === "done") app.changed();
    } catch (e) { setSay((e as Error).message); }
    setBusy(false);
  };
  return <details className="act"><summary>Add a paper or picture</summary><form onSubmit={(e) => { e.preventDefault(); if (file && !busy) void send(file); }}>
    <label>File: PDF, PNG, JPEG or plain text<input type="file" accept="application/pdf,image/png,image/jpeg,text/plain" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
    <label>Keep until (you can skip this)<input type="date" value={keep} onChange={(e) => setKeep(e.target.value)} /></label>
    <button className="go" disabled={busy || !file}>Add it</button>{say && <p className="say" role="status">{say}</p>}
  </form></details>;
}
/** The papers of a customer, an account or a loan. Other areas can use this part. */
export function Papers({ id }: { id: string }): ReactNode {
  const { data, ask } = useReasoned<{ rows: Paper[] }>(`cust/papers?about=${id}`, id);
  return <><h2>Papers</h2>{data ? <PaperTable rows={data.rows} of={id} /> : ask}<Upload owner={/^[AL]-/.test(id) ? { about: id } : { customer: id }} /></>;
}

interface Order { id: number; deposit: string; customer: string; name: string; kind: string; word: string; why: string; reference: string | null; day: string; status: string; amount: number | null; protected: number | null; held: number | null; pay_after: string | null; ended: string | null; ended_why: string | null; letter: number | null; letter_sent: string | null }
function OrderCard({ o }: { o: Order }): ReactNode {
  const { me } = useApp(), levy = o.kind.endsWith("-levy");
  return <div className="law">
    <p><strong>{o.word}</strong> on <Link page="people" id={o.deposit}>{o.deposit}</Link>, {o.name}, since {date(o.day)}. {o.why}{o.reference ? ` Reference ${o.reference}.` : ""}</p>
    {levy && <p>Ordered {full(o.amount ?? 0)}. Protected for the customer {full(o.protected ?? 0)}. Held {full(o.held ?? 0)}.{o.pay_after ? ` It can be paid after ${date(o.pay_after)}.` : ""}{o.letter ? (o.letter_sent ? ` The letter went out ${date(o.letter_sent)}.` : " The letter waits to be sent.") : ""}</p>}
    {o.letter && !o.letter_sent && <Act type="order.notice" title="The letter went out" fixed={{ order: o.id }} fields={[{ name: "way", label: "How", kind: "choice", options: WAYS }]} />}
    {levy && (o.held ?? 0) > 0 && <Act type="order.pay" title="Pay the money" fixed={{ order: o.id }} fields={[{ name: "how", label: "How", kind: "choice", options: [["check", "Bank check"], ["transfer", "Transfer"]] }, { name: "routing", label: "Routing number, for a transfer", optional: true }, { name: "account", label: "Account number, for a transfer", optional: true }]} />}
    {o.kind !== "death" && o.kind !== "other" && (o.kind !== "crime" || me.role === "compliance") && <Act type="order.lift" title={levy ? "Release the order" : "Lift the freeze"} fixed={{ order: o.id }} fields={o.kind === "crime" ? [] : [WHY]} />}
  </div>;
}
const levyFields: Field[] = [{ name: "kind", label: "Kind", kind: "choice", options: [["court-levy", "Court levy"], ["tax-levy", "Tax levy from the IRS"]] }, { name: "amount", label: "Amount ordered", kind: "money" }, { name: "source", label: "Who sent it" }, { name: "reference", label: "Their reference number" }, { name: "federalNotice", label: "It carries the notice for a federal or child support debt", kind: "check" }];
const Freezes = ({ deposit }: { deposit: string }): ReactNode => <>
  <Act type="order.levy" title="Enter a levy (an order to take money)" fixed={{ deposit }} fields={levyFields} />
  <Act type="order.hold" title="Freeze because the customer asks" fixed={{ deposit }} fields={[WHY, { name: "until", label: "Until", kind: "date", optional: true }]} />
  <Act type="order.freeze" title="Freeze for a court or a bankruptcy" fixed={{ deposit }} fields={[{ name: "kind", label: "Kind", kind: "choice", options: [["bankruptcy", "Bankruptcy"], ["court-order", "Court order"]] }, WHY, { name: "reference", label: "Case number" }]} />
  <Act type="order.crime" title="Freeze for a possible crime" fixed={{ deposit }} fields={[{ name: "why", label: "Why. Tellers do not see this." }]} />
</>;

const idFields = (business: boolean): Field[] => [
  { name: "kind", label: "Paper", kind: "choice", options: business ? [["company-papers", "Company papers"]] : [["license", "Driver's license"], ["state-id", "State ID"], ["passport", "Passport"]] },
  { name: "number", label: "Its number" }, { name: "place", label: "State or country that gave it" }, { name: "expires", label: "Runs out on", kind: "date", optional: business },
  { name: "method", label: "How you checked", kind: "choice", options: (business ? ["saw the company papers", "asked a data company"] : ["saw the paper", "asked a data company", "called the customer"]).map((x) => [x, x]) },
  { name: "result", label: "Result", kind: "choice", options: [["passed", "Passed"], ["failed", "Failed"]] }];
const Check = ({ id, business }: { id: string; business: boolean }): ReactNode => <>
  <Act type="id.check" title="Write down the identity check" fixed={{ customer: id }} fields={idFields(business)} />
  <Act type="id.wait" title="Let the check wait (manager)" fixed={{ customer: id }} fields={[WHY, { name: "days", label: "Business days", kind: "number", value: "10" }]} shape={(x) => num(x, "days")} />
  <Act type="fraud.ask" title="Ask the pretend history service" fixed={{ customer: id }} fields={[]} />
</>;
const Decide = ({ id }: { id: string }): ReactNode => <Act type="fraud.decide" title="Decide about the history" fixed={{ customer: id }} fields={[{ name: "refuse", label: "Refuse this customer and write the letter", kind: "check" }]} />;

const ownerFields: Field[] = [{ name: "reason", label: "Why now", kind: "choice", options: ["first account", "something changed", "regular review"].map((x) => [x, x]) }, { name: "signedBy", label: "Who signs" },
  ...[0, 1, 2, 3, 4].flatMap((i): Field[] => [{ name: `name${i}`, label: i === 0 ? "Person who runs it" : `Owner ${i}`, optional: i > 0 }, { name: `born${i}`, label: "Birth day", kind: "date", optional: i > 0 }, { name: `address${i}`, label: "Address", optional: i > 0 }, { name: `idNumber${i}`, label: "Tax number, made up, nine digits", optional: i > 0 }, { name: `percent${i}`, label: "Part owned, percent", kind: "number", optional: i > 0 }]),
  { name: "signed", label: "The person signed that this is true", kind: "check" }];
const ownerShape = (x: Record<string, unknown>): object => ({ customer: x["customer"], reason: x["reason"], signedBy: x["signedBy"], signed: x["signed"],
  owners: [0, 1, 2, 3, 4].filter((i) => x[`name${i}`]).map((i) => ({ name: x[`name${i}`], born: x[`born${i}`], address: x[`address${i}`], idNumber: x[`idNumber${i}`], percent: x[`percent${i}`] ?? 0, control: i === 0 })) });

interface File_ {
  kind: string; checks: { kind: string; last4: string | null; place: string; expires: string | null; method: string; result: string; day: string }[]; keepUntil: string | null; keepYears: number;
  wait: { why: string; due: string } | null; cert: { reason: string; signed_by: string; day: string; owners: { name: string; percent: number; control: boolean; last4: string }[] } | null; doubt: { why: string } | null;
  fraud: { found: boolean; remarks: string | null; day: string; refused: string | null } | null;
  actors: { id: number; customer: string; customer_name: string; agent: string; agent_name: string; word: string; may: string; from_day: string; until: string | null; paper: number; ended: string | null }[];
  notes: { kind: string; text: string; day: string; by_staff: string | null }[]; letters: { id: number; title: string; day: string; sent: string | null }[]; complaints: { id: string; day: string; about: string; due: string; closed: string | null; outcome: string | null }[]; papers: Paper[];
  tasks: { text: string; due: string | null }[]; links: { id: string; name: string }[]; orders: Order[]; death: { died: string; estate: string | null } | null; needs: { id: number; text: string; done: string | null }[];
  deposits: { id: string; product: string }[]; insurance: { parts: { group: string; total: number; limit: number; over: number }[]; over: number };
}
const MAY: Record<string, string> = { look: "may look", money: "may move money", all: "may do everything" };

function CustomerFile({ id }: { id: string }): ReactNode {
  const { data: d, ask } = useReasoned<File_>(`cust/customer/${id}`, id);
  if (!d) return ask;
  const business = d.kind === "business" || d.kind === "nonprofit", last = d.checks[0];
  return <>
    {d.death && <p className="say fail">This customer died on {date(d.death.died)}.{d.death.estate && <> The estate is <Link page="people" id={d.death.estate}>{d.death.estate}</Link>.</>}</p>}
    {d.insurance.over > 0 && <p className="say wait">{full(d.insurance.over)} of this customer's money is above the insurance limit.</p>}
    {d.tasks.length > 0 && <><h2>Open tasks</h2><Table heads={["To do", "Due"]} rows={d.tasks.map((t) => [t.text, date(t.due)])} /></>}
    <h2>Identity</h2>
    <p>{last ? `${last.result === "passed" ? "Checked" : "The check failed"} on ${date(last.day)}: ${last.kind}${last.last4 ? `, ends in ${last.last4}` : ""}, ${last.place}, ${last.method}.${last.expires ? ` Runs out ${date(last.expires)}.` : ""}` : "Not checked yet."} {d.keepUntil ? `Keep this record until ${date(d.keepUntil)}.` : `Keep this record until ${d.keepYears} years after the last account closes.`}</p>
    {d.wait && <p className="say wait">The check waits until {date(d.wait.due)}: {d.wait.why}. Money cannot leave.</p>}
    <Check id={id} business={business} />
    {d.fraud && <p className={d.fraud.found ? "say fail" : "note"}>Pretend history service, {date(d.fraud.day)}: {d.fraud.found ? d.fraud.remarks : "nothing bad."}{d.fraud.refused ? ` Refused on ${date(d.fraud.refused)}.` : ""}</p>}
    {d.fraud?.found && <Decide id={id} />}
    {business && <><h2>Who owns it</h2>
      {d.cert ? <><p>{d.cert.signed_by} signed on {date(d.cert.day)} ({d.cert.reason}).</p><Table heads={["Name", "Tax number", ">Part", "Runs it"]} rows={d.cert.owners.map((o) => [o.name, `ends in ${o.last4}`, `${o.percent}%`, o.control ? "Yes" : ""])} /></> : <p>Nothing written down yet.</p>}
      {d.doubt && <p className="say wait">Ask again: {d.doubt.why}</p>}
      <Act type="company.owners" title="Write down who owns it" fixed={{ customer: id }} fields={ownerFields} shape={ownerShape} />
      <Act type="company.changed" title="The owners may have changed" fixed={{ customer: id }} fields={[WHY]} /></>}
    <h2>Deposit insurance</h2><Table heads={["Kind of ownership", ">Money", ">Limit", ">Not insured"]} rows={d.insurance.parts.map((p) => [GROUPS[p.group], full(p.total), full(p.limit), full(p.over)])} />
    <h2>Freezes and court orders</h2>{d.orders.filter((o) => o.status === "open").map((o) => <OrderCard key={o.id} o={o} />)}
    {!d.orders.some((o) => o.status === "open") && <p>None.</p>}
    <p className="note">To freeze an account or enter a court order, open the account.</p>
    <h2>People who act for others</h2>
    <Table heads={["For", "Who acts", "As", "What", "Until", "Paper"]} rows={d.actors.map((a) => [<Link page="people" id={a.customer}>{a.customer_name}</Link>, <Link page="people" id={a.agent}>{a.agent_name}</Link>, a.word, a.ended ? `Ended ${date(a.ended)}` : MAY[a.may], a.until ? date(a.until) : "No end", a.paper])} />
    <Act type="actor.add" title="Let someone act for this customer" fixed={{ customer: id }} fields={[{ name: "agent", label: "Number of the person who will act" }, { name: "role", label: "As", kind: "choice", options: [["attorney", "Power of attorney"], ["guardian", "Guardian"], ["conservator", "Conservator"], ["trustee", "Trustee"], ["payee", "Gets benefits for this person"], ["parent", "Parent of a child"]] }, { name: "may", label: "What they may do", kind: "choice", options: [["look", "Look only"], ["money", "Move money"], ["all", "Everything"]] }, { name: "from", label: "From", kind: "date", optional: true }, { name: "until", label: "Until", kind: "date", optional: true }, { name: "paper", label: "Number of the paper that allows it (see Papers below)", kind: "number" }]} />
    {d.actors.some((a) => !a.ended) && <Act type="actor.end" title="Stop someone acting" fields={[{ name: "actor", label: "Which one", kind: "choice", options: d.actors.filter((a) => !a.ended).map((a) => [String(a.id), `${a.agent_name} for ${a.customer_name}`]) }, WHY]} shape={(x) => num(x, "actor")} />}
    <h2>If this person dies</h2>
    {!d.death && d.kind === "person" && <Act type="death.report" title="Write down a death" fixed={{ customer: id }} fields={[{ name: "died", label: "Day of death", kind: "date" }]} />}
    {d.death && <p>The papers and the next steps are on the court orders page.</p>}
    {d.death && <Act type="death.wrong" title="This death was written down by mistake" fixed={{ customer: id }} fields={[WHY]} />}
    <h2>Counted together</h2><p>{d.links.length ? d.links.map((l) => <span key={l.id}><Link page="people" id={l.id}>{l.name}</Link>. </span>) : "Nobody else."}</p>
    <Act type="customer.link" title="Count together with another customer" fixed={{ customer: id }} fields={[{ name: "with", label: "Customer number" }]} />
    <Act type="customer.unlink" title="Stop counting with others" fixed={{ customer: id }} fields={[]} />
    <h2>Notes and contacts</h2><Table heads={["Day", "Kind", "Text", "By"]} rows={d.notes.map((n) => [date(n.day), n.kind, n.text, n.by_staff])} />
    <Act type="note.add" title="Write a note" fixed={{ customer: id }} fields={[{ name: "kind", label: "Kind", kind: "choice", options: [["note", "Note"], ["call", "Phone call"], ["visit", "Visit"], ["complaint", "Complaint"]] }, { name: "text", label: "What happened" }]} />
    <h2>Letters</h2><Table heads={["Letter", "Made", "Sent"]} rows={d.letters.map((l) => [l.title, date(l.day), l.sent ? date(l.sent) : "Waits"])} />
    <h2>Complaints</h2><Table heads={["Complaint", "Made", "About", "Answer by", "Closed", "Outcome"]} rows={d.complaints.map((x) => [x.id, date(x.day), x.about, date(x.due), x.closed ? date(x.closed) : "Open", x.outcome ?? ""])} />
    <h2>Papers</h2><PaperTable rows={d.papers} of={id} /><Upload owner={{ customer: id }} />
  </>;
}

interface AccountFile { settings: { together: boolean; card: number | null; retirement: boolean }; owners: { id: string; name: string; role: string; died: string | null }[]; helpers: { agent: string; name: string; word: string; may: string; until: string | null; for_whom: string }[]; orders: Order[] }
function AccountPart({ id }: { id: string }): ReactNode {
  const { url } = useApp(), { data: d, ask } = useReasoned<AccountFile>(`cust/account/${id}`, id);
  if (!d) return ask;
  const fixed = { deposit: id }, ROLE: Record<string, string> = { main: "Main owner", joint: "Second owner", beneficiary: "Gets the money if the owners die" };
  return <>
    <h2>Who may act</h2>
    <p>{d.settings.together ? "The owners must act together. Money leaves only after all of them signed a slip." : "Each owner may act alone."}{d.settings.retirement ? " This is retirement money." : ""} {d.settings.card ? <a href={`/api/${url(`cust/paper/${d.settings.card}`)}`}>Signature card</a> : "No signature card is kept."}</p>
    <Table heads={["Name", "As", "May"]} rows={[...d.owners.map((o) => [<Link page="people" id={o.id}>{o.name}</Link>, ROLE[o.role], o.died ? "Died" : o.role === "beneficiary" ? "Nothing while the owners live" : "Everything"]), ...d.helpers.map((h) => [<Link page="people" id={h.agent}>{h.name}</Link>, `${h.word} (for ${h.for_whom})`, `${MAY[h.may]}${h.until ? `, until ${date(h.until)}` : ""}`])]} />
    {d.settings.together && <Act type="account.signed" title="All owners signed a slip" fixed={fixed} fields={[{ name: "amount", label: "Amount on the slip", kind: "money" }]} />}
    <Act type="account.rights" title="Say how the owners may act" fixed={fixed} fields={[{ name: "rights", label: "They may act", kind: "choice", options: [["alone", "Each alone"], ["together", "Only together"]] }]} />
    <Act type="account.card" title="Choose the signature card" fixed={fixed} fields={[{ name: "paper", label: "Number of the paper (see Papers below)", kind: "number" }]} />
    <Act type="account.retirement" title="Retirement money" fixed={fixed} fields={[{ name: "retirement", label: "This is a retirement account", kind: "check" }]} />
    <Act type="owner.remove" title="Take a name off this account" fixed={fixed} fields={[{ name: "customer", label: "Customer number" }, WHY]} />
    <h2>Freezes and court orders</h2>{d.orders.map((o) => <OrderCard key={o.id} o={o} />)}{!d.orders.length && <p>None.</p>}
    <Freezes deposit={id} />
    <Papers id={id} />
  </>;
}

interface Identity { on: boolean; waiting: { customer: string; name: string; why: string; due: string }[]; unchecked: { id: string; name: string; kind: string; since: string; result: string | null }[]; decide: { customer: string; name: string; remarks: string; day: string }[]; doubts: { customer: string; name: string; why: string }[] }
function IdentityPage({ id }: { id: string }): ReactNode {
  const { data: d, error } = useBank<Identity>("cust/identity");
  if (!d) return <Load error={error} />;
  id = id.replace(/^(id|owners|fraud)-/, "");
  const chosen = d.unchecked.find((c) => c.id === id);
  return <>
    {!d.on && <p className="note">The rule that stops new accounts without a check is off here.</p>}
    {id && <><h2><Link page="people" id={id}>{id}</Link>{chosen ? `, ${chosen.name}` : ""}</h2><Check key={id} id={id} business={chosen?.kind === "business" || chosen?.kind === "nonprofit"} /><Decide id={id} /></>}
    <h2>Not checked yet</h2><Table heads={["Customer", "Name", "Since", "State", ""]} rows={d.unchecked.map((c) => [<Link page="people" id={c.id}>{c.id}</Link>, c.name, date(c.since), c.result === "failed" ? "The check failed" : "No check", <Link page="identity" id={c.id}>Check</Link>])} />
    <h2>Checks that wait, with money frozen</h2><Table heads={["Customer", "Name", "Why", "Due", ""]} rows={d.waiting.map((w) => [<Link page="people" id={w.customer}>{w.customer}</Link>, w.name, w.why, date(w.due), <Link page="identity" id={w.customer}>Check</Link>])} />
    <h2>Bad account history, to decide</h2><Table heads={["Customer", "Name", "What the pretend service said", ""]} rows={d.decide.map((f) => [<Link page="people" id={f.customer}>{f.customer}</Link>, f.name, f.remarks, <Link page="identity" id={f.customer}>Decide</Link>])} />
    <h2>Companies to ask again</h2><Table heads={["Customer", "Name", "Why"]} rows={d.doubts.map((x) => [<Link page="people" id={x.customer}>{x.customer}</Link>, x.name, x.why])} />
  </>;
}
interface Deaths { customer: string; name: string; died: string; needs: { id: number; text: string; done: string | null }[] | null; accounts: string[] | null }
function BlocksPage(): ReactNode {
  const { data: d, error } = useBank<{ open: Order[]; closed: Order[]; deaths: Deaths[] }>("cust/blocks");
  if (!d) return <Load error={error} />;
  return <>
    {d.deaths.length > 0 && <><h2>Deaths to settle</h2>{d.deaths.map((x) => <div className="law" key={x.customer}>
      <p><Link page="people" id={x.customer}>{x.name}</Link> died on {date(x.died)}. Open accounts: {(x.accounts ?? []).map((a) => <span key={a}><Link page="people" id={a}>{a}</Link> </span>)}</p>
      <Table heads={["Paper", "Arrived"]} rows={(x.needs ?? []).map((n) => [n.text, n.done ? date(n.done) : <Act type="death.paper" title="It arrived" fixed={{ need: n.id }} fields={[]} />])} />
      <Act type="death.number" title="Write the tax number of the estate" fixed={{ customer: x.customer }} fields={[{ name: "taxId", label: "Tax number, made up, nine digits" }]} />
      <Act type="death.joint" title="Joint account: put the other owner first" fields={[{ name: "deposit", label: "Account", kind: "choice", options: (x.accounts ?? []).map((a) => [a, a]) }]} />
      <Act type="death.pay" title="Pay the beneficiaries in equal parts" fields={[{ name: "deposit", label: "Account", kind: "choice", options: (x.accounts ?? []).map((a) => [a, a]) }]} />
      <Act type="death.estate" title="Move the rest to the estate" fixed={{ customer: x.customer }} fields={[{ name: "executor", label: "Who handles the estate" }]} />
      <Act type="death.wrong" title="This death was written down by mistake" fixed={{ customer: x.customer }} fields={[WHY]} />
    </div>)}</>}
    <h2>Open</h2>{d.open.map((o) => <OrderCard key={o.id} o={o} />)}{!d.open.length && <p>Nothing is frozen.</p>}
    <h2>Ended</h2><Table heads={["Account", "Kind", "Ended", "Why"]} rows={d.closed.map((o) => [<Link page="people" id={o.deposit}>{o.deposit}</Link>, o.word, date(o.ended), o.status === "paid" ? "Paid" : o.ended_why])} />
  </>;
}
function InsurancePage(): ReactNode {
  const { data: d, error } = useBank<{ rows: { customer: string; name: string; total: number; over: number; groups: string }[]; over: number; limit: number }>("cust/insurance");
  if (!d) return <Load error={error} />;
  return <><p>The limit is {full(d.limit)} for each owner and each kind of ownership. Above it, all together: <strong>{full(d.over)}</strong>.</p>
    <Table heads={["Customer", "Name", ">Money", ">Not insured", "Kinds above the limit"]} rows={d.rows.slice(0, 200).map((r) => [<Link page="people" id={r.customer}>{r.customer}</Link>, r.name, full(r.total), full(r.over), r.groups.split(", ").map((g) => GROUPS[g]).join(", ")])} />
    {d.rows.length > 200 && <p className="note">The 200 largest of {d.rows.length}. The report has all of them.</p>}</>;
}

export default webArea({
  id: "customers",
  customer: CustomerFile, account: AccountPart, loan: Papers,
  pages: [
    { id: "identity", group: "Customers", name: "New customers to check", asks: "Do we know who each customer is?", view: IdentityPage, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"],
      explain: () => ({ what: "Customers whose identity is not checked yet, checks that a manager let wait, and bad account histories to decide.", why: "The law says that a bank must know who its customers are. It also stops people who misused accounts before.", go: "Press Check on a customer. Write down the ID. Then open an account for this person.",
        words: [["Identity check", "Looking at an ID paper, or asking a data company, to be sure that a person is who they say."], ["History service", "A company that tells if a person misused accounts at other banks. Here it is pretend."]] }) },
    { id: "blocks", group: "Customers", name: "Frozen accounts and court orders", asks: "Which money cannot leave, and why?", view: BlocksPage, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"],
      explain: () => ({ what: "Accounts that are frozen, orders to take money, and accounts of people who died.", why: "A bank must obey courts and the tax office. It must also keep government benefits free for the customer.", go: "Find a court levy. See how much money is protected. Send the letter.",
        words: [["Levy", "An order to take money from an account to pay a debt. It is also called garnishment."], ["Protected money", "Government benefits of the last two months. The order cannot take them."], ["Estate", "All that a person leaves behind at death."], ["Beneficiary", "A person named to get the money when the owner dies."]] }) },
    { id: "insurance", group: "Customers", name: "Deposit insurance", asks: "Is all the money insured?", view: InsurancePage, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"],
      explain: (kind) => ({ what: "Customers with money above the insurance limit, and how much.", why: `If the ${kind === "cu" ? "credit union" : "bank"} fails, money above the limit can be lost. Staff should tell these customers.`, go: "Open the first customer. See how each kind of ownership counts.",
        words: [["Deposit insurance", "A government promise to pay the money back, up to a limit, if the institution fails."], ["Kind of ownership", "Own name, joint, with beneficiaries, retirement, business or government. Each has its own limit."]] }) },
  ],
  actions: {
    "id.check": "Identity check", "id.wait": "Let an identity check wait", "company.owners": "Owners of a company", "company.changed": "Owners may have changed", "fraud.ask": "Ask the history service", "fraud.decide": "Decide about a bad history",
    "owner.remove": "Take a name off an account", "account.rights": "How owners may act", "account.card": "Signature card", "account.signed": "All owners signed", "account.retirement": "Retirement account", "actor.add": "Let a person act for another", "actor.end": "Stop a person acting",
    "death.report": "Death of a customer", "death.paper": "Paper for a death case", "death.number": "Tax number of an estate", "death.joint": "Joint owner goes first", "death.pay": "Pay the beneficiaries", "death.estate": "Move accounts to the estate", "death.wrong": "Undo a death written down by mistake",
    "note.add": "Note about a customer", "customer.link": "Count customers together", "customer.unlink": "Stop counting together", "paper.add": "Keep a paper",
    "order.hold": "Freeze at the customer's wish", "order.freeze": "Freeze by court or bankruptcy", "order.crime": "Freeze for a possible crime", "order.lift": "Lift a freeze", "order.levy": "Enter a levy", "order.notice": "Letter about protected money sent", "order.pay": "Pay a levy",
  },
});
