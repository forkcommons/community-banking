// Command line load of an old system's CSV files into a new, empty database.
// Usage: node src/bring.ts <targetId> <folder> [--replace] [--day YYYY-MM-DD] [--map-from <bankId>] [--map <file.json>] [--compare <daily.csv>] [--report-to <bankId>]
// --replace works only on a database that this loader made itself (marked in moving_run).
import { readFile } from "node:fs/promises";
import { routing } from "@cb/engine";
import { databaseExists, madeByLoader, openBank, many } from "./db.ts";
import type { Bank } from "./db.ts";
import { newBank } from "./setup.ts";
import { compareOld, FILES, loadOld, mapKey, readMapJson } from "./areas/returns/moving.ts";
import type { ColMap, CompareReport, LoadReport } from "./areas/returns/moving.ts";
import type { Product } from "./setup.ts";

const PRODUCTS: Product[] = [
  { id: "checking", name: "Checking", type: "checking", rate: "0" },
  { id: "savings", name: "Savings", type: "savings", rate: "3.65" },
  { id: "cd12", name: "12-month certificate", type: "certificate", months: 12, penaltyDays: 90, min: 0, rate: "3.65" }
];
const args = process.argv.slice(2), pos: string[] = [], flags = new Map<string, string>();
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--replace") flags.set("replace", "1");
  else if (a.startsWith("--")) { const v = args[i + 1]; if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`); flags.set(a.slice(2), v); i++; }
  else pos.push(a);
}
const [target, folder] = pos;
if (!target || !folder || !/^[a-z0-9_]+$/.test(target)) { console.error("Usage: node src/bring.ts <targetId> <folder> [--replace] [--day YYYY-MM-DD] [--map-from <bankId>] [--map <file.json>] [--compare <daily.csv>] [--report-to <bankId>]"); process.exit(2); }
const exists = await databaseExists(target), replace = flags.has("replace");
if (!exists && ["bank", "cu", "npo", "city"].includes(target)) { console.error(`“${target}” is the name of a live institution. Choose a new empty database name.`); process.exit(2); }
if (exists) {
  if (!(await madeByLoader(target))) { console.error(`Database “${target}” already exists and was not made by this loader. Choose a new empty database name.`); process.exit(2); }
  if (!replace) { console.error(`Database “${target}” was made by this loader. Choose a new name, or add --replace to load it again.`); process.exit(2); }
}
const day = flags.get("day") ?? "2026-10-01", by = flags.get("by") ?? `command line (${target})`;

async function readMap(): Promise<ColMap | undefined> {
  const from = flags.get("map-from"), file = flags.get("map");
  if (file) return readMapJson(await readFile(file, "utf8"));
  if (!from) return undefined;
  const src = await openBank(from);
  try {
    const rows = await many<{ file: string; theirs: string; ours: string }>(src.pool, "select file, theirs, ours from moving_map");
    const map: ColMap = new Map(); for (const r of rows) map.set(mapKey(r.file, r.theirs), r.ours);
    return map;
  } finally { await src.pool.end(); }
}
async function writeReport(bankId: string, what: "load" | "compare", day: string, ok: boolean, report: object): Promise<void> {
  const b = await openBank(bankId);
  try { await b.pool.query("insert into moving_run (day, what, ok, made_by, report) values ($1,$2,$3,$4,$5)", [day, what, ok, `report from command line (${target})`, JSON.stringify(report)]); } finally { await b.pool.end(); }
}
function sayLoad(r: LoadReport): void {
  console.log(`Load into ${target}, move day ${r.day}: ${r.ok ? "OK" : "NOT OK"}`);
  for (const f of r.files) console.log(`  ${f.file}: ${f.rows} rows, ${f.failed} failed`);
  for (const [k, t] of Object.entries(r.totals)) console.log(`  ${k}: old ${t.oldCount}${t.oldCents === null ? "" : ` / $${(t.oldCents / 100).toFixed(2)}`}, loaded ${t.loadedCount}${t.loadedCents === null ? "" : ` / $${(t.loadedCents / 100).toFixed(2)}`}`);
  for (const f of r.failures) console.log(`  FAIL ${f.file} line ${f.row}${f.key ? ` (${f.key})` : ""}: ${f.why}`);
  if (r.proof.length) console.log(`  Books: ${r.proof.join(" ")}`);
}
function sayCompare(r: CompareReport): void {
  console.log(`Compare ${r.first} to ${r.last}: ${r.ok ? "OK" : "NOT OK"}. ${r.days} days, ${r.rows} account-days, ${r.mismatches} differences, ${r.failures.length} bad rows.`);
  for (const f of r.failures) console.log(`  FAIL ${f.file} line ${f.row}${f.key ? ` (${f.key})` : ""}: ${f.why}`);
  for (const l of r.lines.filter((x) => !x.match).slice(0, 20)) console.log(`  DIFF ${l.day} ${l.account} -> ${l.ourAccount}: old balance $${(l.oldBalance / 100).toFixed(2)} interest $${(l.oldInterest / 100).toFixed(2)}; ours balance $${(l.ourBalance / 100).toFixed(2)} interest $${(l.ourInterest / 100).toFixed(2)}`);
  if (r.proof.length) console.log(`  Books: ${r.proof.join(" ")}`);
}

const bank: Bank = await newBank(target, { id: target, kind: "bank", name: "Old System Bank (made-up)", what: "A made-up bank loaded from an old system's files.", people: { one: "Customer", many: "customers" }, tellerLimit: 500_000, reservePercent: "1.25", demo: false, routing: routing("99000077"), partners: [] }, day, PRODUCTS, { capital: 1_000_000_000, kept: 0 }, replace);
await bank.pool.query("insert into moving_run (day, what, ok, made_by, report) values ($1,'load',false,$2,$3)", [day, 'command line (created this database)', JSON.stringify({ day, ok: false, files: [], totals: {}, failures: [], proof: [] })]);
const files: Record<string, string> = {};
for (const f of FILES) {
  try { files[f.file] = await readFile(`${folder}/${f.file}.csv`, "utf8"); } catch { if (f.required) console.error(`The required file ${folder}/${f.file}.csv is missing or cannot be read.`); }
}
const map = await readMap();
const load = await loadOld(bank, files, { day, ...(map ? { map } : {}), by });
sayLoad(load);
if (flags.has("report-to") && flags.get("report-to") !== target) await writeReport(flags.get("report-to")!, "load", day, load.ok, load);
let failed = !load.ok;
const comparePath = flags.get("compare");
if (comparePath) {
  const text = await readFile(comparePath, "utf8");
  const cmp = await compareOld(bank, text, { ...(map ? { map } : {}), by });
  sayCompare(cmp);
  if (flags.has("report-to") && flags.get("report-to") !== target) await writeReport(flags.get("report-to")!, "compare", cmp.last, cmp.ok, cmp);
  failed ||= !cmp.ok;
}
await bank.pool.end();
process.exitCode = failed ? 1 : 0;
