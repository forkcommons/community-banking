// 12 CFR 1005.17: a card or cash machine may overdraw an account only when the customer said yes.
// The products area keeps the customer's yes. If that area is not here, the answer is no.
import type { Cents } from "@cb/engine";
import type { Ctx, DepositRow } from "../../ledger.ts";

type OverdraftOk = (c: Ctx, deposit: string, amount: Cents, way: "card" | "atm") => Promise<boolean>;
let looked = false, found: OverdraftOk | null = null;

async function find(): Promise<OverdraftOk | null> {
  if (looked) return found;
  looked = true;
  for (const path of ["../products.ts", "../products/index.ts"]) {
    try {
      const mod = await import(path) as Record<string, unknown>;
      if (typeof mod["overdraftOk"] === "function") { found = mod["overdraftOk"] as OverdraftOk; break; }
    } catch { /* the products area is not in this build */ }
  }
  return found;
}

/** Says no when the products area is missing, or when the customer did not say yes. */
export async function overdraftAllowed(c: Ctx, d: DepositRow, amount: Cents, kind: string): Promise<boolean> {
  const f = await find();
  if (!f) return false;
  const way: "card" | "atm" = kind === "atm" ? "atm" : "card";
  // A wrong answer or error in another area must not stop the card payment, and must not say yes.
  await c.q.query("savepoint overdraft_check");
  try {
    const out = await f(c, d.id, amount, way);
    await c.q.query("release savepoint overdraft_check");
    return out === true;
  } catch {
    await c.q.query("rollback to savepoint overdraft_check");
    return false;
  }
}
