// Online banking: the customer's own side (made for a phone first), and the two staff pages that belong to it.
import { AskReason, because } from "../pages.tsx";
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { date, full, checkList, newKey, toCents, useData } from "../api.ts";
import type { ApiError } from "../api.ts";
import { Act, Load, Table, useApp, useBank } from "../parts.tsx";
import { webArea } from "../registry.ts";
import { wordsFor } from "./onlineWords.ts";
import type { OnlineLang } from "./onlineWords.ts";
import type { Kind } from "../words.ts";
import "./online.css";
import { InsuranceSign } from "./house.tsx";

// ---------- the words in the chosen language ----------
type W = (key: string, vars?: Record<string, string | number>) => string;
const LangCtx = createContext<{ lang: OnlineLang; w: W }>({ lang: "en", w: wordsFor("en") });
const useW = (): { lang: OnlineLang; w: W } => useContext(LangCtx);
/** A date in the chosen language. The day is the bank's day, so noon UTC keeps it on that day. */
const dateIn = (d: string | null | undefined, lang: OnlineLang): string => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString(lang === "es" ? "es-US" : "en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "");

// ---------- talking to the server ----------
interface Answer { status: number; data: Record<string, any> }
async function send(bank: string, path: string, body: object, w: W): Promise<Answer> {
  try {
    const r = await fetch(`/api/${bank}/my/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => ({ error: w("strangeAnswer") })) };
  } catch { return { status: 0, data: { error: w("noAnswer") } }; }
}
interface Line { cls: "" | "fail" | "wait"; text: string }
/** The line is inside a region that is on the page before it has words, so that a screen reader says it when it comes. */
const Say = ({ say, id }: { say: Line | null; id?: string }): ReactNode => <div aria-live="polite" id={id}>{say && <p className={`say ${say.cls}`} role={say.cls === "fail" ? "alert" : undefined}>{say.text}</p>}</div>;
/** "Loading" and a lost connection in the customer's language. Other errors come from the server in that language. */
function MyLoad({ error }: { error: ApiError | null }): ReactNode {
  const { w } = useW();
  return error ? <p className="say fail" role="alert">{error.status === 0 ? w("noAnswer") : error.message}</p> : <p className="note" role="status">{w("loading")}</p>;
}
/** A heading that takes the focus when its page opens. */
function Head({ children }: { children: ReactNode }): ReactNode {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return <h3 ref={ref} tabIndex={-1}>{children}</h3>;
}
const toView = (): void => { setTimeout(() => document.getElementById("view")?.focus()); };

interface F { name: string; label: string; kind?: "money" | "text" | "password" | "choice" | "check" | "long"; options?: [string, string][]; value?: string; optional?: boolean }
function values(fields: F[], v: Record<string, string>, w: W): { input: Record<string, unknown> } | { error: string; field: string } {
  const input: Record<string, unknown> = {};
  for (const f of fields) {
    const x = (v[f.name] ?? f.value ?? (f.kind === "choice" ? f.options?.[0]?.[0] ?? "" : "")).trim();
    if (f.kind === "check") { input[f.name] = x === "yes"; continue; }
    if (x === "") { if (f.optional) continue; return { error: w("fillIn", { label: f.label }), field: f.name }; }
    if (f.kind === "money") { const c = toCents(x); if (c === null) return { error: w("notAmount", { label: f.label }), field: f.name }; input[f.name] = c; }
    else input[f.name] = x;
  }
  return { input };
}
/** `bad` is the field that the error line is about; `errId` is that line. */
function Fields({ fields, v, set, bad, errId }: { fields: F[]; v: Record<string, string>; set: (name: string, value: string) => void; bad?: string; errId?: string }): ReactNode {
  const id = useId(), { w } = useW();
  return <>{fields.map((f) => {
    const value = v[f.name] ?? f.value ?? "", wrong = f.name === bad ? { "aria-invalid": true, "aria-describedby": errId } : {};
    if (f.kind === "check") return <label key={f.name} className="check"><input type="checkbox" checked={value === "yes"} onChange={(e) => set(f.name, e.target.checked ? "yes" : "")} />{f.label}</label>;
    return <label key={f.name} htmlFor={id + f.name}>{f.label}{f.optional ? w("optional") : ""}
      {f.kind === "choice" ? <select {...wrong} id={id + f.name} value={value || f.options?.[0]?.[0] || ""} onChange={(e) => set(f.name, e.target.value)}>{f.options!.map(([a, b]) => <option key={a} value={a}>{b}</option>)}</select>
        : f.kind === "long" ? <textarea {...wrong} id={id + f.name} rows={4} value={value} onChange={(e) => set(f.name, e.target.value)} />
          : <input {...wrong} id={id + f.name} type={f.kind === "password" ? "password" : "text"} inputMode={f.kind === "money" ? "decimal" : undefined} placeholder={f.kind === "money" ? "0.00" : undefined} autoComplete={f.kind === "password" ? "new-password" : "off"} value={value} onChange={(e) => set(f.name, e.target.value)} />}</label>;
  })}</>;
}
/** The second step, when the bank asks for it. */
function CodeAsk({ phone, code, set }: { phone: string | undefined; code: string; set: (c: string) => void }): ReactNode {
  const { w } = useW();
  return <>{phone ? <p className="phone" role="status">{phone}</p> : <p className="note">{w("typeCode")}</p>}<label>{w("sixCode")}<input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => set(e.target.value)} /></label></>;
}

/**
 * One thing that a customer can do. The same key goes again after a lost connection or with the code, so nothing happens twice.
 * `shape` can turn what was typed into what the server wants.
 */
function Do({ bank, path, action, title, fields, fixed, shape, button, done, open }: { bank: string; path?: string; action?: string; title: string; fields: F[]; fixed?: object; shape?: (x: Record<string, unknown>) => object; button?: string; done: () => void; open?: boolean }): ReactNode {
  const { w, lang } = useW();
  const [v, setV] = useState<Record<string, string>>({}), [key, setKey] = useState(newKey), [busy, setBusy] = useState(false), [say, setSay] = useState<Line | null>(null), [ask, setAsk] = useState<{ phone?: string } | null>(null), [code, setCode] = useState(""), [bad, setBad] = useState(""), errId = useId();
  const change = (name: string, value: string): void => { setV({ ...v, [name]: value }); setKey(newKey()); setSay(null); setBad(""); };
  const go = async (): Promise<void> => {
    const got = values(fields, v, w);
    if ("error" in got) { setSay({ cls: "fail", text: got.error }); setBad(got.field); return; }
    setBad("");
    const all = { ...fixed, ...got.input }, input = shape ? shape(all) : all;
    setBusy(true); setSay(null);
    const r = await send(bank, path ?? `do/${action}`, path ? { ...input, ...(code ? { code } : {}) } : { key, input, ...(code ? { code } : {}) }, w);
    setBusy(false); setCode("");
    if (r.status === 403 && r.data["again"]) { setAsk({ phone: r.data["phone"] ?? ask?.phone }); setSay(code ? { cls: "fail", text: r.data["error"] } : { cls: "wait", text: r.data["error"] }); return; }
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] ?? w("didNotWork") }); if (r.status > 0 && r.status < 500) setKey(newKey()); return; }
    const d = r.data, free = d["result"]?.["free"] as { on: string; amount: number }[] | undefined;
    setSay({ cls: d["status"] === "waiting" || d["status"] === "business" ? "wait" : "", text: `${d["message"] ?? w("done")}${free ? ` ${free.filter((x) => x.amount > 0).map((x) => w("plannedFree", { amount: full(x.amount), date: dateIn(x.on, lang) })).join(", ")}.` : ""}` });
    setAsk(null); setKey(newKey()); setV({}); done();
  };
  return <details className="act" open={open}><summary>{title}</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void go(); }}>
    <Fields fields={fields} v={v} set={change} bad={bad} errId={errId} />{ask && <CodeAsk phone={ask.phone} code={code} set={setCode} />}
    <button className="go" disabled={busy}>{busy ? w("working") : button ?? title}</button><Say say={say} id={errId} />
  </form></details>;
}
/** One button that does one thing. */
/** `name` says which one, for a screen reader, where many buttons have the same words. */
function Press({ bank, action, input, label, done, quiet, name }: { bank: string; action: string; input: object; label: string; done: () => void; quiet?: boolean; name?: string }): ReactNode {
  const { w } = useW();
  const [say, setSay] = useState<Line | null>(null), [ask, setAsk] = useState<{ phone?: string } | null>(null), [code, setCode] = useState(""), [key, setKey] = useState(newKey), [busy, setBusy] = useState(false);
  const go = async (): Promise<void> => {
    setBusy(true);
    const r = await send(bank, `do/${action}`, { key, input, ...(code ? { code } : {}) }, w);
    setBusy(false); setCode("");
    if (r.status === 403 && r.data["again"]) { setAsk({ phone: r.data["phone"] ?? ask?.phone }); setSay({ cls: code ? "fail" : "wait", text: r.data["error"] }); return; }
    setAsk(null); setKey(newKey());
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] ?? w("didNotWork") }); return; }
    setSay(r.data["status"] === "done" ? null : { cls: "wait", text: r.data["message"] }); done();
  };
  return <span className="press">{ask && <CodeAsk phone={ask.phone} code={code} set={setCode} />}<button type="button" className={quiet ? "no" : "go"} aria-label={name} disabled={busy} onClick={() => void go()}>{label}</button><Say say={say} /></span>;
}

/** Takes a picture and makes it small enough to send. */
const shrink = (f: File): Promise<{ data: string; type: "image/jpeg" }> => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(f), img = new Image();
  img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("notPicture")); };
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
  const { w } = useW();
  const [state, setState] = useState("");
  return <label>{label}<input type="file" accept="image/jpeg,image/png" capture="environment" onChange={(e) => {
    const f = e.target.files?.[0]; set(null);
    if (!f) { setState(""); return; }
    setState(w("reading")); shrink(f).then((p) => { set(p); setState(w("ready")); }, () => setState(w("notPicture")));
  }} />{state && <small>{state}</small>}</label>;
}

// ---------- before sign-in ----------
interface Info { name: string; kind: Kind; demo: boolean; products: { id: string; name: string; type: string }[] }
function Door({ bank, info, done }: { bank: string; info: Info; done: () => void }): ReactNode {
  const { w } = useW();
  const [tab, setTab] = useState<"in" | "new" | "apply" | "status">("in"), [say, setSay] = useState<Line | null>(null);
  const demo = async (who: string): Promise<void> => { const r = await send(bank, "demo", { who }, w); if (r.status === 200) done(); else setSay({ cls: "fail", text: r.data["error"] }); };
  return <>
    {info.demo && <><h2>{w("enterCustomer")}</h2><p>{w("threePeople")}</p><div className="roles">
      <button onClick={() => void demo("person")}><strong>{w("enterPerson")}</strong><span>{w("enterPersonDesc")}</span></button>
      <button onClick={() => void demo("owner")}><strong>{w("enterOwner")}</strong><span>{w("enterOwnerDesc")}</span></button>
      <button onClick={() => void demo("clerk")}><strong>{w("enterClerk")}</strong><span>{w("enterClerkDesc")}</span></button></div></>}
    <Say say={say} />
    <div className="tabs" role="group" aria-label={w("beforeSignIn")}>{([["in", w("tabSignIn")], ["new", w("tabFirst")], ["apply", w("tabApply")], ["status", w("tabStatus")]] as const).map(([k, label]) => <button key={k} aria-pressed={tab === k} onClick={() => setTab(k)}>{label}</button>)}</div>
    {tab === "in" && <SignIn bank={bank} done={done} />}
    {tab === "new" && <SignUp bank={bank} done={done} />}
    {tab === "apply" && <Apply bank={bank} products={info.products} signedIn={false} accounts={[]} done={() => {}} />}
    {tab === "status" && <Status bank={bank} />}
  </>;
}
function SignIn({ bank, done }: { bank: string; done: () => void }): ReactNode {
  const { w } = useW();
  const [v, setV] = useState({ user: "", password: "", code: "" }), [ask, setAsk] = useState<{ phone?: string } | null>(null), [say, setSay] = useState<Line | null>(null), errId = useId();
  const go = async (): Promise<void> => {
    setSay(null);
    const r = await send(bank, "login", { user: v.user, password: v.password, ...(ask && v.code ? { code: v.code } : {}) }, w);
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] }); setV({ ...v, code: "" }); return; }
    if (r.data["step"] === "code") { setAsk({ phone: r.data["phone"] }); return; }
    done();
  };
  const wrong = say?.cls === "fail" ? { "aria-invalid": true, "aria-describedby": errId } : {};
  return <form className="login" onSubmit={(e) => { e.preventDefault(); void go(); }}>
    <label>{w("name")}<input {...wrong} autoComplete="username" value={v.user} onChange={(e) => { setV({ ...v, user: e.target.value }); setAsk(null); }} required /></label>
    <label>{w("password")}<input {...wrong} type="password" autoComplete="current-password" value={v.password} onChange={(e) => { setV({ ...v, password: e.target.value }); setAsk(null); }} required /></label>
    {ask && <CodeAsk phone={ask.phone} code={v.code} set={(code) => setV({ ...v, code })} />}
    <button className="go">{ask ? w("tabSignIn") : w("next")}</button><Say say={say} id={errId} />
    <p className="note">{w("forgotPassword")}</p></form>;
}
function SignUp({ bank, done }: { bank: string; done: () => void }): ReactNode {
  const { w } = useW();
  const fields: F[] = [{ name: "code", label: w("codeFromLetter") }, { name: "login", label: w("chooseLoginName") }, { name: "password", label: w("choosePassword"), kind: "password" }, { name: "second", label: w("secondStep"), kind: "choice", options: [["text", w("textMessage")], ["app", w("codeApp")]] }];
  const [v, setV] = useState<Record<string, string>>({}), [say, setSay] = useState<Line | null>(null), [secret, setSecret] = useState(""), [bad, setBad] = useState(""), errId = useId();
  const go = async (): Promise<void> => {
    const got = values(fields, v, w);
    if ("error" in got) { setSay({ cls: "fail", text: got.error }); setBad(got.field); return; }
    setBad("");
    const r = await send(bank, "signup", got.input, w);
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] }); return; }
    if (r.data["secret"]) setSecret(r.data["secret"]); else done();
  };
  if (secret) return <div className="act"><p>{w("addKeyNow")}</p><p className="phone">{secret}</p><button className="go" onClick={done}>{w("addedKey")}</button></div>;
  return <form className="login" onSubmit={(e) => { e.preventDefault(); void go(); }}><Fields fields={fields} v={v} set={(n, x) => { setV({ ...v, [n]: x }); setBad(""); }} bad={bad} errId={errId} /><button className="go">{w("start")}</button><Say say={say} id={errId} /></form>;
}
function Apply({ bank, products, signedIn, accounts, done }: { bank: string; products: Info["products"]; signedIn: boolean; accounts: [string, string][]; done: () => void }): ReactNode {
  const { w } = useW();
  const [kind, setKind] = useState("account"), [v, setV] = useState<Record<string, string>>({}), [words, setWords] = useState<{ text: string; sha: string; terms: Record<string, unknown> } | null>(null), [photo, setPhoto] = useState<{ data: string; type: string } | null>(null), [say, setSay] = useState<Line | null>(null), [ticket, setTicket] = useState(""), [key] = useState(newKey), [bad, setBad] = useState(""), errId = useId();
  const what: F[] = kind === "loan" ? [{ name: "purpose", label: w("loanFor") }, { name: "amount", label: w("howMuch"), kind: "money" }, { name: "months", label: w("monthsBack") }]
    : [{ name: "product", label: w("kindOfAccount"), kind: "choice", options: products.map((p) => [p.id, p.name]) }, { name: "amount", label: w("firstDeposit"), kind: "money" }, ...(signedIn ? [{ name: "fromAccount", label: w("takeFrom"), kind: "choice" as const, options: [["", w("bringIt")] as [string, string], ...accounts], optional: true }] : [])];
  const who: F[] = signedIn ? [] : [{ name: "name", label: w("fullName") }, { name: "born", label: w("birthDate") }, { name: "address", label: w("address") }, { name: "phone", label: w("telephone") }, { name: "email", label: w("email"), optional: true }, { name: "taxId", label: w("taxNumber") }];
  const sign: F[] = [{ name: "signName", label: w("signTyping") }];
  const change = (n: string, x: string): void => { setV({ ...v, [n]: x }); setWords(null); setSay(null); setBad(""); };
  const terms = (): Record<string, unknown> | null => {
    const got = values([...what, ...sign], v, w);
    if ("error" in got) { setSay({ cls: "fail", text: got.error }); setBad(got.field); return null; }
    setBad("");
    const t: Record<string, unknown> = { kind, ...got.input };
    if (kind === "loan") t["months"] = Number(t["months"]);
    return t;
  };
  const read = async (): Promise<void> => {
    const t = terms();
    if (!t) return;
    const r = await send(bank, "apply/text", t, w);
    if (r.status === 200) { setWords({ text: r.data["text"], sha: r.data["sha"], terms: t }); setSay(null); } else setSay({ cls: "fail", text: r.data["error"] });
  };
  const submit = async (): Promise<void> => {
    const got = values(who, v, w);
    if ("error" in got) { setSay({ cls: "fail", text: got.error }); setBad(got.field); return; }
    setBad("");
    const all = { ...words!.terms, ...got.input, signSha: words!.sha, papers: photo ? [{ name: "Photo paper", ...photo }] : [] };
    const r = signedIn ? await send(bank, "do/apply", { key, input: all }, w) : await send(bank, "apply", all, w);
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] }); return; }
    setTicket(r.data["ticket"] ?? ""); setSay({ cls: "", text: w("appReceived") }); setWords(null); setV({}); done();
  };
  return <div className="act"><form onSubmit={(e) => { e.preventDefault(); void (words ? submit() : read()); }}>
    <label>{w("iWant")}<select value={kind} onChange={(e) => { setKind(e.target.value); setWords(null); }}><option value="account">{w("newAccount")}</option><option value="loan">{w("aLoan")}</option></select></label>
    <Fields fields={[...what, ...who, ...sign]} v={v} set={change} bad={bad} errId={errId} />
    {!signedIn && <Photo label={w("photoPaper")} set={setPhoto} />}
    {words && <p className="wide say wait">{words.text}</p>}
    <button className="go">{words ? w("signSend") : w("readSign")}</button><Say say={say} id={errId} />
    {ticket && <p className="wide phone">{w("ticketNote", { ticket })}</p>}
  </form></div>;
}
function Status({ bank }: { bank: string }): ReactNode {
  const { w } = useW();
  const [ticket, setTicket] = useState(""), [row, setRow] = useState<Record<string, any> | null>(null), [photo, setPhoto] = useState<{ data: string; type: string } | null>(null), [say, setSay] = useState<Line | null>(null), errId = useId();
  const go = async (more: boolean): Promise<void> => {
    const r = await send(bank, "apply/status", { ticket, ...(more && photo ? { papers: [{ name: "More", ...photo }] } : {}) }, w);
    if (r.status === 200) { setRow(r.data); setSay(null); } else { setRow(null); setSay({ cls: "fail", text: r.data["error"] }); }
  };
  return <form className="login" onSubmit={(e) => { e.preventDefault(); void go(false); }}><label>{w("applicationCode")}<input {...(say ? { "aria-invalid": true, "aria-describedby": errId } : {})} value={ticket} onChange={(e) => setTicket(e.target.value)} required /></label><button className="go">{w("look")}</button><Say say={say} id={errId} />
    {row && <div className="act"><p><b>{row["state"]}</b></p>{row["note"] && <><p>{row["note"]}</p><Photo label={w("addPicture")} set={setPhoto} /><button type="button" className="go" disabled={!photo} onClick={() => void go(true)}>{w("sendIt")}</button></>}</div>}</form>;
}

// ---------- signed in ----------
interface Account { id: string; number: string; name: string; type: string; owner: string; balance: number; free: number; holds: { until: string | null; amount: number }[]; notice: string | null; pay: boolean; approve: boolean; top: number | null }
interface Loan { id: string; purpose: string; owed: number; next: { due: string; amount: number; paid: number } | null; late: boolean; started: boolean; pay: boolean }
interface Home { day: string; name: string; role: "person" | "owner" | "member"; riskyAbove: number; dayLimit: number; spent: number; second: string; accounts: Account[]; loans: Loan[]; unread: number; requests: number; can: Record<string, boolean>; language?: OnlineLang }
interface Screen { bank: string; home: Home; tick: number; done: () => void; info: Info; setLang: (l: OnlineLang) => void }
function useMy<T>(s: { bank: string; tick: number }, path: string): { data: T | null; view: ReactNode } {
  const d = useData<T>(`${s.bank}/my/${path}`, s.tick);
  return { data: d.data, view: d.data ? null : <MyLoad error={d.error} /> };
}
const short = (a: { name: string; number: string }): string => `${a.name} …${a.number.slice(-4)}`;
/** Money free to use. An account below zero shows $0.00 here; the amount below zero is shown on its own line. */
const freeTo = (free: number, w: W): string => w("freeToUse", { amount: full(Math.max(0, free)) });
const choices = (list: Account[], w: W, lang: OnlineLang): [string, string][] => list.map((a) => [a.id, `${short(a)} (${a.free < 0 ? w("freeShort", { amount: full(0) }) : freeTo(a.free, w)})`]);

function Start(s: Screen): ReactNode {
  const { w, lang } = useW();
  const [open, setOpen] = useState("");
  if (open) return <><button className="back" onClick={() => { setOpen(""); toView(); }}>{w("backAccounts")}</button><Head>{w("accountHistory")}</Head><History {...s} id={open} /></>;
  return <>
    {!s.home.accounts.length && <p>{w("noAccounts")}</p>}
    <div className="mycards">{s.home.accounts.map((a) => <button key={a.id} className="mycard" onClick={() => setOpen(a.id)}><span lang="en">{short(a)}</span><strong>{full(a.balance)}</strong><span>{freeTo(a.free, w)}</span>{a.balance < 0 && <small className="warn">{w("belowZero", { amount: full(-a.balance) })}</small>}
      {a.holds.map((h, i) => <small key={i}>{w("waitsUntil", { amount: full(h.amount), when: h.until ? dateIn(h.until, lang) : w("bankLooked") })}</small>)}{a.notice && <small className="warn">{a.notice}</small>}</button>)}</div>
    {s.home.loans.length > 0 && <><h2>{w("loans")}</h2><div className="mycards">{s.home.loans.map((l) => <button key={l.id} className="mycard" onClick={() => setOpen(l.id)}><span>{w("loanPurpose", { purpose: l.purpose })}</span><strong>{full(l.owed)}</strong>
      <span>{l.next ? w("nextPayment", { amount: full(l.next.amount - l.next.paid), date: dateIn(l.next.due, lang) }) : l.started ? w("nothingDue") : w("notPaidOut")}</span>{l.late && <small className="warn">{w("paymentLate")}</small>}</button>)}</div></>}
  </>;
}
function History({ id, ...s }: Screen & { id: string }): ReactNode {
  const { w, lang } = useW();
  const [find, setFind] = useState(""), [skip, setSkip] = useState(0);
  const d = useMy<{ number?: string; routing?: string; loan?: boolean; rows: { entry: number; day: string; memo: string; amount: number; balance?: number }[]; more: boolean }>(s, `accounts/${id}?find=${encodeURIComponent(find)}&skip=${skip}`);
  return <>{d.data?.number && <p>{w("accountNumberIs")} <b>{d.data.number}</b>. {w("routingNumber")} <b>{d.data.routing}</b> {w("madeUp")}.</p>}
    {!d.data?.loan && <label className="find">{w("searchWord")}<input type="search" value={find} onChange={(e) => { setFind(e.target.value); setSkip(0); }} /></label>}
    {d.view}{d.data && <ul className="history">{d.data.rows.map((r) => <li key={r.entry}><span>{dateIn(r.day, lang)}<small>{r.memo}</small></span><span className="n">{full(r.amount)}{r.balance !== undefined && <small>{full(r.balance)}</small>}</span></li>)}{!d.data.rows.length && <li>{w("nothingHere")}</li>}</ul>}
    {d.data && (skip > 0 || d.data.more) && <p className="yes"><button className="no" disabled={!skip} onClick={() => setSkip(skip - 100)}>{w("newer")}</button><button className="no" disabled={!d.data.more} onClick={() => setSkip(skip + 100)}>{w("older")}</button></p>}</>;
}
function Pay(s: Screen): ReactNode {
  const { w, lang } = useW();
  const { bank, home, done } = s, payable = home.accounts.filter((a) => a.pay && a.type !== "certificate"), from: F = { name: "from", label: w("from"), kind: "choice", options: choices(payable, w, lang) }, amount: F = { name: "amount", label: w("amount"), kind: "money" };
  const bills = useMy<{ payees: { id: string; name: string; last4: string }[]; payments: { id: string; name: string; amount: number; status: string; go_day: string }[] }>(s, "bills");
  if (!payable.length) return <p>{w("noPayAccount")}</p>;
  return <>
    <p className="note">{w("moneyToday", { spent: full(home.spent), limit: full(home.dayLimit), risky: full(home.riskyAbove) })}</p>
    {home.can["own"] && <Do bank={bank} action="transfer.own" title={w("moveBetween")} fields={[from, { name: "to", label: w("to"), kind: "choice", options: choices(home.accounts, w, lang).slice().reverse() }, amount]} done={done} />}
    {home.can["own"] && <Do bank={bank} action="transfer.person" title={w("sendSameBank")} fields={[from, { name: "number", label: w("theirAccount") }, amount]} done={done} />}
    {home.can["otherBank"] && <Do bank={bank} action="transfer.bank" title={w("sendOtherBank")} fields={[from, { name: "name", label: w("theirName") }, { name: "routing", label: w("routingNine") }, { name: "account", label: w("accountNumber") }, { name: "type", label: w("kind"), kind: "choice", options: [["checking", w("checking")], ["savings", w("savings")]] }, amount]} done={done} />}
    {home.can["loanPay"] && home.loans.some((l) => l.started) && <Do bank={bank} action="loan.pay" title={w("payLoan")} fields={[{ name: "loan", label: w("loanWord"), kind: "choice", options: home.loans.filter((l) => l.started).map((l) => [l.id, w("owedBy", { purpose: l.purpose, owed: full(l.owed) })]) }, from, amount]} done={done} />}
    {home.can["bills"] && <><h2>{w("bills")}</h2>{bills.view}{bills.data && <>
      {bills.data.payees.length > 0 && <Do bank={bank} action="bill.pay" title={w("payBill")} fields={[from, { name: "payee", label: w("whoToPay"), kind: "choice", options: bills.data.payees.map((p) => [p.id, `${p.name} …${p.last4}`]) }, amount, { name: "way", label: w("how"), kind: "choice", options: [["transfer", w("bankTransfer")], ["instant", w("instantPayment")], ["check", w("checkByMail")]] }, { name: "fraudOk", label: w("instantAck"), kind: "check" }]} done={done} />}
      <Do bank={bank} action="payee.add" title={w("addPayee")} fields={[{ name: "name", label: w("name") }, { name: "address", label: w("address") }, { name: "routing", label: w("routingNine") }, { name: "account", label: w("accountNumber") }]} done={done} />
      <ul className="history">{bills.data.payees.map((p) => <li key={p.id}><span>{p.name}<small>{w("accountEnds", { last4: p.last4 })}</small></span><Press bank={bank} action="payee.stop" input={{ payee: p.id }} label={w("remove")} name={w("removeName", { name: `${p.name} …${p.last4}` })} done={done} quiet /></li>)}</ul>
      {bills.data.payments.length > 0 && <><h3>{w("billPayments")}</h3><ul className="history">{bills.data.payments.map((p) => <li key={p.id}><span>{p.name}<small>{dateIn(p.go_day, lang)}, {w(`pay_${p.status}`)}</small></span><span className="n">{full(p.amount)}</span></li>)}</ul></>}</>}</>}
  </>;
}
function Cards(s: Screen): ReactNode {
  const { w } = useW();
  const d = useMy<{ rows: { id: string; last4: string; deposit: string; status: string; mine: boolean }[] }>(s, "cards");
  return <>{d.view}{d.data && (d.data.rows.length ? <ul className="history">{d.data.rows.map((c) => <li key={c.id}><span>{w("cardEnds", { last4: c.last4 })}<small>{c.status === "active" ? w("cardOn") : c.status === "locked" ? (c.mine ? w("lockedByYou") : w("lockedCall")) : w("notOnYet")}</small></span>
    {c.status === "active" ? <Press bank={s.bank} action="card.lock" input={{ card: c.id }} label={w("lock")} name={w("lockCard", { last4: c.last4 })} done={s.done} /> : c.mine ? <Press bank={s.bank} action="card.unlock" input={{ card: c.id }} label={w("unlock")} name={w("unlockCard", { last4: c.last4 })} done={s.done} /> : null}</li>)}</ul> : <p>{w("noCards")}</p>)}</>;
}
interface MatchRow { id: number; deposit: string; last4: string; check_no: string; amount: number; payee: string; warning: string | null; choice: string }
function Checks(s: Screen): ReactNode {
  const { w, lang } = useW();
  const { bank, home, done } = s, mineAccounts = home.accounts.filter((a) => a.pay && a.type !== "certificate");
  const d = useMy<{ books: { deposit: string; first_no: number; last_no: number; day: string }[]; stops: { deposit: string; check_no: string | null; end_day: string }[]; deposits: { id: number; number: string; amount: number; day: string; state: string; looked: boolean }[]; lists: { day: string; last4: string; n: number; sent_by: string | null }[]; waiting: { last4: string; check_no: string; amount: number; why: "sign" | "both" | "money" | "other" }[]; matches: MatchRow[]; matchHour: number }>(s, "checks");
  const acct: F = { name: "account", label: w("accountWord"), kind: "choice", options: choices(mineAccounts, w, lang) };
  if (!mineAccounts.length) return <p>{w("noCheckAccount")}</p>;
  const hour = (h: number): string => `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 ? "AM" : "PM"}`;
  return <>
    {d.view}{d.data && d.data.matches.length > 0 && <section className="act"><h3>{w("checkNotOnList")}</h3><p className="note">{w("checkNotOnListNote", { hour: hour(d.data.matchHour) })}</p>
      <ul className="history">{d.data.matches.map((m) => <li key={m.id}><span>{w("checkAwaiting", { number: m.check_no, amount: full(m.amount), last4: m.last4 })}
        <small>{m.payee ? w("payeeOnCheck", { payee: m.payee }) : ""}{m.warning ? ` ${m.warning}` : ""} {w("standingChoice", { choice: m.choice === "pay" ? w("standingPay") : w("standingReturn") })}</small></span>
        <span className="press"><Press bank={bank} action="match.answer" input={{ item: m.id, pay: true }} label={w("payIt")} name={w("sayYesTo", { what: w("checkNo", { number: m.check_no }), amount: full(m.amount) })} done={done} />
          <Press bank={bank} action="match.answer" input={{ item: m.id, pay: false }} label={w("sendItBack")} name={w("sayNoTo", { what: w("checkNo", { number: m.check_no }), amount: full(m.amount) })} done={done} quiet /></span></li>)}</ul></section>}
    {d.data && d.data.waiting.length > 0 && <><h3>{w("checksWithBank")}</h3><ul className="history">{d.data.waiting.map((c, i) => <li key={i}><span>{w("checkAwaiting", { number: c.check_no, amount: full(c.amount), last4: c.last4 })}<small>{w(({ sign: "waitSign", both: "waitBoth", money: "waitMoney", other: "waitOther" } as const)[c.why])}</small></span></li>)}</ul></>}
    {home.can["picture"] && <Picture {...s} accounts={mineAccounts} />}
    {home.role !== "person" && <CheckList {...s} accounts={mineAccounts} />}
    {d.data && d.data.lists.length > 0 && <><h3>{w("checkListsSent")}</h3><ul className="history">{d.data.lists.map((l, i) => <li key={i}><span>{w("checkListRow", { n: l.n, last4: l.last4 })}<small>{dateIn(l.day, lang)}{l.sent_by ? `. ${l.sent_by}` : ""}</small></span></li>)}</ul></>}
    {home.can["stop"] && <Do bank={bank} action="check.stop" title={w("stopCheck")} fields={[acct, { name: "check", label: w("checkNumber") }, { name: "reason", label: w("why") }]} done={done} />}
    {home.can["checkbook"] && <Do bank={bank} action="checkbook" title={w("orderCheckbooks")} fields={[acct]} button={w("orderChecks")} done={done} />}
    {d.data && <>
      {d.data.deposits.length > 0 && <><h3>{w("checksByPicture")}</h3><ul className="history">{d.data.deposits.map((c) => <li key={c.id}><span>{w("checkNo", { number: c.number })}<small>{dateIn(c.day, lang)}. {c.looked ? c.state : w("waitsLook")}</small>
        <span><a href={`/api/${bank}/my/check-image/${c.id}/front`} aria-label={w("frontOf", { number: c.number })} target="_blank" rel="noreferrer">{w("front")}</a> · <a href={`/api/${bank}/my/check-image/${c.id}/back`} aria-label={w("backOf", { number: c.number })} target="_blank" rel="noreferrer">{w("back")}</a></span></span><span className="n">{full(c.amount)}</span></li>)}</ul></>}
      {d.data.stops.length > 0 && <><h3>{w("stoppedChecks")}</h3><ul className="history">{d.data.stops.map((x, i) => <li key={i}><span>{w("checkNo", { number: x.check_no ?? "" })}</span><span>{w("untilDay", { date: dateIn(x.end_day, lang) })}</span></li>)}</ul></>}
      {d.data.books.length > 0 && <><h3>{w("checkbooks")}</h3><ul className="history">{d.data.books.map((x, i) => <li key={i}><span>{w("checksRange", { first: x.first_no, last: x.last_no })}</span><span>{dateIn(x.day, lang)}</span></li>)}</ul></>}</>}
  </>;
}
/** A business sends the list of the checks that it wrote: one by one, or a file in the same form that the bank's staff use. */
function CheckList({ bank, done, accounts }: Screen & { accounts: Account[] }): ReactNode {
  const { w, lang } = useW(), fileId = useId();
  const fields: F[] = [{ name: "account", label: w("accountWord"), kind: "choice", options: choices(accounts, w, lang) }];
  const [v, setV] = useState<Record<string, string>>({}), [text, setText] = useState(""), [one, setOne] = useState({ number: "", amount: "", payee: "" }), [key, setKey] = useState(newKey), [say, setSay] = useState<Line | null>(null), [busy, setBusy] = useState(false), [ask, setAsk] = useState<{ phone?: string } | null>(null), [code, setCode] = useState("");
  const change = (t: string): void => { setText(t); setKey(newKey()); setSay(null); };
  const add = (): void => { if (!one.number.trim() || !one.amount.trim() || !one.payee.trim()) { setSay({ cls: "fail", text: w("checkListBad", { line: "" }) }); return; } change(`${text.trim() ? `${text.trim()}\n` : ""}${one.number} | ${one.amount} | ${one.payee}`); setOne({ number: "", amount: "", payee: "" }); };
  const go = async (): Promise<void> => {
    const got = values(fields, v, w), list = checkList(text);
    if ("error" in got) { setSay({ cls: "fail", text: got.error }); return; }
    if ("bad" in list || !list.items.length) { setSay({ cls: "fail", text: w("checkListBad", { line: "bad" in list ? list.bad : "" }) }); return; }
    setBusy(true);
    const r = await send(bank, "do/check.list", { key, input: { ...got.input, items: list.items }, ...(code ? { code } : {}) }, w);
    setBusy(false); setCode("");
    if (r.status === 403 && r.data["again"]) { setAsk({ phone: r.data["phone"] ?? ask?.phone }); setSay({ cls: code ? "fail" : "wait", text: r.data["error"] }); return; }
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] ?? w("didNotWork") }); if (r.status > 0 && r.status < 500) setKey(newKey()); return; }
    setSay({ cls: "", text: r.data["message"] ?? w("done") }); setText(""); setAsk(null); setKey(newKey()); done();
  };
  return <details className="act"><summary>{w("checkListSend")}</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void go(); }}>
    <Fields fields={fields} v={v} set={(n, x) => { setV({ ...v, [n]: x }); setKey(newKey()); setSay(null); }} />
    {([["number", "checkNumber"], ["amount", "checkAmount"], ["payee", "checkListPayee"]] as const).map(([name, word]) => <label key={name}>{w(word)}<input value={one[name]} onChange={(e) => setOne({ ...one, [name]: e.target.value })} /></label>)}
    <button type="button" className="link" onClick={add}>{w("checkListAdd")}</button>
    <label htmlFor={fileId} className="wide">{w("checkListFile")}</label><input id={fileId} type="file" accept=".txt,.csv,text/plain,text/csv" onChange={(e) => { void e.target.files?.[0]?.text().then(change); }} />
    <label className="wide">{w("checkListLines")}<textarea rows={4} value={text} onChange={(e) => change(e.target.value)} style={{ width: "100%" }} /></label>
    {ask && <CodeAsk phone={ask.phone} code={code} set={setCode} />}
    <button className="go" disabled={busy}>{busy ? w("sending") : w("checkListSend")}</button><Say say={say} /></form></details>;
}
function Picture({ bank, done, accounts }: Screen & { accounts: Account[] }): ReactNode {
  const { w, lang } = useW();
  const fields: F[] = [{ name: "account", label: w("putInto"), kind: "choice", options: choices(accounts, w, lang) }, { name: "amount", label: w("checkAmount"), kind: "money" }, { name: "routing", label: w("checkRouting") }, { name: "checkAccount", label: w("checkAccountNo") }, { name: "number", label: w("checkNumber") }];
  const [v, setV] = useState<Record<string, string>>({}), [front, setFront] = useState<object | null>(null), [back, setBack] = useState<object | null>(null), [key, setKey] = useState(newKey), [say, setSay] = useState<Line | null>(null), [busy, setBusy] = useState(false), [round, setRound] = useState(0);
  const go = async (): Promise<void> => {
    const got = values(fields, v, w);
    if ("error" in got) { setSay({ cls: "fail", text: got.error }); return; }
    if (!front || !back) { setSay({ cls: "fail", text: w("takePicture") }); return; }
    setBusy(true);
    const r = await send(bank, "do/deposit.picture", { key, input: { ...got.input, front, back } }, w);
    setBusy(false);
    if (r.status !== 200) { setSay({ cls: "fail", text: r.data["error"] }); if (r.status > 0 && r.status < 500) setKey(newKey()); return; }
    setSay({ cls: "", text: w("checkReceived") }); setV({}); setFront(null); setBack(null); setKey(newKey()); setRound(round + 1); done();
  };
  return <details className="act"><summary>{w("depositPicture")}</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void go(); }}>
    <Fields fields={fields} v={v} set={(n, x) => { setV({ ...v, [n]: x }); setKey(newKey()); setSay(null); }} />
    <Photo key={`f${round}`} label={w("frontOfCheck")} set={(p) => { setFront(p); setKey(newKey()); }} />
    <Photo key={`b${round}`} label={w("backSigned")} set={(p) => { setBack(p); setKey(newKey()); }} />
    <button className="go" disabled={busy}>{busy ? w("sending") : w("sendCheck")}</button><Say say={say} /></form></details>;
}
interface Papers { letters: { id: number; title: string; day: string }[]; statements: { id: number; from: string; to: string; accounts: { id: string; name: string; number: string }[] }[]; electronic: { on: boolean; asked: boolean; disclosure: string[] } | null }
function PaperPage(s: Screen): ReactNode {
  const { w, lang } = useW();
  const d = useMy<Papers>(s, "papers"), [open, setOpen] = useState("");
  if (open) return <><button className="back" onClick={() => { setOpen(""); toView(); }}>{w("backPapers")}</button><Paper {...s} path={open} /></>;
  const e = d.data?.electronic;
  return <>{d.view}{d.data && <>
    {e && <section className="act"><h3>{w("electronicPapers")}</h3>{e.on ? <><p>{w("electronicOn")}</p><Press bank={s.bank} action="consent.no" input={{}} label={w("backToPaper")} done={s.done} quiet /></>
      : <>{!e.asked && <><p>{w("paperByMail")}</p><Press bank={s.bank} action="consent.ask" input={{}} label={w("readAgree")} done={s.done} /></>}
        {e.asked && <><ul>{e.disclosure.map((x) => <li key={x}>{x}</li>)}</ul><p><a href={`/api/${s.bank}/my/consent/paper`} target="_blank" rel="noreferrer">{w("openTestPaper")}</a>. {w("testPaperCode")}</p>
          <Do bank={s.bank} action="consent.yes" title={w("iAgree")} fields={[{ name: "code", label: w("codeOnTest") }]} done={s.done} open /></>}</>}</section>}
    <h2>{w("statements")}</h2><ul className="history">{d.data.statements.flatMap((x) => x.accounts.map((a) => <li key={`${x.id}-${a.id}`}><span><span lang="en">{short(a)}</span><small>{dateIn(x.from, lang)} – {dateIn(x.to, lang)}</small></span><button className="link" aria-label={w("openStatement", { name: short(a), from: dateIn(x.from, lang), to: dateIn(x.to, lang) })} onClick={() => setOpen(`statements/${x.id}`)}>{w("open")}</button></li>))}{!d.data.statements.some((x) => x.accounts.length) && <li>{w("noStatements")}</li>}</ul>
    <h2>{w("letters")}</h2><ul className="history">{d.data.letters.map((x) => <li key={x.id}><span>{x.title}<small>{dateIn(x.day, lang)}</small></span><button className="link" aria-label={w("openLetter", { title: x.title, date: dateIn(x.day, lang) })} onClick={() => setOpen(`letters/${x.id}`)}>{w("open")}</button></li>)}{!d.data.letters.length && <li>{w("noLetters")}</li>}</ul></>}</>;
}
interface Words4 { title: string; opening: string; body: string[]; closing: string }
/** A letter in the language it was written in. A Spanish letter can also be read in English. */
function Letter({ p }: { p: Record<string, any> }): ReactNode {
  const { w } = useW();
  const [english, setEnglish] = useState(false);
  const written = p["lang"] as OnlineLang, inEnglish = english && !!p["english"], of: OnlineLang = inEnglish ? "en" : written, t = (inEnglish ? p["english"] : p) as Words4;
  return <article className="paper" lang={of}>
    {p["english"] && <p><button type="button" className="no" lang={inEnglish ? "es" : "en"} onClick={() => setEnglish(!english)}>{inEnglish ? "En español" : "In English"}</button></p>}
    <p><b>{p["bank"]}</b><br />{p["bankAddress"]}</p><p>{dateIn(p["day"], of)}</p><p>{p["name"]}<br />{p["address"]}</p><Head>{t.title}</Head><p>{t.opening}</p>{t.body.map((x, i) => <p key={i}>{x}</p>)}<p>{t.closing}</p><small lang={written}>{p["insured"]} {p["unchecked"]}</small><p><button className="no" onClick={() => window.print()}>{w("printSave")}</button></p></article>;
}
function Paper({ path, ...s }: Screen & { path: string }): ReactNode {
  const { w, lang } = useW();
  const d = useMy<Record<string, any>>(s, path);
  if (!d.data) return d.view;
  const p = d.data;
  if (path.startsWith("letters/")) return <Letter p={p} />;
  const f = p["facts"] as { bank: string; from: string; to: string; accounts: { id: string; number: string; product: string; opening: number; closing: number; lines: { entry: number; day: string; memo: string; amount: number }[] }[] };
  return <article className="paper"><Head>{w("statements")}</Head><p><b>{f.bank}</b><br />{w("statementFrom", { from: dateIn(f.from, lang), to: dateIn(f.to, lang) })}</p>{f.accounts.map((a) => <div key={a.id}><h4 lang="en">{a.product} {a.number}</h4><p>{w("startEnd", { start: full(a.opening), end: full(a.closing) })}</p>
    <ul className="history">{a.lines.map((l) => <li key={l.entry}><span>{dateIn(l.day, lang)}<small>{l.memo}</small></span><span className="n">{full(l.amount)}</span></li>)}</ul></div>)}<p><button className="no" onClick={() => window.print()}>{w("printSave")}</button></p></article>;
}
function Messages(s: Screen): ReactNode {
  const { w, lang } = useW();
  const d = useMy<{ rows: { id: number; from_bank: boolean; kind: string; subject: string; text: string; day: string; seen: boolean }[] }>(s, "messages");
  return <><Do bank={s.bank} action="message.send" title={w("writeBank")} fields={[{ name: "subject", label: w("about") }, { name: "text", label: w("yourMessage"), kind: "long" }]} button={w("send")} done={s.done} />
    <Press bank={s.bank} action="messages.seen" input={{}} label={w("markRead")} done={s.done} quiet />
    {d.view}{d.data && <ul className="history">{d.data.rows.map((m) => <li key={m.id} className={m.seen ? "" : "new"}><span><b>{m.subject}</b><small>{m.from_bank ? (m.kind === "alert" ? w("alertFromBank") : w("fromBank")) : w("fromYou")}, {dateIn(m.day, lang)}</small>{m.text}</span></li>)}{!d.data.rows.length && <li>{w("noMessages")}</li>}</ul>}</>;
}
function Settings(s: Screen): ReactNode {
  const { w, lang } = useW();
  const { bank, home, done } = s;
  const d = useMy<{ alerts: { low: number | null; large: number | null; signin: boolean; card: boolean; late: boolean }; address: string | null; changes: { address: string; day: string; state: string }[]; applications: { id: number; day: string; state: string; note?: string }[]; products: Info["products"] }>(s, "settings");
  if (!d.data) return d.view;
  const a = d.data.alerts, money = (c: number | null): string => (c === null ? "" : (c / 100).toFixed(2));
  return <>
    <h2>{w("language")}</h2><p className="note">{w("chooseLanguage")}</p>
    <p className="yes"><Press bank={bank} action="language.set" input={{ language: "en" }} label={w("english")} done={() => s.setLang("en")} quiet={lang !== "en"} /> <Press bank={bank} action="language.set" input={{ language: "es" }} label={w("spanish")} done={() => s.setLang("es")} quiet={lang !== "es"} /></p>
    <h2>{w("alerts")}</h2><p className="note">{w("alertsNote")}</p>
    <Do key={JSON.stringify(a)} bank={bank} action="alerts.set" title={w("chooseAlerts")} fields={[{ name: "low", label: w("alertLow"), kind: "money", value: money(a.low), optional: true }, { name: "large", label: w("alertLarge"), kind: "money", value: money(a.large), optional: true },
      { name: "signin", label: w("alertSignin"), kind: "check", value: a.signin ? "yes" : "" }, { name: "card", label: w("alertCard"), kind: "check", value: a.card ? "yes" : "" }, { name: "late", label: w("alertLate"), kind: "check", value: a.late ? "yes" : "" }]}
      shape={(x) => ({ ...x, low: x["low"] ?? null, large: x["large"] ?? null })} button={w("save")} done={done} />
    {home.role !== "member" && <><h2>{w("address")}</h2><p>{d.data.address}</p><Do bank={bank} action="address" title={w("changeAddress")} fields={[{ name: "address", label: w("newAddress") }]} done={done} />
      {d.data.changes.map((c, i) => <p key={i} className="note">{c.address}: {c.state}</p>)}</>}
    <h2>{w("safety")}</h2>
    <Do bank={bank} path="password" title={w("changePassword")} fields={[{ name: "old", label: w("oldPassword"), kind: "password" }, { name: "password", label: w("newPassword"), kind: "password" }]} done={done} />
    <Do bank={bank} action="limit.set" title={w("dailyLimit", { limit: full(home.dayLimit) })} fields={[{ name: "limit", label: w("newLimit"), kind: "money" }]} button={w("save")} done={done} />
    {home.role !== "member" && <><h2>{w("newAccountOrLoan")}</h2>{d.data.applications.map((x) => <p key={x.id}>{dateIn(x.day, lang)}: <b>{x.state}</b> {x.note}</p>)}
      <Apply bank={bank} products={d.data.products} signedIn accounts={choices(home.accounts.filter((x) => x.pay), w, lang)} done={done} /></>}
  </>;
}
interface Person { id: string; name: string; status: string; role: string }
function Business(s: Screen): ReactNode {
  const { w, lang } = useW();
  const req = useMy<{ companies: { id: number; name: string; pays: boolean; collects: boolean }[]; rows: { id: number; what: string; amount: number; who: string; day: string; state: string; canYes: boolean; canNo: boolean }[] }>(s, "requests");
  const firms = req.data?.companies ?? [];
  return <>{firms.length > 0 && <><h2>{w("payStaff")}</h2><p className="note">{w("companyNote")}</p>
    <Do bank={s.bank} action="company.file" title={w("makeList")} button={w("sendSecondYes")} done={s.done} fields={[{ name: "company", label: w("agreement"), kind: "choice", options: firms.map((f) => [String(f.id), f.name]) }, { name: "way", label: w("whatItDoes"), kind: "choice", options: [["pay", w("payPeople")], ["collect", w("collectMoney")]] },
      { name: "secc", label: w("whoOnList"), kind: "choice", options: [["PPD", w("peopleWord")], ["CCD", w("businessesWord")]] }, { name: "csv", label: w("theList"), kind: "long" }]} /></>}<h2>{w("needSecond")}</h2>{req.view}{req.data && <ul className="history">{req.data.rows.map((r) => <li key={r.id}><span>{r.what}: <b>{full(r.amount)}</b><small>{w("requestLine", { who: r.who, date: dateIn(r.day, lang), state: r.state })}</small></span>
    <span>{r.canYes && <Press bank={s.bank} action="request.approve" input={{ request: r.id }} label={w("sayYes")} name={w("sayYesTo", { what: r.what, amount: full(r.amount) })} done={s.done} />}{r.canNo && <Press bank={s.bank} action="request.decline" input={{ request: r.id }} label={w("sayNo")} name={w("sayNoTo", { what: r.what, amount: full(r.amount) })} done={s.done} quiet />}</span></li>)}{!req.data.rows.length && <li>{w("nothingWaits")}</li>}</ul>}
    {s.home.role === "owner" && <People {...s} />}</>;
}
function People(s: Screen): ReactNode {
  const { w } = useW();
  const d = useMy<{ people: Person[]; accounts: { id: string; name: string }[]; rights: { user: string; account: string; see: boolean; may_pay: boolean; approve: boolean; top: number }[]; twoAbove: number | null }>(s, "users");
  if (!d.data) return d.view;
  const u = d.data, members = u.people.filter((p) => p.role === "member"), name = (id: string): string => u.accounts.find((a) => a.id === id)?.name ?? id;
  return <><h2>{w("yourPeople")}</h2><ul className="history">{members.map((p) => <li key={p.id}><span><b>{p.name}</b><small>{p.status === "invited" ? w("notSignedUp") : w("canSignIn")}</small>
      {u.rights.filter((r) => r.user === p.id && r.see).map((r) => <small key={r.account}>{name(r.account)}: {w("seeWord")}{r.may_pay ? `, ${w("payUpTo", { amount: full(r.top) })}` : ""}{r.approve ? `, ${w("sayYesOthers")}` : ""}</small>)}</span>
      <Press bank={s.bank} action="user.close" input={{ user: p.id }} name={w("removeName", { name: p.name })} label={w("remove")} done={s.done} quiet /></li>)}{!members.length && <li>{w("onlyYou")}</li>}</ul>
    <Do bank={s.bank} action="user.add" title={w("addPerson")} fields={[{ name: "name", label: w("theirName") }, { name: "born", label: w("theirBirth"), optional: true }, { name: "customer", label: w("theirCustomer"), optional: true }]} done={s.done} />
    {members.length > 0 && <Do bank={s.bank} action="user.rights" title={w("personRights")} fields={[{ name: "user", label: w("personWord"), kind: "choice", options: members.map((p) => [p.id, p.name]) }, { name: "account", label: w("accountOrLoan"), kind: "choice", options: u.accounts.map((a) => [a.id, a.name]) },
      { name: "see", label: w("maySee"), kind: "check", value: "yes" }, { name: "may_pay", label: w("mayPayFrom"), kind: "check" }, { name: "approve", label: w("maySayYes"), kind: "check" }, { name: "top", label: w("mostOne"), kind: "money", value: "0" }]} button={w("save")} done={s.done} />}
    <Do bank={s.bank} action="biz.two" title={u.twoAbove === null ? w("askTwo") : w("twoAbove", { amount: full(u.twoAbove) })} fields={[{ name: "above", label: w("aboveSecond"), kind: "money" }]} button={w("save")} done={s.done} /></>;
}

const TABS: [string, string, (s: Screen) => ReactNode][] = [["home", "tabAccounts", Start], ["pay", "tabPay", Pay], ["cards", "tabCards", Cards], ["checks", "tabChecks", Checks], ["papers", "tabPapers", PaperPage], ["messages", "tabMessages", Messages], ["business", "tabBusiness", Business], ["settings", "tabSettings", Settings]];

function My({ bank, name, rest }: { bank: string; name: string; rest: string }): ReactNode {
  const [tick, setTick] = useState(0), done = useCallback(() => setTick((t) => t + 1), []);
  // The server reads the language of the screen from this cookie, also before sign-in.
  const tell = useCallback((l: OnlineLang) => { document.cookie = `cblang=${l}; Path=/api/${bank}/my; SameSite=Strict`; }, [bank]);
  const [lang, setLangState] = useState<OnlineLang>(() => { const l = typeof localStorage !== "undefined" && localStorage.getItem("onlineLang") === "es" ? "es" : "en"; tell(l); return l; });
  const setLang = useCallback((l: OnlineLang) => { tell(l); setLangState(l); try { localStorage.setItem("onlineLang", l); } catch { /* the choice still works for this visit */ } }, [tell]);
  const info = useData<Info>(`${bank}/my/info`), home = useData<Home>(`${bank}/my/home`, tick);
  const w = wordsFor(lang), picked = useRef(false);
  /** The choice of a signed-in person is saved for that person. */
  const save = (l: OnlineLang): void => { void send(bank, "do/language.set", { key: newKey(), input: { language: l } }, w).then(done); };
  /** The buttons on every page. A choice made before sign-in is saved when the person has signed in. */
  const pick = (l: OnlineLang): void => { setLang(l); if (home.data) save(l); else picked.current = true; };
  useEffect(() => {
    const h = home.data;
    if (!h) return;
    if (picked.current) { picked.current = false; if (h.language !== lang) save(lang); } else if (h.language) setLang(h.language);
  }, [home.data?.name, home.data?.language]);
  useEffect(() => { document.title = `${w("onlineBanking")} - ${name}`; document.documentElement.lang = lang; return () => { document.documentElement.lang = "en"; }; }, [name, lang]);
  const go = (tab: string): void => { location.hash = `/${bank}/my/${tab}`; setTick((t) => t + 1); };
  const out = async (): Promise<void> => { await send(bank, "logout", {}, w); picked.current = false; location.hash = `/${bank}/my`; done(); };
  return <LangCtx.Provider value={{ lang, w }}>
    <button type="button" className="skip" onClick={() => document.getElementById("mymain")?.focus()}>{w("skip")}</button>
    {!info.data ? <main className="my" id="mymain" tabIndex={-1} lang={lang}><MyLoad error={info.error} /></main> : <>
      <LangPick lang={lang} set={pick} w={w} />
      {home.error?.status === 401 ? <main className="my" id="mymain" tabIndex={-1} lang={lang}><h1>{name}</h1><InsuranceSign kind={info.data.kind} demo={info.data.demo} /><p className="lead">{w("onlineBanking")}</p><Door bank={bank} info={info.data} done={() => { location.hash = `/${bank}/my`; done(); }} /></main>
        : !home.data ? <main className="my" id="mymain" tabIndex={-1} lang={lang}><MyLoad error={home.error} /></main>
          : <Signed bank={bank} name={name} rest={rest} home={home.data} info={info.data} tick={tick} done={done} go={go} out={out} setLang={setLang} />}</>}
  </LangCtx.Provider>;
}
/** The language buttons: on every page of online banking, so a customer can change it before and after sign-in. */
function LangPick({ lang, set, w }: { lang: OnlineLang; set: (l: OnlineLang) => void; w: W }): ReactNode {
  return <p className="langpick" role="group" aria-label={w("language")}>
    <button type="button" lang="en" aria-pressed={lang === "en"} onClick={() => set("en")}>{w("english")}</button>
    <button type="button" lang="es" aria-pressed={lang === "es"} onClick={() => set("es")}>{w("spanish")}</button>
  </p>;
}
function Signed({ bank, name, rest, home, info, tick, done, go, out, setLang }: { bank: string; name: string; rest: string; home: Home; info: Info; tick: number; done: () => void; go: (tab: string) => void; out: () => Promise<void>; setLang: (l: OnlineLang) => void }): ReactNode {
  const { w, lang } = useW();
  const h = home, tabs = TABS.filter(([k]) => (k !== "business" || h.role !== "person") && (k !== "cards" || h.can["cards"]));
  const [tab, tabName, View] = tabs.find(([k]) => k === rest) ?? tabs[0]!;
  // After a change of page, the focus goes to its heading, so that the next key starts there.
  const head = useRef<HTMLHeadingElement>(null), was = useRef(tab);
  useEffect(() => { if (was.current !== tab) { was.current = tab; head.current?.focus(); } }, [tab]);
  return <main className="my" id="mymain" tabIndex={-1}>
    <div className="myhead"><div><h1>{name}</h1><p>{h.name}. {w("bankDay", { date: dateIn(h.day, lang) })}</p></div><button className="no" onClick={() => void out()}>{w("signOut")}</button></div>
    <InsuranceSign kind={info.kind} demo={info.demo} />
    <nav className="mytabs" aria-label={w("onlineBanking")}>{tabs.map(([k, label]) => <button key={k} aria-current={k === tab ? "page" : undefined} onClick={() => go(k)}>{w(label)}{k === "messages" && h.unread > 0 ? ` (${h.unread})` : ""}{k === "business" && h.requests > 0 ? ` (${h.requests})` : ""}</button>)}</nav>
    <h2 id="view" ref={head} tabIndex={-1}>{w(tabName)}</h2>
    <View key={tab} bank={bank} home={h} info={info} tick={tick} done={done} setLang={setLang} />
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
interface Application { id: number; kind: string; customer: string | null; name: string; born: string | null; address: string | null; phone: string | null; tax_last4: string | null; product: string | null; amount: number; months: number | null; purpose: string | null; from_account: string | null; sign_name: string; sign_day: string; sign_text: string; sign_text_en: string | null; sign_sha: string; state: string; loan: string | null; deposit: string | null; papers: { id: number; name: string }[] }
function ApplicationPage({ id }: { id: string }): ReactNode {
  const app = useApp(), [why, setWhy] = useState(""), d = useBank<Application>(`online/apply/${encodeURIComponent(id)}${because(why)}`);
  if (!d.data) return <AskReason error={d.error} set={setWhy} />;
  const a = d.data, fixed = { apply: a.id }, open = !["approved", "declined", "loan"].includes(a.state);
  return <><button className="back" onClick={() => app.go("online")}>All applications</button>
    <h2>{a.kind === "loan" ? "A loan" : "An account"} for {a.name}: {STATE[a.state] ?? a.state}</h2>
    <dl><div><dt>Amount</dt><dd>{full(a.amount)}</dd></div>{a.kind === "loan" ? <div><dt>For, over</dt><dd>{a.purpose}, {a.months} months</dd></div> : <div><dt>Kind, money from</dt><dd>{a.product}, {a.from_account ?? "brought to the bank"}</dd></div>}
      <div><dt>Born, telephone</dt><dd>{date(a.born)} {a.phone}</dd></div><div><dt>Address</dt><dd>{a.address}</dd></div><div><dt>Tax number ends in</dt><dd>{a.tax_last4 ?? "On the customer record"}</dd></div><div><dt>Customer</dt><dd>{a.customer ?? "New person"}</dd></div></dl>
    <h3>What was signed</h3><p lang={a.sign_text_en ? "es" : "en"}>{a.sign_text}</p>{a.sign_text_en && <p>In English: {a.sign_text_en}</p>}<p className="note">Signed by typing “{a.sign_name}” on {date(a.sign_day)}. Fingerprint of the words: {a.sign_sha.slice(0, 16)}…</p>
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
  actions: { "online.invite": "Give a customer online banking", "online.code": "New code for online banking", "online.lock": "Lock online banking", "online.unlock": "Open online banking again", "online.close": "Close online banking", "message.answer": "Write to an online customer", "message.done": "Message needs no answer", "apply.take": "Take up an online application", "apply.more": "Ask an applicant for more", "apply.account": "Yes to an online account", "apply.loan": "Online loan application to the loan list", "apply.decline": "No to an online account", "my.check": "Check by picture (online)", "my.batch": "Pay list of a business (online)", "my.match": "Answer about a check of a business (online)", "my.checklist": "List of checks of a business (online)", "my.address": "New address (online)", "my.approver": "Person of a business who may say yes (online)" },
  pages: [
    { id: "online", group: "Customers", name: "Online banking", asks: "Who banks online, and who asks for something new?", view: OnlinePage,
      explain: () => ({ what: "Forms that came in online, and the customers who can sign in.", why: "Nothing opens by itself. A person looks at each form.", go: "Open a form. Take it up, check who the person is, then decide. Or press “Enter as a customer” on the start page.", words: [["Second step", "A code from a phone, asked after the password."], ["Take up", "Start the work on a form. A new person gets a customer record."]] }) },
    { id: "messages", group: "Customers", name: "Messages", asks: "What did customers write to us?", view: MessagesPage,
      explain: () => ({ what: "Messages from customers in online banking.", why: "An answer here stays with the customer's record, and only that person can read it.", go: "Open a person with a waiting message and answer.", words: [["Waiting", "Messages that nobody answered."]] }) },
  ],
});
