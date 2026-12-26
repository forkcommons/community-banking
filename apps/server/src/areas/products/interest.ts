// Rates by balance, in the night interest and when an entry is undone.
import { addDays, dec, nightInterest, tierNight } from "@cb/engine";
import type { Cents, Day, Decimal, Tier, TierWay } from "@cb/engine";
import { many } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";

/** Money that the close moves after it counted the night's interest. It earns from the next night. `checker/check_copy.py` has the same list. */
export const AFTER_INTEREST = ["interest", "sweep", "club-payout", "fee", "charge-off", "ira-out"];
export type Rates = (day: Day, balance: Cents) => Decimal;
/** Gives, for each kind of account, how much one night earns on a day. Tiers count when they started at the same day as the last single rate, or later. */
export async function ratesByProduct(q: Q): Promise<Map<string, { tiered: (day: Day) => boolean; night: Rates }>> {
  const flat = await many<{ product: string; from_day: Day; rate: string }>(q, "select product, from_day, rate from product_rate order by from_day desc");
  const steps = await many<{ product: string; from_day: Day; floor: Cents; rate: string; way: TierWay }>(q, "select * from rate_tier order by from_day desc, floor");
  const out = new Map<string, { tiered: (day: Day) => boolean; night: Rates }>();
  for (const product of new Set([...flat, ...steps].map((x) => x.product))) {
    const f = flat.filter((x) => x.product === product), s = steps.filter((x) => x.product === product);
    const at = (day: Day): { tiers: Tier[]; way: TierWay } | null => {
      const one = f.find((x) => x.from_day <= day), many_ = s.find((x) => x.from_day <= day);
      return many_ && (!one || many_.from_day >= one.from_day) ? { tiers: s.filter((x) => x.from_day === many_.from_day), way: many_.way } : null;
    };
    out.set(product, { tiered: (day) => at(day) !== null, night: (day, balance) => { const t = at(day); return t ? tierNight(balance, t.way, t.tiers) : nightInterest(balance, f.find((x) => x.from_day <= day)?.rate ?? "0"); } });
  }
  return out;
}
/**
 * What the money of an undone entry earned, so that it can be taken back or given. `effect` is how much the undo changes the customer's balance.
 * We look at each night's balance again, because with rates by balance, and below zero, the earnings are not a straight line.
 */
export async function undoInterest(c: Ctx, d: DepositRow, since: Day, effect: Cents): Promise<Decimal> {
  let night: (day: Day, balance: Cents) => Decimal;
  if (d.type === "certificate") {
    const terms = await many<{ rate: string; from_day: Day }>(c.q, "select rate, from_day from deposit_term where deposit = $1 order by from_day desc", [d.id]);
    night = (day, balance) => nightInterest(balance, terms.find((x) => x.from_day <= day)?.rate ?? "0");
  } else { const r = (await ratesByProduct(c.q)).get(d.product); night = (day, balance) => r?.night(day, balance) ?? dec(0); }
  const moves = await many<{ day: Day; amount: Cents; later: boolean }>(c.q, "select e.day, -l.amount amount, e.kind = 'interest' or (e.kind = any($2) and coalesce(k.type = 'day.close', false)) later from line l join entry e on e.id = l.entry left join command k on k.key = e.command where l.acct = $1", [d.id, AFTER_INTEREST]);
  // Earlier undos changed what the nights before them earned on.
  const undone = await many<{ since: Day; day: Day; amount: Cents }>(c.q, "select o.day since, u.day, -l.amount amount from entry u join entry o on o.id = u.undoes join line l on l.entry = u.id and l.acct = $1", [d.id]);
  let per = dec(0);
  for (let n = since; n < c.day; n = addDays(n, 1)) {
    const balance = moves.reduce((t, m) => (m.day < n || (m.day === n && !m.later) ? t + m.amount : t), 0) + undone.reduce((t, u) => (u.since <= n && u.day > n ? t + u.amount : t), 0);
    per = per.plus(night(n, balance + effect).minus(night(n, balance)));
  }
  return per;
}
