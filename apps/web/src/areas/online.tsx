// Online banking: the customer's own side (made for a phone first), and the two staff pages that belong to it.
import { AskReason, because } from "../pages.tsx";
import { useCallback, useEffect, useId, useState } from "react";
import type { ReactNode } from "react";
import { date, full, newKey, toCents, useData } from "../api.ts";
import { Act, Load, Table, useApp, useBank } from "../parts.tsx";
import { webArea } from "../registry.ts";
import type { Kind } from "../words.ts";
import "./online.css";
import { InsuranceSign } from "./house.tsx";

// ---------- talking to the server ----------
interface Answer { status: number; data: Record<string, any> }
async function send(bank: string, path: string, body: object): Promise<Answer> {
  try {
    const r = await fetch(`/api/${bank}/my/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => ({ error: "The server gave a strange answer." })) };
  } catch { return { status: 0, data: { error: "The server did not answer. Try again. Nothing happens twice." } }; }
}
interface Line { cls: "" | "fail" | "wait"; text: string }
const Say = ({ say }: { say: Line | null }): ReactNode => (say ? <p className={`say ${say.cls}`} role={say.cls === "fail" ? "alert" : "status"}>{say.text}</p> : null);

interface F { name: string; label: string; kind?: "money" | "text" | "password" | "choice" | "check" | "long"; options?: [string, string][]; value?: string; optional?: boolean }
function values(fields: F[], v: Record<string, string>): { input: Record<string, unknown> } | { error: string } {
  const input: Record<string, unknown> = {};
  for (const f of fields) {
    const x = (v[f.name] ?? f.value ?? (f.kind === "choice" ? f.options?.[0]?.[0] ?? "" : "")).trim();
    if (f.kind === "check") { input[f.name] = x === "yes"; continue; }
    if (x === "") { if (f.optional) continue; return { error: `Fill in “${f.label}”.` }; }
    if (f.kind === "money") { const c = toCents(x); if (c === null) return { error: `“${f.label}” is not an amount. Write it like 125.50.` }; input[f.name] = c; }
    else input[f.name] = x;
  }
  return { input };
}
function Fields({ fields, v, set }: { fields: F[]; v: Record<string, string>; set: (name: string, value: string) => void }): ReactNode {
  const id = useId();
  return <>{fields.map((f) => {
    const value = v[f.name] ?? f.value ?? "";
    if (f.kind === "check") return <label key={f.name} className="check"><input type="checkbox" checked={value === "yes"} onChange={(e) => set(f.name, e.target.checked ? "yes" : "")} />{f.label}</label>;
    return <label key={f.name} htmlFor={id + f.name}>{f.label}{f.optional ? " (you can skip this)" : ""}
      {f.kind === "choice" ? <select id={id + f.name} value={value || f.options?.[0]?.[0] || ""} onChange={(e) => set(f.name, e.target.value)}>{f.options!.map(([a, b]) => <option key={a} value={a}>{b}</option>)}</select>
        : f.kind === "long" ? <textarea id={id + f.name} rows={4} value={value} onChange={(e) => set(f.name, e.target.value)} />
          : <input id={id + f.name} type={f.kind === "password" ? "password" : "text"} inputMode={f.kind === "money" ? "decimal" : undefined} placeholder={f.kind === "money" ? "0.00" : undefined} autoComplete={f.kind === "password" ? "new-password" : "off"} value={value} onChange={(e) => set(f.name, e.target.value)} />}</label>;
  })}</>;
}
/** The second step, when the bank asks for it. */
function CodeAsk({ phone, code, set }: { phone: string | undefined; code: string; set: (c: string) => void }): ReactNode {
  return <>{phone ? <p className="phone" role="status">{phone}</p> : <p className="note">Type the code from your phone.</p>}<label>Six-digit code<input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => set(e.target.value)} /></label></>;
}

/**
 * One thing that a customer can do. The same key goes again after a lost connection or with the code, so nothing happens twice.
 * `shape` can turn what was typed into what the server wants.
 */
function Do({ bank, path, action, title, fields, fixed, shape, button, done, open }: { bank: string; path?: string; action?: string; title: string; fields: F[]; fixed?: object; shape?: (x: Record<string, unknown>) => object; button?: string; done: () => void; open?: boolean }): ReactNode {
  const [v, setV] = useState<Record<string, string>>({}), [key, setKey] = useState(newKey), [busy, setBusy] = useState(false), [say, setSay] = useState<Line | null>(null), [ask, setAsk] = useState<{ phone?: string } | null>(null), [code, setCode] = useState("");
  const change = (name: string, value: string): void => { setV({ ...v, [name]: value }); setKey(newKey()); setSay(null); };
  const go = async (): Promise<void> => {
    const got = values(fields, v);
    if ("error" in got) { setSay({ cls: "fail", text: got.error }); return; }
    const all = { ...fixed, ...got.input }, input = shape ? shape(all) : all;
    setBusy(true); setSay(null);
    const r = await send(bank, path ?? `do/${action}`, path ? { ...input, ...(code ? { code } : {}) } : { key, input, ...(code ? { code } : {}) });
    setBusy(false); setCode("");
    if (r.status === 403 && r.data["again"]) { setAsk({ phone: r.data["phone"] ?? ask?.phone }); setSay(code ? { cls: "fail", text: r.data["error"] } : { cls: "wait", text: r.data["error"] }); return; }
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] ?? "This did not work." }); if (r.status > 0 && r.status < 500) setKey(newKey()); return; }
    const d = r.data, free = d["result"]?.["free"] as { on: string; amount: number }[] | undefined;
    setSay({ cls: d["status"] === "waiting" || d["status"] === "business" ? "wait" : "", text: `${d["message"] ?? "Done."}${free ? ` ${free.filter((x) => x.amount > 0).map((x) => `${full(x.amount)} is planned to be free on ${date(x.on)}`).join(", ")}.` : ""}` });
    setAsk(null); setKey(newKey()); setV({}); done();
  };
  return <details className="act" open={open}><summary>{title}</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void go(); }}>
    <Fields fields={fields} v={v} set={change} />{ask && <CodeAsk phone={ask.phone} code={code} set={setCode} />}
    <button className="go" disabled={busy}>{busy ? "Working…" : button ?? title}</button><Say say={say} />
  </form></details>;
}
/** One button that does one thing. */
function Press({ bank, action, input, label, done, quiet }: { bank: string; action: string; input: object; label: string; done: () => void; quiet?: boolean }): ReactNode {
  const [say, setSay] = useState<Line | null>(null), [ask, setAsk] = useState<{ phone?: string } | null>(null), [code, setCode] = useState(""), [key, setKey] = useState(newKey), [busy, setBusy] = useState(false);
  const go = async (): Promise<void> => {
    setBusy(true);
    const r = await send(bank, `do/${action}`, { key, input, ...(code ? { code } : {}) });
    setBusy(false); setCode("");
    if (r.status === 403 && r.data["again"]) { setAsk({ phone: r.data["phone"] ?? ask?.phone }); setSay({ cls: code ? "fail" : "wait", text: r.data["error"] }); return; }
    setAsk(null); setKey(newKey());
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] ?? "This did not work." }); return; }
    setSay(r.data["status"] === "done" ? null : { cls: "wait", text: r.data["message"] }); done();
  };
  return <span className="press">{ask && <CodeAsk phone={ask.phone} code={code} set={setCode} />}<button type="button" className={quiet ? "no" : "go"} disabled={busy} onClick={() => void go()}>{label}</button><Say say={say} /></span>;
}

/** Takes a picture and makes it small enough to send. */
const shrink = (f: File): Promise<{ data: string; type: "image/jpeg" }> => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(f), img = new Image();
  img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("That file is not a picture.")); };
  img.onload = () => {
    const scale = Math.min(1, 1400 / Math.max(img.width, img.height, 1)), cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.round(img.width * scale)); cv.height = Math.max(1, Math.round(img.height * scale));
    cv.getContext("2d")!.drawImage(img, 0, 0, cv.width, cv.height);
    URL.revokeObjectURL(url);
    const out = cv.toDataURL("image/jpeg", 0.8);
    resolve({ data: out.slice(out.indexOf(",") + 1), type: "image/jpeg" });
  };
  img.src = url;
});
function Photo({ label, set }: { label: string; set: (p: { data: string; type: string } | null) => void }): ReactNode {
  const [state, setState] = useState("");
  return <label>{label}<input type="file" accept="image/jpeg,image/png" capture="environment" onChange={(e) => {
    const f = e.target.files?.[0]; set(null);
    if (!f) { setState(""); return; }
    setState("Reading…"); shrink(f).then((p) => { set(p); setState("Ready."); }, (x: Error) => setState(x.message));
  }} />{state && <small>{state}</small>}</label>;
}

// ---------- before sign-in ----------
interface Info { name: string; kind: Kind; demo: boolean; products: { id: string; name: string; type: string }[] }
function Door({ bank, info, done }: { bank: string; info: Info; done: () => void }): ReactNode {
  const [tab, setTab] = useState<"in" | "new" | "apply" | "status">("in"), [say, setSay] = useState<Line | null>(null);
  const demo = async (who: string): Promise<void> => { const r = await send(bank, "demo", { who }); if (r.status === 200) done(); else setSay({ cls: "fail", text: r.data["error"] }); };
  return <>
    {info.demo && <><h2>Enter as a customer</h2><p>Three made-up people. Choose one.</p><div className="roles">
      <button onClick={() => void demo("person")}><strong>Enter as a person</strong><span>Accounts, a loan, a card, bills and papers.</span></button>
      <button onClick={() => void demo("owner")}><strong>Enter as a business owner</strong><span>The business accounts, its people and what they may do.</span></button>
      <button onClick={() => void demo("clerk")}><strong>Enter as a business clerk</strong><span>May pay from one account. Large payments need the owner.</span></button></div></>}
    <Say say={say} />
    <div className="tabs" role="group" aria-label="Before you sign in">{([["in", "Sign in"], ["new", "First time here"], ["apply", "Open an account or ask for a loan"], ["status", "Look at my application"]] as const).map(([k, w]) => <button key={k} aria-pressed={tab === k} onClick={() => setTab(k)}>{w}</button>)}</div>
    {tab === "in" && <SignIn bank={bank} done={done} />}
    {tab === "new" && <SignUp bank={bank} done={done} />}
    {tab === "apply" && <Apply bank={bank} products={info.products} signedIn={false} accounts={[]} done={() => {}} />}
    {tab === "status" && <Status bank={bank} />}
  </>;
}
function SignIn({ bank, done }: { bank: string; done: () => void }): ReactNode {
  const [v, setV] = useState({ user: "", password: "", code: "" }), [ask, setAsk] = useState<{ phone?: string } | null>(null), [say, setSay] = useState<Line | null>(null);
  const go = async (): Promise<void> => {
    setSay(null);
    const r = await send(bank, "login", { user: v.user, password: v.password, ...(ask && v.code ? { code: v.code } : {}) });
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] }); setV({ ...v, code: "" }); return; }
    if (r.data["step"] === "code") { setAsk({ phone: r.data["phone"] }); return; }
    done();
  };
  return <form className="login" onSubmit={(e) => { e.preventDefault(); void go(); }}>
    <label>Name<input autoComplete="username" value={v.user} onChange={(e) => { setV({ ...v, user: e.target.value }); setAsk(null); }} required /></label>
    <label>Password<input type="password" autoComplete="current-password" value={v.password} onChange={(e) => { setV({ ...v, password: e.target.value }); setAsk(null); }} required /></label>
    {ask && <CodeAsk phone={ask.phone} code={v.code} set={(code) => setV({ ...v, code })} />}
    <button className="go">{ask ? "Sign in" : "Next"}</button><Say say={say} />
    <p className="note">Forgot the password? Call us or come in. We send you a new code by letter.</p></form>;
}
function SignUp({ bank, done }: { bank: string; done: () => void }): ReactNode {
  const fields: F[] = [{ name: "code", label: "The code from our letter" }, { name: "login", label: "Choose a name to sign in with" }, { name: "password", label: "Choose a password (12 letters or more)", kind: "password" }, { name: "second", label: "Your second step", kind: "choice", options: [["text", "A text message (pretend)"], ["app", "A code app on my phone"]] }];
  const [v, setV] = useState<Record<string, string>>({}), [say, setSay] = useState<Line | null>(null), [secret, setSecret] = useState("");
  const go = async (): Promise<void> => {
    const got = values(fields, v);
    if ("error" in got) { setSay({ cls: "fail", text: got.error }); return; }
    const r = await send(bank, "signup", got.input);
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] }); return; }
    if (r.data["secret"]) setSecret(r.data["secret"]); else done();
  };
  if (secret) return <div className="act"><p>Add this key to your code app now. We show it only this one time.</p><p className="phone">{secret}</p><button className="go" onClick={done}>I added it</button></div>;
  return <form className="login" onSubmit={(e) => { e.preventDefault(); void go(); }}><Fields fields={fields} v={v} set={(n, x) => setV({ ...v, [n]: x })} /><button className="go">Start</button><Say say={say} /></form>;
}
function Apply({ bank, products, signedIn, accounts, done }: { bank: string; products: Info["products"]; signedIn: boolean; accounts: [string, string][]; done: () => void }): ReactNode {
  const [kind, setKind] = useState("account"), [v, setV] = useState<Record<string, string>>({}), [words, setWords] = useState<{ text: string; sha: string; terms: Record<string, unknown> } | null>(null), [photo, setPhoto] = useState<{ data: string; type: string } | null>(null), [say, setSay] = useState<Line | null>(null), [ticket, setTicket] = useState(""), [key] = useState(newKey);
  const what: F[] = kind === "loan" ? [{ name: "purpose", label: "What is the loan for?" }, { name: "amount", label: "How much?", kind: "money" }, { name: "months", label: "Pay back over how many months?" }]
    : [{ name: "product", label: "Kind of account", kind: "choice", options: products.map((p) => [p.id, p.name]) }, { name: "amount", label: "First deposit", kind: "money" }, ...(signedIn ? [{ name: "fromAccount", label: "Take it from", kind: "choice" as const, options: [["", "I will bring it to the bank"] as [string, string], ...accounts], optional: true }] : [])];
  const who: F[] = signedIn ? [] : [{ name: "name", label: "Your full name" }, { name: "born", label: "Birth date, like 1990-05-14" }, { name: "address", label: "Address" }, { name: "phone", label: "Telephone" }, { name: "email", label: "Email", optional: true }, { name: "taxId", label: "Made-up tax number, like 900-12-3456" }];
  const sign: F[] = [{ name: "signName", label: "To sign, type your full name" }];
  const change = (n: string, x: string): void => { setV({ ...v, [n]: x }); setWords(null); setSay(null); };
  const terms = (): Record<string, unknown> | null => {
    const got = values([...what, ...sign], v);
    if ("error" in got) { setSay({ cls: "fail", text: got.error }); return null; }
    const t: Record<string, unknown> = { kind, ...got.input };
    if (kind === "loan") t["months"] = Number(t["months"]);
    return t;
  };
  const read = async (): Promise<void> => {
    const t = terms();
    if (!t) return;
    const r = await send(bank, "apply/text", t);
    if (r.status === 200) { setWords({ text: r.data["text"], sha: r.data["sha"], terms: t }); setSay(null); } else setSay({ cls: "fail", text: r.data["error"] });
  };
  const submit = async (): Promise<void> => {
    const got = values(who, v);
    if ("error" in got) { setSay({ cls: "fail", text: got.error }); return; }
    const all = { ...words!.terms, ...got.input, signSha: words!.sha, papers: photo ? [{ name: "Photo paper", ...photo }] : [] };
    const r = signedIn ? await send(bank, "do/apply", { key, input: all }) : await send(bank, "apply", all);
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] }); return; }
    setTicket(r.data["ticket"] ?? ""); setSay({ cls: "", text: "We received it. Staff will look at it. Nothing opens until they say yes." }); setWords(null); setV({}); done();
  };
  return <div className="act"><form onSubmit={(e) => { e.preventDefault(); void (words ? submit() : read()); }}>
    <label>I want<select value={kind} onChange={(e) => { setKind(e.target.value); setWords(null); }}><option value="account">A new account</option><option value="loan">A loan</option></select></label>
    <Fields fields={[...what, ...who, ...sign]} v={v} set={change} />
    {!signedIn && <Photo label="A picture of a photo paper (made up)" set={setPhoto} />}
    {words && <p className="wide say wait">{words.text}</p>}
    <button className="go">{words ? "Sign and send" : "Read what you sign"}</button><Say say={say} />
    {ticket && <p className="wide phone">Your code to look at this application: {ticket}. Write it down.</p>}
  </form></div>;
}
function Status({ bank }: { bank: string }): ReactNode {
  const [ticket, setTicket] = useState(""), [row, setRow] = useState<Record<string, any> | null>(null), [photo, setPhoto] = useState<{ data: string; type: string } | null>(null), [say, setSay] = useState<Line | null>(null);
  const go = async (more: boolean): Promise<void> => {
    const r = await send(bank, "apply/status", { ticket, ...(more && photo ? { papers: [{ name: "More", ...photo }] } : {}) });
    if (r.status === 200) { setRow(r.data); setSay(null); } else { setRow(null); setSay({ cls: "fail", text: r.data["error"] }); }
  };
  return <form className="login" onSubmit={(e) => { e.preventDefault(); void go(false); }}><label>Your application code<input value={ticket} onChange={(e) => setTicket(e.target.value)} required /></label><button className="go">Look</button><Say say={say} />
    {row && <div className="act"><p><b>{row["state"]}</b></p>{row["note"] && <><p>{row["note"]}</p><Photo label="Add a picture" set={setPhoto} /><button type="button" className="go" disabled={!photo} onClick={() => void go(true)}>Send it</button></>}</div>}</form>;
}

// ---------- signed in ----------
interface Account { id: string; number: string; name: string; type: string; owner: string; balance: number; free: number; holds: { until: string | null; amount: number }[]; notice: string | null; pay: boolean; approve: boolean; top: number | null }
interface Loan { id: string; purpose: string; owed: number; next: { due: string; amount: number; paid: number } | null; late: boolean; started: boolean; pay: boolean }
interface Home { day: string; name: string; role: "person" | "owner" | "member"; riskyAbove: number; dayLimit: number; spent: number; second: string; accounts: Account[]; loans: Loan[]; unread: number; requests: number; can: Record<string, boolean> }
interface Screen { bank: string; home: Home; tick: number; done: () => void; info: Info }
function useMy<T>(s: { bank: string; tick: number }, path: string): { data: T | null; view: ReactNode } {
  const d = useData<T>(`${s.bank}/my/${path}`, s.tick);
  return { data: d.data, view: d.data ? null : <Load error={d.error} /> };
}
const short = (a: { name: string; number: string }): string => `${a.name} …${a.number.slice(-4)}`;
const choices = (list: Account[]): [string, string][] => list.map((a) => [a.id, `${short(a)} (${full(a.free)} free)`]);

function Start(s: Screen): ReactNode {
  const [open, setOpen] = useState("");
  if (open) return <><button className="back" onClick={() => setOpen("")}>Back to all accounts</button><History {...s} id={open} /></>;
  return <>
    <h2>Accounts</h2>{!s.home.accounts.length && <p>No accounts to show. The owner of the business decides what you can see.</p>}
    <div className="mycards">{s.home.accounts.map((a) => <button key={a.id} className="mycard" onClick={() => setOpen(a.id)}><span>{short(a)}</span><strong>{full(a.balance)}</strong><span>{full(a.free)} free to use</span>
      {a.holds.map((h, i) => <small key={i}>{full(h.amount)} waits until {h.until ? date(h.until) : "the bank has looked at it"}</small>)}{a.notice && <small className="warn">{a.notice}</small>}</button>)}</div>
    {s.home.loans.length > 0 && <><h2>Loans</h2><div className="mycards">{s.home.loans.map((l) => <button key={l.id} className="mycard" onClick={() => setOpen(l.id)}><span>Loan: {l.purpose}</span><strong>{full(l.owed)}</strong>
      <span>{l.next ? `Next: ${full(l.next.amount - l.next.paid)} on ${date(l.next.due)}` : l.started ? "Nothing is due now." : "Not paid out yet."}</span>{l.late && <small className="warn">A payment is late.</small>}</button>)}</div></>}
  </>;
}
function History({ id, ...s }: Screen & { id: string }): ReactNode {
  const [find, setFind] = useState(""), [skip, setSkip] = useState(0);
  const d = useMy<{ number?: string; routing?: string; loan?: boolean; rows: { entry: number; day: string; memo: string; amount: number; balance?: number }[]; more: boolean }>(s, `accounts/${id}?find=${encodeURIComponent(find)}&skip=${skip}`);
  return <>{d.data?.number && <p>Account number <b>{d.data.number}</b>. Routing number <b>{d.data.routing}</b> (made up).</p>}
    {!d.data?.loan && <label className="find">Search by word, day or amount<input type="search" value={find} onChange={(e) => { setFind(e.target.value); setSkip(0); }} /></label>}
    {d.view}{d.data && <ul className="history">{d.data.rows.map((r) => <li key={r.entry}><span>{date(r.day)}<small>{r.memo}</small></span><span className="n">{full(r.amount)}{r.balance !== undefined && <small>{full(r.balance)}</small>}</span></li>)}{!d.data.rows.length && <li>Nothing here.</li>}</ul>}
    {d.data && (skip > 0 || d.data.more) && <p className="yes"><button className="no" disabled={!skip} onClick={() => setSkip(skip - 100)}>Newer</button><button className="no" disabled={!d.data.more} onClick={() => setSkip(skip + 100)}>Older</button></p>}</>;
}
function Pay(s: Screen): ReactNode {
  const { bank, home, done } = s, payable = home.accounts.filter((a) => a.pay && a.type !== "certificate"), from: F = { name: "from", label: "From", kind: "choice", options: choices(payable) }, amount: F = { name: "amount", label: "Amount", kind: "money" };
  const bills = useMy<{ payees: { id: string; name: string; last4: string }[]; payments: { id: string; name: string; amount: number; status: string; go_day: string }[] }>(s, "bills");
  if (!payable.length) return <p>You have no account that you can pay from here.</p>;
  return <>
    <p className="note">Money to others today: {full(home.spent)} of {full(home.dayLimit)}. Above {full(home.riskyAbove)} we ask for your code again.</p>
    {home.can["own"] && <Do bank={bank} action="transfer.own" title="Move between accounts" fields={[from, { name: "to", label: "To", kind: "choice", options: choices(home.accounts).slice().reverse() }, amount]} done={done} />}
    {home.can["own"] && <Do bank={bank} action="transfer.person" title="Send to someone at this bank" fields={[from, { name: "number", label: "Their account number" }, amount]} done={done} />}
    {home.can["otherBank"] && <Do bank={bank} action="transfer.bank" title="Send to another bank" fields={[from, { name: "name", label: "Their name" }, { name: "routing", label: "Routing number (9 digits)" }, { name: "account", label: "Account number" }, { name: "type", label: "Kind", kind: "choice", options: [["checking", "Checking"], ["savings", "Savings"]] }, amount]} done={done} />}
    {home.can["loanPay"] && home.loans.some((l) => l.started) && <Do bank={bank} action="loan.pay" title="Pay a loan" fields={[{ name: "loan", label: "Loan", kind: "choice", options: home.loans.filter((l) => l.started).map((l) => [l.id, `${l.purpose} (${full(l.owed)} owed)`]) }, from, amount]} done={done} />}
    {home.can["bills"] && <><h2>Bills</h2>{bills.view}{bills.data && <>
      {bills.data.payees.length > 0 && <Do bank={bank} action="bill.pay" title="Pay a bill" fields={[from, { name: "payee", label: "Who to pay", kind: "choice", options: bills.data.payees.map((p) => [p.id, `${p.name} …${p.last4}`]) }, amount, { name: "way", label: "How", kind: "choice", options: [["transfer", "Bank transfer"], ["instant", "Instant payment"], ["check", "Check by mail"]] }, { name: "fraudOk", label: "For an instant payment: I know it cannot be taken back, and I know this person.", kind: "check" }]} done={done} />}
      <Do bank={bank} action="payee.add" title="Add someone to pay" fields={[{ name: "name", label: "Name" }, { name: "address", label: "Address" }, { name: "routing", label: "Routing number" }, { name: "account", label: "Account number" }]} done={done} />
      <ul className="history">{bills.data.payees.map((p) => <li key={p.id}><span>{p.name}<small>Account …{p.last4}</small></span><Press bank={bank} action="payee.stop" input={{ payee: p.id }} label="Remove" done={done} quiet /></li>)}</ul>
      {bills.data.payments.length > 0 && <><h3>Bill payments</h3><ul className="history">{bills.data.payments.map((p) => <li key={p.id}><span>{p.name}<small>{date(p.go_day)}, {p.status}</small></span><span className="n">{full(p.amount)}</span></li>)}</ul></>}</>}</>}
  </>;
}
function Cards(s: Screen): ReactNode {
  const d = useMy<{ rows: { id: string; last4: string; deposit: string; status: string; mine: boolean }[] }>(s, "cards");
  return <>{d.view}{d.data && (d.data.rows.length ? <ul className="history">{d.data.rows.map((c) => <li key={c.id}><span>Card …{c.last4}<small>{c.status === "active" ? "On" : c.status === "locked" ? (c.mine ? "Locked by you" : "Locked. Please call us.") : "Not turned on yet. Call us."}</small></span>
    {c.status === "active" ? <Press bank={s.bank} action="card.lock" input={{ card: c.id }} label="Lock" done={s.done} /> : c.mine ? <Press bank={s.bank} action="card.unlock" input={{ card: c.id }} label="Unlock" done={s.done} /> : null}</li>)}</ul> : <p>No cards.</p>)}</>;
}
function Checks(s: Screen): ReactNode {
  const { bank, home, done } = s, mineAccounts = home.accounts.filter((a) => a.pay && a.type !== "certificate");
  const d = useMy<{ books: { deposit: string; first_no: number; last_no: number; day: string }[]; stops: { deposit: string; check_no: string | null; end_day: string }[]; deposits: { id: number; number: string; amount: number; day: string; state: string; looked: boolean }[] }>(s, "checks");
  const acct: F = { name: "account", label: "Account", kind: "choice", options: choices(mineAccounts) };
  if (!mineAccounts.length) return <p>You have no account for checks here.</p>;
  return <>
    {home.can["picture"] && <Picture {...s} accounts={mineAccounts} />}
    {home.can["stop"] && <Do bank={bank} action="check.stop" title="Stop a check that you wrote" fields={[acct, { name: "check", label: "Check number" }, { name: "reason", label: "Why" }]} done={done} />}
    {home.can["checkbook"] && <Do bank={bank} action="checkbook" title="Order checkbooks" fields={[acct]} button="Order 100 checks (there can be a fee)" done={done} />}
    {d.view}{d.data && <>
      {d.data.deposits.length > 0 && <><h3>Checks that you sent by picture</h3><ul className="history">{d.data.deposits.map((c) => <li key={c.id}><span>Check {c.number}<small>{date(c.day)}. {c.looked ? c.state : "Waits for a look at the pictures."}</small>
        <span><a href={`/api/${bank}/my/check-image/${c.id}/front`} target="_blank" rel="noreferrer">Front</a> · <a href={`/api/${bank}/my/check-image/${c.id}/back`} target="_blank" rel="noreferrer">Back</a></span></span><span className="n">{full(c.amount)}</span></li>)}</ul></>}
      {d.data.stops.length > 0 && <><h3>Stopped checks</h3><ul className="history">{d.data.stops.map((x, i) => <li key={i}><span>Check {x.check_no}</span><span>until {date(x.end_day)}</span></li>)}</ul></>}
      {d.data.books.length > 0 && <><h3>Checkbooks</h3><ul className="history">{d.data.books.map((x, i) => <li key={i}><span>Checks {x.first_no} to {x.last_no}</span><span>{date(x.day)}</span></li>)}</ul></>}</>}
  </>;
}
function Picture({ bank, done, accounts }: Screen & { accounts: Account[] }): ReactNode {
  const fields: F[] = [{ name: "account", label: "Put it into", kind: "choice", options: choices(accounts) }, { name: "amount", label: "Amount on the check", kind: "money" }, { name: "routing", label: "Routing number on the check (9 digits)" }, { name: "checkAccount", label: "Account number on the check" }, { name: "number", label: "Check number" }];
  const [v, setV] = useState<Record<string, string>>({}), [front, setFront] = useState<object | null>(null), [back, setBack] = useState<object | null>(null), [key, setKey] = useState(newKey), [say, setSay] = useState<Line | null>(null), [busy, setBusy] = useState(false), [round, setRound] = useState(0);
  const go = async (): Promise<void> => {
    const got = values(fields, v);
    if ("error" in got) { setSay({ cls: "fail", text: got.error }); return; }
    if (!front || !back) { setSay({ cls: "fail", text: "Take a picture of the front and of the back." }); return; }
    setBusy(true);
    const r = await send(bank, "do/deposit.picture", { key, input: { ...got.input, front, back } });
    setBusy(false);
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] }); if (r.status > 0 && r.status < 500) setKey(newKey()); return; }
    setSay({ cls: "", text: "We received your check. The money is yours to use after we looked at the pictures. Keep the paper check for two weeks." }); setV({}); setFront(null); setBack(null); setKey(newKey()); setRound(round + 1); done();
  };
  return <details className="act"><summary>Deposit a check by picture</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void go(); }}>
    <Fields fields={fields} v={v} set={(n, x) => { setV({ ...v, [n]: x }); setKey(newKey()); setSay(null); }} />
    <Photo key={`f${round}`} label="Front of the check" set={(p) => { setFront(p); setKey(newKey()); }} />
    <Photo key={`b${round}`} label="Back, signed" set={(p) => { setBack(p); setKey(newKey()); }} />
    <button className="go" disabled={busy}>{busy ? "Sending…" : "Send the check"}</button><Say say={say} /></form></details>;
}
interface Papers { letters: { id: number; title: string; day: string }[]; statements: { id: number; from: string; to: string }[]; electronic: { on: boolean; asked: boolean; disclosure: string[] } | null }
function PaperPage(s: Screen): ReactNode {
  const d = useMy<Papers>(s, "papers"), [open, setOpen] = useState("");
  if (open) return <><button className="back" onClick={() => setOpen("")}>Back to all papers</button><Paper {...s} path={open} /></>;
  const e = d.data?.electronic;
  return <>{d.view}{d.data && <>
    {e && <section className="act"><h3>Electronic statements and tax forms</h3>{e.on ? <><p>They are on. Your papers come here.</p><Press bank={s.bank} action="consent.no" input={{}} label="Go back to paper" done={s.done} quiet /></>
      : <>{!e.asked && <><p>You get paper by mail now.</p><Press bank={s.bank} action="consent.ask" input={{}} label="Read what you agree to" done={s.done} /></>}
        {e.asked && <><ul>{e.disclosure.map((x) => <li key={x}>{x}</li>)}</ul><p><a href={`/api/${s.bank}/my/consent/paper`} target="_blank" rel="noreferrer">Open the test paper</a>. It shows a code. This tells us that you can open our papers.</p>
          <Do bank={s.bank} action="consent.yes" title="I agree" fields={[{ name: "code", label: "The code on the test paper" }]} done={s.done} open /></>}</>}</section>}
    <h2>Statements</h2><ul className="history">{d.data.statements.map((x) => <li key={x.id}><span>{date(x.from)} to {date(x.to)}</span><button className="link" onClick={() => setOpen(`statements/${x.id}`)}>Open</button></li>)}{!d.data.statements.length && <li>No statements yet.</li>}</ul>
    <h2>Letters</h2><ul className="history">{d.data.letters.map((x) => <li key={x.id}><span>{x.title}<small>{date(x.day)}</small></span><button className="link" onClick={() => setOpen(`letters/${x.id}`)}>Open</button></li>)}{!d.data.letters.length && <li>No letters yet.</li>}</ul></>}</>;
}
function Paper({ path, ...s }: Screen & { path: string }): ReactNode {
  const d = useMy<Record<string, any>>(s, path);
  if (!d.data) return d.view;
  const p = d.data;
  if (path.startsWith("letters/")) return <article className="paper"><p><b>{p["bank"]}</b><br />{p["bankAddress"]}</p><p>{date(p["day"])}</p><p>{p["name"]}<br />{p["address"]}</p><h2>{p["title"]}</h2><p>{p["opening"]}</p>{(p["body"] as string[]).map((x, i) => <p key={i}>{x}</p>)}<p>{p["closing"]}</p><small>{p["insured"]} {p["unchecked"]}</small><p><button className="no" onClick={() => window.print()}>Print or save</button></p></article>;
  const f = p["facts"] as { bank: string; from: string; to: string; accounts: { id: string; number: string; product: string; opening: number; closing: number; lines: { entry: number; day: string; memo: string; amount: number }[] }[] };
  return <article className="paper"><p><b>{f.bank}</b><br />Statement from {date(f.from)} to {date(f.to)}</p>{f.accounts.map((a) => <div key={a.id}><h3>{a.product} {a.number}</h3><p>Start {full(a.opening)}. End {full(a.closing)}.</p>
    <ul className="history">{a.lines.map((l) => <li key={l.entry}><span>{date(l.day)}<small>{l.memo}</small></span><span className="n">{full(l.amount)}</span></li>)}</ul></div>)}<p><button className="no" onClick={() => window.print()}>Print or save</button></p></article>;
}
function Messages(s: Screen): ReactNode {
  const d = useMy<{ rows: { id: number; from_bank: boolean; kind: string; subject: string; text: string; day: string; seen: boolean }[] }>(s, "messages");
  return <><Do bank={s.bank} action="message.send" title="Write to the bank" fields={[{ name: "subject", label: "About" }, { name: "text", label: "Your message", kind: "long" }]} button="Send" done={s.done} />
    <Press bank={s.bank} action="messages.seen" input={{}} label="Mark all as read" done={s.done} quiet />
    {d.view}{d.data && <ul className="history">{d.data.rows.map((m) => <li key={m.id} className={m.seen ? "" : "new"}><span><b>{m.subject}</b><small>{m.from_bank ? (m.kind === "alert" ? "Alert from the bank (pretend text and email)" : "From the bank") : "From you"}, {date(m.day)}</small>{m.text}</span></li>)}{!d.data.rows.length && <li>No messages.</li>}</ul>}</>;
}
function Settings(s: Screen): ReactNode {
  const { bank, home, done } = s;
  const d = useMy<{ alerts: { low: number | null; large: number | null; signin: boolean; card: boolean; late: boolean }; address: string | null; changes: { address: string; day: string; state: string }[]; applications: { id: number; day: string; state: string; note?: string }[]; products: Info["products"] }>(s, "settings");
  if (!d.data) return d.view;
  const a = d.data.alerts, money = (c: number | null): string => (c === null ? "" : (c / 100).toFixed(2));
  
  return <>
    <h2>Alerts</h2><p className="note">They come to your messages here, and as a pretend text message and email.</p>
    <Do key={JSON.stringify(a)} bank={bank} action="alerts.set" title="Choose your alerts" fields={[{ name: "low", label: "Tell me when an account has less than", kind: "money", value: money(a.low), optional: true }, { name: "large", label: "Tell me when this much or more leaves", kind: "money", value: money(a.large), optional: true },
      { name: "signin", label: "Each sign-in", kind: "check", value: a.signin ? "yes" : "" }, { name: "card", label: "Each card use", kind: "check", value: a.card ? "yes" : "" }, { name: "late", label: "A late loan payment", kind: "check", value: a.late ? "yes" : "" }]}
      shape={(x) => ({ ...x, low: x["low"] ?? null, large: x["large"] ?? null })} button="Save" done={done} />
    {home.role !== "member" && <><h2>Address</h2><p>{d.data.address}</p><Do bank={bank} action="address" title="Change my address" fields={[{ name: "address", label: "New address" }]} done={done} />
      {d.data.changes.map((c, i) => <p key={i} className="note">{c.address}: {c.state}</p>)}</>}
    <h2>Safety</h2>
    <Do bank={bank} path="password" title="Change my password" fields={[{ name: "old", label: "Old password", kind: "password" }, { name: "password", label: "New password (12 letters or more)", kind: "password" }]} done={done} />
    <Do bank={bank} action="limit.set" title={`Daily limit for money to others (now ${full(home.dayLimit)})`} fields={[{ name: "limit", label: "New limit", kind: "money" }]} button="Save" done={done} />
    {home.role !== "member" && <><h2>A new account or a loan</h2>{d.data.applications.map((x) => <p key={x.id}>{date(x.day)}: <b>{x.state}</b> {x.note}</p>)}
      <Apply bank={bank} products={d.data.products} signedIn accounts={choices(home.accounts.filter((x) => x.pay))} done={done} /></>}
  </>;
}
interface Person { id: string; name: string; status: string; role: string }
function Business(s: Screen): ReactNode {
  const req = useMy<{ companies: { id: number; name: string; pays: boolean; collects: boolean }[]; rows: { id: number; what: string; amount: number; who: string; day: string; state: string; canYes: boolean; canNo: boolean }[] }>(s, "requests");
  const firms = req.data?.companies ?? [];
  return <>{firms.length > 0 && <><h2>Pay staff or collect bills</h2><p className="note">One line for each: name, routing number, account number, checking or savings, amount. A second person of your business says yes, and then the bank looks.</p>
    <Do bank={s.bank} action="company.file" title="Make a list" button="Send for a second yes" done={s.done} fields={[{ name: "company", label: "Agreement", kind: "choice", options: firms.map((f) => [String(f.id), f.name]) }, { name: "way", label: "What it does", kind: "choice", options: [["pay", "Pay people"], ["collect", "Collect money"]] },
      { name: "secc", label: "Who is on the list", kind: "choice", options: [["PPD", "People"], ["CCD", "Businesses"]] }, { name: "csv", label: "The list", kind: "long" }]} /></>}<h2>Payments that need a second person</h2>{req.view}{req.data && <ul className="history">{req.data.rows.map((r) => <li key={r.id}><span>{r.what}: <b>{full(r.amount)}</b><small>{r.who}, {date(r.day)}. {r.state}</small></span>
    <span>{r.canYes && <Press bank={s.bank} action="request.approve" input={{ request: r.id }} label="Say yes" done={s.done} />}{r.canNo && <Press bank={s.bank} action="request.decline" input={{ request: r.id }} label="Say no" done={s.done} quiet />}</span></li>)}{!req.data.rows.length && <li>Nothing waits.</li>}</ul>}
    {s.home.role === "owner" && <People {...s} />}</>;
}
function People(s: Screen): ReactNode {
  const d = useMy<{ people: Person[]; accounts: { id: string; name: string }[]; rights: { user: string; account: string; see: boolean; may_pay: boolean; approve: boolean; top: number }[]; twoAbove: number | null }>(s, "users");
  if (!d.data) return d.view;
  const u = d.data, members = u.people.filter((p) => p.role === "member"), name = (id: string): string => u.accounts.find((a) => a.id === id)?.name ?? id;
  return <><h2>Your people</h2><ul className="history">{members.map((p) => <li key={p.id}><span><b>{p.name}</b><small>{p.status === "invited" ? "Has not signed up yet" : "Can sign in"}</small>
      {u.rights.filter((r) => r.user === p.id && r.see).map((r) => <small key={r.account}>{name(r.account)}: see{r.may_pay ? `, pay up to ${full(r.top)}` : ""}{r.approve ? ", say yes to others" : ""}</small>)}</span>
      <Press bank={s.bank} action="user.close" input={{ user: p.id }} label="Remove" done={s.done} quiet /></li>)}{!members.length && <li>Only you.</li>}</ul>
    <Do bank={s.bank} action="user.add" title="Add a person" fields={[{ name: "name", label: "Their name" }, { name: "born", label: "Their day of birth (year-month-day)", optional: true }, { name: "customer", label: "Or their customer number, if they bank here", optional: true }]} done={s.done} />
    {members.length > 0 && <Do bank={s.bank} action="user.rights" title="What a person may do" fields={[{ name: "user", label: "Person", kind: "choice", options: members.map((p) => [p.id, p.name]) }, { name: "account", label: "Account or loan", kind: "choice", options: u.accounts.map((a) => [a.id, a.name]) },
      { name: "see", label: "May see it", kind: "check", value: "yes" }, { name: "may_pay", label: "May pay from it", kind: "check" }, { name: "approve", label: "May say yes to payments of others", kind: "check" }, { name: "top", label: "Most for one payment", kind: "money", value: "0" }]} button="Save" done={s.done} />}
    <Do bank={s.bank} action="biz.two" title={u.twoAbove === null ? "Ask for two people above an amount" : `Two people above ${full(u.twoAbove)}`} fields={[{ name: "above", label: "Above this amount a second person must say yes", kind: "money" }]} button="Save" done={s.done} /></>;
}

const TABS: [string, string, (s: Screen) => ReactNode][] = [["home", "Accounts", Start], ["pay", "Pay", Pay], ["cards", "Cards", Cards], ["checks", "Checks", Checks], ["papers", "Papers", PaperPage], ["messages", "Messages", Messages], ["business", "Business", Business], ["settings", "Settings", Settings]];

function My({ bank, name, rest }: { bank: string; name: string; rest: string }): ReactNode {
  const [tick, setTick] = useState(0), done = useCallback(() => setTick((t) => t + 1), []);
  const info = useData<Info>(`${bank}/my/info`), home = useData<Home>(`${bank}/my/home`, tick);
  useEffect(() => { document.title = `Online banking - ${name}`; }, [name]);
  const go = (tab: string): void => { location.hash = `/${bank}/my/${tab}`; setTick((t) => t + 1); };
  const out = async (): Promise<void> => { await send(bank, "logout", {}); location.hash = `/${bank}/my`; done(); };
  if (!info.data) return <main className="my"><Load error={info.error} /></main>;
  if (home.error?.status === 401) return <main className="my"><h1>{name}</h1><InsuranceSign kind={info.data.kind} demo={info.data.demo} /><p className="lead">Online banking</p><Door bank={bank} info={info.data} done={() => { location.hash = `/${bank}/my`; done(); }} /></main>;
  if (!home.data) return <main className="my"><Load error={home.error} /></main>;
  const h = home.data, tabs = TABS.filter(([k]) => (k !== "business" || h.role !== "person") && (k !== "cards" || h.can["cards"]));
  const [tab, , View] = tabs.find(([k]) => k === rest) ?? tabs[0]!;
  return <main className="my">
    <div className="myhead"><div><h1>{name}</h1><p>{h.name}. Bank day {date(h.day)}.</p></div><button className="no" onClick={() => void out()}>Sign out</button></div>
    <InsuranceSign kind={info.data.kind} demo={info.data.demo} />
    <nav className="mytabs" aria-label="Online banking">{tabs.map(([k, w]) => <button key={k} aria-current={k === tab ? "page" : undefined} onClick={() => go(k)}>{w}{k === "messages" && h.unread > 0 ? ` (${h.unread})` : ""}{k === "business" && h.requests > 0 ? ` (${h.requests})` : ""}</button>)}</nav>
    <View key={tab} bank={bank} home={h} info={info.data} tick={tick} done={done} />
  </main>;
}

// ---------- staff pages ----------
interface OnlineRead { users: { id: string; customer: string; customer_name: string; name: string; role: string; status: string; login: string | null; locked: string | null; lock_why: string | null }[]; applications: { id: number; kind: string; name: string; customer: string | null; amount: number; state: string; day: string; loan: string | null; deposit: string | null }[] }
const STATE: Record<string, string> = { sent: "New", more: "Asked for more", identity: "Check who they are", approved: "Yes", loan: "On the loan list", declined: "No" };
function OnlinePage({ id }: { id: string }): ReactNode {
  const app = useApp(), d = useBank<OnlineRead>("online");
  if (!d.data) return <Load error={d.error} />;
  if (id) return <ApplicationPage id={id} />;
  const users: [string, string][] = d.data.users.filter((u) => u.status !== "closed").map((u) => [u.id, `${u.name} (${u.id})`]);
  return <><h2>Applications</h2>
    <Table heads={["Number", "Day", "Person", "Asks for", ">Amount", "State"]} rows={d.data.applications.map((a) => [<button className="link" onClick={() => app.go("online", String(a.id))}>{a.id}</button>, date(a.day), a.name, a.kind === "loan" ? "A loan" : "An account", full(a.amount), STATE[a.state] ?? a.state])} />
    <h2>Customers who bank online</h2>
    <Table heads={["Number", "Person", "Customer", "Kind", "State"]} rows={d.data.users.map((u) => [u.id, u.name, `${u.customer_name} (${u.customer})`, u.role === "member" ? "Person of a business" : u.role === "owner" ? "Owner of a business" : "Person", u.locked ? `Locked ${date(u.locked)}: ${u.lock_why ?? ""}` : u.status === "invited" ? "Code sent" : u.status === "active" ? "Can sign in" : "Closed"])} />
    <Act type="online.invite" title="Give a customer online banking" fields={[{ name: "customer", label: "Customer number" }, { name: "name", label: "Name of the person", optional: true }, { name: "born", label: "For a business: day of birth of that person", optional: true }, { name: "person", label: "Or that person's customer number", optional: true }]} />
    {users.length > 0 && <><Act type="online.code" title="Send a new code" fields={[{ name: "user", label: "Online customer", kind: "choice", options: users }]} />
      <Act type="online.lock" title="Lock online banking" fields={[{ name: "user", label: "Online customer", kind: "choice", options: users }, { name: "why", label: "Why (only staff see this)" }]} />
      <Act type="online.unlock" title="Open it again" fields={[{ name: "user", label: "Online customer", kind: "choice", options: users }]} />
      <Act type="online.close" title="Close online banking" fields={[{ name: "user", label: "Online customer", kind: "choice", options: users }]} /></>}</>;
}
interface Application { id: number; kind: string; customer: string | null; name: string; born: string | null; address: string | null; phone: string | null; tax_last4: string | null; product: string | null; amount: number; months: number | null; purpose: string | null; from_account: string | null; sign_name: string; sign_day: string; sign_text: string; sign_sha: string; state: string; loan: string | null; deposit: string | null; papers: { id: number; name: string }[] }
function ApplicationPage({ id }: { id: string }): ReactNode {
  const app = useApp(), [why, setWhy] = useState(""), d = useBank<Application>(`online/apply/${encodeURIComponent(id)}${because(why)}`);
  if (!d.data) return <AskReason error={d.error} set={setWhy} />;
  const a = d.data, fixed = { apply: a.id }, open = !["approved", "declined", "loan"].includes(a.state);
  return <><button className="back" onClick={() => app.go("online")}>All applications</button>
    <h2>{a.kind === "loan" ? "A loan" : "An account"} for {a.name}: {STATE[a.state] ?? a.state}</h2>
    <dl><div><dt>Amount</dt><dd>{full(a.amount)}</dd></div>{a.kind === "loan" ? <div><dt>For, over</dt><dd>{a.purpose}, {a.months} months</dd></div> : <div><dt>Kind, money from</dt><dd>{a.product}, {a.from_account ?? "brought to the bank"}</dd></div>}
      <div><dt>Born, telephone</dt><dd>{date(a.born)} {a.phone}</dd></div><div><dt>Address</dt><dd>{a.address}</dd></div><div><dt>Tax number ends in</dt><dd>{a.tax_last4 ?? "On the customer record"}</dd></div><div><dt>Customer</dt><dd>{a.customer ?? "New person"}</dd></div></dl>
    <h3>What was signed</h3><p>{a.sign_text}</p><p className="note">Signed by typing “{a.sign_name}” on {date(a.sign_day)}. Fingerprint of the words: {a.sign_sha.slice(0, 16)}…</p>
    {a.papers.map((p) => <a key={p.id} href={`/api/${app.me.bank.id}/online/apply-paper/${p.id}${because(why)}`} target="_blank" rel="noreferrer"><img className="apaper" src={`/api/${app.me.bank.id}/online/apply-paper/${p.id}${because(why)}`} alt={p.name} /></a>)}
    {open && <><Act type="apply.take" title="Take it up (makes the customer record if new)" fields={[]} fixed={fixed} button="Take up" />
      {a.customer && <p className="note">Check who this person is on the page <button className="link" onClick={() => app.go("identity")}>New customers to check</button> before you say yes.</p>}
      <Act type="apply.more" title="Ask for something more" fields={[{ name: "note", label: "The applicant reads this" }]} fixed={fixed} />
      {a.kind === "loan" ? <Act type="apply.loan" title="Send it to the loan list" fields={[{ name: "rate", label: "Yearly rate in percent" }, { name: "count", label: "Months", kind: "number", value: String(a.months ?? "") }, { name: "dueDay", label: "Pay day of the month (1 to 28)", kind: "number", value: "1" }]} fixed={fixed} />
        : <><Act type="apply.account" title="Say yes to the account" fields={[]} fixed={fixed} button="Yes" /><Act type="apply.decline" title="Say no to the account" fields={[{ name: "why", label: "Why (only staff see this)" }]} fixed={fixed} /></>}</>}
    {a.loan && <p>Loan <button className="link" onClick={() => app.go("loans", a.loan!)}>{a.loan}</button></p>}{a.deposit && <p>Account <button className="link" onClick={() => app.go("people", a.deposit!)}>{a.deposit}</button></p>}</>;
}
function MessagesPage({ id }: { id: string }): ReactNode {
  const app = useApp();
  return id ? <Thread id={id} /> : <Threads open={(u) => app.go("messages" as never, u)} />;
}
function Threads({ open }: { open: (user: string) => void }): ReactNode {
  const d = useBank<{ rows: { user: string; name: string; customer_name: string; subject: string; day: string; waiting: number }[] }>("messages");
  if (!d.data) return <Load error={d.error} />;
  return <Table heads={["Person", "Customer", "Last message", "Day", ">Waiting"]} rows={d.data.rows.map((r) => [<button className="link" onClick={() => open(r.user)}>{r.name}</button>, r.customer_name, r.subject, date(r.day), r.waiting || ""])} />;
}
function Thread({ id }: { id: string }): ReactNode {
  const app = useApp(), [why, setWhy] = useState(""), d = useBank<{ id: string; name: string; customer: string; rows: { id: number; from_bank: boolean; subject: string; text: string; day: string; staff: string | null }[] }>(`messages/${encodeURIComponent(id)}${because(why)}`);
  if (!d.data) return <AskReason error={d.error} set={setWhy} />;
  return <><button className="back" onClick={() => app.go("messages")}>All messages</button><h2>{d.data.name} ({d.data.customer})</h2>
    <Act type="message.answer" title="Answer" fields={[{ name: "subject", label: "About" }, { name: "text", label: "Your answer (the customer reads this)" }]} fixed={{ user: d.data.id }} button="Send" />
    <Act type="message.done" title="Needs no answer" fields={[]} fixed={{ user: d.data.id }} button="Mark as done" />
    <Table heads={["Day", "From", "About", "Words"]} rows={d.data.rows.map((m) => [date(m.day), m.from_bank ? m.staff ?? "The bank" : d.data!.name, m.subject, m.text])} /></>;
}

export default webArea({
  id: "online",
  outside: { id: "my", name: "Online banking", view: My },
  actions: { "online.invite": "Give a customer online banking", "online.code": "New code for online banking", "online.lock": "Lock online banking", "online.unlock": "Open online banking again", "online.close": "Close online banking", "message.answer": "Write to an online customer", "message.done": "Message needs no answer", "apply.take": "Take up an online application", "apply.more": "Ask an applicant for more", "apply.account": "Yes to an online account", "apply.loan": "Online loan application to the loan list", "apply.decline": "No to an online account", "my.check": "Check by picture (online)", "my.address": "New address (online)", "my.approver": "Person of a business who may say yes (online)" },
  pages: [
    { id: "online", group: "Customers", name: "Online banking", asks: "Who banks online, and who asks for something new?", view: OnlinePage,
      explain: () => ({ what: "Forms that came in online, and the customers who can sign in.", why: "Nothing opens by itself. A person looks at each form.", go: "Open a form. Take it up, check who the person is, then decide. Or press “Enter as a customer” on the start page.", words: [["Second step", "A code from a phone, asked after the password."], ["Take up", "Start the work on a form. A new person gets a customer record."]] }) },
    { id: "messages", group: "Customers", name: "Messages", asks: "What did customers write to us?", view: MessagesPage,
      explain: () => ({ what: "Messages from customers in online banking.", why: "An answer here stays with the customer's record, and only that person can read it.", go: "Open a person with a waiting message and answer.", words: [["Waiting", "Messages that nobody answered."]] }) },
  ],
});
