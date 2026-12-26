import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import type { Kind, Rule } from "@cb/engine";

// Dates stay as text. Whole numbers come back as numbers, and we stop if one is too large to be exact.
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(20, (v) => { const n = Number(v); if (!Number.isSafeInteger(n)) throw new RangeError(`number too large: ${v}`); return n; });

export type Q = pg.PoolClient | pg.Pool;
export interface Config { id: string; kind: Kind; name: string; what: string; owner?: string; people: { one: string; many: string }; tellerLimit: number; reservePercent: string; demo: boolean; drawers?: boolean; routing: string; partners: { id: string; name: string }[] }
export interface Bank { id: string; pool: pg.Pool; cfg: Config }

/** Every database name starts with this. Test runs beside each other use their own start. */
const PREFIX = process.env["CB_PREFIX"] ?? "cb_";
const url = (id: string): string => (process.env["CB_DATABASE_URL"] ?? "postgresql:///{db}?host=/var/run/postgresql").replace(/cb_\{id\}|\{db\}/, PREFIX + id).replace("{id}", id);
export function openPool(id: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: url(id), max: 8 });
  // A restart of the database breaks idle connections. The pool makes new ones. Without this line the whole program would stop.
  pool.on("error", (e) => { console.error(`database ${id}: ${e.message}`); });
  return pool;
}

export async function openBank(id: string): Promise<Bank> {
  const pool = openPool(id);
  const { rows } = await pool.query<{ value: Config }>("select value from setting where key = 'config'");
  if (!rows[0]) throw new Error(`database ${id} is empty`);
  return { id, pool, cfg: rows[0].value };
}

/** Everything inside happens, or nothing does. If two pieces of work wait for each other, one starts again. */
export async function tx<T>(pool: pg.Pool, work: (q: pg.PoolClient) => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try { return await attempt(pool, work); } catch (e) { if (tries === 3 || (e as { code?: string }).code !== "40P01") throw e; }
  }
}
async function attempt<T>(pool: pg.Pool, work: (q: pg.PoolClient) => Promise<T>): Promise<T> {
  const q = await pool.connect();
  let broken: Error | undefined;
  try {
    await q.query("begin");
    const out = await work(q);
    await q.query("commit");
    return out;
  } catch (e) {
    try { await q.query("rollback"); } catch (r) { broken = r as Error; }
    throw e;
  } finally { q.release(broken); }
}
/** Makes the database new and empty. It stops if the database is there already, unless `replace` is given. */
export async function createDatabase(id: string, replace = false): Promise<pg.Pool> {
  if (!/^[a-z0-9_]+$/.test(PREFIX + id)) throw new Error("bad database name");
  const admin = new pg.Client({ connectionString: process.env["CB_ADMIN_URL"] ?? "postgresql:///postgres?host=/var/run/postgresql" });
  await admin.connect();
  try {
    if (replace) await admin.query(`drop database if exists ${PREFIX}${id} with (force)`);
    await admin.query(`create database ${PREFIX}${id}`);
  } finally { await admin.end(); }
  const pool = openPool(id);
  const folder = new URL("./schema/", import.meta.url);
  for (const f of (await readdir(folder)).filter((x) => x.endsWith(".sql")).sort()) await pool.query(await readFile(new URL(f, folder), "utf8"));
  return pool;
}
/** True when a database with this id is already there. */
export async function databaseExists(id: string): Promise<boolean> {
  const admin = new pg.Client({ connectionString: process.env["CB_ADMIN_URL"] ?? "postgresql:///postgres?host=/var/run/postgresql" });
  await admin.connect();
  try { return !!(await admin.query("select 1 from pg_database where datname = $1", [PREFIX + id])).rowCount; } finally { await admin.end(); }
}
/** True when the database was made by the command line loader, so it is safe to replace. */
export async function madeByLoader(id: string): Promise<boolean> {
  const pool = openPool(id);
  try { return !!(await pool.query("select 1 from moving_run where made_by = 'command line (created this database)' limit 1")).rowCount; } catch { return false; } finally { await pool.end(); }
}
export async function loadRules(q: Q, kind: Kind): Promise<Rule[]> {
  const { rows } = await q.query("select id, from_day, to_day, value, name, plain, unit, cite, url from rule");
  return rows.map((r) => ({ id: r.id, kinds: [kind], name: r.name, plain: r.plain, unit: r.unit, value: r.value, from: r.from_day, to: r.to_day, cite: r.cite, url: r.url }));
}
export const one = async <T extends pg.QueryResultRow>(q: Q, sql: string, args: unknown[] = []): Promise<T | undefined> => (await q.query<T>(sql, args)).rows[0];
export const many = async <T extends pg.QueryResultRow>(q: Q, sql: string, args: unknown[] = []): Promise<T[]> => (await q.query<T>(sql, args)).rows;
