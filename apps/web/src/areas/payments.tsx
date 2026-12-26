// Screens for wires, instant payments, and bill pay.
import type { ReactNode } from "react";
import { date, full } from "../api.ts";
import { Act, Link, Load, Table, Tile, useBank } from "../parts.tsx";
import { webArea } from "../registry.ts";
import type { AreaPage } from "../registry.ts";
import type { Explainer, Kind, Page } from "../words.ts";

const SEE = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
const cutTime = (t: string): string => { const n = Number(t.slice(0, 2)); return `${((n + 11) % 12) + 1}:${t.slice(3)} ${n < 12 ? "AM" : "PM"}`; };
const Entry = ({ entry }: { entry: number | null }): ReactNode => (entry ? <Link page="books" id={`entry-${entry}`}>Entry {entry}</Link> : null);
const Account = ({ id }: { id: string | null }): ReactNode => (id ? <Link page="people" id={id}>{id}</Link> : null);
const Mark = ({ text }: { text: string | null }): ReactNode => (text ? <span className="tag watch">{text}</span> : null);

/* ---------- The back-office list of all three ---------- */

interface BackRow { id: string; kind: string; day: string; customer: string | null; customerName: string | null; name: string; amount: number; state: string; problem: string | null; page: Page }
interface BackTask { text: string; due: string | null; who: string; page: string; about: string | null }
function BackOffice(): ReactNode {
  const { data: d, error } = useBank<{ rows: BackRow[]; tasks: BackTask[]; problems: number }>("payments");
  if (!d) return <Load error={error} />;
  return <section>
    <h2>All payments in one list (back office)</h2>
    <p className="note">{d.problems ? `${d.problems} ${d.problems === 1 ? "payment needs" : "payments need"} a person.` : "No payment needs a person right now."} Open tasks from wires, instant payments and bill pay also show on Today.</p>
    <Table heads={["Kind", "Number", "Day", "Customer", "Other side", ">Amount", "State", "Problem"]} rows={d.rows.map((r) => [r.kind, <Link page={r.page} id={r.id}>{r.id}</Link>, date(r.day), r.customerName ? `${r.customerName} (${r.customer})` : "not in an account", r.name, full(r.amount), r.state, <Mark text={r.problem} />])} />
    {d.tasks.length > 0 && <><h3>Open tasks</h3><Table heads={["Task", "Due", "Job", ""]} rows={d.tasks.map((x) => [x.text, x.due ? date(x.due) : "", x.who, <Link page={x.page as Page} {...(x.about ? { id: x.about } : {})}>Open</Link>])} /></>}
  </section>;
}

/* ---------- Wires ---------- */

interface WireRow {
  id: string; direction: string; deposit: string | null; customer: string | null; customer_name: string | null;
  sender: string; sender_address: string | null; receiver: string; receiver_address: string | null;
  bank: string; routing: string; account_last4: string; amount: number; fee: number; reason: string; status: string;
  after_cutoff: boolean; effective: string | null; sent_day: string | null; called_by: string | null; called_number: string | null; callback_day: string | null; callback_staff: string | null;
  stopped_why: string | null; sanctions: string; record: boolean; keep_until: string | null; entry: number | null; pacs: string | null; day: string; returned_day: string | null; returned_why: string | null;
}
interface WireData { cutoff: string; fee: number; limit: number; recordAt: number; keepYears: number; sanctions: string[]; wires: WireRow[]; open: WireRow[] }
const WIRE_STATE: Record<string, string> = { callback: "Waits for a call-back check", ready: "Call-back done, ready to send", sent: "Sent", received: "Put in the account", unclear: "Unclear: held, not in an account", sentback: "Sent back", stopped: "Stopped before it went" };
const wireProblem = (w: WireRow): string | null => (w.direction === "out" && w.status === "callback" ? "Waits for the call-back check." : w.direction === "out" && w.status === "ready" ? "Ready to send." : w.status === "unclear" ? "Money is held, not in an account. Send it back or find the owner." : null);

function Wires({ id }: { id: string }): ReactNode {
  const { data: d, error } = useBank<WireData>("wires");
  if (!d) return <Load error={error} />;
  const cut = cutTime(d.cutoff), open = d.open ?? d.wires.filter((w) => wireProblem(w));
  const side = (w: WireRow): string => `${w.sender} to ${w.receiver}, ${w.bank}`;
  const row = (w: WireRow): ReactNode[] => [
    <Link page="wires" id={w.id}>{w.id}</Link>, date(w.day), w.direction === "out" ? "Out" : "In", side(w), full(w.amount),
    <>{WIRE_STATE[w.status] ?? w.status} <Mark text={wireProblem(w)} /></>,
    w.called_by ? `${w.called_by} at ${w.called_number ?? ""}` : "", w.effective ? date(w.effective) : "",
    w.record ? `Keep to ${date(w.keep_until)}` : "No record needed", <Account id={w.deposit} />, <Entry entry={w.entry} />,
  ];
  return <>
    <p>This is a pretend Fedwire. No real network is connected. The cut-off is <b>{cut}</b>. A wire marked after the cut-off goes out on the next business day. A wire settles only on a business day. The fee is <b>{full(d.fee)}</b> for each wire we send.</p>
    <p className="note">The program has no clock. The person who types the wire ticks the cut-off box if the request came in after the cut-off. The settlement day is worked out when the wire is sent.</p>
    <p className="say wait">Sent money cannot be taken back. Check the receiver and the bank before you send.</p>
    <section className="law"><h2>Money to other countries</h2><p>We do not send money to other countries. Sending money abroad is called a remittance transfer. Federal rules (12 CFR 1005 subpart B) require written notices and a way to fix errors. This bank does not offer it.</p></section>
    <p className="note">Names are checked against a pretend blocked list of made-up names: {d.sanctions.join(", ")}. A wire of {full(d.recordAt)} or more keeps a record for {d.keepYears} years (31 CFR 1020.410 and 1010.430). Money that leaves for one customer in one bank day above {full(d.limit)} needs a second person. The call-back check must be done by a different person than the one who typed the wire, on a phone number of an owner or signer (not a beneficiary) that has been on file for 30 days or more. A wire that has not been sent can be stopped.</p>
    <Act type="wire.new" title="Make a wire (then do the call-back check)" button="Make the wire" fields={[
      { name: "deposit", label: "Account to take the money from, like A-00001" }, { name: "sender", label: "Sender name (an owner or signer of the account)" }, { name: "receiver", label: "Receiver name" },
      { name: "receiverAddress", label: "Receiver address", optional: true }, { name: "bank", label: "Receiver's bank" }, { name: "routing", label: "Bank routing number", value: "990000990" },
      { name: "account", label: "Receiver's account number" }, { name: "amount", label: "Amount", kind: "money" }, { name: "reason", label: "Reason for the wire" },
      { name: "abroad", label: "Receiver is in another country (we say no)", kind: "check" }, { name: "afterCutoff", label: `After the ${cut} cut-off (next business day)`, kind: "check" },
    ]} />
    <Act type="wire.callback" title="Call-back check: who called, and on which number we know (another person than the typist)" fields={[{ name: "wire", label: "Wire number, like W-0001" }, { name: "calledBy", label: "Who called" }, { name: "number", label: "Number we called back" }]} />
    <Act type="wire.stop" title="Stop a wire before it is sent" fields={[{ name: "wire", label: "Wire number, like W-0001" }, { name: "why", label: "Why" }]} button="Stop the wire" />
    <Act type="wire.send" title="Send a wire (it needs its call-back check first)" fields={[{ name: "wire", label: "Wire number, like W-0001" }]} button="Send the wire" />
    <Act type="wire.receive" title="Receive a wire from another bank" fields={[
      { name: "account", label: "Account number to put it in (a wrong number or a blocked account holds it as unclear)" }, { name: "receiver", label: "Receiver name" }, { name: "sender", label: "Sender name" },
      { name: "bank", label: "Sender's bank" }, { name: "routing", label: "Bank routing number", value: "990000990" }, { name: "amount", label: "Amount", kind: "money" }, { name: "reason", label: "What the wire says" },
    ]} />
    <Act type="wire.sendBack" title="Send back an unclear wire" fields={[{ name: "wire", label: "Wire number, like W-0001" }, { name: "why", label: "Why" }]} />
    <h2>Wires that need a person</h2>
    <Table heads={["Number", "Day", "Way", "Side", ">Amount", "State", "Call-back", "Settles", "Record", "Account", "Entry"]} rows={open.map(row)} />
    <h2>All wires</h2>
    <Table heads={["Number", "Day", "Way", "Side", ">Amount", "State", "Call-back", "Settles", "Record", "Account", "Entry"]} rows={d.wires.map(row)} />
    <h2>Fedwire draft messages (pacs.008 XML)</h2>
    <p className="note">These are drafts with the main fields only. They are not real payment messages.</p>
    {d.wires.filter((w) => w.pacs).map((w) => <details key={w.id}><summary>{w.id}: to {w.receiver}, {full(w.amount)}, settles {date(w.effective)}</summary><pre>{w.pacs}</pre></details>)}
    {id && <p className="note">You opened wire {id}. It is in the list above.</p>}
    <BackOffice />
  </>;
}

/* ---------- Instant payments ---------- */

interface InstantRow {
  id: string; direction: string; deposit: string; customer: string; customer_name: string; name: string; bank: string; routing: string | null; account_last4: string | null;
  amount: number; status: string; asked_day: string; answered_day: string | null; answer: string | null; entry: number | null; unclear_acct: string | null; day: string;
}
interface InstantData { limits: { each: number; day: number }; fed: number; instant: InstantRow[]; open: InstantRow[] }
const INSTANT_STATE: Record<string, string> = { asked: "Needs a yes or no before the day closes", received: "Put in the account", refused: "We said no", expired: "Expired: no answer in time", sent: "Sent", notsure: "Not sure: no answer came", returned: "Came back", settled: "Settled: the receiver has it", declined: "The other bank said no" };
const instantProblem = (i: InstantRow): string | null => (i.unclear_acct ? "Came back to a blocked or closed account. The money is held as unclear. A person must look." : i.direction === "in" && i.status === "asked" ? "Needs a yes or no before the day closes." : i.direction === "out" && i.status === "notsure" ? "No answer came. Ask the other bank to give back the money." : null);

function Instant({ id }: { id: string }): ReactNode {
  const { data: d, error } = useBank<InstantData>("instant");
  if (!d) return <Load error={error} />;
  const open = d.open ?? d.instant.filter((i) => instantProblem(i));
  const rows = d.instant.map((i) => [
    <Link page="instant" id={i.id}>{i.id}</Link>, date(i.day), i.direction === "in" ? "In" : "Out", i.direction === "in" ? `From ${i.name}, ${i.bank}` : `To ${i.name}, ${i.bank}`,
    full(i.amount), <>{INSTANT_STATE[i.status] ?? i.status} <Mark text={instantProblem(i)} /></>, <Account id={i.deposit} />, i.answered_day ? date(i.answered_day) : "", <Entry entry={i.entry} />,
  ]);
  const row = (i: InstantRow): ReactNode[] => [<Link page="instant" id={i.id}>{i.id}</Link>, date(i.day), i.direction === "in" ? "In" : "Out", i.direction === "in" ? `From ${i.name}, ${i.bank}` : `To ${i.name}, ${i.bank}`, full(i.amount), <>{INSTANT_STATE[i.status] ?? i.status} <Mark text={instantProblem(i)} /></>, <Account id={i.deposit} />, i.answered_day ? date(i.answered_day) : "", <Entry entry={i.entry} />];
  return <>
    <p>This is a pretend FedNow. No real network is connected. Instant payments go day and night, on weekends too. Money goes into the account at once, with no hold. It settles in the bank's Fed account at once.</p>
    <div className="tiles"><Tile label="Most for one payment" value={full(d.limits.each)} /><Tile label="Most from one customer in a day" value={full(d.limits.day)} /><Tile label="Money in our Fed account" value={full(d.fed)} note="A payment needs this much in the Fed account" /></div>
    <p className="say wait">Fraud warning: Send money only to people you know. A stranger who asks for money for a prize, a loan, a refund, a bill, or the police is a scammer. Money sent by instant payment cannot be taken back. Tell the customer to stop and call the bank.</p>
    <p className="note">An incoming request needs a yes or no before the bank day closes. If no answer comes, the request expires at the night close. Payments after the day close count for the next bank day. Recording that money came back needs a second person. If an account is blocked or closed, the money that comes back is held on the unclear line with a task for a person.</p>
    <h2>Receive first: log a request, then say yes or no</h2>
    <Act type="instant.receive" title="Log an incoming instant payment request" button="Log the request" fields={[
      { name: "account", label: "Account number to put it in" }, { name: "name", label: "Sender name" }, { name: "bank", label: "Sender's bank" },
      { name: "routing", label: "Bank routing number", value: "990000990" }, { name: "amount", label: "Amount", kind: "money" },
    ]} />
    <Act type="instant.answer" title="Answer a request: yes or no" shape={({ instant, answer }) => ({ instant, yes: answer === "yes" })} fields={[
      { name: "instant", label: "Instant payment number, like I-0001" },
      { name: "answer", label: "Answer", kind: "choice", options: [["yes", "Yes, put the money in the account"], ["no", "No, refuse it"]] },
    ]} button="Send the answer" />
    <h2>Send an instant payment</h2>
    <Act type="instant.send" title="Send an instant payment" fields={[
      { name: "deposit", label: "Account to take the money from, like A-00001" }, { name: "name", label: "Receiver name" }, { name: "bank", label: "Receiver's bank" },
      { name: "routing", label: "Bank routing number", value: "990000990" }, { name: "account", label: "Receiver's account number" }, { name: "amount", label: "Amount", kind: "money" },
      { name: "reply", label: "Pretend reply from the other bank", kind: "choice", options: [["yes", "Yes, it took the money"], ["no", "No, it refused the money"], ["none", "No answer came"]] },
      { name: "fraudOk", label: "I read the fraud warning to the customer. Only send to people they know. Money sent cannot be taken back.", kind: "check" },
    ]} />
    <h2>Ask the other bank to give money back</h2>
    <Act type="instant.recall" title="Ask the other bank to give back an instant payment (after no answer, or one that was sent)" shape={({ instant, returned }) => ({ instant, returned: returned === "yes" })} fields={[
      { name: "instant", label: "Instant payment number, like I-0001" },
      { name: "returned", label: "Did the other bank send the money back?", kind: "choice", options: [["yes", "Yes, the money came back"], ["no", "No, the receiver has it"]] },
    ]} button="Record the answer" />
    <h2>Instant payments that need a person</h2>
    <Table heads={["Number", "Day", "Way", "Other side", ">Amount", "State", "Account", "Answered", "Entry"]} rows={open.map(row)} />
    <h2>All instant payments</h2>
    <Table heads={["Number", "Day", "Way", "Other side", ">Amount", "State", "Account", "Answered", "Entry"]} rows={rows} />
    {id && <p className="note">You opened instant payment {id}. It is in the list above.</p>}
    <BackOffice />
  </>;
}

/* ---------- Bill pay ---------- */

interface PayeeRow { id: string; customer: string; customer_name: string; name: string; address: string; routing: string; account_last4: string; type: string; check_name: string; status: string; stopped_why: string | null; day: string }
interface PlanRow { id: string; customer: string; customer_name: string; deposit: string; payee: string; payee_name: string; amount: number; way: string; day_of_month: number; next_due: string; status: string; day: string }
interface PaymentRow {
  id: string; customer: string; customer_name: string; deposit: string; payee: string; payee_name: string; amount: number; way: string; status: string;
  after_cutoff: boolean; go_day: string; done_day: string | null; why: string | null; transfer: number | null; instant: string | null; check_no: string | null; check_text: string | null; entry: number | null; plan: string | null; day: string;
}
interface BillData { cutoff: string; limits: { each: number; day: number }; tellerLimit: number; newPayee: number; payees: PayeeRow[]; plans: PlanRow[]; payments: PaymentRow[]; open: PaymentRow[] }
const PAY_STATE: Record<string, string> = { scheduled: "Scheduled after the cut-off", sent: "Sent", stopped: "Stopped before it went", failed: "Did not go", returned: "Came back" };
const WAY: Record<string, string> = { transfer: "Transfer (ACH)", instant: "Instant payment", check: "Bank check in the mail" };
const payProblem = (p: PaymentRow): string | null => (p.status === "failed" ? `Did not go: ${p.why ?? "no reason given"}.` : p.status === "scheduled" ? `Goes on ${p.go_day}.` : null);

function BillPay({ id }: { id: string }): ReactNode {
  const { data: d, error } = useBank<BillData>("bill-pay");
  if (!d) return <Load error={error} />;
  const cut = cutTime(d.cutoff), payees = d.payees.map((p) => [p.id, `${p.id}: ${p.name}`] as [string, string]), open = d.open ?? d.payments.filter((p) => payProblem(p));
  const payRow = (p: PaymentRow): ReactNode[] => [
    <Link page="bill-pay" id={p.id}>{p.id}</Link>, date(p.day), `${p.payee_name} (${p.customer_name})`, full(p.amount), WAY[p.way] ?? p.way,
    <>{PAY_STATE[p.status] ?? p.status} <Mark text={payProblem(p)} /></>, p.done_day ? date(p.done_day) : date(p.go_day), p.check_no ?? (p.instant ?? (p.transfer ? `Transfer ${p.transfer}` : "")), p.plan ? <Link page="bill-pay" id={p.plan}>{p.plan}</Link> : "", <Account id={p.deposit} />, <Entry entry={p.entry} />,
  ];
  return <>
    <p>Pay bills and pay a friend from a customer's account. Staff do it here for a customer. The customer's own screens call the same functions later, with a customer id.</p>
    <p>The cut-off is <b>{cut}</b> for a transfer and for a bank check in the mail. A payment marked after the cut-off waits for the next business day. You can stop it before it goes. An instant payment goes at once, day or night, and has no cut-off. The bank check is pretend. No real check is printed or mailed. A pretend check clears after 3 business days. A transfer that comes back shows “Came back”.</p>
    <div className="tiles"><Tile label="Most for one bill payment" value={full(d.limits.each)} /><Tile label="Most in one day for a customer" value={full(d.limits.day)} note="Counts where each payment goes out" /><Tile label="Most to a brand new payee today" value={full(d.newPayee)} note="Above this, a second person must say yes" /><Tile label="Money out for a customer in a bank day" value={full(d.tellerLimit)} note="Wires, instant payments and bill pay together. Above this, a second person must say yes" /></div>
    <p className="say wait">Fraud warning: Send money only to people you know. A stranger who asks for money for a prize, a loan, a refund, a bill, or the police is a scammer. Money sent by instant payment cannot be taken back. Tell the customer to stop and call the bank.</p>
    <h2>Payees</h2>
    <p className="note">The name and routing number check is pretend. No outside company is called. A payee added today can get at most {full(d.newPayee)} from one person without a second person. A payee can be stopped.</p>
    <Act type="payee.add" title="Add a payee" fields={[
      { name: "customer", label: "Customer number, like C-00012" }, { name: "name", label: "Payee name" }, { name: "address", label: "Mailing address" },
      { name: "routing", label: "Bank routing number", value: "990000990" }, { name: "account", label: "Payee's account number" },
      { name: "type", label: "Account kind", kind: "choice", options: [["checking", "Checking"], ["savings", "Savings"]] },
    ]} />
    <Act type="payee.stop" title="Stop a payee" fields={[{ name: "payee", label: "Payee number, like P-0001" }, { name: "why", label: "Why" }]} button="Stop the payee" />
    <Act type="pay.setting" title="Change the new payee limit" shape={({ limit }) => ({ key: "new_payee_limit", cents: limit })} fields={[{ name: "limit", label: "Most one person can pay a new payee in a day", kind: "money" }]} />
    <Table heads={["Payee", "Customer", "Name", "Address", "Routing", "Account ends in", "Kind", "Name check", "State"]} rows={d.payees.map((p) => [p.id, p.customer_name, p.name, p.address, p.routing, p.account_last4, p.type === "savings" ? "Savings" : "Checking", p.check_name, p.status === "active" ? "Active" : `Stopped${p.stopped_why ? `: ${p.stopped_why}` : ""}`])} />
    <h2>Pay a bill or a friend</h2>
    <Act type="payment.send" title="Pay a bill or a friend" fields={[
      { name: "deposit", label: "Account to take the money from, like A-00001" },
      { name: "payee", label: "Payee", kind: "choice", options: payees.length ? payees : [["", "Add a payee first"]] },
      { name: "amount", label: "Amount", kind: "money" },
      { name: "way", label: "How it goes", kind: "choice", options: [["transfer", "Transfer (ACH, goes out tonight)"], ["instant", "Instant payment (at once, day or night)"], ["check", "Bank check in the mail (pretend)"]] },
      { name: "afterCutoff", label: `After the ${cut} cut-off (goes the next business day)`, kind: "check" },
      { name: "fraudOk", label: "For an instant payment: I read the fraud warning to the customer. Money sent cannot be taken back.", kind: "check" },
    ]} />
    <Act type="payment.stop" title="Stop a bill payment (before it goes, or clear one that did not go)" fields={[{ name: "payment", label: "Payment number, like B-0001" }, { name: "why", label: "Why" }]} />
    <h2>Monthly repeat payments</h2>
    <Act type="plan.add" title="Add a monthly repeat payment" fields={[
      { name: "deposit", label: "Account to take the money from, like A-00001" },
      { name: "payee", label: "Payee", kind: "choice", options: payees.length ? payees : [["", "Add a payee first"]] },
      { name: "amount", label: "Amount each month", kind: "money" },
      { name: "way", label: "How it goes", kind: "choice", options: [["transfer", "Transfer (ACH)"], ["instant", "Instant payment"], ["check", "Bank check in the mail (pretend)"]] },
      { name: "first", label: "First payment day, like 2026-10-01 (day 1 to 28)", kind: "date" },
      { name: "fraudOk", label: "For an instant payment: I read the fraud warning to the customer. Money sent cannot be taken back.", kind: "check" },
    ]} />
    <Act type="plan.stop" title="Stop a monthly repeat payment" fields={[{ name: "plan", label: "Repeat payment number, like R-0001" }]} />
    <Table heads={["Repeat", "Customer", "Payee", "Day of month", "Next due", ">Amount", "How", "State", "Account"]} rows={d.plans.map((p) => [p.id, p.customer_name, p.payee_name, p.day_of_month, date(p.next_due), full(p.amount), WAY[p.way] ?? p.way, p.status === "active" ? "Active" : "Stopped", <Account id={p.deposit} />])} />
    <h2>Bill payments that need a person</h2>
    <Table heads={["Payment", "Day", "Payee", ">Amount", "How", "State", "Goes or went", "Check or transfer", "Repeat", "Account", "Entry"]} rows={open.map(payRow)} />
    <h2>Payment history</h2>
    <Table heads={["Payment", "Day", "Payee", ">Amount", "How", "State", "Goes or went", "Check or transfer", "Repeat", "Account", "Entry"]} rows={d.payments.map(payRow)} />
    {d.payments.some((p) => p.check_text) && <><h2>Pretend bank checks</h2>{d.payments.filter((p) => p.check_text).map((p) => <details key={p.id}><summary>{p.check_no} to {p.payee_name}, {full(p.amount)}</summary><pre>{p.check_text}</pre></details>)}</>}
    {id && <p className="note">You opened {id}. Look for it in the lists above.</p>}
    <BackOffice />
  </>;
}

/* ---------- Words and pages ---------- */

const explain = (page: "wires" | "instant" | "bill-pay", _kind: Kind): Explainer => {
  const all: Record<"wires" | "instant" | "bill-pay", Explainer> = {
    wires: {
      what: "Wires that the bank sends to other banks and wires that come from other banks.",
      why: "A wire moves a large amount at once. One mistake can lose money for good. So the bank calls back on a number it knows, checks a blocked list, and asks a second person for big wires.",
      go: "Enter as a teller. Make a wire, then do the call-back check with the customer's phone number as another person. Then send it. Try a wire above the limit and see it wait for a manager.",
      words: [
        ["Wire", "Money sent from one bank to another bank, often the same day."],
        ["Call-back check", "A person calls back on a phone number the bank already has, to make sure the request is real. Another person than the one who typed the wire does it, and the number must have been on file for 30 days or more."],
        ["Fedwire", "The Federal Reserve's system for wires. Here it is pretend."],
        ["pacs.008", "The public message form that banks use to send a wire. This is a draft with the main fields only."],
        ["Blocked list", "A list of people and companies that a bank may not do business with. Here it is a pretend list of made-up names."],
        ["Cut-off", "The time of day after which a wire goes out on the next business day. The program has no clock, so staff tick the cut-off box."],
        ["Remittance transfer", "Sending money to a person in another country. Federal rules (12 CFR 1005 subpart B) need special notices. This bank does not offer it."],
      ],
    },
    instant: {
      what: "Money that goes from one bank to another in seconds, day or night, and requests that come in.",
      why: "Instant money is free in the account at once, so a mistake is hard to fix. The bank answers each incoming request fast, checks limits, and looks for fraud.",
      go: "Enter as the back office. Log an incoming request and say yes. Then enter as a teller and send one. Pick “No answer came” to see the not sure state, then ask for it back.",
      words: [
        ["Instant payment", "Money sent from one bank to another in seconds, day or night."],
        ["FedNow", "The Federal Reserve's instant payment network. Here it is pretend."],
        ["Not sure", "No answer came from the other bank in the time limit. The money left the account, but we do not know if it arrived."],
        ["Liquidity", "Money that is ready to pay right now. Here it is the money in the bank's Fed account."],
        ["Bank day", "The date the bank works on. A payment after the day close counts for the next bank day."],
      ],
    },
    "bill-pay": {
      what: "Payees, bills, and money sent to a friend, with repeat payments and a list of what happened.",
      why: "People pay the same bills every month. A cut-off and a stop button keep mistakes from going out. Limits stop one person from sending too much.",
      go: "Enter as a teller. Add a payee. Pay a bill by transfer, by instant payment, and by a pretend bank check. Try “after the cut-off” and then stop the payment before it goes.",
      words: [
        ["Payee", "A person or business that a customer pays."],
        ["Repeat payment", "A payment that goes again each month on the same day."],
        ["Bank check", "A check that the bank writes and mails for the customer. Here it is pretend."],
        ["ACH", "The network that carries most pay checks and bills between banks in the United States."],
        ["Cut-off", "The time of day after which a payment waits for the next business day."],
      ],
    },
  };
  return all[page];
};

const page = (id: "wires" | "instant" | "bill-pay", group: AreaPage["group"], name: string, asks: string, view: (p: { id: string }) => ReactNode): AreaPage => ({
  id, group, name, asks, who: SEE, explain: (k) => explain(id, k), view,
});

export default webArea({
  id: "payments",
  actions: {
    "wire.new": "Make a wire", "wire.callback": "Record a wire call-back check", "wire.stop": "Stop a wire before it is sent", "wire.send": "Send a wire", "wire.receive": "Receive a wire", "wire.sendBack": "Send back an unclear wire",
    "instant.receive": "Log an instant payment request", "instant.answer": "Answer an instant payment request", "instant.send": "Send an instant payment", "instant.recall": "Ask for an instant payment back",
    "payee.add": "Add a payee", "payee.stop": "Stop a payee", "payment.send": "Pay a bill or a friend", "payment.stop": "Stop a bill payment", "plan.add": "Add a monthly repeat payment", "plan.stop": "Stop a monthly repeat payment", "pay.setting": "Change a payment limit",
  },
  pages: [
    page("wires", "Money that moves", "Wires", "How does the bank send and receive wires, and stay safe?", Wires),
    page("instant", "Money that moves", "Instant payments", "How does the bank send and receive money in seconds?", Instant),
    page("bill-pay", "Money that moves", "Bill pay", "How do customers pay bills and send money to people?", BillPay),
  ],
});
