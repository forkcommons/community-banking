import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Ten, WhatIf } from "./ahead.tsx";
import { ApiError, call, date, useData } from "./api.ts";
import { Approvals, Books, Close, Leave, Loans, People, Reports, Rules, Shared, Staff, Today } from "./pages.tsx";
import { reasonsFor } from "./reasons.ts";
import { Transfers } from "./areas/transfers.tsx";
import { Ctx, Load } from "./parts.tsx";
import type { App, Me } from "./parts.tsx";
import { AREAS } from "./areas/index.ts";
import { Password } from "./areas/access.tsx";
import { InsuranceSign } from "./areas/house.tsx";
import type { AreaPage } from "./registry.ts";
import { explain, GROUPS, KIND_LABEL, PAGES, ROLES } from "./words.ts";
import type { CorePage, Kind, Page } from "./words.ts";
import { version } from "../../../package.json";
import "./style.css";

interface BankInfo { id: string; kind: Kind; name: string; what: string; demo: boolean; day: string }
interface Place { bank: string; page: Page; id: string }
const VIEW: Record<CorePage, (p: { id: string }) => ReactNode> = { today: Today, people: People, loans: Loans, shared: Shared, transfers: Transfers, approvals: Approvals, close: Close, books: Books, rules: Rules, whatif: WhatIf, ten: Ten, reports: Reports, leave: Leave, staff: Staff };
/** Every page, in the order of the list at the left. */
const ALL: AreaPage[] = [...PAGES.map((p): AreaPage => ({ ...p, explain: (k) => explain(p.id, k), view: VIEW[p.id] })), ...AREAS.flatMap((a) => a.pages ?? [])].map((p, i) => ({ p, i })).sort((x, y) => GROUPS.indexOf(x.p.group) - GROUPS.indexOf(y.p.group) || x.i - y.i).map((x) => x.p);
const OUTSIDE = AREAS.flatMap((a) => (a.outside ? [a.outside] : []));
function read(): Place { const [bank = "", page = "today", id = ""] = location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent); return { bank, page: ALL.some((p) => p.id === page) || OUTSIDE.some((p) => p.id === page) ? page : "today", id }; }

function Root(): ReactNode {
  const [at, setAt] = useState(read), banks = useData<BankInfo[]>("banks");
  useEffect(() => { const f = (): void => setAt(read()); addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
  const b = banks.data?.find((x) => x.id === at.bank);
  return <><div className="fake"><span className="only-en">Made-up data. This is a prototype. It holds no real money and connects to no real bank.</span><span className="only-es" lang="es">Datos inventados. Esto es un prototipo. No tiene dinero de verdad y no se conecta con ningún banco de verdad.</span></div>
    <header><div><strong><a href="#/" style={{ color: "inherit", textDecoration: "none" }}><span className="only-en">Community banking prototype</span><span className="only-es" lang="es">Prototipo de banca comunitaria</span></a></strong><small className="by"><span className="only-en">A Forkcommons project, version {version}</span><span className="only-es" lang="es">Un proyecto de Forkcommons, versión {version}</span></small></div>
      {b && <div id="pick"><span><span className="only-en">Look inside a</span><span className="only-es" lang="es">Ver por dentro</span></span><div className="seg" lang="en" role="group" aria-label="Kind of institution">{banks.data!.map((x) => <button key={x.id} data-kind={x.kind} aria-pressed={x.id === at.bank} onClick={() => { location.hash = `/${x.id}/${at.page}`; }}>{KIND_LABEL[x.kind]}</button>)}</div></div>}</header>
    {!banks.data ? <main><Load error={banks.error} /></main> : b && OUTSIDE.some((o) => o.id === at.page) ? OUTSIDE.filter((o) => o.id === at.page).map((o) => <o.view key={b.id} bank={b.id} name={b.name} rest={at.id} />) : b ? <Inside key={b.id} info={b} at={at} /> : <Start banks={banks.data} />}</>;
}
function Start({ banks }: { banks: BankInfo[] }): ReactNode {
  return <div className="shell" style={{ display: "block" }}><main><h1>The program behind a small bank, that a bank can own</h1><p className="lead">This prototype works. It keeps real books for four made-up institutions. It has the window, the vault, accounts, checks, cards, loans, letters, crime checks, reports to the government, the board's papers and the customers' own online banking. It closes each day, and the books must match.</p>
    <h2>Choose one to look inside</h2><div className="cards">{banks.map((b) => <section className="who" key={b.id}><h3>{KIND_LABEL[b.kind]}</h3><p><b>{b.name}</b></p><p>{b.what}</p><InsuranceSign kind={b.kind} demo={b.demo} where="screen" /><button className="link" onClick={() => { location.hash = `/${b.id}/today`; }}>Look inside {b.name}</button>{b.demo && <p><button className="link" onClick={() => { location.hash = `/${b.id}/my`; }}>Enter as a customer</button></p>}</section>)}</div>
    <h2>What is real here, and what is not</h2><div className="cards"><section><h3>Real</h3><p>The program, the math, the legal limits and the form of the transfer files. The books match to the cent every night, and a second program works out the most important numbers again.</p></section><section><h3>Made up</h3><p>The city, the four institutions and every person, account and loan. The links to the outside are pretend too: the card network, the Federal Reserve, the credit bureaus, the list of blocked people and the offices that get the reports. Nobody from outside has tested the safety, and no lawyer has checked the rules.</p></section></div></main></div>;
}
function Inside({ info, at }: { info: BankInfo; at: Place }): ReactNode {
  const [tick, setTick] = useState(0), me = useData<Me>(`${info.id}/me`, tick), main = useRef<HTMLElement>(null), first = useRef(true);
  const changed = useCallback(() => setTick((t) => t + 1), []), go = useCallback((page: Page, id = "") => { location.hash = `/${info.id}/${page}${id ? `/${encodeURIComponent(id)}` : ""}`; }, [info.id]);
  const app = useMemo<App | null>(() => (me.data ? { me: me.data, tick, changed, go, url: (p) => `${info.id}/${p}` } : null), [me.data, tick, changed, go, info.id]);
  const pages = ALL.filter((p) => !p.kinds || p.kinds.includes(info.kind)), page = pages.find((p) => p.id === at.page) ?? pages[0]!, stop = pages.indexOf(page), next = pages[stop + 1];
  useEffect(() => { document.title = `${page.name} - ${info.name}`; if (first.current) { first.current = false; return; } scrollTo(0, 0); main.current?.focus({ preventScroll: true }); }, [at.page, at.id, page.name, info.name]);
  reasonsFor(me.data && !me.error ? `${info.id}/${me.data.id}` : "");
  if (!app) return <main>{me.error?.status === 401 ? <SignIn info={info} done={changed} /> : <Load error={me.error} />}</main>;
  if (app.me.mustChange) return <Ctx.Provider value={app}><main><h1>Choose your own password</h1><p className="lead">The first password was made by someone else. Change it before you do anything else.</p><Password /></main></Ctx.Provider>;
  const e = page.explain(info.kind), View = page.view, closed = page.who && !page.who.includes(app.me.role), role = ROLES.find((r) => r.role === app.me.role);
  return <Ctx.Provider value={app}><button type="button" className="skip" onClick={() => main.current?.focus()}>Skip to the content</button><Cover info={info} done={changed} /><div className="shell"><nav aria-label="Pages">{GROUPS.map((g) => ({ g, list: pages.filter((p) => p.group === g && (info.demo || !p.who || p.who.includes(app.me.role))) })).filter((x) => x.list.length).map(({ g, list }) => <div key={g} role="group" aria-label={g}><h2>{g}</h2>{list.map((p) => <button key={p.id} aria-current={p.id === page.id ? "page" : undefined} onClick={() => go(p.id)}>{p.name}</button>)}</div>)}</nav>
    <main ref={main} tabIndex={-1}><div className="act"><div className="yes" style={{ marginTop: 0, alignItems: "center" }}><span>You are {app.me.name}, <b>{role?.name.toLowerCase() ?? app.me.role}</b>. The bank day is <b>{date(app.me.day)}</b>.</span>{info.demo && <Roles id={info.id} now={ROLES.find((r) => r.id === app.me.id)?.id ?? app.me.role} done={changed} />}</div></div>
      <h1>{page.name}</h1><p className="lead">{at.page === "today" ? `${info.name}. ${info.what}` : page.asks}</p>
      {at.page !== "building" && <InsuranceSign kind={info.kind} demo={info.demo} where="screen" />}
      {!at.id && <aside className="explain" aria-label="About this page"><p className="step">Stop {stop + 1} of {pages.length}: {page.asks}</p><div><h2>What you see</h2><p>{e.what}</p></div><div><h2>Why it matters</h2><p>{e.why}</p></div><div><h2>Try this</h2><p>{e.go}</p></div><details><summary>Words on this page</summary><dl>{e.words.map(([w, m]) => <div key={w}><dt>{w}</dt><dd>{m}</dd></div>)}</dl></details></aside>}
      {closed ? <p className="say wait">{role?.name ?? "Your job"}: this job does not include this page. {info.demo ? "At the top, change to" : "These jobs can open it:"} {page.who!.map((w) => ROLES.find((x) => x.role === w)?.name.toLowerCase() ?? w).join(" or ")}.</p> : <View key={`${at.page}/${at.id}`} id={at.id} />}
      {!at.id && <p className="next">{next ? <><button className="go" onClick={() => go(next.id)}>Next: {next.name}</button><span>{next.asks}</span></> : <><button className="go" onClick={() => { location.hash = "/"; }}>Back to the start</button><span>That is the end of the tour.</span></>}</p>}</main></div></Ctx.Provider>;
}
/** After some minutes without use the page is covered, so that a passer-by cannot read it. */
const COVER_AFTER = 5 * 60_000;
function Cover({ info, done }: { info: BankInfo; done: () => void }): ReactNode {
  const [covered, setCovered] = useState(false), button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (covered) return;
    let t = 0;
    const wait = (): void => { clearTimeout(t); t = window.setTimeout(() => setCovered(true), COVER_AFTER); }, seen = ["pointerdown", "pointermove", "keydown", "scroll"];
    for (const e of seen) addEventListener(e, wait, true);
    wait();
    return () => { clearTimeout(t); for (const e of seen) removeEventListener(e, wait, true); };
  }, [covered]);
  const back = useCallback((): void => { setCovered(false); if (!info.demo) void call(`${info.id}/logout`, {}).then(done, done); }, [info, done]);
  useEffect(() => { if (!covered) return; button.current?.focus(); if (!info.demo) return; addEventListener("keydown", back); return () => removeEventListener("keydown", back); }, [covered, info.demo, back]);
  // Nothing behind the cover can be reached, also not with the keyboard.
  useEffect(() => {
    if (!covered) return;
    const behind = [...document.querySelectorAll<HTMLElement>("header, .shell")];
    for (const e of behind) e.inert = true;
    button.current?.focus();
    return () => { for (const e of behind) e.inert = false; };
  }, [covered]);
  if (!covered) return null;
  return <div className="cover" role="dialog" aria-modal="true" aria-label="The page is covered"><p>{info.demo ? "No one used this page for five minutes. Press any key to go on." : "No one used this page for five minutes. Sign in again to go on."}</p><button ref={button} className="go" onClick={back}>{info.demo ? "Continue" : "Sign in again"}</button></div>;
}
function Roles({ id, now, done }: { id: string; now: string; done: () => void }): ReactNode {
  const [error, setError] = useState("");
  return <><label className="note">Change to <select aria-label="Change who you are" value={now} onChange={(e) => { void call(`${id}/demo`, { role: e.target.value }).then(() => { setError(""); done(); }, (x: ApiError) => setError(x.message)); }} style={{ font: "inherit", padding: "6px 8px" }}>{ROLES.map((r) => <option key={r.id ?? r.role} value={r.id ?? r.role}>{r.name}</option>)}</select></label>{error && <span role="alert">{error}</span>}</>;
}
function SignIn({ info, done }: { info: BankInfo; done: () => void }): ReactNode {
  const [error, setError] = useState(""), enter = (path: string, body: object): void => { setError(""); call(`${info.id}/${path}`, body).then(done, (e: ApiError) => setError(e.message)); };
  return <><h1>{info.name}</h1><p className="lead">{info.what}</p><InsuranceSign kind={info.kind} demo={info.demo} where="screen" />{info.demo && <><h2>Choose a job to enter</h2><p>Each job can do different things. You can change it at any time.</p><div className="roles">{ROLES.filter((r) => !r.more).map((r) => <button key={r.id ?? r.role} onClick={() => enter("demo", { role: r.id ?? r.role })}><strong>Enter as {r.name.toLowerCase()}</strong><span>{r.does}</span></button>)}</div></>}
    {error && <p className="say fail" role="alert">{error}</p>}
    <details open={!info.demo}><summary>Sign in with a name, a password and a code</summary><form className="login" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); enter("login", { user: f.get("user"), password: f.get("password"), code: f.get("code") }); }}><label>Name<input name="user" autoComplete="username" required /></label><label>Password<input name="password" type="password" autoComplete="current-password" required /></label><label>Six-digit code from your phone<input name="code" inputMode="numeric" autoComplete="one-time-code" required /></label><button className="go">Sign in</button></form></details></>;
}
createRoot(document.getElementById("root")!).render(<StrictMode><Root /></StrictMode>);
