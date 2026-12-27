import { createContext, useContext, useId, useState } from "react";
import type { ReactNode } from "react";
import { ApiError, call, full, newKey, short, toCents, useData } from "./api.ts";
import type { Outcome } from "./api.ts";
import type { Kind, Page } from "./words.ts";

export interface Me { mustChange: boolean; id: string; name: string; role: string; day: string; can: string[]; decides: string[]; bank: { id: string; kind: Kind; name: string; what: string; tellerLimit: number; partners: { id: string; name: string }[] } }
export interface App { me: Me; tick: number; changed: () => void; go: (page: Page, id?: string) => void; url: (path: string) => string }
export const Ctx = createContext<App>(null as never);
export const useApp = (): App => useContext(Ctx);
export function useBank<T>(path: string): { data: T | null; error: ApiError | null; again: () => void } { const a = useApp(); return useData<T>(a.url(path), a.tick); }

export const ICON = { pass: "✓", watch: "!", fail: "✕" } as const;
export const Tile = ({ label, value, note }: { label: string; value: string; note?: string | undefined }): ReactNode => <div className="tile"><span>{label}</span><strong>{value}</strong>{note && <small>{note}</small>}</div>;
/** A heading that starts with ">" is a column of numbers. */
export function Table({ heads, rows, className, label }: { heads: string[]; rows: ReactNode[][]; className?: string; label?: string }): ReactNode {
  // Every table has a name for a screen reader: the given one, or else what its columns are.
  const name = label ?? heads.map((h) => h.replace(/^>/, "")).filter(Boolean).join(", ");
  return <div className="scroll"><table className={className} aria-label={name}><thead><tr>{heads.map((h, i) => <th key={i} scope="col" className={h.startsWith(">") ? "n" : undefined}>{h.replace(/^>/, "")}</th>)}</tr></thead>
    <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className={heads[j]!.startsWith(">") ? "n" : undefined}>{c}</td>)}</tr>)}{!rows.length && <tr><td colSpan={heads.length}>Nothing here.</td></tr>}</tbody></table></div>;
}
export const Load = ({ error }: { error: ApiError | null }): ReactNode => (error ? <p className="say fail" role="alert">{error.message}</p> : <p className="note" role="status">Loading…</p>);
export const Link = ({ page, id, children }: { page: Page; id?: string; children: ReactNode }): ReactNode => { const { go } = useApp(); return <button className="link" onClick={() => go(page, id)}>{children}</button>; };
export function Find({ label, value, set }: { label: string; value: string; set: (v: string) => void }): ReactNode { return <label className="find">{label}<input type="search" value={value} onChange={(e) => set(e.target.value)} autoComplete="off" /></label>; }
export const More = ({ skip, total, set }: { skip: number; total: number; set: (n: number) => void }): ReactNode => (total > 50 ? <p className="yes"><button className="no" disabled={skip === 0} onClick={() => set(skip - 50)}>Back</button><button className="no" disabled={skip + 50 >= total} onClick={() => set(skip + 50)}>More</button><span className="note">{(skip + 1).toLocaleString()} to {Math.min(total, skip + 50).toLocaleString()} of {total.toLocaleString()}</span></p> : null);

/** One bar for each month or year. Up is earned, down is lost. */
export function Bars({ values, names, tips, label }: { values: number[]; names: string[]; tips: string[]; label: string }): ReactNode {
  const max = Math.max(...values.map(Math.abs), 1), W = 16 + values.length * 52, H = 200, mid = Math.min(...values) >= 0 ? 170 : Math.max(...values) <= 0 ? 14 : 92, room = mid === 92 ? 56 : 135, last = values.length - 1;
  return <svg viewBox={`0 0 ${Math.max(W, 320)} ${H}`} role="img" aria-label={`${label}: ${values.map((v, i) => `${tips[i]} ${full(v)}`).join(", ")}`} style={{ maxWidth: Math.max(W, 320) * 1.3 }}>
    <line x1="0" x2={Math.max(W, 320)} y1={mid} y2={mid} className="axis" />
    {values.map((v, i) => { const x = 14 + i * 52, h = Math.max(2, (Math.abs(v) / max) * room); return <g key={i}><title>{`${tips[i]}: ${v >= 0 ? "earned" : "lost"} ${full(Math.abs(v))}`}</title><rect x={x} y={v >= 0 ? mid - h : mid} width="24" height={h} rx="3" className={v >= 0 ? "pos" : "neg"} /><text x={x + 12} y={H - 4} textAnchor="middle">{names[i]}</text>{i === last && <text className="cap" x={x + 24} y={v >= 0 ? mid - h - 6 : mid + h + 14} textAnchor="end">{short(v)}</text>}</g>; })}
  </svg>;
}

/** Recording a signature. With more than one person on the paper, each is ticked: not all signed means not signed. */
export function Sign({ loan, borrower, title, others }: { loan: string; borrower: string; title: string; others: { customer: string; name: string }[] }): ReactNode {
  return <Act type="papers.sign" title={title} button="Record the signing" fields={others.length ? [{ name: "borrower", label: "The borrower signed", kind: "check" }, ...others.map((p): Field => ({ name: `s_${p.customer}`, label: `${p.name} signed`, kind: "check" }))] : []}
    shape={(x) => (others.length ? { loan, signers: [...(x["borrower"] ? [borrower] : []), ...others.filter((p) => x[`s_${p.customer}`]).map((p) => p.customer)] } : { loan })} fixed={{}} />;
}

export interface Field { name: string; label: string; kind?: "password" | "money" | "text" | "number" | "date" | "choice" | "check"; options?: [string, string][]; value?: string; optional?: boolean }
/** A form for one action. It sends the same key again after a lost connection, so nothing happens twice. */
export function Act({ type, title, fields, fixed, open, shape, button }: { type: string; title: string; fields: Field[]; fixed?: object; open?: boolean; shape?: (x: Record<string, unknown>) => object; button?: string }): ReactNode {
  const app = useApp(), id = useId(), start = (): Record<string, string> => Object.fromEntries(fields.map((f) => [f.name, f.value ?? (f.kind === "choice" ? f.options?.[0]?.[0] ?? "" : "")]));
  const [v, set] = useState(start), [key, setKey] = useState(() => newKey()), [busy, setBusy] = useState(false), [say, setSay] = useState<{ cls: string; text: string } | null>(null);
  if (!app.me.can.includes(type)) return null;
  // A choice list that was empty at first shows its first option when options arrive, so send that same value.
  const chosen = (f: Field): string => { const x = v[f.name] ?? ""; return x !== "" || f.kind !== "choice" ? x : f.options?.[0]?.[0] ?? ""; };
  const change = (name: string, value: string): void => { set({ ...v, [name]: value }); setKey(newKey()); setSay(null); };
  const send = async (): Promise<void> => {
    const input: Record<string, unknown> = {};
    for (const f of fields) {
      const x = chosen(f).trim();
      if (f.kind === "check") { input[f.name] = x === "yes"; continue; }
      if (x === "") { if (f.optional) continue; setSay({ cls: "fail", text: `Fill in “${f.label}”.` }); return; }
      if (f.kind === "money") { const c = toCents(x); if (c === null) { setSay({ cls: "fail", text: `“${f.label}” is not an amount. Write it like 125.50.` }); return; } input[f.name] = c; }
      else input[f.name] = f.kind === "number" ? Number(x) : x;
    }
    setBusy(true); setSay(null);
    try {
      const all = { ...fixed, ...input }, o = await call<Outcome>(app.url("commands"), { key, type, input: shape ? shape(all) : all });
      const no = o.result?.["yes"] === false;
      setSay(o.status === "done" ? (no ? { cls: "fail", text: `No. ${String(o.result?.["reason"] ?? "The card payment was refused.")}` } : { cls: "", text: `Done.${note(o)}` }) : o.status === "waiting" ? { cls: "wait", text: `It waits for a second person. ${o.why ?? ""}` } : { cls: "fail", text: `Not done. ${o.error ?? ""}` });
      setKey(newKey()); if (o.status === "done") set(start()); if (o.status !== "refused") app.changed();
      // After a lost connection or trouble at the server, the same key makes a second try safe.
    } catch (e) { const x = e as ApiError; setSay({ cls: "fail", text: x.message }); if (x.status > 0 && x.status < 500) setKey(newKey()); }
    setBusy(false);
  };
  return <details className="act" open={open}><summary>{title}</summary><form onSubmit={(e) => { e.preventDefault(); if (!busy) void send(); }}>
    {fields.map((f) => f.kind === "check" ? <label key={f.name} className="check"><input type="checkbox" checked={v[f.name] === "yes"} onChange={(e) => change(f.name, e.target.checked ? "yes" : "")} />{f.label}</label>
      : <label key={f.name} htmlFor={id + f.name}>{f.label}{f.optional ? " (you can skip this)" : ""}{f.kind === "choice" ? <select id={id + f.name} value={chosen(f)} onChange={(e) => change(f.name, e.target.value)}>{f.options!.map(([a, b]) => <option key={a} value={a}>{b}</option>)}</select>
        : <input id={id + f.name} type={f.kind === "date" || f.kind === "password" ? f.kind : "text"} inputMode={f.kind === "money" || f.kind === "number" ? "decimal" : undefined} placeholder={f.kind === "money" ? "0.00" : undefined} value={v[f.name]} onChange={(e) => change(f.name, e.target.value)} autoComplete={f.kind === "password" ? "new-password" : "off"} />}</label>)}
    <button className="go" disabled={busy}>{busy ? "Working…" : button ?? title}</button>
    {say && <p className={`say ${say.cls}`} role={say.cls === "fail" ? "alert" : "status"}>{say.text}</p>}
  </form></details>;
}
function note(o: Outcome): string {
  const r = o.result ?? {}, free = r["free"] as { on: string; amount: number }[] | undefined;
  if (free) return ` ${free.filter((f) => f.amount > 0).map((f) => `${full(f.amount)} is free on ${f.on}`).join(", and ")}.`;
  if (typeof r["paid"] === "number") return ` Pay the customer ${full(r["paid"])}.`;
  for (const [k, w] of [["customer", "The customer number"], ["deposit", "The account number"], ["loan", "The loan number"], ["wire", "The wire number"], ["instant", "The instant payment number"], ["payment", "The payment number"], ["payee", "The payee number"], ["plan", "The repeat payment number"]] as const) if (typeof r[k] === "string") return ` ${w} is ${r[k]}.`;
  if (typeof r["posted"] === "number") return ` ${r["posted"]} transfers used, ${String(r["sentBack"])} not used.`;
  return "";
}
/** Yes and no buttons for something that waits. */
export function Decide({ yes, no }: { yes: () => Promise<Outcome>; no: () => Promise<Outcome> }): ReactNode {
  const app = useApp(), [busy, setBusy] = useState(false), [say, setSay] = useState("");
  const run = async (f: () => Promise<Outcome>): Promise<void> => { setBusy(true); setSay(""); try { const o = await f(); if (o.status === "refused") setSay(`Not done. ${o.error ?? ""}`); else app.changed(); if (o.status === "waiting") setSay(`It waits for another person. ${o.why ?? ""}`); } catch (e) { setSay((e as Error).message); } setBusy(false); };
  return <><div className="yes"><button className="go" disabled={busy} onClick={() => void run(yes)}>Say yes</button><button className="no" disabled={busy} onClick={() => void run(no)}>Say no</button></div>{say && <p className="say fail" role="alert">{say}</p>}</>;
}
