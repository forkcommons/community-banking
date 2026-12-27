// Changes CB_SECRET_KEY: every stored secret is opened with the old key and locked with the new one. Stop the server first.
// Usage: CB_SECRET_KEY=<old> CB_NEW_SECRET_KEY=<new> node scripts/ops/rekey.ts bank cu npo city
// One database at a time: each changes whole or not at all, and writes that into its own log. If a later one fails,
// run the same command again. A secret that the new key opens already is left as it is.
import "../../apps/server/src/areas/index.ts";
import { many, openPool } from "../../apps/server/src/db.ts";
import { SECRETS } from "../../apps/server/src/portable.ts";
import { AREAS } from "../../apps/server/src/registry.ts";
import { hide, show } from "../../apps/server/src/secrets.ts";

const banks = process.argv.slice(2), old = process.env["CB_SECRET_KEY"] ?? "", next = process.env["CB_NEW_SECRET_KEY"] ?? "";
if (!banks.length || !/^[0-9a-f]{64}$/.test(next) || next === old) { console.error("Give the institutions, the old key in CB_SECRET_KEY and a new key of 64 hex letters in CB_NEW_SECRET_KEY."); process.exit(2); }
const withKey = <T>(key: string, work: () => T): T => { process.env["CB_SECRET_KEY"] = key; return work(); };
const isNew = (v: string): boolean => { try { withKey(next, () => show(v)); return true; } catch { return false; } };
const columns: [string, string][] = [["staff", "totp"], ["online_user", "totp"], ...Object.entries(SECRETS).flatMap(([t, s]) => Object.keys(s).map((c): [string, string] => [t, c]))];
const fixed = new Set(AREAS.flatMap((a) => a.fixed ?? []));

async function change(id: string): Promise<number> {
  const pool = openPool(id, process.env["CB_OWNER_URL"]);
  try {
    const q = await pool.connect();
    try {
      await q.query("begin");
      let count = 0;
      for (const [table, column] of columns) {
        await q.query(`lock table ${table} in exclusive mode`);
        if (fixed.has(table)) await q.query(`alter table ${table} disable trigger user`);
        for (const r of await many<{ at: string; v: string }>(q, `select ctid::text at, ${column} v from ${table} where ${column} is not null`)) {
          if (isNew(r.v)) continue;
          const text = withKey(old, () => show(r.v));
          await q.query(`update ${table} set ${column} = $2 where ctid = $1::tid`, [r.at, withKey(next, () => hide(text))]);
          count++;
        }
        if (fixed.has(table)) await q.query(`alter table ${table} enable trigger user`);
      }
      if (count) await q.query("insert into log (staff, what, about) values (null, 'secret key changed from the server', $1)", [id]);
      await q.query("commit");
      return count;
    } catch (e) { await q.query("rollback"); throw e; } finally { q.release(); }
  } finally { await pool.end(); }
}
const done: string[] = [];
try {
  for (const id of banks) {
    console.log(`${id}: ${await change(id)} secrets locked with the new key now.`);
    done.push(id);
  }
  console.log("Done. Give the server the new key in CB_SECRET_KEY, and keep the old one until you have checked a sign-in.");
} catch (e) {
  const left = banks.filter((b) => !done.includes(b));
  console.error(`It stopped at ${left[0]}: ${(e as Error).message}`);
  console.error(done.length ? `On the new key: ${done.join(", ")}. Not changed: ${left.join(", ")}. Do not start the server. Put it right and run the same command again.` : "Nothing was changed by this run.");
  process.exitCode = 1;
}
