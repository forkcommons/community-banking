// Runs every test of the books on one database. Usage: CB_PREFIX= node scripts/ops/prove.ts <database>
import "../../apps/server/src/areas/index.ts";
import { proof } from "../../apps/server/src/close.ts";
import { one, openPool } from "../../apps/server/src/db.ts";

const db = process.argv[2];
if (!db) { console.error("Usage: node scripts/ops/prove.ts <database>"); process.exit(2); }
const pool = openPool(db);
const n = (await one<{ day: string; entries: number }>(pool, "select (select day from bank_day) as day, (select count(*) from entry) entries"))!, empty = !n.day || !Number(n.entries);
// Books with nothing in them prove nothing about a copy, and the tests of the books cannot even run on tables with no rows.
const bad = empty ? ["The copy is empty: it has no bank day or no entries."] : await proof(pool, true);
console.log(`Bank day ${n.day}, ${n.entries} entries. ${bad.length ? bad.join(" ") : "The books match."}`);
if (bad.length) process.exitCode = 1;
await pool.end();
