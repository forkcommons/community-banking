// Deposit insurance by owner group (12 CFR 330 and 745), and the money that a court order may not take (31 CFR 212).
// The numbers come from the rules. Nothing here reads a database.
import { add } from "./money.ts";
import type { Cents } from "./money.ts";
import { addDays, addMonths } from "./dates.ts";
import type { Day } from "./dates.ts";

export type OwnerGroup = "single" | "joint" | "trust" | "retirement" | "business" | "government-checking" | "government-savings";
export interface Insured {
  /** The balance, with the interest that counts. */
  amount: Cents; holder: "person" | "business" | "nonprofit" | "government"; checking: boolean; retirement: boolean;
  owner: string; joint: string[];
  /** People and charities that get the money when the owners die. */
  beneficiaries: string[];
}
export interface OwnerPart { group: OwnerGroup; total: Cents; limit: Cents; over: Cents }
export interface Coverage { parts: OwnerPart[]; total: Cents; over: Cents }

/** What one customer has, group by group. `people` is the most beneficiaries that count. */
export function coverage(customer: string, accounts: readonly Insured[], limit: Cents, people: number): Coverage {
  const totals = new Map<OwnerGroup, Cents>(), named = new Set<string>();
  const put = (g: OwnerGroup, v: Cents): void => { totals.set(g, (totals.get(g) ?? 0) + v); };
  for (const a of accounts) {
    if (a.holder !== "person") { if (a.owner === customer) put(a.holder === "government" ? (a.checking ? "government-checking" : "government-savings") : "business", a.amount); continue; }
    const owners = [a.owner, ...a.joint], at = owners.indexOf(customer);
    if (at < 0) continue;
    // Each owner has an equal part. The cents that are left go to the first owner.
    const each = Math.floor(a.amount / owners.length), mine = at === 0 ? a.amount - each * (owners.length - 1) : each;
    const others = a.beneficiaries.filter((b) => !owners.includes(b));
    if (a.retirement && owners.length === 1) put("retirement", mine);
    else if (others.length) { put("trust", mine); for (const b of others) named.add(b); }
    else put(owners.length > 1 ? "joint" : "single", mine);
  }
  const parts = [...totals].map(([group, total]): OwnerPart => { const top = group === "trust" ? limit * Math.min(named.size, people) : limit; return { group, total, limit: top, over: Math.max(0, total - top) }; });
  return { parts, total: add(parts.map((p) => p.total)), over: add(parts.map((p) => p.over)) };
}

/** The two months that a bank looks back, from the day that it looks at the account. Both ends count. */
export function lookback(review: Day, months: number): [from: Day, to: Day] { const to = addDays(review, -1); return [addMonths(to, -months), to]; }
/** Splits what is in an account into the part that stays with the customer and the part that the order holds. */
export function garnish(balance: Cents, otherHolds: Cents, benefits: Cents, ordered: Cents): { protected: Cents; held: Cents } {
  const safe = Math.max(0, Math.min(benefits, balance));
  return { protected: safe, held: Math.max(0, Math.min(ordered, balance - safe - otherHolds)) };
}
/**
 * The lines of a received transfer file that are Federal benefit payments: "XX" in places 54 and 55 of the batch head,
 * and the sender code "2" in place 79. The numbers are the places of the transfers in the file, from 1.
 */
export function benefitLines(file: string): Set<number> {
  const out = new Set<number>(); let benefit = false, n = 0;
  for (const l of file.replaceAll("\r", "").split("\n")) {
    if (l.startsWith("5")) benefit = l.slice(53, 55) === "XX" && l[78] === "2";
    else if (l.startsWith("6")) { n++; if (benefit) out.add(n); }
  }
  return out;
}
