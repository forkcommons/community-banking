// The pretend daily statement from the Federal Reserve, another bank or the card network. One line for each item.
// Amounts are cents with the same sign as in our books: plus is money that comes to us.
import { add } from "./money.ts";
import type { Cents } from "./money.ts";
import { day as asDay } from "./dates.ts";
import type { Day } from "./dates.ts";

export interface StatementItem { amount: Cents; kind: string; ref: string }
export interface OutsideStatement { account: string; day: Day; opening: Cents; closing: Cents; items: StatementItem[] }
export class StatementError extends Error {}
const clean = (s: string): string => s.replace(/[|\r\n]+/g, " ").trim().slice(0, 40);

export function writeStatement(s: OutsideStatement): string {
  return [`STATEMENT|${s.day}|${clean(s.account)}|PRETEND`, `OPENING|${s.opening}`, ...s.items.map((i) => `ITEM|${i.amount}|${clean(i.kind)}|${clean(i.ref)}`), `CLOSING|${s.closing}`].join("\n") + "\n";
}
export function readStatement(text: string): OutsideStatement {
  const rows = text.split(/\r?\n/).filter((r) => r.trim() !== "").map((r) => r.split("|"));
  const bad = (why: string): never => { throw new StatementError(`That is not a statement that we can read. ${why}`); };
  const cents = (s: string | undefined): Cents => (s && /^-?\d{1,14}$/.test(s) ? Number(s) : bad("An amount is not a whole number of cents."));
  const head = rows[0], first = rows[1], last = rows.at(-1);
  if (rows.length < 3 || head?.[0] !== "STATEMENT" || first?.[0] !== "OPENING" || last?.[0] !== "CLOSING") return bad("It needs a STATEMENT line, an OPENING line and a CLOSING line.");
  if (head.length < 4) return bad("The STATEMENT line does not name the account.");
  const account = head[2]?.trim();
  if (!account) return bad("The STATEMENT line does not name the account.");
  if (head[3] !== "PRETEND") return bad("The STATEMENT line must end with PRETEND.");
  let day: Day;
  try { day = asDay(head[1]); } catch { return bad("The day is not a real date."); }
  const items = rows.slice(2, -1).map((r) => (r[0] === "ITEM" && r.length === 4 ? { amount: cents(r[1]), kind: r[2]!, ref: r[3]! } : bad("An ITEM line has four parts.")));
  const out = { account, day, opening: cents(first[1]), closing: cents(last[1]), items };
  if (out.opening + add(items.map((i) => i.amount)) !== out.closing) return bad("The opening balance and the items do not give the closing balance.");
  return out;
}
