// Screens for cash: the window, drawers and the vault, bank checks, and safe deposit boxes.
import { useReasoned } from "../pages.tsx";
import { useState } from "react";
import type { ReactNode } from "react";
import { call, date, full, newKey, useData } from "../api.ts";
import type { Outcome } from "../api.ts";
import { Act, Load, Table, Tile, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";
import type { AreaPage } from "../registry.ts";
import type { Explainer, Kind } from "../words.ts";
import "./cash.css";

const WHO = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
const DENOMS: [string, string][] = [["10000", "$100"], ["5000", "$50"], ["2000", "$20"], ["1000", "$10"], ["500", "$5"], ["200", "$2"], ["100", "$1 bill"], ["50", "50¢"], ["25", "25¢"], ["10", "10¢"], ["5", "5¢"], ["1", "1¢"]];
type CountText = Record<string, string>;
const toCounts = (c: CountText): Record<string, number> => Object.fromEntries(Object.entries(c).filter(([, v]) => v.trim() !== "" && Number(v) > 0).map(([k, v]) => [k, Number(v)]));

function useCmd(): { say: { cls: string; text: string } | null; busy: boolean; run: (type: string, input: object) => Promise<void> } {
  const app = useApp(), [busy, setBusy] = useState(false), [say, setSay] = useState<{ cls: string; text: string } | null>(null);
  const run = async (type: string, input: object): Promise<void> => {
    setBusy(true); setSay(null);
    try {
      const o = await call<Outcome>(app.url("commands"), { key: newKey(), type, input });
      setSay(o.status === "done" ? { cls: "", text: "Done." } : o.status === "waiting" ? { cls: "wait", text: `It waits for a second person. ${o.why ?? ""}` } : { cls: "fail", text: `Not done. ${o.error ?? ""}` });
      if (o.status === "done") app.changed();
    } catch (e) { setSay({ cls: "fail", text: (e as Error).message }); }
    setBusy(false);
  };
  return { say, busy, run };
}
const Say = ({ say }: { say: { cls: string; text: string } | null }): ReactNode => (say ? <p className={`say ${say.cls}`} role={say.cls === "fail" ? "alert" : "status"}>{say.text}</p> : null);

function CountInputs({ counts, set, id }: { counts: CountText; set: (c: CountText) => void; id: string }): ReactNode {
  const total = DENOMS.reduce((t, [c]) => t + (Number(counts[c] ?? "0") || 0) * Number(c), 0);
  return <div className="counts">{DENOMS.map(([c, label]) => <label key={c}>{label}<input id={`${id}-${c}`} inputMode="numeric" value={counts[c] ?? ""} onChange={(e) => set({ ...counts, [c]: e.target.value })} autoComplete="off" /></label>)}<p className="note">Total: {full(total)}</p></div>;
}
const countText = (c: Record<string, number> | null | undefined): string => DENOMS.filter(([d]) => (c?.[d] ?? 0) > 0).map(([d, label]) => `${c![d]} × ${label}`).join(", ");

interface DrawerRow { id: string; branch: string; branch_name: string; teller: string; teller_name: string; limit_cents: number; balance: number; session: number | null; open_day: string | null; open_total: number | null }
interface Branch { id: string; name: string; address: string | null }
interface StaffRow { id: string; name: string; role: string; branch: string | null; branch_name: string | null }
interface PendingCount { id: number; day: string; asked_by: string; asked_name: string; surprise: boolean; note: string | null }
interface DoneCount { id: number; day: string; asked_name: string; surprise: boolean; status: string; total: number; counts: Record<string, number>; confirmed_day: string | null; confirmed_name: string | null; confirmed_total: number | null; confirmed_counts: Record<string, number> | null; book_total: number | null; difference: number | null; mismatch: number | null }
interface SessionRow { id: number; drawer: string; day: string; status: string; open_total: number; close_total: number | null; expected: number | null; over_short: number | null; reason: string | null; teller_name: string; signed_name: string | null; branch_name: string }
interface MoveRow { id: number; day: string; drawer: string; branch_name: string; way: string; amount: number; reason: string; made_name: string; second_name: string | null }
interface OrderRow { id: string; way: string; day: string; branch_name: string; amount: number; bags: string[]; courier: string; sig1_name: string; sig2_name: string; status: string; arrive_day: string | null; arrived_amount: number | null; note: string | null }
interface CaseRow { id: number; order_id: string; day: string; difference: number; kind: string; status: string; note: string | null; close_note: string | null; close_name: string | null }
interface MachineRow { id: string; branch_name: string; name: string; kind: string; limit_cents: number; balance: number }
interface DropRow { id: number; day: string; branch_name: string; bag: string; customer_name: string | null; last4: string; declared: number; status: string; open_day: string | null; counted: number | null; difference: number | null; opened_name: string | null; second_name: string | null }
interface CashData {
  day: string; bank: string; branches: Branch[]; drawers: DrawerRow[]; sessions: SessionRow[]; vault: number; vaultLimit: number;
  countPending: PendingCount[]; countDone: DoneCount[]; moves: MoveRow[]; orders: OrderRow[]; cases: CaseRow[];
  machines: MachineRow[]; machineLoads: { id: number; machine: string; day: string; amount: number; staff_name: string }[];
  machineCounts: { id: number; machine: string; day: string; counted: number; expected: number; difference: number; reason: string | null; staff_name: string }[];
  drops: DropRow[]; settings: { name: string; cents: number }[]; staff: StaffRow[];
}

function DrawerOpenForm({ drawers }: { drawers: DrawerRow[] }): ReactNode {
  const [pick, setPick] = useState(""), [counts, setCounts] = useState<CountText>({}), { say, busy, run } = useCmd();
  const id = pick || drawers.find((d) => !d.session)?.id || drawers[0]?.id || "";
  return <details className="act"><summary>Open a drawer with a count</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void run("drawer.open", { drawer: id, counts: toCounts(counts) }); }}>
    <label>Drawer<select value={id} onChange={(e) => setPick(e.target.value)}>{drawers.map((d) => <option key={d.id} value={d.id}>{d.id}, {d.branch_name}, {d.teller_name}{d.session ? " (open)" : ""}</option>)}</select></label>
    <CountInputs counts={counts} set={setCounts} id="open" /><button className="go" disabled={busy}>{busy ? "Working…" : "Open the drawer"}</button><Say say={say} />
  </form></details>;
}
function DrawerCloseForm({ drawers }: { drawers: DrawerRow[] }): ReactNode {
  const open = drawers.filter((d) => d.session), [pick, setPick] = useState(""), [counts, setCounts] = useState<CountText>({}), [reason, setReason] = useState(""), { say, busy, run } = useCmd();
  const id = pick || open[0]?.id || "";
  return <details className="act"><summary>Close a drawer with a count</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void run("drawer.close", { drawer: id, counts: toCounts(counts), ...(reason.trim() ? { reason: reason.trim() } : {}) }); }}>
    <label>Open drawer<select value={id} onChange={(e) => setPick(e.target.value)}>{open.map((d) => <option key={d.id} value={d.id}>{d.id}, {d.teller_name}, books say {full(d.balance)}</option>)}</select></label>
    <CountInputs counts={counts} set={setCounts} id="close" /><label>Why it is over or short<input value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" /></label>
    <button className="go" disabled={busy}>{busy ? "Working…" : "Close the drawer"}</button><Say say={say} />
  </form></details>;
}
function VaultCountForm(): ReactNode {
  const [counts, setCounts] = useState<CountText>({}), [surprise, setSurprise] = useState(false), [note, setNote] = useState(""), { say, busy, run } = useCmd();
  return <details className="act"><summary>Count the vault</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void run("vault.count", { counts: toCounts(counts), surprise, ...(note.trim() ? { note: note.trim() } : {}) }); }}>
    <CountInputs counts={counts} set={setCounts} id="vc" /><label className="check"><input type="checkbox" checked={surprise} onChange={(e) => setSurprise(e.target.checked)} />A surprise count</label>
    <label>Note<input value={note} onChange={(e) => setNote(e.target.value)} autoComplete="off" /></label><button className="go" disabled={busy}>{busy ? "Working…" : "Record my count"}</button><Say say={say} />
  </form></details>;
}
function VaultConfirmForm({ pending }: { pending: PendingCount[] }): ReactNode {
  const [pick, setPick] = useState(""), [counts, setCounts] = useState<CountText>({}), { say, busy, run } = useCmd();
  const id = pick || (pending[0] ? String(pending[0].id) : "");
  return <details className="act"><summary>Confirm a vault count with your own numbers</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void run("vault.confirm", { count: Number(id), counts: toCounts(counts) }); }}>
    <label>Count to confirm<select value={id} onChange={(e) => setPick(e.target.value)}>{pending.map((k) => <option key={k.id} value={k.id}>Count {k.id}, {date(k.day)}, by {k.asked_name}{k.surprise ? ", surprise" : ""}</option>)}</select></label>
    <p className="note">Enter your own counts first. The first person's numbers are not shown to you.</p>
    <CountInputs counts={counts} set={setCounts} id="vcf" /><button className="go" disabled={busy}>{busy ? "Working…" : "Confirm the count"}</button><Say say={say} />
  </form></details>;
}
function MachineCountForm({ machines }: { machines: MachineRow[] }): ReactNode {
  const [pick, setPick] = useState(""), [counts, setCounts] = useState<CountText>({}), [reason, setReason] = useState(""), { say, busy, run } = useCmd();
  const id = pick || machines[0]?.id || "";
  return <details className="act"><summary>Count a machine</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void run("machine.count", { machine: id, counts: toCounts(counts), ...(reason.trim() ? { reason: reason.trim() } : {}) }); }}>
    <label>Machine<select value={id} onChange={(e) => setPick(e.target.value)}>{machines.map((m) => <option key={m.id} value={m.id}>{m.id}, {m.name}, books say {full(m.balance)}</option>)}</select></label>
    <CountInputs counts={counts} set={setCounts} id="mc" /><label>Why it is over or short<input value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" /></label>
    <button className="go" disabled={busy}>{busy ? "Working…" : "Count the machine"}</button><Say say={say} />
  </form></details>;
}

function Cash(): ReactNode {
  const { data: d, error } = useBank<CashData>("cash");
  if (!d) return <Load error={error} />;
  const branchOpts: [string, string][] = d.branches.map((b) => [b.id, `${b.id}, ${b.name}`]);
  const openDrawers = d.drawers.filter((x) => x.session), shipped = d.orders.filter((o) => o.status === "shipped" && o.way !== "out"), shippedOut = d.orders.filter((o) => o.status === "shipped" && o.way === "out"), openCases = d.cases.filter((c) => c.status === "open"), waits = d.drops.filter((x) => x.status === "waiting");
  const over = d.vault > d.vaultLimit;
  const settings: Record<string, number> = Object.fromEntries(d.settings.map((s) => [s.name, s.cents]));
  return <>
    <div className="tiles"><Tile label="Cash in the vault" value={full(d.vault)} note={over ? `ABOVE the limit of ${full(d.vaultLimit)}` : `Limit ${full(d.vaultLimit)}`} /><Tile label="Open drawers" value={String(openDrawers.length)} /><Tile label="Money on the way" value={full(d.orders.filter((o) => o.status === "shipped").reduce((t, o) => t + o.amount, 0))} /><Tile label="Open cases" value={String(openCases.length)} /></div>
    {over && <p className="say wait">The vault holds {full(d.vault)}, above its limit of {full(d.vaultLimit)}.</p>}

    <h2>Branches</h2>
    <Table heads={["Branch", "Name", "Address", ">Drawers"]} rows={d.branches.map((br) => [br.id, br.name, br.address ?? "", d.drawers.filter((x) => x.branch === br.id).length])} />
    <Act type="branch.add" title="Add a branch" fields={[{ name: "name", label: "Name" }, { name: "address", label: "Address", optional: true }]} />
    <Act type="branch.head" title="Choose the head office (it keeps the bank's own books)" fields={[{ name: "branch", label: "Branch", kind: "choice", options: branchOpts }]} />
    <Act type="branch.staff" title="Put a staff member at a branch" fields={[{ name: "staff", label: "Staff member", kind: "choice", options: d.staff.map((s) => [s.id, `${s.name} (${s.branch_name ?? "no branch"})`]) }, { name: "branch", label: "Branch", kind: "choice", options: branchOpts }]} />
    <Act type="branch.customer" title="Set a customer's home branch" fields={[{ name: "customer", label: "Customer number, like C-00012" }, { name: "branch", label: "Branch", kind: "choice", options: branchOpts }]} />

    <h2>Drawers</h2>
    <Table heads={["Drawer", "Branch", "Teller", "State", ">Books say", ">Limit"]} rows={d.drawers.map((x) => [x.id, x.branch_name, x.teller_name, x.session ? `Open since ${date(x.open_day)}` : "Closed", full(x.balance), full(x.limit_cents)])} />
    <Act type="drawer.add" title="Add a teller drawer" fields={[{ name: "teller", label: "Staff member", kind: "choice", options: d.staff.map((s) => [s.id, s.name]) }, { name: "branch", label: "Branch", kind: "choice", options: branchOpts }, { name: "limit", label: "Drawer limit", kind: "money", optional: true }]} />
    <DrawerOpenForm drawers={d.drawers} />
    <DrawerCloseForm drawers={d.drawers} />
    <h3>Drawer days</h3>
    <Table heads={["Day", "Drawer", "Branch", "Teller", "State", ">Started", ">Counted", ">Books say", ">Over or short", "Why", "Signed by"]} rows={d.sessions.map((s) => [date(s.day), s.drawer, s.branch_name, s.teller_name, s.status, full(s.open_total), s.close_total === null ? "" : full(s.close_total), s.expected === null ? "" : full(s.expected), s.over_short === null ? "" : full(s.over_short), s.reason ?? "", s.signed_name ?? ""])} />

    <h2>The vault</h2>
    <p>Vault balance: <b>{full(d.vault)}</b>. The limit is {full(d.vaultLimit)}.</p>
    <VaultCountForm />
    <VaultConfirmForm pending={d.countPending} />
    <h3>Counts that are finished</h3>
    <Table heads={["Number", "Day", "Surprise", "State", "First count", "Second count", ">Counted", ">Books say", ">Over or short"]} rows={d.countDone.map((k) => [k.id, date(k.day), k.surprise ? "Yes" : "No", k.status === "confirmed" ? "Confirmed" : "The two counts differ", k.confirmed_name ? countText(k.counts) : "", k.confirmed_name ? countText(k.confirmed_counts) : "", full(k.confirmed_total ?? k.total), k.book_total === null ? "" : full(k.book_total), k.status === "confirmed" ? full(k.difference ?? 0) : `counts differ by ${full(k.mismatch ?? 0)}`])} />
    <VaultMoveForm drawers={openDrawers} />
    <h3>Vault moves</h3>
    <Table heads={["Number", "Day", "Drawer", "Way", ">Amount", "Why", "Asked by", "Confirmed by"]} rows={d.moves.map((m) => [m.id, date(m.day), m.drawer, m.way === "to_vault" ? "Drawer to vault" : "Vault to drawer", full(m.amount), m.reason, m.made_name, m.second_name ?? ""])} />

    <h2>Cash orders and shipments (with the Federal Reserve, pretend)</h2>
    <Act type="cash.order" title="Order cash" fields={[{ name: "branch", label: "Branch", kind: "choice", options: branchOpts }, { name: "amount", label: "Amount", kind: "money" }, { name: "bags", label: "Bag numbers, separated by commas", value: "BAG-1" }, { name: "courier", label: "Courier's name", value: "Practice Courier (pretend)" }, { name: "note", label: "Note", optional: true }]} shape={({ bags, ...x }) => ({ ...x, bags: String(bags).split(",").map((s) => s.trim()).filter(Boolean) })} />
    <Act type="cash.arrive" title="Count cash that arrived" fields={[{ name: "order", label: "Order", kind: "choice", options: shipped.map((o) => [o.id, `${o.id}, ordered ${full(o.amount)} on ${date(o.day)}`]) }, { name: "amount", label: "Amount that arrived", kind: "money" }, { name: "note", label: "Note", optional: true }]} />
    <Act type="cash.ship" title="Ship surplus cash to the Federal Reserve (two people)" fields={[{ name: "branch", label: "Branch", kind: "choice", options: branchOpts }, { name: "amount", label: "Amount", kind: "money" }, { name: "bags", label: "Bag numbers, separated by commas", value: "BAG-1" }, { name: "courier", label: "Courier's name", value: "Practice Courier (pretend)" }, { name: "note", label: "Note", optional: true }]} shape={({ bags, ...x }) => ({ ...x, bags: String(bags).split(",").map((s) => s.trim()).filter(Boolean) })} />
    <Act type="cash.confirm" title="Record what the Federal Reserve confirmed for shipped cash" fields={[{ name: "order", label: "Shipment", kind: "choice", options: shippedOut.map((o) => [o.id, `${o.id}, sent ${full(o.amount)} on ${date(o.day)}`]) }, { name: "amount", label: "Amount the Federal Reserve confirmed", kind: "money" }, { name: "note", label: "Note", optional: true }]} />
    <Act type="cash.ship.undo" title="Cancel a shipment that is still on the way (two people)" fields={[{ name: "order", label: "Shipment", kind: "choice", options: shippedOut.map((o) => [o.id, `${o.id}, sent ${full(o.amount)} on ${date(o.day)}`]) }, { name: "why", label: "Why" }]} />
    <Act type="cash.case" title="Close a cash difference case" fields={[{ name: "case", label: "Case", kind: "number", optional: true, value: openCases[0] ? String(openCases[0].id) : "" }, { name: "note", label: "What was found" }]} />
    <h3>Orders and shipments</h3>
    <Table heads={["Order", "Way", "Day", "Branch", ">Amount", "Bags", "Courier", "First signature", "Second signature", "State", ">Arrived or confirmed"]} rows={d.orders.map((o) => [o.id, o.way === "out" ? "To the Federal Reserve" : "From the Federal Reserve", date(o.day), o.branch_name, full(o.amount), Array.isArray(o.bags) ? o.bags.join(", ") : String(o.bags), o.courier, o.sig1_name, o.sig2_name, o.status === "cancelled" ? "Cancelled" : o.status === "shipped" ? "On the way" : o.way === "out" ? `Confirmed ${date(o.arrive_day)}` : `Arrived ${date(o.arrive_day)}`, o.arrived_amount === null ? "" : full(o.arrived_amount)])} />
    <h3>Cases</h3>
    <Table heads={["Case", "Order", "Day", "Kind", ">Difference", "State", "Note", "Closed by"]} rows={d.cases.map((c) => [c.id, c.order_id, date(c.day), c.kind, full(c.difference), c.status, c.close_note ?? c.note ?? "", c.close_name ?? ""])} />

    <h2>Cash machines and coin machines</h2>
    <Table heads={["Machine", "Branch", "Name", "Kind", ">Books say", ">Limit"]} rows={d.machines.map((m) => [m.id, m.branch_name, m.name, m.kind === "coin" ? "Coin" : "Cash machine", full(m.balance), full(m.limit_cents)])} />
    <Act type="machine.add" title="Add a cash machine or coin machine" fields={[{ name: "branch", label: "Branch", kind: "choice", options: branchOpts }, { name: "name", label: "Name" }, { name: "kind", label: "Kind", kind: "choice", options: [["atm", "Cash machine"], ["coin", "Coin machine"]] }, { name: "limit", label: "Limit", kind: "money", optional: true }]} />
    <Act type="machine.load" title="Load cash into a machine" fields={[{ name: "machine", label: "Machine", kind: "choice", options: d.machines.map((m) => [m.id, `${m.id}, ${m.name}`]) }, { name: "amount", label: "Amount", kind: "money" }]} />
    <MachineCountForm machines={d.machines} />
    <h3>Loads</h3>
    <Table heads={["Number", "Machine", "Day", ">Amount", "Staff"]} rows={d.machineLoads.map((l) => [l.id, l.machine, date(l.day), full(l.amount), l.staff_name])} />
    <h3>Counts</h3>
    <Table heads={["Number", "Machine", "Day", ">Counted", ">Books say", ">Difference", "Why", "Staff"]} rows={d.machineCounts.map((c) => [c.id, c.machine, date(c.day), full(c.counted), full(c.expected), full(c.difference), c.reason ?? "", c.staff_name])} />

    <h2>Night drops</h2>
    <Act type="nightdrop.drop" title="Record a night drop bag" fields={[{ name: "branch", label: "Branch", kind: "choice", options: branchOpts }, { name: "bag", label: "Bag number" }, { name: "customer", label: "Customer number, like C-00012", optional: true }, { name: "deposit", label: "Account, like A-00012" }, { name: "amount", label: "Amount on the slip", kind: "money" }, { name: "note", label: "Note", optional: true }]} />
    <Act type="nightdrop.open" title="Open a night drop bag (two people)" fields={[{ name: "drop", label: "Bag", kind: "choice", options: waits.map((x) => [String(x.id), `${x.id}, ${x.bag}, ${full(x.declared)} declared`]) }, { name: "amount", label: "Amount counted", kind: "money" }, { name: "note", label: "Note", optional: true }]} />
    <Table heads={["Bag", "Day", "Branch", "Customer", "Account ends in", ">Declared", "State", ">Counted", ">Difference", "Opened by", "Second person"]} rows={d.drops.map((n) => [n.id, date(n.day), n.branch_name, n.customer_name ?? "", n.last4, full(n.declared), n.status === "waiting" ? "Waits to be opened" : `Opened ${date(n.open_day)}`, n.counted === null ? "" : full(n.counted), n.difference === null ? "" : full(n.difference), n.opened_name ?? "", n.second_name ?? ""])} />

    <h2>Limits</h2>
    <p className="note">Vault limit: {full(d.vaultLimit)}. Over or short that needs a manager: {full(settings["over_short_sign"] ?? 5000)}. Late safe box fee: {full(settings["box_late_fee"] ?? 2000)}. A drawer can have its own limit.</p>
    <Act type="cash.setting" title="Change a cash limit" fields={[{ name: "name", label: "Limit", kind: "choice", options: [["vault_limit", "Vault limit"], ["over_short_sign", "Over or short that needs a manager"], ["box_late_fee", "Late safe box fee"], ["drawer_limit", "New drawer limit"]] }, { name: "cents", label: "Amount", kind: "money" }]} />
  </>;
}
function VaultMoveForm({ drawers }: { drawers: DrawerRow[] }): ReactNode {
  if (!drawers.length) return <p className="note">Open a drawer to move cash between it and the vault.</p>;
  return <Act type="vault.move" title="Move cash between the vault and a drawer (two people)" fields={[{ name: "drawer", label: "Drawer", kind: "choice", options: drawers.map((d) => [d.id, `${d.id}, ${d.teller_name}`]) }, { name: "way", label: "Direction", kind: "choice", options: [["to_vault", "From the drawer to the vault"], ["to_drawer", "From the vault to the drawer"]] }, { name: "amount", label: "Amount", kind: "money" }, { name: "reason", label: "Why" }]} />;
}

interface ReceiptLine { id: number; day: string; at: string; what: string; amount: number; last4: string | null; holds: { on: string; amount: number }[]; branch_name: string | null; teller_name: string }
interface WindowData { day: string; bank: string; branch: { branch: string; name: string } | null; drawer: { id: string; limit_cents: number; session: number; open_total: number } | null; receipts: ReceiptLine[] }
interface ReceiptFull extends Omit<ReceiptLine, "id"> { id: number; kind: string | null; lines: { what: string; amount: number; last4: string | null }[] | null; customer_name: string | null; bank: string }
function ReceiptView({ id }: { id: string }): ReactNode {
  const { go } = useApp(), { data: r, ask } = useReasoned<ReceiptFull>(`window/receipt/${id}`, `receipt-${id}`);
  if (!r) return ask;
  const time = new Date(r.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return <><button className="back no-print" onClick={() => go("window")}>Back to the window</button>
    <article className="receipt-print">
      <h2>{r.bank}</h2><p>{r.branch_name ?? "Main branch"}</p>
      <dl className="facts"><div><dt>Day</dt><dd>{date(r.day)}</dd></div><div><dt>Time</dt><dd>{time}</dd></div><div><dt>Teller</dt><dd>{r.teller_name}</dd></div><div><dt>Customer</dt><dd>{r.customer_name ?? ""}</dd></div><div><dt>Account ends in</dt><dd>{r.last4 ?? "cash"}</dd></div><div><dt>What</dt><dd>{r.what}</dd></div><div><dt>Amount</dt><dd>{full(r.amount)}</dd></div></dl>
      {r.lines && r.lines.length > 0 && <Table heads={["Step", "Account ends in", ">Amount"]} rows={r.lines.map((l) => [l.what, l.last4 ?? "cash", full(l.amount)])} />}
      {r.holds.length > 0 && <><h3>Money on hold</h3><Table heads={["Free on", ">Amount"]} rows={r.holds.map((h) => [date(h.on), full(h.amount)])} /></>}
      <p className="note">Keep this receipt. Only the last four digits of the account are printed.</p>
    </article>
    <p className="no-print"><button className="go" onClick={() => window.print()}>Print this receipt</button></p>
  </>;
}
const visitFields: Field[] = [
  { name: "customer", label: "Customer number, like C-00012" }, { name: "account", label: "Account number, like A-00012" },
  { name: "cashIn", label: "Cash in", kind: "money", optional: true }, { name: "checkIn", label: "Check in", kind: "money", optional: true }, { name: "checkNo", label: "Number on that check", optional: true },
  { name: "withdraw", label: "Cash out", kind: "money", optional: true }, { name: "cashbackCheck", label: "Check for cash back", kind: "money", optional: true }, { name: "cashbackNo", label: "Number on that check", optional: true },
  { name: "cashBack", label: "Cash back from that check", kind: "money", optional: true }, { name: "loan", label: "Loan number, like L-0001", optional: true },
  { name: "loanPay", label: "Loan payment from the account", kind: "money", optional: true }, { name: "buyAmount", label: "Buy a bank check or money order for", kind: "money", optional: true },
  { name: "buyKind", label: "Kind to buy", kind: "choice", options: [["bank_check", "Bank check"], ["money_order", "Money order"]] },
  { name: "buyFrom", label: "Pay for it from", kind: "choice", options: [["account", "The account"], ["cash", "Cash"]] },
  { name: "payee", label: "Pay it to", optional: true }, { name: "buyerName", label: "Buyer's name (if not the customer)", optional: true },
  { name: "buyerAddress", label: "Buyer's address (for a cash sale)", optional: true }, { name: "buyerBorn", label: "Buyer's date of birth (for a cash sale)", kind: "date", optional: true },
  { name: "idKind", label: "Kind of ID, such as Colorado driver license", optional: true }, { name: "idNumber", label: "ID number (for a cash sale of $3,000 or more)", optional: true },
];
const visitShape = (x: Record<string, unknown>): object => {
  const s = x as Record<string, string | number | undefined>, steps: object[] = [];
  const account = String(s["account"] ?? ""), customer = String(s["customer"] ?? "");
  if (s["cashbackCheck"] && !s["cashBack"]) throw new Error("Write how much cash back you want from the check.");
  if (s["cashBack"] && !s["cashbackCheck"]) throw new Error("Write the amount of the check for cash back.");
  if (s["loan"] && !s["loanPay"]) throw new Error("Write how much to pay on the loan.");
  if (s["loanPay"] && !s["loan"]) throw new Error("Write the loan number.");
  const payee = String(s["payee"] ?? "").trim();
  if (s["buyAmount"] && !payee) throw new Error("Write who the check is paid to.");
  if (s["cashIn"]) steps.push({ type: "cash.in", deposit: account, amount: s["cashIn"] });
  if (s["checkIn"]) steps.push({ type: "check.in", deposit: account, amount: s["checkIn"], ...(s["checkNo"] ? { number: s["checkNo"] } : {}) });
  if (s["withdraw"]) steps.push({ type: "cash.out", deposit: account, amount: s["withdraw"] });
  if (s["cashbackCheck"] && s["cashBack"]) steps.push({ type: "cashback", deposit: account, amount: s["cashbackCheck"], back: s["cashBack"], ...(s["cashbackNo"] ? { number: s["cashbackNo"] } : {}) });
  if (s["loan"] && s["loanPay"]) steps.push({ type: "loan.pay", loan: s["loan"], amount: s["loanPay"], from: account });
  if (s["buyAmount"]) steps.push({ type: "bankcheck.sell", kind: s["buyKind"] ?? "bank_check", amount: s["buyAmount"], from: s["buyFrom"] === "cash" ? "cash" : account, payee, buyer: customer, ...(s["buyerName"] ? { buyerName: s["buyerName"] } : {}), ...(s["buyerAddress"] ? { buyerAddress: s["buyerAddress"] } : {}), ...(s["buyerBorn"] ? { buyerBorn: s["buyerBorn"] } : {}), ...(s["idKind"] ? { idKind: s["idKind"] } : {}), ...(s["idNumber"] ? { idNumber: s["idNumber"] } : {}) });
  return { customer, steps };
};
function Window({ id }: { id: string }): ReactNode {
  const { go } = useApp(), { data: d, error } = useBank<WindowData>("window");
  if (id) return <ReceiptView id={id} />;
  if (!d) return <Load error={error} />;
  return <>
    <div className="tiles"><Tile label="Bank day" value={date(d.day)} /><Tile label="Your branch" value={d.branch?.name ?? "Main branch"} /><Tile label="Your drawer" value={d.drawer ? d.drawer.id : "None open"} note={d.drawer ? `Started with ${full(d.drawer.open_total)}` : "Open a drawer on the Drawers page first"} /><Tile label="Receipts shown" value={String(d.receipts.length)} /></div>
    <Act type="visit.do" title="One customer visit with several steps" button="Run the visit" fields={visitFields} shape={visitShape} />
    <p className="note">Fill in only the steps you want. They run as one unit: all work, or the whole visit is refused. One receipt is made and appears at the top below.</p>
    <h2>Receipts</h2>
    <Table heads={["Receipt", "Day", "What", "Teller", "Branch", "Account ends in", ">Amount"]} rows={d.receipts.map((r) => [<button className="link" onClick={() => go("window", String(r.id))}>{r.id}</button>, date(r.day), r.what, r.teller_name, r.branch_name ?? "Main branch", r.last4 ?? "cash", full(r.amount)])} />
  </>;
}

interface CheckLine { number: string; kind: string; day: string; amount: number; payee: string; buyer_name: string; last4: string | null; status: string; wait_until: string | null; unclaimed_day: string | null; branch_name: string | null; teller_name: string | null }
interface LogLine { id: number; day: string; name: string; address: string | null; born: string | null; id_kind: string | null; id_last4: string | null; checks: { number: string; kind: string; amount: number }[]; total: number; made_name: string | null }
interface BankChecksData { day: string; bank: string; unpaid: CheckLine[]; all: CheckLine[]; unclaimed: CheckLine[]; log: LogLine[] }
interface CheckFull extends CheckLine { bank: string; buyer_full: string | null; void_day: string | null; void_why: string | null; paid_day: string | null }
function CheckView({ number }: { number: string }): ReactNode {
  const { go } = useApp(), { data: c, ask } = useReasoned<CheckFull>(`bank-checks/${number}`, `check-${number}`);
  if (!c) return ask;
  return <><button className="back no-print" onClick={() => go("bank-checks")}>Back to bank checks</button>
    <article className="check-print">
      <h2>{c.bank}</h2>
      <p className="note">{c.kind === "money_order" ? "Money order" : "Bank check"} number {c.number}</p>
      <dl className="facts"><div><dt>Date</dt><dd>{date(c.day)}</dd></div><div><dt>Pay to the order of</dt><dd>{c.payee}</dd></div><div><dt>Amount</dt><dd>{full(c.amount)}</dd></div><div><dt>Buyer</dt><dd>{c.buyer_name}</dd></div><div><dt>Branch</dt><dd>{c.branch_name ?? "Main branch"}</dd></div></dl>
      {c.status === "void" && <p><b>VOID</b> {c.void_why}</p>}
      {c.status === "paid" && <p>Paid on {date(c.paid_day)}.</p>}
      {c.status === "lost" && <p>Reported lost. The waiting time ends {date(c.wait_until)}.</p>}
      <p className="sign">Signature: ______________________________</p>
    </article>
    <p className="no-print"><button className="go" onClick={() => window.print()}>Print this check</button></p>
  </>;
}
const STATUS_NAME: Record<string, string> = { issued: "Unpaid", paid: "Paid", void: "Void", lost: "Lost, waiting", claimed: "Paid to claimant", unclaimed: "On the unclaimed list" };
function BankChecks({ id }: { id: string }): ReactNode {
  const { go } = useApp(), { data: d, error } = useBank<BankChecksData>("bank-checks");
  if (id) return <CheckView number={id} />;
  if (!d) return <Load error={error} />;
  const unpaidOpts: [string, string][] = d.unpaid.map((c) => [c.number, `${c.number}, ${full(c.amount)}, ${c.payee}`]);
  const checkFields: Field[] = [{ name: "kind", label: "Kind", kind: "choice", options: [["bank_check", "Bank check"], ["money_order", "Money order"]] }, { name: "amount", label: "Amount", kind: "money" }, { name: "from", label: "Pay from cash, or an account like A-00012", value: "cash" }, { name: "payee", label: "Pay to the order of" }, { name: "buyer", label: "Customer number, like C-00012", optional: true }, { name: "buyerName", label: "Buyer's name", optional: true }, { name: "buyerAddress", label: "Buyer's address", optional: true }, { name: "buyerBorn", label: "Buyer's date of birth", kind: "date", optional: true }, { name: "idKind", label: "Kind of ID", optional: true }, { name: "idNumber", label: "ID number", optional: true }];
  return <>
    <p className="note">A cash sale of a bank check or money order from $3,000 to $10,000 needs the buyer's name, address, date of birth and ID. The log below keeps only the last four digits of the ID.</p>
    <Act type="bankcheck.sell" title="Sell a bank check or money order" fields={checkFields} />
    <h2>Unpaid checks and money orders</h2>
    <Table heads={["Number", "Kind", "Day", "Payee", "Buyer", "Account ends in", ">Amount", "State", ""]} rows={d.unpaid.map((c) => [c.number, c.kind === "money_order" ? "Money order" : "Bank check", date(c.day), c.payee, c.buyer_name, c.last4 ?? "cash", full(c.amount), c.status === "lost" ? `Lost, waiting until ${date(c.wait_until)}` : STATUS_NAME[c.status] ?? c.status, <button className="link" onClick={() => go("bank-checks", c.number)}>Print view</button>])} />
    <Act type="bankcheck.pay" title="Pay one from the check file" fields={[{ name: "number", label: "Check", kind: "choice", options: unpaidOpts }, { name: "amount", label: "Amount", kind: "money" }]} />
    <Act type="bankcheck.void" title="Void a check (two people)" fields={[{ name: "number", label: "Check", kind: "choice", options: unpaidOpts }, { name: "why", label: "Why" }]} />
    <Act type="bankcheck.lost" title="Report a check lost" fields={[{ name: "number", label: "Check", kind: "choice", options: unpaidOpts }, { name: "why", label: "Why", optional: true }]} />
    <Act type="bankcheck.claim" title="Pay a lost check to the claimant (two people)" fields={[{ name: "number", label: "Lost check", kind: "choice", options: d.all.filter((c) => c.status === "lost").map((c) => [c.number, `${c.number}, ${full(c.amount)}, waiting until ${date(c.wait_until)}`]) }]} />
    <h2>Log of cash sales, $3,000 or more</h2>
    <Table heads={["Number", "Day", "Buyer", "Address", "Born", "ID", "Check numbers", ">Total"]} rows={d.log.map((l) => [l.id, date(l.day), l.name, l.address ?? "", date(l.born), `${l.id_kind ?? ""} ends in ${l.id_last4 ?? ""}`, l.checks.map((c) => c.number).join(", "), full(l.total)])} />
    <h2>On the unclaimed list</h2>
    <Table heads={["Number", "Kind", "Day", "Payee", ">Amount", "Since"]} rows={d.unclaimed.map((c) => [c.number, c.kind === "money_order" ? "Money order" : "Bank check", date(c.day), c.payee, full(c.amount), date(c.unclaimed_day)])} />
    <h2>All checks and money orders</h2>
    <Table heads={["Number", "Kind", "Day", "Payee", ">Amount", "State", ""]} rows={d.all.map((c) => [c.number, c.kind === "money_order" ? "Money order" : "Bank check", date(c.day), c.payee, full(c.amount), STATUS_NAME[c.status] ?? c.status, <button className="link" onClick={() => go("bank-checks", c.number)}>Print view</button>])} />
  </>;
}

interface BoxRow { id: string; branch: string; branch_name: string; size: string; rent: number; status: string; renter: string | null; renter_name: string | null; rent_through: string | null; keys: number; joint: { id: string; name: string }[]; last_open: string | null; opens: number; late: boolean }
interface BoxesData {
  day: string; bank: string; branches: { id: string; name: string }[]; boxes: BoxRow[];
  opens: { id: number; box: string; day: string; at: string; staff_name: string; visitor: string | null; signature: boolean; two_keys: boolean; note: string | null }[];
  payments: { id: number; box: string; day: string; amount: number; late_fee: number; last4: string; staff_name: string; entry: number }[];
  drills: { id: number; box: string; status: string; asked_day: string; asked_name: string; reason: string; steps: { step: string; day: string; by: string; second: string; note: string | null }[]; done_day: string | null }[];
}
const SIZE_NAME: Record<string, string> = { small: "Small", medium: "Medium", large: "Large" };
const STEP_NAME: Record<string, string> = { notice: "Notice sent", locksmith: "Locksmith came", drill: "Box drilled", inventory: "Contents listed" };
function Boxes(): ReactNode {
  const { data: d, error } = useBank<BoxesData>("boxes");
  if (!d) return <Load error={error} />;
  const branches = d.branches.map((b) => [b.id, b.name] as [string, string]);
  const free = d.boxes.filter((b) => b.status === "free"), rented = d.boxes.filter((b) => b.status === "rented");
  const branchOpts: [string, string][] = branches.length ? branches.map(([id, name]) => [id, `${id}, ${name}`]) : [["BR-01", "BR-01"]];
  const boxOpts = (xs: BoxRow[]): [string, string][] => xs.map((b) => [b.id, `${b.id}, ${SIZE_NAME[b.size] ?? b.size}, ${b.renter_name ?? "free"}`]);
  return <>
    <div className="tiles"><Tile label="Boxes" value={String(d.boxes.length)} /><Tile label="Rented" value={String(rented.length)} /><Tile label="Free" value={String(free.length)} /><Tile label="Late rent" value={String(d.boxes.filter((b) => b.late).length)} /></div>
    <h2>Boxes</h2>
    <Table heads={["Box", "Branch", "Size", ">Yearly rent", "Renter", "Joint renters", "Rent paid through", "State", ">Opens", "Last opened"]} rows={d.boxes.map((b) => [b.id, b.branch_name, SIZE_NAME[b.size] ?? b.size, full(b.rent), b.renter_name ?? "", b.joint.map((j) => j.name).join(", "), b.late ? (b.rent_through ? `LATE since ${date(b.rent_through)}` : "LATE: rent not paid") : b.rent_through ? date(b.rent_through) : "Due", b.status, b.opens, b.last_open ? date(b.last_open) : ""])} />
    <Act type="box.add" title="Add a safe deposit box" fields={[{ name: "branch", label: "Branch", kind: "choice", options: branchOpts }, { name: "size", label: "Size", kind: "choice", options: [["small", "Small"], ["medium", "Medium"], ["large", "Large"]] }, { name: "rent", label: "Yearly rent", kind: "money", optional: true }]} />
    <Act type="box.rentout" title="Rent out a box" fields={[{ name: "box", label: "Free box", kind: "choice", options: boxOpts(free) }, { name: "renters", label: "Renter numbers, separated by commas (the first is the main renter)", value: "C-00001" }]} shape={({ renters, ...x }) => ({ ...x, renters: String(renters).split(",").map((s) => s.trim()).filter(Boolean) })} />
    <Act type="box.open" title="Open a box (signature and both keys)" fields={[{ name: "box", label: "Box", kind: "choice", options: boxOpts(rented) }, { name: "visitor", label: "Who is here" }, { name: "signature", label: "The renter signed the card", kind: "check" }, { name: "keys", label: "Both keys are here", kind: "check" }, { name: "note", label: "Note", optional: true }]} />
    <Act type="box.rent" title="Take yearly rent from an account" fields={[{ name: "box", label: "Box", kind: "choice", options: boxOpts(rented) }, { name: "from", label: "Account, like A-00012" }]} />
    <Act type="box.drill" title="Take the next step to drill a box (two people)" fields={[{ name: "box", label: "Box", kind: "choice", options: boxOpts(rented) }, { name: "step", label: "Step", kind: "choice", options: [["notice", "Notice sent"], ["locksmith", "Locksmith came"], ["drill", "Box drilled"], ["inventory", "Contents listed"]] }, { name: "note", label: "Note", optional: true }]} />
    <h2>Who opened a box, and when</h2>
    <Table heads={["Box", "Day", "Time", "Staff", "Visitor", "Signature", "Both keys", "Note"]} rows={d.opens.map((o) => [o.box, date(o.day), new Date(o.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }), o.staff_name, o.visitor ?? "", o.signature ? "Yes" : "No", o.two_keys ? "Yes" : "No", o.note ?? ""])} />
    <h2>Rent paid</h2>
    <Table heads={["Box", "Day", ">Rent", ">Late fee", "Account ends in", "Staff"]} rows={d.payments.map((p) => [p.box, date(p.day), full(p.amount), full(p.late_fee), p.last4, p.staff_name])} />
    <h2>Drilling steps</h2>
    {d.drills.map((dr) => <section key={dr.id}><h3>{dr.box}: {dr.status === "done" ? "Drilled" : "In progress"}, asked {date(dr.asked_day)} by {dr.asked_name}</h3><p>{dr.reason}</p>
      <Table heads={["Step", "Day", "By", "Second person", "Note"]} rows={dr.steps.map((s) => [STEP_NAME[s.step] ?? s.step, date(s.day), s.by, s.second, s.note ?? ""])} /></section>)}
  </>;
}

function explainFor(page: "window" | "cash" | "bank-checks" | "boxes", kind: Kind): Explainer {
  const cu = kind === "cu", it = cu ? "credit union" : "bank";
  const all: Record<"window" | "cash" | "bank-checks" | "boxes", Explainer> = {
    window: { what: `Where a teller serves a customer at the ${it} and gives a receipt.`, why: "A visit can have several steps: cash in, a check, a withdrawal, a loan payment, or buying a bank check. All of it happens as one unit, with one receipt.", go: "Fill in one or two steps for a customer and run the visit. Open the receipt at the top of the list.", words: [["Receipt", "A short paper for the customer. It shows only the last four digits of the account."], ["Hold", "Money from a check that the customer cannot use yet."]] },
    cash: { what: "Each teller's drawer, the vault, cash orders, machines and night drops.", why: "The books must agree with the cash in each drawer and in the vault. Two people count the vault and confirm moves.", go: "Open a drawer with a count. Put cash in an account on the Accounts page. Come back and close the drawer.", words: [["Drawer", "The cash box that one teller uses all day."], ["Vault", "The big safe for cash."], ["Over or short", "The counted cash is more (over) or less (short) than the books say."], ["Cash on the way", "Money on its way between the Federal Reserve and the vault, not confirmed yet."]] },
    "bank-checks": { what: "Bank checks and money orders that the bank sells, and which ones are still unpaid.", why: "A bank check is the bank's own promise to pay. The money stays owed to the buyer until the check is paid, voided or claimed.", go: "Sell a bank check from an account. Open its print view. Then report one lost and look at the waiting time.", words: [["Bank check", "A check written by the bank and signed by an officer."], ["Money order", "A small prepaid check that the bank sells."], ["Unclaimed list", "Old checks that were never paid and are being kept for the state."]] },
    boxes: { what: "Safe deposit boxes, who rents them, and every time a box is opened.", why: "A box needs the renter's signature and both keys. Rent goes into the bank's income. A lost key needs a careful drilling process with two people.", go: "Rent out a free box. Open it with the signature and both keys. Take the rent from an account.", words: [["Joint renter", "A second person who may open the box."], ["Two keys", "The bank keeps one key and the renter keeps the other. Both must be used."], ["Drilling", "Opening a box by force when the renter lost the key or did not pay."]] },
  };
  return all[page];
}
interface BranchOf { customer: string | null; accounts: { id: string; name: string | null }[]; loans: { id: string; name: string | null }[]; branches: { id: string; name: string }[] }
/** The home branch on the customer page and on the account page, with a way to change it. */
function HomeBranch({ id, of }: { id: string; of: "customer" | "account" | "loan" }): ReactNode {
  const { me } = useApp(), { data: d, ask } = useReasoned<BranchOf>(`branch-of/${id}`, id);
  if (!WHO.includes(me.role)) return null;
  if (!d) return ask;
  const options: [string, string][] = d.branches.map((b) => [b.id, b.name]);
  return <>
    <h2>Home branch</h2>
    {of === "customer" ? <><p>This customer: <b>{d.customer ?? "not set"}</b></p>
      <Table heads={["Account", "Home branch"]} rows={d.accounts.map((a) => [a.id, a.name ?? "not set"])} />
      <Act type="branch.customer" title="Set the customer's home branch" fixed={{ customer: id }} fields={[{ name: "branch", label: "Branch", kind: "choice", options }]} />
      {d.loans.length > 0 && <><Table heads={["Loan or credit line", "Home branch"]} rows={d.loans.map((a) => [a.id, a.name ?? "not set"])} />
        <Act type="branch.loan" title="Set the home branch of a loan or credit line" fields={[{ name: "loan", label: "Loan or credit line", kind: "choice", options: d.loans.map((a) => [a.id, a.id] as [string, string]) }, { name: "branch", label: "Branch", kind: "choice", options }]} /></>}</>
      : of === "loan" ? <><p>This loan: <b>{d.loans[0]?.name ?? "not set"}</b></p>
        <Act type="branch.loan" title="Change this loan's home branch" fixed={{ loan: id }} fields={[{ name: "branch", label: "Branch", kind: "choice", options }]} /></>
      : <><p>This account: <b>{d.accounts[0]?.name ?? "not set"}</b></p>
        <Act type="branch.account" title="Change this account's home branch" fixed={{ deposit: id }} fields={[{ name: "branch", label: "Branch", kind: "choice", options }]} /></>}
  </>;
}

const pages: AreaPage[] = [
  { id: "window", group: "Every day", name: "At the window", asks: "What did the teller just do for this customer?", who: WHO, explain: (k) => explainFor("window", k), view: ({ id }) => <Window id={id} /> },
  { id: "cash", group: "Money that moves", name: "Drawers and vault", asks: "Does the cash in each drawer and in the vault match the books?", who: WHO, explain: (k) => explainFor("cash", k), view: () => <Cash /> },
  { id: "bank-checks", group: "Money that moves", name: "Bank checks", asks: "Which bank checks and money orders did we sell, and which are unpaid?", who: WHO, explain: (k) => explainFor("bank-checks", k), view: ({ id }) => <BankChecks id={id} /> },
  { id: "boxes", group: "Customers", name: "Safe deposit boxes", asks: "Who rents a box, and who opened it?", who: WHO, explain: (k) => explainFor("boxes", k), view: () => <Boxes /> },
];
export default webArea({
  id: "cash", pages,
  customer: ({ id }) => <HomeBranch id={id} of="customer" />,
  account: ({ id }) => <HomeBranch id={id} of="account" />,
  loan: ({ id }) => <HomeBranch id={id} of="loan" />,
  actions: {
    "branch.account": "Set an account's home branch", "branch.loan": "Set the home branch of a loan or credit line",
    "branch.add": "Add a branch", "branch.head": "Choose the head office", "branch.staff": "Put a staff member at a branch", "branch.customer": "Set a customer's home branch", "cash.setting": "Change a cash limit",
    "drawer.add": "Add a teller drawer", "drawer.open": "Open a drawer with a count", "drawer.close": "Close a drawer with a count",
    "vault.count": "Count the vault", "vault.confirm": "Confirm the vault count", "vault.move": "Move cash between the vault and a drawer",
    "cash.order": "Order cash from the Federal Reserve", "cash.arrive": "Count cash that arrived", "cash.ship": "Ship cash to the Federal Reserve", "cash.confirm": "Record the Fed's confirmation of shipped cash", "cash.case": "Close a cash difference case", "cash.ship.undo": "Cancel a cash shipment",
    "machine.add": "Add a cash machine", "machine.load": "Load cash into a machine", "machine.count": "Count a machine",
    "nightdrop.drop": "Record a night drop bag", "nightdrop.open": "Open a night drop bag",
    "bankcheck.sell": "Sell a bank check or money order", "bankcheck.pay": "Pay a bank check from the check file", "bankcheck.void": "Void a bank check", "bankcheck.lost": "Report a bank check lost", "bankcheck.claim": "Pay a lost check to the claimant",
    "box.add": "Add a safe deposit box", "box.rentout": "Rent out a safe deposit box", "box.open": "Open a safe deposit box", "box.rent": "Take safe deposit box rent", "box.drill": "Drill a safe deposit box step", "visit.do": "One customer visit",
  },
});
