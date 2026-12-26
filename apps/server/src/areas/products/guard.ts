// What the special kinds of account allow. Every area asks this through `look` before money moves.
import { RuleError, daysBetween, usd } from "@cb/engine";
import type { Day } from "@cb/engine";
import { one } from "../../db.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import type { Look } from "../../registry.ts";
import { commandType, infoOf } from "./common.ts";
import { freeToTake } from "./moves.ts";

/** Kinds of entry that may leave a signer account without a slip: money that was agreed before, or that the bank itself moves. */
const NO_SLIP = new Set(["transfer-debit", "loan-pay", "sweep", "close", "fee"]);

/** Why this money may not come into, or leave, a special account. Null when it may. */
export async function kindStop(c: Ctx, d: DepositRow, way: "in" | "out", kind: string): Promise<string | null> {
  const i = await infoOf(c.q, d.product);
  if (i.trust && kind !== "trust-in" && kind !== "trust-out" && (await commandType(c)) !== "trust.open") return `Account ${d.id} holds money of a lawyer's clients. Use "Trust money" on its page, so that each client's part stays known.`;
  if (i.ira && kind !== "ira-in" && kind !== "ira-out" && (await commandType(c)) !== "ira.open") return `Account ${d.id} is a retirement account. Put money in or take it out with the retirement actions on its page, for the yearly limit and the tax forms.`;
  if (way !== "out") return null;
  if (i.payout && kind !== "club-payout" && kind !== "close" && !freeToTake(i.payout, c.day)) return `Club money stays until ${i.payout.replace("-", "/")}. You can close the account before then.`;
  return null;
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
  if (x.what === "out" && !NO_SLIP.has(x.kind) && x.amount > 0 && (await one(c.q, "select 1 from signer where deposit = $1 and active", [x.deposit.id]))) {
    const used = await c.q.query("update slip set used = $3 where id = (select id from slip where deposit = $1 and amount = $2 and used is null and day = $3 order by id limit 1)", [x.deposit.id, x.amount, c.day]);
    if (!used.rowCount) throw new RuleError(`This account has signers. First record who signed for ${usd(x.amount)} today.`);
  }
}
