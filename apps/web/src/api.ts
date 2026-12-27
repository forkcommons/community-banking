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

export const full = (c: number): string => (c < 0 ? "−" : "") + "$" + Math.abs(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const short = (c: number): string => { const d = Math.abs(c) / 100, s = c < 0 ? "−" : ""; return s + (d >= 999_500 ? `$${(d / 1e6).toFixed(d >= 99_950_000 ? 0 : d >= 9_995_000 ? 1 : 2)} million` : `$${Math.round(d).toLocaleString("en-US")}`); };
export const date = (d: string | null | undefined): string => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "");
export const pct = (x: number, n = 1): string => `${(x * 100).toFixed(n)}%`;
/** Text such as "1,250.5" to cents. Anything unclear gives null. */
export function toCents(s: string): number | null { const t = s.replace(/[$,\s]/g, ""); return /^\d+(\.\d{1,2})?$/.test(t) ? Math.round(Number(t) * 100) : null; }
/** A list of checks that a business wrote: one check on each line as number, amount, payee. The same form for staff and online. */
export function checkList(text: string): { items: { number: string; amount: number; payee: string }[] } | { bad: string } {
  const items: { number: string; amount: number; payee: string }[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim(); if (!line) continue;
    const a = line.indexOf(","), b = line.indexOf(",", a + 1), amount = a < 0 || b < 0 ? null : toCents(line.slice(a + 1, b).trim());
    if (amount === null || a === 0) return { bad: line };
    items.push({ number: line.slice(0, a).trim(), amount, payee: line.slice(b + 1).trim() });
  }
  return { items };
}
/** A new key for one action. `crypto.randomUUID` works only on secure pages, and a test address on a private network is not one. */
export function newKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6]! & 15) | 64; b[8] = (b[8]! & 63) | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
