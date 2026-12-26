// The parts that every command is made of.
import { day as asDay, RuleError } from "@cb/engine";
import { z } from "zod";
import type { Ctx } from "./ledger.ts";

export type Role = "teller" | "lender" | "manager" | "operations" | "compliance" | "auditor" | "board" | "admin" | "system";
export const ROLES: readonly Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor", "board", "admin"];
/**
 * One thing that a person can do. `who` may ask for it. `second` says why it needs a second person, or null.
 * `yes` may be that second person. Without it, managers may, and admins may for the work of admins.
 * `hide` takes secrets out of the input before the action log keeps it. `secret` means only compliance may see the action at all.
 */
export interface Def<T> { title: string; who: Role[]; input: z.ZodType<T>; second?: (c: Ctx, x: T) => string | null | Promise<string | null>; yes?: Role[]; hide?: (x: T) => object; outside?: (x: T) => object; secret?: boolean; run: (c: Ctx, x: T) => Promise<object> }
export const def = <T>(d: Def<T>): Def<T> => d;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Commands = Record<string, Def<any>>;

export const money = z.number().int().positive().max(100_000_000_000), text = z.string().trim().min(1).max(200), longText = z.string().trim().min(1).max(5000), id = z.string().regex(/^[A-Z]-\d{4,10}$/);
export const rate = z.string().regex(/^\d{1,2}(\.\d{1,4})?$/), date = z.string().transform((s, k) => { try { return asDay(s); } catch { k.addIssue("That is not a real date."); return z.NEVER; } });
export const from = z.union([z.literal("cash"), id]);
export const TELLERS: Role[] = ["teller", "lender", "manager"], LENDERS: Role[] = ["lender", "manager"], BOSSES: Role[] = ["manager"], ADMIN: Role[] = ["admin"], OFFICE: Role[] = ["operations", "manager"], WATCH: Role[] = ["compliance"];
export const yesFrom = (d: Pick<Def<never>, "who" | "yes">): Role[] => d.yes ?? (d.who.includes("admin") ? ["manager", "admin"] : ["manager"]);
export class BadRequest extends Error { code: number; constructor(message: string, code = 400) { super(message); this.code = code; } }
export { RuleError };
/** A stop that needs the rules officer. The data is kept in the action record even though the action is refused. */
export class Hold extends RuleError { data: unknown; constructor(message: string, data?: unknown) { super(message); this.data = data; } }
