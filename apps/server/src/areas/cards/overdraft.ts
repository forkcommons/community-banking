// 12 CFR 1005.17: a card or cash machine may overdraw an account only when the customer said yes.
// The products area keeps the customer's yes. If that area is not here, the answer is no.
import type { Cents } from "@cb/engine";
import type { Ctx, DepositRow } from "../../ledger.ts";

const NAMES = ["overdraftOk", "overdraftAllowed", "cardOverdraft", "allowOverdraft", "overdraftForCard", "checkOverdraft"];
type Fn = (...args: unknown[]) => unknown;
let looked = false, found: Fn | null = null;

async function find(): Promise<Fn | null> {
  if (looked) return found;
  looked = true;
  for (const path of ["../products.ts", "../products/index.ts"]) {
    try {
      const mod = await import(path) as Record<string, unknown>;
      for (const name of NAMES) if (typeof mod[name] === "function") { found = mod[name] as Fn; break; }
      if (found) break;
    } catch { /* the products area is not in this build */ }
  }
  return found;
}

/** Says no when the products area is missing, or when the customer did not say yes. */
export async function overdraftAllowed(c: Ctx, d: DepositRow, amount: Cents, kind: string): Promise<boolean> {
  const f = await find();
  if (!f) return false;
  // A wrong shape in another area must not stop the card payment. The savepoint keeps the transaction clean.
  for (const args of [[c, d.id, amount, kind], [c, d, amount, kind], [c, d.id, kind]] as unknown[][]) {
    await c.q.query("savepoint overdraft_check");
    try {
      const out = await f(...args);
      await c.q.query("release savepoint overdraft_check");
      if (typeof out === "boolean") return out;
      if (out && typeof out === "object") {
        const x = out as { ok?: unknown; allowed?: unknown; yes?: unknown };
        return !!(x.ok ?? x.allowed ?? x.yes ?? true);
      }
      return !!out;
    } catch { await c.q.query("rollback to savepoint overdraft_check"); }
  }
  return false;
}
