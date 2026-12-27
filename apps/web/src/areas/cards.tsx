// The screens for debit cards, card payments, card error cases and the credit card link.
import { useState } from "react";
import type { ReactNode } from "react";
import { call, date, full, newKey } from "../api.ts";
import type { Outcome } from "../api.ts";
import { Act, Link, Load, Table, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";
const holderField = { name: "holder", label: "Business account with signers: the signer number of the card holder", optional: true };
const holderNumber = ({ holder, ...x }: Record<string, unknown>): object => ({ ...x, ...(holder ? { holder: Number(holder) } : {}) });
import type { Explainer, Kind } from "../words.ts";

interface CardLine { id: string; last4: string; deposit: string; account_no: string; customer: string; holder: string; status: string; ordered: string; activated: string | null; ends: string; replaces: string | null; replace_why: string | null; locked: string | null; lock_why: string | null; closed: string | null; limitAtm: number; limitShop: number; limitOnline: number }
interface AuthLine { id: number; card: string; last4: string; deposit: string; day: string; posted: string | null; kind: string; place: string | null; merchant: string; amount: number; final: number | null; fee: number; status: string; reason: string | null; forced: boolean; until: string | null; entry: number | null; settled: string | null; left: number; disputed: boolean }
interface ReturnLine { id: number; card: string; auth: number; deposit: string; day: string; amount: number; why: string; entry: number | null; settled: string | null }
interface CreditLine { id: string; customer: string; name: string; partner: string; status: string; asked: string; decided: string | null; why: string | null; limit: number | null; sharePercent: string; month: string | null; balance: number | null; income: number | null; share: number | null }
interface CardsData { cards: CardLine[]; auths: AuthLine[]; returns: ReturnLine[]; top: { atm: number; shop: number; online: number }; matches: { day: string; items: number; ours: number; net: number; diffs: number; note: string; resolved: string | null; resolution: string | null }[]; net: { id: number; day: string; ref: string; kind: string; amount: number; merchant: string }[]; credit: CreditLine[]; pretend: boolean; network: string }
interface DisputeItem { dispute: string; auth: number; day: string; merchant: string; kind: string; amount: number; final: number | null; fee: number; claim: number }
interface DisputeLine { id: string; card: string; last4: string; deposit: string; customer: string; holder: string; day: string; why: string; kind: string; amount: number; state: string; result: string | null; due: string; long_due: string; credited: number; withheld: number; entry: number | null; closed: string | null; chargeback: string; written_off: number; cb_entry: number | null; letters_case: string | null; max_liable: number | null; items: DisputeItem[]; overdue: boolean }
interface DisputesData { day: string; rows: DisputeLine[] }

const CARD_STATUS: Record<string, string> = { ordered: "At the maker, not turned on", active: "On", locked: "Locked", replaced: "Replaced", closed: "Closed", ended: "Ended" };
const KIND_WORD: Record<string, string> = { shop: "Shop", online: "Online", atm: "Cash machine" };
const AUTH_STATUS: Record<string, string> = { held: "On hold", posted: "Posted", released: "Released", expired: "Hold ended", declined: "Refused" };
const DISPUTE_STATE: Record<string, string> = { open: "Open", provisional: "Money back for now", closed: "Closed" };
const CREDIT_STATE: Record<string, string> = { sent: "Sent to the partner", approved: "Approved by the partner", declined: "Said no by the partner" };

const cardOptions = (cards: CardLine[]): [string, string][] => cards.map((k) => [k.id, `${k.id} ending ${k.last4} (${CARD_STATUS[k.status] ?? k.status})`]);
const cardState = (k: CardLine): ReactNode => (k.status === "locked" ? <span className="tag watch">Locked</span> : CARD_STATUS[k.status] ?? k.status);
const creditState = (c: CreditLine): ReactNode => CREDIT_STATE[c.status] ?? c.status;
const paymentState = (a: AuthLine): ReactNode => <>{AUTH_STATUS[a.status] ?? a.status}{a.reason ? `: ${a.reason}` : ""}{a.forced ? " (came without a yes)" : ""}</>;

function explainCards(kind: Kind): Explainer {
  const it = kind === "cu" ? "credit union" : "bank";
  return {
    what: `Debit cards for the accounts of this ${it}. One card takes money from one account.`,
    why: "A card lets a person pay a shop or take cash. The bank must stop a lost card at once, keep the daily limits, and put money back when a card is used by someone else.",
    go: "Enter as a teller. Order a card for an account. Turn it on. Then try “Pretend a purchase”.",
    words: [
      ["Debit card", "A card that takes money from an account. The money is the customer's own."],
      ["Hold", "Money the bank keeps for a payment that is not finished. The money is still in the account, but the customer cannot use it yet."],
      ["Card network", "The company that carries a card payment from a shop to the bank. Here it is pretend."],
      ["PIN", "A secret number that a person types at a cash machine or shop. A real bank keeps only a secret form of it, or checks it in a secure device."],
      ["Security code", "The three digits on the back of a real card. A real bank does not keep this code."],
      ["Interchange", "A small fee that a shop pays the bank for each card payment."],
      ["Small issuer", "A bank with less than $10 billion in assets. The law frees it from the cap on card fees."],
      ["Overdraft consent", "The customer said yes to paying an overdraft from a card. Without that yes, the bank must say no when the account has no free money."],
    ],
  };
}
function explainDisputes(): Explainer {
  return {
    what: "Cases where a customer says a card payment is wrong, or that they did not buy it.",
    why: "The law gives the bank a short time to decide. If it needs more time, it must put the money back in the account for now.",
    go: "Open an account with a card. Make a payment. Then choose the payment on the account page and open a case.",
    words: [
      ["Chargeback", "A request to the card network to take the money back from the shop's bank."],
      ["Money back for now", "Money that the bank puts in the account while it looks into a case. The bank can take it back if it finds no error."],
      ["Business day", "A day from Monday to Friday that is not a Federal Reserve holiday."],
    ],
  };
}

function Cards({ id }: { id: string }): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<CardsData>("cards");
  if (!d) return <Load error={error} />;
  const opts = cardOptions(d.cards), activeOpts = cardOptions(d.cards.filter((k) => k.status === "active"));
  const sent = d.credit.filter((c) => c.status === "sent"), approved = d.credit.filter((c) => c.status === "approved");
  const cardField: Field = { name: "card", label: "Card", kind: "choice", options: opts };
  const one = d.cards.find((k) => k.id === id);
  return <>
    <p className="note">The card network is pretend ({d.network}). No real network is called. A card number starts with 999999 and ends with a check digit. The number is kept locked, and this page shows only the last four. No PIN and no security code are kept: a real bank checks the PIN in a secure device and never keeps the printed security code.</p>
    <p className="note">Bank-wide daily top: cash machine {full(d.top.atm)}, shop {full(d.top.shop)}, online {full(d.top.online)}. A card limit above a top needs a second person.</p>
    <p className="note">Every debit card must work on at least two card networks that are not owned by the same company (12 CFR 235.7). A small bank with less than $10 billion in assets is free from the card fee cap in 12 CFR 235.3. We keep card records for at least two years (12 CFR 1005.13(b)(1)). We do not pay an overdraft from a card or cash machine unless the customer said yes first (12 CFR 1005.17).</p>
    <h2>Make a card</h2>
    <Act type="card.issue" title="Order a debit card" shape={holderNumber} fields={[{ name: "deposit", label: "Account number, like A-00001" }, holderField]} />
    {opts.length > 0 && <>
      <Act type="card.activate" title="Turn a card on" fields={[cardField]} />
      <Act type="card.lock" title="Lock a card" fields={[cardField, { name: "why", label: "Why (you can skip this)", optional: true }]} />
      <Act type="card.unlock" title="Unlock a card" fields={[cardField]} />
      <Act type="card.replace" title="Replace a card" fields={[cardField, { name: "why", label: "Why", kind: "choice", options: [["lost", "Lost"], ["damaged", "Damaged"], ["endsSoon", "Ends soon"]] }]} />
      <Act type="card.close" title="Close a card" fields={[cardField]} />
      <Act type="card.limits" title="Change daily limits for one card" fields={[cardField, { name: "atm", label: "Cash machine limit", kind: "money", optional: true }, { name: "shop", label: "Shop limit", kind: "money", optional: true }, { name: "online", label: "Online limit", kind: "money", optional: true }]} />
      <Act type="card.top" title="Change the bank-wide top" fields={[{ name: "atm", label: "Cash machine top", kind: "money", value: (d.top.atm / 100).toFixed(2) }, { name: "shop", label: "Shop top", kind: "money", value: (d.top.shop / 100).toFixed(2) }, { name: "online", label: "Online top", kind: "money", value: (d.top.online / 100).toFixed(2) }]} />
    </>}
    {d.pretend && activeOpts.length > 0 && <Act open type="card.pretend" title="Pretend a purchase" fields={[
      { name: "card", label: "Card", kind: "choice", options: activeOpts },
      { name: "kind", label: "Kind", kind: "choice", options: [["shop", "Shop"], ["online", "Online"], ["atm", "Cash machine"]] },
      { name: "merchant", label: "Shop or machine, made up", value: "Alder Bakery" },
      { name: "amount", label: "Amount", kind: "money", value: "12.50" },
      { name: "final", label: "Final amount, for a tip or fuel (you can skip this)", kind: "money", optional: true },
      { name: "place", label: "Cash machine only", kind: "choice", options: [["other", "Another bank's machine (fee $2.50)"], ["own", "Our machine (no fee)"]] },
      { name: "hold", label: "Only hold the money (do not post it yet)", kind: "check" },
    ]} />}
    <h2>Cards</h2>
    <Table heads={["Card", "Account", "Customer", "State", ">Daily cash machine", ">Daily shop", ">Daily online", "Ends"]} rows={d.cards.map((k) => [
      k.id + (one?.id === k.id ? ", selected" : ""), <Link page="people" id={k.deposit}>{k.deposit}</Link>, k.holder, <>{cardState(k)}{k.lock_why ? `: ${k.lock_why}` : ""}{k.replaces ? ` (replaces ${k.replaces})` : ""}</>,
      full(k.limitAtm), full(k.limitShop), full(k.limitOnline), date(k.ends),
    ])} />
    <h2>Card payments</h2>
    {opts.length > 0 && <>
      <Act type="card.final" title="Post the final amount of a card payment" fields={[{ name: "auth", label: "Payment number, like 12", kind: "number" }, { name: "final", label: "Final amount", kind: "money" }]} />
      <Act type="card.return" title="Take a return of goods" fields={[{ name: "auth", label: "Payment number, like 12", kind: "number" }, { name: "amount", label: "Amount", kind: "money" }, { name: "why", label: "Why" }]} />
      <Act type="card.present" title="Post a card payment that came without a yes" fields={[cardField, { name: "kind", label: "Kind", kind: "choice", options: [["shop", "Shop"], ["online", "Online"], ["atm", "Cash machine"]] }, { name: "merchant", label: "Shop or machine, made up", value: "Late Shop" }, { name: "amount", label: "Amount", kind: "money" }, { name: "place", label: "Cash machine only", kind: "choice", options: [["other", "Another bank's machine (fee $2.50)"], ["own", "Our machine (no fee)"]] }]} />
    </>}
    <Table heads={["Payment", "Card", "Day", "Where", "Kind", "State", ">Amount", ">Final amount"]} rows={d.auths.slice(0, 60).map((a) => [
      `#${a.id}`, `…${a.last4}`, date(a.posted ?? a.day), a.merchant, (KIND_WORD[a.kind] ?? a.kind) + (a.place === "other" ? ", other bank" : a.place === "own" ? ", our machine" : ""),
      paymentState(a), full(a.amount + a.fee), a.final !== null ? full(a.final) : "",
    ])} />
    {aRowNote(d)}
    {d.returns.length > 0 && <><h2>Returns of goods</h2><Table heads={["Return", "Payment", "Day", "Why", ">Amount", "Settled"]} rows={d.returns.map((r) => [r.id, `#${r.auth}`, date(r.day), r.why, full(r.amount), r.settled ? date(r.settled) : "Not yet"])} /></>}
    <h2>Daily match with the network</h2>
    <p>On each close of the day, the program compares our posted card payments with the network file. A difference makes a task for the back office. Answer it when you have looked into it.</p>
    <Table heads={["Day", ">Items", ">Our total", ">Network total", ">Differences", "Note", "Answer"]} rows={d.matches.map((m) => [date(m.day), m.items, full(m.ours), full(m.net), m.diffs ? <span className="tag watch">{m.diffs}</span> : 0, m.note, m.resolved ? `${date(m.resolved)}: ${m.resolution ?? ""}` : ""])} />
    {d.matches.some((m) => m.diffs > 0 && !m.resolved) && <Act type="card.match.answer" title="Answer a difference in the daily match" fields={[
      { name: "day", label: "Day", kind: "choice", options: d.matches.filter((m) => m.diffs > 0 && !m.resolved).map((m) => [m.day, `${date(m.day)} (${m.diffs} ${m.diffs === 1 ? "difference" : "differences"})`]) },
      { name: "why", label: "What we found" },
    ]} />}
    {d.pretend && <><p className="note">In the demo you can add a made-up item to tonight's network file. Close the day, then answer the difference above.</p>
      <Act type="card.pretend.diff" title="Make a pretend difference" fields={[]} button="Make a pretend difference" /></>}
    <details><summary>See the network file (last 60 items)</summary><Table heads={["Day", "Ref", "Kind", "Merchant", ">Amount"]} rows={d.net.map((n) => [date(n.day), n.ref, n.kind, n.merchant, full(n.amount)])} /></details>

    <h2>Credit cards from our partner</h2>
    <p>A partner makes these cards. They are not on our books. We keep only the application, the partner's answer, the balance the partner reports each month, and our share of the income.</p>
    <Act type="card.credit.apply" title="Send a credit card application to the partner" fields={[{ name: "customer", label: "Customer number, like C-00012" }]} />
    {sent.length > 0 && <Act type="card.credit.answer" title="Record the partner's answer" fields={[
      { name: "app", label: "Application", kind: "choice", options: sent.map((c) => [c.id, `${c.id} for ${c.name}`]) },
      { name: "answer", label: "The partner said", kind: "choice", options: [["yes", "Yes"], ["no", "No"]] },
      { name: "limit", label: "Credit limit, if yes", kind: "money", optional: true },
      { name: "why", label: "Why, if no", optional: true },
    ]} shape={({ app, answer, ...rest }) => ({ app, yes: answer === "yes", ...rest })} />}
    {approved.length > 0 && <Act type="card.credit.report" title="Record the partner's monthly report" fields={[
      { name: "app", label: "Credit card", kind: "choice", options: approved.map((c) => [c.id, `${c.id} for ${c.name}`]) },
      { name: "month", label: "Month", kind: "date", value: me.day.slice(0, 8) + "01" },
      { name: "balance", label: "Balance the partner reports", kind: "money" },
      { name: "income", label: "Income the partner reports", kind: "money" },
    ]} />}
    <Table heads={["Application", "Customer", "State", ">Limit", "Month", ">Balance", ">Income", ">Our share"]} rows={d.credit.map((c) => [
      c.id, <Link page="people" id={c.customer}>{c.name}</Link>, creditState(c) + (c.why ? `: ${c.why}` : ""), c.limit !== null ? full(c.limit) : "",
      c.month ? date(c.month) : "", c.balance !== null ? full(c.balance) : "", c.income !== null ? full(c.income) : "", c.share !== null ? full(c.share) : "",
    ])} />
    <p className="note">Our share of the partner's income is {d.credit[0]?.sharePercent ?? "25"}% in this practice agreement.</p>
  </>;
}
function aRowNote(d: CardsData): ReactNode {
  const held = d.auths.filter((a) => a.status === "held");
  return held.length > 0 ? <p className="note">{held.length} {held.length === 1 ? "payment is" : "payments are"} on hold. A hold ends by itself after 5 days if the shop does not send the final amount.</p> : null;
}

function DisputePicker({ auths }: { auths: AuthLine[] }): ReactNode {
  const app = useApp(), eligible = auths.filter((a) => a.status === "posted" && a.left > 0);
  const [picked, setPicked] = useState<number[]>([]), [why, setWhy] = useState(""), [say, setSay] = useState<{ cls: string; text: string } | null>(null), [busy, setBusy] = useState(false);
  if (!eligible.length || !app.me.can.includes("card.dispute.open")) return null;
  const toggle = (id: number): void => setPicked(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const send = async (): Promise<void> => {
    if (!picked.length) { setSay({ cls: "fail", text: "Choose at least one payment." }); return; }
    if (!why.trim()) { setSay({ cls: "fail", text: "Write why." }); return; }
    setBusy(true); setSay(null);
    try {
      const o = await call<Outcome>(app.url("commands"), { key: newKey(), type: "card.dispute.open", input: { auths: picked, why: why.trim() } });
      if (o.status === "done") {
        const r = o.result ?? {};
        setSay({ cls: "", text: `Done. Case ${String(r["dispute"])} is open and the card is locked. Decide by ${date(String(r["due"]))}.` });
        setPicked([]); setWhy(""); app.changed();
      } else if (o.status === "waiting") setSay({ cls: "wait", text: `It waits for a second person. ${o.why ?? ""}` });
      else setSay({ cls: "fail", text: `Not done. ${o.error ?? ""}` });
    } catch (e) { setSay({ cls: "fail", text: (e as Error).message }); }
    setBusy(false);
  };
  return <details className="act" open><summary>I did not buy these payments</summary>
    <p className="note">Choose one or more posted payments. This locks the card at once and opens a case.</p>
    <div className="stack">{eligible.map((a) => <label key={a.id} className="check"><input type="checkbox" checked={picked.includes(a.id)} onChange={() => toggle(a.id)} /><span>#{a.id} {date(a.posted ?? a.day)} {a.merchant} {full(a.left)}</span></label>)}</div>
    <label className="find">Why<input value={why} onChange={(e) => setWhy(e.target.value)} autoComplete="off" /></label>
    <div className="yes"><button className="go" disabled={busy} onClick={() => void send()}>{busy ? "Working…" : "Open a case and lock the card"}</button></div>
    {say && <p className={`say ${say.cls}`} role={say.cls === "fail" ? "alert" : "status"}>{say.text}</p>}
  </details>;
}

function AccountCards({ id }: { id: string }): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<CardsData>(`cards?deposit=${encodeURIComponent(id)}`);
  if (me.bank.kind === "city") return null;
  if (!d) return <Load error={error} />;
  const opts = cardOptions(d.cards), activeOpts = cardOptions(d.cards.filter((k) => k.status === "active"));
  const cardField: Field = { name: "card", label: "Card", kind: "choice", options: opts };
  return <section>
    <h2>Cards for this account</h2>
    <p className="note">The card network is pretend. Card numbers start with 999999, end with a check digit, and are kept locked. Only the last four show. No PIN and no security code are kept. A hold ends by itself after 5 days.</p>
    <Act type="card.issue" title="Order a debit card" fixed={{ deposit: id }} shape={holderNumber} fields={[holderField]} button="Order a debit card" />
    {opts.length > 0 && <>
      <Act type="card.activate" title="Turn a card on" fields={[cardField]} />
      <Act type="card.lock" title="Lock a card" fields={[cardField, { name: "why", label: "Why (you can skip this)", optional: true }]} />
      <Act type="card.unlock" title="Unlock a card" fields={[cardField]} />
      <Act type="card.replace" title="Replace a card" fields={[cardField, { name: "why", label: "Why", kind: "choice", options: [["lost", "Lost"], ["damaged", "Damaged"], ["endsSoon", "Ends soon"]] }]} />
      <Act type="card.close" title="Close a card" fields={[cardField]} />
      <Act type="card.limits" title="Change daily limits for one card" fields={[cardField, { name: "atm", label: "Cash machine limit", kind: "money", optional: true }, { name: "shop", label: "Shop limit", kind: "money", optional: true }, { name: "online", label: "Online limit", kind: "money", optional: true }]} />
    </>}
    <Table heads={["Card", "State", ">Daily cash machine", ">Daily shop", ">Daily online", "Ends"]} rows={d.cards.map((k) => [
      `…${k.last4}`, <>{cardState(k)}{k.lock_why ? `: ${k.lock_why}` : ""}{k.replaces ? ` (replaces ${k.replaces})` : ""}</>, full(k.limitAtm), full(k.limitShop), full(k.limitOnline), date(k.ends),
    ])} />
    {d.cards.length > 0 && <p className="note">Last four digits only. The full number is locked away and no screen shows it.</p>}
    {d.pretend && activeOpts.length > 0 && <Act open type="card.pretend" title="Pretend a purchase" fields={[
      { name: "card", label: "Card", kind: "choice", options: activeOpts },
      { name: "kind", label: "Kind", kind: "choice", options: [["shop", "Shop"], ["online", "Online"], ["atm", "Cash machine"]] },
      { name: "merchant", label: "Shop or machine, made up", value: "Alder Bakery" },
      { name: "amount", label: "Amount", kind: "money", value: "12.50" },
      { name: "final", label: "Final amount, for a tip or fuel (you can skip this)", kind: "money", optional: true },
      { name: "place", label: "Cash machine only", kind: "choice", options: [["other", "Another bank's machine (fee $2.50)"], ["own", "Our machine (no fee)"]] },
      { name: "hold", label: "Only hold the money (do not post it yet)", kind: "check" },
    ]} />}
    {d.auths.length > 0 && <><h2>Card payments on this account</h2>
      <Table heads={["Payment", "Card", "Day", "Where", "Kind", "State", ">Amount", ">Final amount"]} rows={d.auths.map((a) => [
        `#${a.id}`, `…${a.last4}`, date(a.posted ?? a.day), a.merchant, (KIND_WORD[a.kind] ?? a.kind) + (a.place === "other" ? ", other bank" : a.place === "own" ? ", our machine" : ""),
        paymentState(a), full(a.amount + a.fee), a.final !== null ? full(a.final) : "",
      ])} />
      <DisputePicker auths={d.auths} /></>}
    {me.role === "auditor" && <p className="note">This job can see the records and change nothing.</p>}
  </section>;
}

function CustomerCredit({ id }: { id: string }): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<CardsData>(`cards?customer=${encodeURIComponent(id)}`);
  if (me.bank.kind === "city") return null;
  if (!d) return <Load error={error} />;
  return <section>
    <h2>Credit cards from a partner</h2>
    <p className="note">A partner makes these credit cards. They are not on our books. We keep only the application, the partner's state, the balance that the partner reports each month, and our share of the income.</p>
    <Table heads={["Application", "Partner", "State", ">Limit", "Month", ">Balance reported", ">Our share"]} rows={d.credit.map((c) => [
      c.id, c.partner, creditState(c) + (c.why ? `: ${c.why}` : ""), c.limit !== null ? full(c.limit) : "", c.month ? date(c.month) : "",
      c.balance !== null ? full(c.balance) : "", c.share !== null ? full(c.share) : "",
    ])} />
    <Act type="card.credit.apply" title="Send a credit card application to the partner" fixed={{ customer: id }} fields={[]} button="Send the application" />
  </section>;
}

function CardDisputes({ id }: { id: string }): ReactNode {
  const { go } = useApp(), { data: d, error } = useBank<DisputesData>("card-disputes");
  if (!d) return <Load error={error} />;
  const only = id && d.rows.some((r) => r.id === id) ? d.rows.filter((r) => r.id === id) : d.rows, opts = d.rows.filter((r) => r.state !== "closed").map((r) => [r.id, `${r.id} ${r.holder} ${full(r.amount)} (${DISPUTE_STATE[r.state]})`] as [string, string]);
  const sentOpts = d.rows.filter((r) => r.chargeback === "sent").map((r) => [r.id, `${r.id} ${r.holder} ${full(r.amount)}`] as [string, string]);
  return <>
    <p className="note">The law gives us 10 business days to decide a card error (20 for a new account). If we need more time we can take up to 45 calendar days (90 for a shop debit payment or a new account), but we must put the money back for now within 10 business days (12 CFR 1005.11). A lost card limits what the customer pays to $50 if they tell us within 2 business days, or $500 if later (12 CFR 1005.6).</p>
    {id && only.length === 1 && <button className="back" onClick={() => go("card-disputes")}>Show all cases</button>}
    <Table heads={["Case", "Customer", "Card", "Reported", "Payments", ">Amount", "State", "Decide by", "Long stop", "Chargeback"]} rows={only.map((r) => [
      r.id, <Link page="people" id={r.customer}>{r.holder}</Link>, `…${r.last4}`, date(r.day),
      r.items.map((i) => <div key={i.auth}>#{i.auth} {i.merchant} {full(i.claim)}</div>),
      full(r.amount), <>{DISPUTE_STATE[r.state] ?? r.state}{r.result ? `: ${r.result === "right" ? "customer was right" : "no error"}` : ""}{r.credited ? `, ${full(r.credited)} put back` : ""}</>,
      <>{date(r.due)}{r.overdue && r.state !== "provisional" ? <span className="tag watch"> late</span> : null}</>, <>{date(r.long_due)}{r.overdue && r.state === "provisional" ? <span className="tag watch"> late</span> : null}</>,
      r.chargeback === "none" ? "" : r.chargeback,
    ])} />
    {only.filter((r) => r.max_liable !== null).map((r) => <p key={r.id} className="note">Case {r.id}: under 12 CFR 1005.6 the customer can owe at most {full(r.max_liable ?? 0)} for these payments.</p>)}
    {only.filter((r) => r.letters_case).map((r) => <p key={r.id} className="note">Case {r.id} also opened in the letters area as {r.letters_case}.</p>)}
    {opts.length > 0 && <>
      <Act type="card.dispute.credit" title="Put the disputed money back for now" fields={[{ name: "case", label: "Case", kind: "choice", options: opts }, { name: "withhold", label: "Amount to hold back, up to $50 (you can skip this)", kind: "money", optional: true }]} />
      <Act type="card.dispute.decide" title="Decide a case" fields={[
        { name: "case", label: "Case", kind: "choice", options: opts },
        { name: "answer", label: "Decision", kind: "choice", options: [["yes", "The customer was right"], ["no", "No error"]] },
        { name: "why", label: "Why" },
      ]} shape={({ answer, ...rest }) => ({ ...rest, right: answer === "yes" })} />
      <Act type="card.chargeback.send" title="Send a chargeback to the network" fields={[{ name: "case", label: "Case", kind: "choice", options: opts }]} />
    </>}
    {sentOpts.length > 0 && <Act type="card.chargeback.answer" title="Record the network's answer" fields={[
      { name: "case", label: "Case", kind: "choice", options: sentOpts },
      { name: "answer", label: "The network said", kind: "choice", options: [["yes", "Yes, we won"], ["no", "No, we lost"]] },
    ]} shape={({ answer, ...rest }) => ({ ...rest, won: answer === "yes" })} />}
  </>;
}

export default webArea({
  id: "cards",
  pages: [
    { id: "cards", group: "Money that moves", name: "Cards", asks: "Which debit cards did we give out, and what did they pay for?", explain: explainCards, view: Cards, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"], kinds: ["bank", "cu", "npo"] },
    { id: "card-disputes", group: "Safety and rules", name: "Card cases", asks: "Did we look into every card error in time?", explain: explainDisputes, view: CardDisputes, who: ["teller", "lender", "manager", "operations", "compliance", "auditor"], kinds: ["bank", "cu", "npo"] },
  ],
  actions: {
    "card.issue": "Order a debit card", "card.activate": "Turn a card on", "card.lock": "Lock a card", "card.unlock": "Unlock a card", "card.replace": "Replace a card", "card.close": "Close a card",
    "card.limits": "Change card limits", "card.top": "Change the bank-wide card limit top", "card.pretend": "Pretend a purchase", "card.final": "Post the final card amount",
    "card.present": "Post a card payment without a yes", "card.return": "Take a return of goods", "card.dispute.open": "Open a card error case", "card.dispute.credit": "Put disputed money back for now",
    "card.dispute.decide": "Decide a card error case", "card.chargeback.send": "Send a chargeback", "card.chargeback.answer": "Record the chargeback answer",
    "card.match.answer": "Answer a daily match difference", "card.pretend.diff": "Make a pretend difference in the network file",
    "card.credit.apply": "Send a credit card application", "card.credit.answer": "Record the partner's credit card answer", "card.credit.report": "Record the partner's monthly report",
  },
  account: ({ id }) => <AccountCards id={id} />,
  customer: ({ id }) => <CustomerCredit id={id} />,
});
