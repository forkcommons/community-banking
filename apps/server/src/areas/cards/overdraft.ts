// 12 CFR 1005.17: a card or cash machine may overdraw an account only when the customer said yes.
// The products area keeps the customer's yes.
import { overdraftOk } from "../products.ts";
import type { Cents } from "@cb/engine";
import type { Ctx, DepositRow } from "../../ledger.ts";

/** Says no when the customer did not say yes. */
export async function overdraftAllowed(c: Ctx, d: DepositRow, amount: Cents, kind: string): Promise<boolean> {
  const way: "card" | "atm" = kind === "atm" ? "atm" : "card";
  // A wrong answer or error in another area must not stop the card payment, and must not say yes.
  await c.q.query("savepoint overdraft_check");
  try {
    const out = await overdraftOk(c, d.id, amount, way);
    await c.q.query("release savepoint overdraft_check");
    return out === true;
  } catch {
    await c.q.query("rollback to savepoint overdraft_check");
    return false;
  }
}
