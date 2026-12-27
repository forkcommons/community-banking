// What the special kinds of account allow. Every area asks this through `look` before money moves.
import { RuleError, daysBetween, usd } from "@cb/engine";
import type { Day } from "@cb/engine";
import { one } from "../../db.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import type { Look } from "../../registry.ts";
import { signedOnline } from "../online/core.ts";
import { commandType, infoOf } from "./common.ts";
import { freeToTake } from "./moves.ts";

/** Kinds of entry that may leave a signer account without a slip: money that was agreed before, or that the bank itself moves. */
const NO_SLIP = new Set(["transfer-debit", "close", "fee", "check-paid", "card-purchase", "card-atm"]);

/** Why this money may not come into, or leave, a special account. Null when it may. */
export async function kindStop(c: Ctx, d: DepositRow, way: "in" | "out", kind: string): Promise<string | null> {
  const i = await infoOf(c.q, d.product), type = await commandType(c);
  if (i.trust) {
    // Only a plain account or cash may be the other side of trust money.
    const ok = way === "in" ? kind === "trust-in" || (type === "trust.open" && kind !== "trust-out") : kind === "trust-out";
    if (!ok) return `Account ${d.id} holds money of a lawyer's clients. Use "Trust money" on its page, so that each client's part stays known.`;
  }
  if (i.ira) {
    const ok = way === "in" ? kind === "ira-in" || (type === "ira.open" && kind !== "ira-out") : kind === "ira-out";
    if (!ok) return `Account ${d.id} is a retirement account. Put money in or take it out with the retirement actions on its page, for the yearly limit and the tax forms.`;
  }
  if (way !== "out") return null;
  if (i.payout && kind !== "club-payout" && kind !== "close" && kind !== "undo" && !freeToTake(i.payout, c.day)) return `Club money stays until ${i.payout.replace("-", "/")}. You can close the account before then.`;
  return null;
}

/** A sweep on an account with signers was set by a second person, so it is already agreed. */
async function sweepBySecond(c: Ctx, deposit: string): Promise<boolean> {
  const s = await one<{ other: string }>(c.q, "select other from sweep where deposit = $1", [deposit]);
  if (!s) return false;
  const k = await one<{ decided_by: string | null }>(c.q, "select decided_by from command where type = 'sweep.set' and status = 'done' and input->>'deposit' = $1 and input->>'other' = $2 order by decided_at desc nulls last, made_at desc limit 1", [deposit, s.other]);
  return !!k?.decided_by;
}

export async function look(c: Ctx, x: Look): Promise<void> {
  if (x.what === "open") {
    const i = await infoOf(c.q, x.product);
    const k = (await one<{ kind: string; born: Day | null }>(c.q, "select kind, born from customer where id = $1", [x.customer]))!;
    if (!i.who.includes(k.kind)) throw new RuleError(`This kind of account is not for a ${k.kind}. It is for: ${i.who.join(", ")}.`);
    if (i.age_under !== null && (!k.born || daysBetween(k.born, c.day) >= i.age_under * 365.25)) throw new RuleError(`This account is for people younger than ${i.age_under}. We need the day of birth.`);
    const type = await commandType(c);
    if (i.ira && type !== "ira.open") throw new RuleError("Open a retirement account with \"Open a retirement account\", so that the tax year is written down.");
    if (i.trust && type !== "trust.open") throw new RuleError("Open a trust account with \"Open a lawyer trust account\", so that the first client is written down.");
  }
  if (x.what !== "in" && x.what !== "out") return;
  const why = await kindStop(c, x.deposit, x.what, x.kind);
  if (why) throw new RuleError(why);
  if (x.what !== "out" || x.amount <= 0) return;
  if (!(await one(c.q, "select 1 from signer where deposit = $1 and active", [x.deposit.id]))) return;
  if (NO_SLIP.has(x.kind)) return;
  // Only the automatic payment of the borrower's own loan goes without a slip.
  if (x.kind === "loan-pay" && (await commandType(c)) === "day.close") return;
  // A sweep needs a slip, or a second person who set it.
  if (x.kind === "sweep" && (await sweepBySecond(c, x.deposit.id))) return;
  if (await signedOnline(c, x.deposit.id, x.amount, x.kind)) return;
  const used = await c.q.query("update slip set used = $3 where id = (select id from slip where deposit = $1 and amount = $2 and used is null and day = $3 order by id limit 1)", [x.deposit.id, x.amount, c.day]);
  if (!used.rowCount) throw new RuleError(`This account has signers. First record who signed for ${usd(x.amount)} today.`);
}
