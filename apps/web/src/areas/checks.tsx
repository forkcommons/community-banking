// Screens for checks: checks taken, checks written, returned checks, stops, pictures, matching and checkbooks.
import { useId, useState } from "react";
import type { ReactNode } from "react";
import { call, checkList, date, full, newKey, toCents } from "../api.ts";
import type { Outcome } from "../api.ts";
import { Act, Link, Load, Table, Tile, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";
import { ViewFile } from "../pages.tsx";
import type { AreaPage } from "../registry.ts";

interface Setting { match_hour: number; stop_fee: number; return_fee: number; picture_limit_day: number; picture_limit_item: number; checkbook_fee: number; unseen: string }
interface DepositCheck { id: number; day: string; deposit: string; holder: string; number: string; amount: number; kind: string; state: string; entry: number | null; hold_until: string | null; reason: string | null; returned: string | null; return_reason: string | null; fee: number; picture: boolean; front_doc: number | null; back_doc: number | null; reviewed: string | null; redeposit_of: number | null; redeposited: boolean; account_no: string }
interface OnUs { id: number; file: number; n: number; check_no: string; account: string; amount: number; payee: string; written: string | null; day: string; state: string; reason: string | null; warning: string | null; deposit: string | null; entry: number | null; fee: number; bank_check: boolean; look?: boolean; doc?: number | null }
interface Unclear { id: string; side: string; amount: number; memo: string; day: string; cleared: string | null; balance: number }
interface Checkbook { id: number; deposit: string; holder: string; first_no: number; last_no: number; fee: number; day: string; printer: string; reference: string }
interface Picture { id: number; day: string; deposit: string; holder: string; number: string; amount: number; state: string; front_doc: number | null; back_doc: number | null; reviewed: string | null; reviewed_by: string | null }
interface Stop { id: number; deposit: string; holder: string; kind: string; check_no: string | null; check_from: number | null; check_to: number | null; company: string | null; amount: number | null; reason: string; day: string; end_day: string; fee: number; cancelled: string | null; renewed_from: number | null }
interface Lists { id: number; day: string; deposit: string; holder: string; n: number; made_by: string | null; sent_by: string | null }
interface Waiting extends OnUs { holder: string | null }
interface ChecksData { day: string; setting: Setting; deposits: DepositCheck[]; total: number; onUs: OnUs[]; waiting: OnUs[]; unclear: Unclear[]; checkbooks: Checkbook[]; pictures: Picture[] }
interface BackData { returned: DepositCheck[]; stops: Stop[]; tasks: { id: number; text: string; due: string | null; done: string | null }[] }
interface MatchData { lists: Lists[]; waiting: Waiting[]; choices: { deposit: string; choice: string }[]; setting: Setting; recent: Waiting[] }

const STATE: Record<string, string> = { taken: "Not sent yet", sent: "On the way to another bank", cleared: "Collected", returned: "Came back", paid: "Paid inside our bank", cancelled: "Deposit undone" };
const KIND: Record<string, string> = { government: "Government", bank: "Bank check", own: "Our bank", other: "Other bank" };
const ONUS: Record<string, string> = { paid: "Paid", returned: "Sent back", decision: "Waits for a person", match: "Waits for the business list", unclear: "In the unclear list" };
const hourText = (h: number): string => `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 ? "AM" : "PM"}`;
const reasonOptions: [string, string][] = [["Not enough money", "Not enough money"], ["Account closed", "The account is closed"], ["The signature is missing", "A signature is missing"], ["The check is altered", "The check was changed"], ["The check is too old", "The check is too old"]];

function Note(): ReactNode {
  return <p className="note">The daily check file on this screen is a pretend form. The real standard for check picture files, X9.100-187, is not free, and this form does not follow it. No real bank or printer is called.</p>;
}

/** Makes a phone picture smaller: longest side 1600 pixels, as JPEG, so two pictures fit in one request. */
const shrinkPicture = (f: File): Promise<{ data: string; type: string; name: string }> => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onerror = () => reject(new Error("Could not read the picture."));
  r.onload = () => {
    const s = String(r.result), img = new Image();
    img.onerror = () => reject(new Error("That file is not a picture."));
    img.onload = () => {
      const max = 1600, scale = Math.min(1, max / Math.max(img.width, img.height)), w = Math.max(1, Math.round(img.width * scale)), h = Math.max(1, Math.round(img.height * scale));
      const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
      const g = cv.getContext("2d");
      if (!g) { resolve({ data: s.slice(s.indexOf(",") + 1), type: f.type, name: f.name }); return; }
      g.drawImage(img, 0, 0, w, h);
      const out = cv.toDataURL("image/jpeg", 0.82), i = out.indexOf(",");
      resolve({ data: out.slice(i + 1), type: "image/jpeg", name: f.name.replace(/\.[^.]+$/, "") + ".jpg" });
    };
    img.src = s;
  };
  r.readAsDataURL(f);
});

function PictureForm({ day }: { day: string }): ReactNode {
  const app = useApp(), id = useId();
  const [v, setV] = useState({ deposit: "", amount: "", number: "", routing: "", account: "", front: "", frontType: "image/png", frontName: "", back: "", backType: "image/png", backName: "" });
  const [key, setKey] = useState(() => newKey()), [busy, setBusy] = useState(false), [say, setSay] = useState<{ cls: string; text: string } | null>(null);
  if (!app.me.can.includes("check.picture")) return null;
  const change = (k: keyof typeof v, val: string): void => { setV({ ...v, [k]: val }); setKey(newKey()); setSay(null); };
  const pick = (which: "front" | "back", f: File | undefined): void => {
    if (!f) return;
    setSay(null);
    void shrinkPicture(f).then((x) => {
      setV((old) => ({ ...old, [which]: x.data, [`${which}Type`]: x.type, [`${which}Name`]: x.name }));
      setKey(newKey());
    }).catch((e) => setSay({ cls: "fail", text: (e as Error).message }));
  };
  const send = async (): Promise<void> => {
    const amt = toCents(v.amount);
    if (!v.deposit.trim() || !v.number.trim()) { setSay({ cls: "fail", text: "Fill in the account and the check number." }); return; }
    if (amt === null) { setSay({ cls: "fail", text: "Write the amount like 125.50." }); return; }
    if (!v.front || !v.back) { setSay({ cls: "fail", text: "Add a picture of the front and the back of the check." }); return; }
    const input: Record<string, unknown> = { deposit: v.deposit.trim(), amount: amt, number: v.number.trim(), front: { data: v.front, type: v.frontType, name: v.frontName || `front-${day}.png` }, back: { data: v.back, type: v.backType, name: v.backName || `back-${day}.png` } };
    if (v.routing.trim()) input["routing"] = v.routing.trim();
    if (v.account.trim()) input["account"] = v.account.trim();
    setBusy(true); setSay(null);
    try {
      const o = await call<Outcome>(app.url("commands"), { key, type: "check.picture", input }), r = o.result ?? {}, free = r["free"] as { on: string; amount: number }[] | undefined;
      setSay(o.status === "done" ? { cls: "", text: `Done. Check ${String(r["check"] ?? "")} is in the review list.${free ? ` ${free.map((f) => `${full(f.amount)} is free on ${f.on}`).join(", ")}.` : ""}` } : o.status === "waiting" ? { cls: "wait", text: `It waits for a second person. ${o.why ?? ""}` } : { cls: "fail", text: `Not done. ${o.error ?? ""}` });
      setKey(newKey()); if (o.status === "done") setV({ ...v, deposit: "", amount: "", number: "", front: "", back: "", frontName: "", backName: "" }); if (o.status !== "refused") app.changed();
    } catch (e) { setSay({ cls: "fail", text: (e as Error).message }); }
    setBusy(false);
  };
  return <details className="act"><summary>Deposit a check by picture</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void send(); }}>
    <label htmlFor={id + "dep"}>Account</label><input id={id + "dep"} value={v.deposit} onChange={(e) => change("deposit", e.target.value)} placeholder="A-00012" />
    <label htmlFor={id + "amt"}>Amount</label><input id={id + "amt"} value={v.amount} onChange={(e) => change("amount", e.target.value)} placeholder="0.00" inputMode="decimal" />
    <label htmlFor={id + "num"}>Check number</label><input id={id + "num"} value={v.number} onChange={(e) => change("number", e.target.value)} />
    <label htmlFor={id + "rou"}>Routing number (you can skip this)</label><input id={id + "rou"} value={v.routing} onChange={(e) => change("routing", e.target.value)} />
    <label htmlFor={id + "acc"}>Number on the check (you can skip this)</label><input id={id + "acc"} value={v.account} onChange={(e) => change("account", e.target.value)} />
    <label htmlFor={id + "fr"}>Picture of the front</label><input id={id + "fr"} type="file" accept="image/png,image/jpeg" onChange={(e) => pick("front", e.target.files?.[0])} />
    <label htmlFor={id + "bk"}>Picture of the back</label><input id={id + "bk"} type="file" accept="image/png,image/jpeg" onChange={(e) => pick("back", e.target.files?.[0])} />
    <button className="go" disabled={busy}>{busy ? "Working…" : "Deposit with pictures"}</button>
    {say && <p className={`say ${say.cls}`} role={say.cls === "fail" ? "alert" : "status"}>{say.text}</p>}
  </form></details>;
}

function MatchForm(): ReactNode {
  const app = useApp(), id = useId(), [deposit, setDeposit] = useState(""), [lines, setLines] = useState(""), [key, setKey] = useState(() => newKey()), [busy, setBusy] = useState(false), [say, setSay] = useState<{ cls: string; text: string } | null>(null);
  if (!app.me.can.includes("match.file")) return null;
  const send = async (): Promise<void> => {
    const list = checkList(lines);
    if ("bad" in list) { setSay({ cls: "fail", text: `Write one check on each line like this: 5001, 125.50, Alder Bakery. This line is not right: ${list.bad}` }); return; }
    const items = list.items;
    if (!deposit.trim() || !items.length) { setSay({ cls: "fail", text: "Give the account and at least one check." }); return; }
    setBusy(true); setSay(null);
    try { const o = await call<Outcome>(app.url("commands"), { key, type: "match.file", input: { deposit: deposit.trim(), items } }); setSay(o.status === "done" ? { cls: "", text: `Done. The list has ${items.length} checks.` } : o.status === "waiting" ? { cls: "wait", text: `It waits for a second person. ${o.why ?? ""}` } : { cls: "fail", text: `Not done. ${o.error ?? ""}` }); setKey(newKey()); if (o.status === "done") { setLines(""); app.changed(); } }
    catch (e) { setSay({ cls: "fail", text: (e as Error).message }); }
    setBusy(false);
  };
  return <details className="act"><summary>Give the list of checks a business wrote</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void send(); }}>
    <label htmlFor={id + "d"}>Account of the business</label><input id={id + "d"} value={deposit} onChange={(e) => { setDeposit(e.target.value); setKey(newKey()); }} placeholder="A-00012" />
    <label className="wide">Or choose a file in the same form<input type="file" accept=".txt,.csv,text/plain,text/csv" onChange={(e) => { void e.target.files?.[0]?.text().then((t) => { setLines(t); setKey(newKey()); }); }} /></label><label htmlFor={id + "l"} className="wide">One check on each line: number, amount, payee</label><textarea id={id + "l"} rows={4} value={lines} onChange={(e) => { setLines(e.target.value); setKey(newKey()); }} placeholder="5001, 125.50, Alder Bakery" style={{ gridColumn: "1/-1", width: "100%", padding: 8, font: "inherit" }} />
    <button className="go" disabled={busy}>{busy ? "Working…" : "Send the list"}</button>
    {say && <p className={`say ${say.cls}`} role={say.cls === "fail" ? "alert" : "status"}>{say.text}</p>}
  </form></details>;
}

function DecisionActs({ o }: { o: OnUs }): ReactNode {
  const app = useApp(), back = <Act type="check.decide" title={`Send check ${o.check_no} back`} fields={[]} fixed={{ item: o.id, pay: false }} button="Send it back" />;
  if (o.look) return <><div className="note">First look at the signatures on this check. {o.doc ? <ViewFile href={`/api/${app.me.bank.id}/check-docs/${o.doc}`}>Open the picture</ViewFile> : null} {o.reason?.includes("not enough money") ? "There is also not enough money: that is decided after the look." : ""}</div>
    <Act type="check.signatures" title={`The signatures on check ${o.check_no} are right`} fields={[]} fixed={{ item: o.id, right: true }} button="They are right" />
    <Act type="check.signatures" title={`The signatures on check ${o.check_no} are not right: send it back`} fields={[]} fixed={{ item: o.id, right: false }} button="Not right, send it back" /></>;
  const sayYes = o.state === "match" ? `Say yes to check ${o.check_no} (pay it)` : `Pay check ${o.check_no} anyway (overdraft)`;
  return <><Act type="check.decide" title={sayYes} fields={[]} fixed={{ item: o.id, pay: true }} button="Pay it" />{back}</>;
}

interface PaidData { day: string | null; days: { day: string; n: number; amount: number }[]; rows: { id: number; day: string; check_no: string; amount: number; payee: string; deposit: string; holder: string; doc: number | null; back_doc: number | null }[]; total: number }
/** The copies of the checks that were paid: all of one account, or all of one day. Old days stay in the list. */
function PaidChecks({ deposit }: { deposit?: string }): ReactNode {
  const app = useApp(), [day, setDay] = useState(""), [skip, setSkip] = useState(0);
  const { data: d, error } = useBank<PaidData>(`checks-paid?deposit=${deposit ?? ""}&day=${day}&skip=${skip}`);
  if (!d) return <Load error={error} />;
  const copy = (doc: number, label: string): ReactNode => <ViewFile href={`/api/${app.me.bank.id}/check-docs/${doc}`}>{label}</ViewFile>;
  return <>
    <h2>{deposit ? "Checks paid from this account" : "Copies of paid checks"}</h2>
    {d.days.length === 0 ? <p>No check was paid yet.</p> : <>
      <p className="note">Open a copy to see it. Print it with the print button of your browser.</p>
      <label>Day<select value={d.day ?? ""} onChange={(e) => { setDay(e.target.value); setSkip(0); }}>
        {deposit && <option value="">All days</option>}
        {d.days.map((x) => <option key={x.day} value={x.day}>{date(x.day)}: {x.n} {x.n === 1 ? "check" : "checks"}, {full(x.amount)}</option>)}
      </select></label>
      <Table heads={["Check", "Paid", "Account", "Person", "Payee", ">Amount", "Copy"]} rows={d.rows.map((r) => [r.check_no, date(r.day), r.deposit, r.holder, r.payee, full(r.amount), r.doc ? <>{copy(r.doc, "Open and print")}{r.back_doc ? <> | {copy(r.back_doc, "Back")}</> : null}</> : "Made tonight"])} />
      {d.total > d.rows.length && <p><button disabled={skip === 0} onClick={() => setSkip(Math.max(0, skip - 50))}>Newer</button> <button disabled={skip + d.rows.length >= d.total} onClick={() => setSkip(skip + 50)}>Older</button> {skip + 1} to {skip + d.rows.length} of {d.total}</p>}
    </>}
  </>;
}

/** The picture files that the night work made for other banks. */
function SentFiles(): ReactNode {
  const app = useApp(), { data: d, error } = useBank<{ files: { id: number; day: string; items: number; amount: number; content: string }[] }>("checks-files");
  if (!d) return <Load error={error} />;
  return <>
    <h2>Check files that we sent to other banks</h2>
    <p className="note">Pretend: the file is plain text, not the real picture standard, and no file leaves this computer. Each check line carries its front and back pictures: the stored pictures of a picture deposit, or a simple drawn picture that says it is made up. The list hides the picture data; the download has it.</p>
    {d.files.length === 0 ? <p>No file was made yet. The night work makes one when checks wait to go.</p> : <Table heads={["File", "Day", ">Checks", ">Amount", "Look", "Take"]} rows={d.files.map((f) => [f.id, date(f.day), f.items, full(f.amount), <details><summary>Show</summary><pre>{f.content}</pre></details>, <a href={`/api/${app.me.bank.id}/checks-files/${f.id}`}>Download</a>])} />}
  </>;
}

function ChecksPage(): ReactNode {
  const app = useApp(), { data: d, error } = useBank<ChecksData>("checks"), [text, setText] = useState("");
  if (!d) return <Load error={error} />;
  const checkFields: Field[] = [
    { name: "deposit", label: "Account", value: "" },
    { name: "amount", label: "Amount", kind: "money" },
    { name: "kind", label: "Kind of check", kind: "choice", options: [["other", "Other bank"], ["government", "Government"], ["bank", "Bank check or cashier's check"], ["own", "Our own bank"]] },
    { name: "routing", label: "Routing number (you can skip this)", optional: true },
    { name: "account", label: "Account number on the check (you can skip this)", optional: true },
    { name: "number", label: "Check number (you can skip this)", optional: true },
    { name: "doubtful", label: "Why you doubt this check will be paid (you can skip this)", optional: true },
  ];
  // A colleague's picture is not loaded with the list: it opens with a reason.
  const picture = (p: Picture, doc: number, side: string): ReactNode => { const href = `/api/${app.me.bank.id}/check-docs/${doc}`; return p.holder === "Staff account" ? <ViewFile href={href}>{side} of the check</ViewFile> : <img src={href} alt={`${side} of the check`} width={70} />; };
  return <>
    <div className="tiles"><Tile label="Checks taken" value={d.total.toLocaleString()} /><Tile label="Picture limit for each check" value={full(d.setting.picture_limit_item)} note={`Each customer each day: ${full(d.setting.picture_limit_day)}`} /><Tile label="Returned item fee" value={full(d.setting.return_fee)} note={`Stop payment fee: ${full(d.setting.stop_fee)}`} /><Tile label="Set hour for a business list" value={hourText(d.setting.match_hour)} note="No answer sends the check back" /></div>
    <Note />
    {app.me.can.includes("check.setting") && <><h2>Limits and fees</h2><Act type="check.setting" title="Change check limits and fees" button="Save limits and fees" fields={[
      { name: "matchHour", label: "Hour for a business list (0 to 23)", kind: "number", value: String(d.setting.match_hour) },
      { name: "stopFee", label: "Stop payment fee", kind: "money", value: (d.setting.stop_fee / 100).toFixed(2) },
      { name: "returnFee", label: "Returned item fee", kind: "money", value: (d.setting.return_fee / 100).toFixed(2) },
      { name: "pictureLimitDay", label: "Picture deposits for one customer in a day", kind: "money", value: (d.setting.picture_limit_day / 100).toFixed(2) },
      { name: "pictureLimitItem", label: "Picture deposit for one check", kind: "money", value: (d.setting.picture_limit_item / 100).toFixed(2) },
      { name: "checkbookFee", label: "Checkbook fee", kind: "money", value: (d.setting.checkbook_fee / 100).toFixed(2) },
      { name: "unseen", label: "A check that needs a signature look, and nobody looked in time", kind: "choice", options: d.setting.unseen === "pay" ? [["pay", "Pay it"], ["return", "Send it back"]] : [["return", "Send it back"], ["pay", "Pay it"]] },
    ]} /></>}
    <h2>Take a check</h2>
    <Act type="check.in" title="Put a check in at the window" fields={checkFields} />
    <PictureForm day={d.day} />
    <h2>Picture deposits to review</h2>
    {d.pictures.length ? <Table heads={["Number", "Day", "Account", "Person", "Check", ">Amount", "State", "Front", "Back", ""]} rows={d.pictures.map((p) => [p.id, date(p.day), <Link page="people" id={p.deposit}>{p.deposit}</Link>, p.holder, p.number, full(p.amount), STATE[p.state] ?? p.state, p.front_doc ? picture(p, p.front_doc, "Front") : "", p.back_doc ? picture(p, p.back_doc, "Back") : "", p.reviewed ? `Reviewed ${date(p.reviewed)} by ${p.reviewed_by ?? ""}` : !p.reviewed && <Act type="check.review" title="Mark reviewed" fields={[]} fixed={{ check: p.id }} button="Reviewed" />])} /> : <p>No picture deposits yet.</p>}
    <h2>Checks that customers put in</h2>
    <Table heads={["#", "Day", "Account", "Person", "Check", "Kind", ">Amount", "State", "Free on", "Longer hold or return", ""]} rows={d.deposits.map((c) => [c.id, date(c.day), <Link page="people" id={c.deposit}>{c.deposit}</Link>, c.holder, c.number, KIND[c.kind] ?? c.kind, full(c.amount), STATE[c.state] ?? c.state, c.hold_until ? date(c.hold_until) : "", <>{c.reason ?? ""}{c.returned ? ` Came back ${date(c.returned)}: ${c.return_reason ?? ""} (fee ${full(c.fee)})` : ""}{c.redeposit_of ? ` Second deposit of check ${c.redeposit_of}` : ""}</>, c.entry ? <Link page="books" id={`entry-${c.entry}`}>Entry</Link> : ""])} />
    <h2>Checks that our customers wrote</h2>
    <Note />
    {app.me.can.includes("check.file") && <><label className="find">Choose the daily check file<input type="file" accept=".txt,text/plain" onChange={(e) => { void e.target.files?.[0]?.text().then(setText); }} /></label>
      {text && <><p className="note">Form: first line CHECKFILE 1 {d.day}. Then one check on each line: check number|account number|amount in cents|payee|date on the check (YYYY-MM-DD). Add |bank at the end for a bank check of our own.</p><Act open key={text.length} type="check.file" title="Load this check file" fixed={{ content: text }} fields={[]} /></>}</>}
    {d.waiting.map((o) => <section key={o.id} className="act"><h3>Check {o.check_no} of {full(o.amount)} on account {o.deposit ?? o.account}</h3><p className="note">{o.state === "match" ? `The check is not on the list that the business gave us. Say yes or no by ${hourText(d.setting.match_hour)}. No answer sends it back.` : o.look ? "It waits for a look at the signatures." : "There is not enough money. Pay it anyway (overdraft) or send it back with a fee today. No answer sends it back."}{o.warning ? ` ${o.warning}` : ""}</p><DecisionActs o={o} /></section>)}
    <Table heads={["#", "Day", "Check", "Account", "Payee", ">Amount", "State", "Why", "Warning", ""]} rows={d.onUs.map((o) => [o.id, date(o.day), o.check_no, o.deposit ? <Link page="people" id={o.deposit}>{o.deposit}</Link> : o.account, o.payee, full(o.amount), ONUS[o.state] ?? o.state, o.reason ?? "", o.warning ?? "", o.entry ? <Link page="books" id={`entry-${o.entry}`}>Entry</Link> : ""])} />
    <PaidChecks />
    {["manager", "operations", "auditor"].includes(app.me.role) && <SentFiles />}
    <h2>Unclear items</h2>
    <p className="note">A check with a wrong account number waits here. The books hold one account for each open item. A person finds the right account and clears it on the books.</p>
    <Table heads={["Item", "Day", "Side", ">Amount", "What", "Cleared"]} rows={d.unclear.map((u) => [u.id, date(u.day), u.side === "out" ? "Money out" : "Money in", full(u.amount), u.memo, u.cleared ? date(u.cleared) : "Open"])} />
    <h2>Checkbooks</h2>
    <p className="note">The printer is pretend: {d.checkbooks[0]?.printer ?? "Pretend Check Printer Co."}. No real printer is called. A check outside the ordered ranges gets a warning.</p>
    <Act type="checkbook.order" title="Order checkbooks" fields={[{ name: "deposit", label: "Account" }, { name: "first", label: "First check number", kind: "number" }, { name: "last", label: "Last check number", kind: "number" }]} />
    <Table heads={["#", "Day", "Account", "Person", "First", "Last", ">Fee", "Printer and reference"]} rows={d.checkbooks.map((c) => [c.id, date(c.day), <Link page="people" id={c.deposit}>{c.deposit}</Link>, c.holder, c.first_no, c.last_no, full(c.fee), `${c.printer}, ${c.reference}`])} />
  </>;
}

function BackPage(): ReactNode {
  const { data: d, error } = useBank<BackData>("checks-back");
  if (!d) return <Load error={error} />;
  const what = (s: Stop): string => s.kind === "check" ? (s.check_no ? `Check ${s.check_no}` : `Checks ${s.check_from} to ${s.check_to}`) : `${s.company}${s.amount ? `, ${full(s.amount)}` : ", any amount"}`;
  return <>
    <Note />
    <h2>Returned checks</h2>
    <p className="note">A check that comes back comes out of the account even when the money is gone. We charge the returned item fee, write a letter and make a task to collect the debt. A check can be put in a second time only once.</p>
    <Act type="check.return" title="Make a check come back" fields={[{ name: "check", label: "Row number in the # column below", kind: "number" }, { name: "reason", label: "Reason from the other bank", kind: "choice", options: reasonOptions }]} />
    <Table heads={["#", "Day", "Account", "Person", "Check", ">Amount", "State", "Came back", "Reason", ">Fee"]} rows={d.returned.map((c) => [c.id, date(c.day), <Link page="people" id={c.deposit}>{c.deposit}</Link>, c.holder, c.number, full(c.amount), STATE[c.state] ?? c.state, c.returned ? date(c.returned) : "", c.return_reason ?? "", full(c.fee)])} />
    <h2>Stopped payments</h2>
    <p className="note">A stop on a check needs writing here and lasts six months (UCC 4-403). A stop on a company that takes money by itself also counts by voice (12 CFR 1005.10(c)). We ask for the writing, and without it the stop ends after 14 days. A stop on one payment is used up by that payment. A stop on all payments of a company lasts until the customer takes it back. Tell the customer: a stop is sure to work only for payments three business days from now or later.</p>
    <div className="cols"><Act type="stop.add" title="Stop a check or a company payment" fields={[
      { name: "deposit", label: "Account" },
      { name: "kind", label: "Stop a", kind: "choice", options: [["check", "Check or a range of checks"], ["ach", "Company that takes money by ACH"]] },
      { name: "check", label: "One check number (you can skip this)", optional: true },
      { name: "from", label: "First check number of a range (you can skip this)", optional: true },
      { name: "to", label: "Last check number of a range (you can skip this)", optional: true },
      { name: "company", label: "Company name (you can skip this)", optional: true },
      { name: "companyId", label: "The company's ID number, if you know it", optional: true },
      { name: "amount", label: "Exact amount (you can skip this)", kind: "money", optional: true },
      { name: "reason", label: "Why the customer stopped it" },
      { name: "written", label: "The customer gave this stop in writing", kind: "check" },
      { name: "askConfirm", label: "If it was by phone: ask the customer to confirm it in writing. Without the writing it ends in 14 days", kind: "check", value: "yes" },
    ]} />
      <div className="stack"><Act type="stop.renew" title="Renew a stop for six more months" fields={[{ name: "stop", label: "Stop number in the list", kind: "number" }, { name: "written", label: "The customer renewed it in writing", kind: "check" }]} /><Act type="stop.confirm" title="Take the written confirmation of a voice stop" fields={[{ name: "stop", label: "Stop number in the list", kind: "number" }]} /><Act type="stop.cancel" title="Cancel a stop" fields={[{ name: "stop", label: "Stop number in the list", kind: "number" }]} /></div></div>
    <Table heads={["#", "Day", "Account", "Person", "Stop", "Reason", "Ends", ">Fee", "State"]} rows={d.stops.map((s) => [s.id, date(s.day), <Link page="people" id={s.deposit}>{s.deposit}</Link>, s.holder, what(s), s.reason, s.end_day === "9999-12-31" ? "No end" : date(s.end_day), full(s.fee), s.cancelled ? `Cancelled ${date(s.cancelled)}` : s.renewed_from ? `Renewed from ${s.renewed_from}` : "Open"])} />
    <h2>Collection tasks</h2>
    <Table heads={["#", "Task", "Due", "Done"]} rows={d.tasks.map((t) => [t.id, t.text, t.due ? date(t.due) : "", t.done ? date(t.done) : "Open"])} />
  </>;
}

function MatchPage(): ReactNode {
  const { data: d, error } = useBank<MatchData>("checks-match");
  if (!d) return <Load error={error} />;
  const choiceOf = (deposit: string): string => d.choices.find((c) => c.deposit === deposit)?.choice ?? "return";
  return <>
    <Note />
    <p className="note">A business gives us a list of the checks it wrote: check number, amount and payee. A check that is not on the list tells the business the same day, by a letter in its language and a message in online banking. A person of the business can answer yes or no online before {hourText(d.setting.match_hour)} on the bank day. With no answer, the account's standing choice applies: pay or send it back (return by default).</p>
    <MatchForm />
    <Act type="match.choice" title="Set a business account's standing choice for a check that is not on its list" fields={[{ name: "deposit", label: "Account of the business, like A-00012" }, { name: "choice", label: "Standing choice with no answer", kind: "choice", options: [["return", "Send it back"], ["pay", "Pay it"]] }]} />
    <h2>Checks that wait for a yes or no</h2>
    {d.waiting.length ? d.waiting.map((o) => <section key={o.id} className="act"><h3>Check {o.check_no} of {full(o.amount)} {o.state === "match" ? `for ${o.holder ?? o.deposit ?? o.account}` : o.look ? "needs a look at its signatures" : "has not enough money"}</h3><p className="note">Payee on the check: {o.payee || "none"}. {o.reason ?? ""}{o.warning ? ` ${o.warning}` : ""}{o.state === "match" && o.deposit ? ` Standing choice: ${choiceOf(o.deposit) === "pay" ? "pay it" : "send it back"}.` : ""}</p><DecisionActs o={o} /></section>) : <p>No check waits.</p>}
    <h2>Lists that businesses gave us</h2>
    <Table heads={["#", "Day", "Account", "Business", ">Checks", "Who gave it", "Standing choice"]} rows={d.lists.map((l) => [l.id, date(l.day), <Link page="people" id={l.deposit}>{l.deposit}</Link>, l.holder, l.n, l.sent_by ? `${l.sent_by}, online` : l.made_by ?? "", choiceOf(l.deposit) === "pay" ? "Pay it" : "Send it back"])} />
    <h2>Checks that were paid or sent back</h2>
    <Table heads={["#", "Day", "Check", "Account", "Payee", ">Amount", "State", "Why", "Warning"]} rows={d.recent.map((o) => [o.id, date(o.day), o.check_no, o.deposit ? <Link page="people" id={o.deposit}>{o.deposit}</Link> : o.account, o.payee, full(o.amount), ONUS[o.state] ?? o.state, o.reason ?? "", o.warning ?? ""])} />
  </>;
}

const pages: AreaPage[] = [
  { id: "checks", group: "Money that moves", name: "Checks", asks: "Which checks did we take, and which checks did our customers write?", who: ["teller", "lender", "manager", "operations", "compliance", "auditor"], view: ChecksPage,
    explain: () => ({ what: "Checks that customers put into accounts, and checks that our customers wrote.", why: "The law says when a customer can use check money. A check can also come back unpaid, and then the money must come out of the account.", go: "Put a check in as a teller. Then close the day as a manager and open Returned and stopped checks.", words: [["Hold", "Money from a check that the customer cannot use yet."], ["Check drawn on us", "A check written by our customer. Our bank pays it."], ["Unclear item", "Money for a check with a wrong account number. It waits for a person."]] }) },
  { id: "checks-back", group: "Money that moves", name: "Returned and stopped checks", asks: "Which checks came back, and which payments did a customer stop?", who: ["teller", "lender", "manager", "operations", "compliance", "auditor"], view: BackPage,
    explain: () => ({ what: "Checks that came back unpaid, and payments that customers stopped.", why: "A returned check must come out of the account even when the money is gone. A stop tells us not to pay a check or a company.", go: "Find a check on its way and make it come back. Or stop a payment for an account.", words: [["Returned item", "A check that the other bank did not pay. We take the money back and charge a fee."], ["Stop payment", "A customer's order not to pay a check or a company. It lasts six months."]] }) },
  { id: "checks-match", group: "Money that moves", name: "Checks of businesses", asks: "Does a check from a business match the list that the business gave us?", who: ["teller", "lender", "manager", "operations", "compliance", "auditor"], view: MatchPage,
    explain: () => ({ what: "A business gives us a list of the checks it wrote. We compare each check with that list.", why: "This stops changed or made-up checks. A check that is not on the list can go back without waiting for money to be found.", go: "Give a list for a business account. Then load a check file on the Checks page and look at the checks that wait.", words: [["Positive pay", "Checking each check against a list from the business."], ["Set hour", "The time on the bank day when a check with no answer goes back."]] }) },
];

/** On an account page: the checks that were paid from it. Certificates have none, so nothing shows there. */
function OnAccountChecks({ id }: { id: string }): ReactNode {
  const { me } = useApp();
  return ["teller", "lender", "manager", "operations", "compliance", "auditor"].includes(me.role) ? <PaidChecks deposit={id} /> : null;
}
export default webArea({
  id: "checks", pages,
  account: ({ id }) => <OnAccountChecks id={id} />,
  actions: {
    "check.in": "Check deposit", "check.picture": "Deposit a check by picture", "check.review": "Review a picture deposit", "check.return": "A check came back",
    "check.file": "Load the daily check file", "check.decide": "Pay or send back a waiting check", "check.signatures": "Say if the signatures on a check are right", "stop.add": "Stop a payment", "stop.renew": "Renew a stop", "stop.confirm": "Confirm a stop in writing",
    "stop.cancel": "Cancel a stop", "match.file": "Give a list of business checks", "match.choice": "Set a business's standing check choice", "checkbook.order": "Order checkbooks", "check.setting": "Set check limits and fees",
  },
});
