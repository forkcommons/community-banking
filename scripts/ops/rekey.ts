// Changes CB_SECRET_KEY: every stored secret is opened with the old key and locked with the new one. Stop the server first.
// Usage: CB_SECRET_KEY=<old> CB_NEW_SECRET_KEY=<new> node scripts/ops/rekey.ts bank cu npo city
// All secrets of all institutions change, or none does.
import "../../apps/server/src/areas/index.ts";
import { many, openPool } from "../../apps/server/src/db.ts";
import { SECRETS } from "../../apps/server/src/portable.ts";
import { AREAS } from "../../apps/server/src/registry.ts";
import { hide, show } from "../../apps/server/src/secrets.ts";

const banks = process.argv.slice(2), old = process.env["CB_SECRET_KEY"] ?? "", next = process.env["CB_NEW_SECRET_KEY"] ?? "";
if (!banks.length || !/^[0-9a-f]{64}$/.test(next) || next === old) { console.error("Give the institutions, the old key in CB_SECRET_KEY and a new key of 64 hex letters in CB_NEW_SECRET_KEY."); process.exit(2); }
const withKey = <T>(key: string, work: () => T): T => { process.env["CB_SECRET_KEY"] = key; return work(); };
const columns: [string, string][] = [["staff", "totp"], ...Object.entries(SECRETS).flatMap(([t, s]) => Object.keys(s).map((c): [string, string] => [t, c]))];
const fixed = new Set(AREAS.flatMap((a) => a.fixed ?? []));
const open = await Promise.all(banks.map(async (id) => { const pool = openPool(id, process.env["CB_OWNER_URL"]), q = await pool.connect(); await q.query("begin"); return { id, pool, q }; }));
try {
  for (const { id, q } of open) {
    let count = 0;
    for (const [table, column] of columns) {
      await q.query(`lock table ${table} in exclusive mode`);
      if (fixed.has(table)) await q.query(`alter table ${table} disable trigger user`);
      for (const r of await many<{ at: string; v: string }>(q, `select ctid::text at, ${column} v from ${table} where ${column} is not null`)) {
        const text = withKey(old, () => show(r.v));
        await q.query(`update ${table} set ${column} = $2 where ctid = $1::tid`, [r.at, withKey(next, () => hide(text))]);
        count++;
      }
      if (fixed.has(table)) await q.query(`alter table ${table} enable trigger user`);
    }
    await q.query("insert into log (staff, what, about) values (null, 'secret key changed from the server', $1)", [id]);
    console.log(`${id}: ${count} secrets locked with the new key.`);
  }
  for (const { q } of open) await q.query("commit");
  console.log("Done. Give the server the new key in CB_SECRET_KEY, and keep the old one until you have checked a sign-in.");
} catch (e) {
  for (const { q } of open) await q.query("rollback");
  console.error(`Nothing was changed. ${(e as Error).message}`);
  process.exitCode = 1;
} finally { for (const { q, pool } of open) { q.release(); await pool.end(); } }
