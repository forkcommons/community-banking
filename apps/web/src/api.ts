import { useCallback, useEffect, useState } from "react";

export class ApiError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
export async function call<T>(path: string, body?: object): Promise<T> {
  let r: Response;
  try { r = await fetch(`/api/${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}); } catch { throw new ApiError(0, "The server did not answer. Try again. Nothing happens twice."); }
  const data = (await r.json().catch(() => ({ error: "The server gave a strange answer." }))) as T & { error?: string };
  if (!r.ok) throw new ApiError(r.status, data.error ?? "Something went wrong.");
  return data;
}
/** Reads from the server. Old data stays on the screen while new data comes. */
export function useData<T>(path: string, tick = 0): { data: T | null; error: ApiError | null; again: () => void } {
  const [s, set] = useState<{ path: string; data: T | null; error: ApiError | null }>({ path, data: null, error: null }), [n, bump] = useState(0);
  useEffect(() => {
    let live = true;
    call<T>(path).then((data) => { if (live) set({ path, data, error: null }); }, (error: ApiError) => { if (live) set({ path, data: null, error }); });
    return () => { live = false; };
  }, [path, n, tick]);
  const again = useCallback(() => bump((x) => x + 1), []);
  return s.path.split("?")[0] === path.split("?")[0] ? { data: s.data, error: s.error, again } : { data: null, error: null, again };
}
export interface Outcome { status: "waiting" | "done" | "refused" | "declined"; key: string; why?: string | null; error?: string | null; result?: Record<string, unknown> }

export const full = (c: number): string => c === null ? "" : (c < 0 ? "−" : "") + "$" + Math.abs(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const short = (c: number): string => { if (c === null) return ""; const d = Math.abs(c) / 100, s = c < 0 ? "−" : ""; return s + (d >= 999_500 ? `$${(d / 1e6).toFixed(d >= 99_950_000 ? 0 : d >= 9_995_000 ? 1 : 2)} million` : `$${Math.round(d).toLocaleString("en-US")}`); };
export const date = (d: string | null | undefined): string => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "");
export const pct = (x: number, n = 1): string => `${(x * 100).toFixed(n)}%`;
/** A yearly rate as the server keeps it, such as "6.5". A hidden rate is an empty cell, never 0 or NaN. */
export const rate = (r: string | number | null | undefined, n = 2): string => (r === null || r === undefined ? "" : `${Number(r).toFixed(n)}%`);
/** Text such as "1,250.5" to cents. Anything unclear gives null. */
export function toCents(s: string): number | null { const t = s.replace(/[$,\s]/g, ""); return /^\d+(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : null; }
/** A list of checks that a business wrote, one check on each line. The same form for staff and online:
 *  number, amount, payee  (an amount with a comma goes in quotes: 5001, "1,250.00", Alder)  or  number | amount | payee.
 *  A line that can be read in two ways is refused, and named. */
export function checkList(text: string): { items: { number: string; amount: number; payee: string }[] } | { bad: string } {
  const items: { number: string; amount: number; payee: string }[] = [];
  for (const [at, raw] of text.split("\n").entries()) {
    const line = raw.trim(); if (!line) continue;
    let number = "", amount = "", payee = "";
    if (line.includes("|")) [number = "", amount = "", payee = ""] = [...line.split("|").slice(0, 2), line.split("|").slice(2).join("|")];
    else {
      const m = /^("[^"]*"|[^,"]*),\s*("[^"]*"|[^,"]*),(.*)$/.exec(line);
      if (m) [, number = "", amount = "", payee = ""] = m;
      // Without quotes, "1,250.00" would read as 1 and a payee that starts with 250.
      if (!amount.trim().startsWith('"') && /^\s*\d{3}\s*([.,]|$)/.test(payee)) amount = "";
    }
    const bare = (s: string): string => s.trim().replace(/^"(.*)"$/, "$1").trim();
    const money = /^\$?\s*(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(bare(amount)) ? toCents(bare(amount)) : null;
    if (!bare(number) || money === null || money <= 0 || !bare(payee)) return { bad: `line ${at + 1}: ${line}` };
    items.push({ number: bare(number), amount: money, payee: bare(payee) });
  }
  return { items };
}
/** A new key for one action. `crypto.randomUUID` works only on secure pages, and a test address on a private network is not one. */
export function newKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6]! & 15) | 64; b[8] = (b[8]! & 63) | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
