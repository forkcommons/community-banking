// Every change to an institution is one of these commands. Nothing else writes money.
// The same key never runs twice. Big actions wait for a second person.
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { RuleError } from "@cb/engine";
import type { Day } from "@cb/engine";
import "./areas/index.ts";
import { one, tx } from "./db.ts";
import type { Bank } from "./db.ts";
import { BadRequest, yesFrom } from "./define.ts";
import type { Commands, Def, Role } from "./define.ts";
import type { Ctx } from "./ledger.ts";
import { hide, show } from "./secrets.ts";
import { AREAS } from "./registry.ts";
import { notOwn } from "./limits.ts";
import { writeLog } from "./logfile.ts";

export const COMMANDS: Commands = Object.assign({}, ...AREAS.map((a) => a.commands ?? {})) as Commands;
export { BadRequest };
export type { Role };

export interface Outcome { status: "waiting" | "done" | "refused" | "declined"; key: string; type: string; why?: string | null; result?: unknown; error?: string | null }
interface CommandRow { key: string; type: string; input: object; status: Outcome["status"]; why: string | null; result: object | null; error: string | null; made_by: string; secret: string | null }
const outcome = (r: CommandRow): Outcome => ({ status: r.status, key: r.key, type: r.type, why: r.why, result: r.result, error: r.error });

/** A person who was turned off, is locked for today or still has the first password can do nothing else. */
async function mayWork(q: pg.PoolClient, staff: string, type: string): Promise<void> {
  if (staff === "system") return;
  const s = await one<{ ok: boolean; must: boolean }>(q, "select s.active and not coalesce(d.day between s.lock_from and s.lock_to, false) ok, s.must_change must from staff s, bank_day d where s.id = $1", [staff]);
  if (!s?.ok) throw new BadRequest("This sign-in name is turned off or locked.", 403);
  if (s.must && type !== "staff.password") throw new BadRequest("Change your first password before you do anything else.", 403);
}
/** The action log outside the database, if the server has a folder for it. */
const outside = (bank: Bank, staff: string, o: Outcome, input: unknown): void => writeLog(bank.id, { kind: "action", staff, what: o.type, status: o.status, key: o.key, about: input });
/** Runs a command once. A second call with the same key gives the first answer again. */
export async function run(bank: Bank, staff: { id: string; role: Role }, key: string, type: string, raw: unknown): Promise<Outcome> {
  if (!Object.hasOwn(COMMANDS, type)) throw new BadRequest("There is no such command.");
  const d = COMMANDS[type] as Def<object>;
  if (staff.role !== "system" && !d.who.includes(staff.role)) throw new BadRequest("Your job does not include this.", 403);
  const parsed = d.input.safeParse(raw);
  if (!parsed.success) throw new BadRequest(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(" "));
  const input = parsed.data, log = JSON.parse(JSON.stringify(d.hide?.(input) ?? input)) as object;
  let fresh = false;
  const out = await tx(bank.pool, async (q) => {
    await mayWork(q, staff.id, type);
    // Other work may share the day. Closing the day needs it alone.
    const { day } = (await one<{ day: Day }>(q, `select day from bank_day for ${type === "day.close" ? "update" : "share"}`))!;
    const made = await q.query("insert into command (key, type, input, status, day, made_by) values ($1,$2,$3,'done',$4,$5) on conflict (key) do nothing", [key, type, log, day, staff.id]);
    if (!made.rowCount) {
      const old = (await one<CommandRow>(q, "select * from command where key = $1", [key]))!;
      if (old.type !== type || old.made_by !== staff.id || !isDeepStrictEqual(old.input, log)) throw new BadRequest("That key was used for something else.", 409);
      return outcome(old);
    }
    const c: Ctx = { q, bank, day, staff: staff.id, command: key }, why = (await d.second?.(c, input)) ?? null;
    fresh = true;
    const o = await finish(c, d, input, key, type, why);
    if (o.status === "waiting" && d.hide) await q.query("update command set secret = $2 where key = $1", [key, hide(JSON.stringify(input))]);
    return o;
  });
  if (fresh) outside(bank, staff.id, out, log);
  return out;
}
async function finish(c: Ctx, d: Def<object>, input: object, key: string, type: string, wait: string | null): Promise<Outcome> {
  const { q } = c;
  await q.query("savepoint work");
  let status: Outcome["status"] = "done", result: object | null = null, error: string | null = null;
  try {
    await notOwn(q, c.staff, input);
    result = await d.run(c, input);
    await q.query("set constraints all immediate"); await q.query("set constraints all deferred");
    // It works. If it needs a second person, take it back and keep only the question.
    if (wait) { await q.query("rollback to savepoint work"); status = "waiting"; result = null; }
  } catch (e) {
    if (!(e instanceof RuleError)) throw e;
    await q.query("rollback to savepoint work"); status = "refused"; error = e.message;
  }
  const { rows } = await q.query<CommandRow>("update command set status = $2, why = $3, result = $4, error = $5 where key = $1 returning *", [key, status, wait, result, error]);
  return { ...outcome(rows[0]!), type };
}
/** The second person says yes or no. */
export async function decide(bank: Bank, staff: { id: string; role: Role }, key: string, yes: boolean): Promise<Outcome> {
  let input: unknown;
  const out = await tx<Outcome>(bank.pool, async (q) => {
    const { day } = (await one<{ day: Day }>(q, "select day from bank_day for share"))!;
    const r = await one<CommandRow>(q, "select * from command where key = $1 for update", [key]);
    if (r?.status !== "waiting") throw new BadRequest("That is not waiting for anyone.", 409);
    const d = COMMANDS[r.type] as Def<object>;
    if (!yesFrom(d).includes(staff.role)) throw new BadRequest("Your job does not include this.", 403);
    if (r.made_by === staff.id) throw new BadRequest("A second person must decide. You asked for this.", 403);
    await mayWork(q, staff.id, "decide");
    if (yes) try { await notOwn(q, staff.id, r.input); } catch (e) { if (e instanceof RuleError) throw new BadRequest(e.message, 403); throw e; }
    input = r.input;
    await q.query("update command set decided_by = $2, decided_at = now(), status = 'declined', secret = null where key = $1", [key, staff.id]);
    if (!yes) return { ...outcome(r), status: "declined" };
    return finish({ q, bank, day, staff: r.made_by, command: key }, d, d.input.parse(r.secret ? JSON.parse(show(r.secret)) : r.input), key, r.type, null);
  });
  outside(bank, staff.id, out, input);
  return out;
}
