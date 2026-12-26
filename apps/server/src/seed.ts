// Makes the four practice institutions, then runs their days. It replaces the databases cb_bank, cb_cu, cb_npo and cb_city.
// Usage: node src/seed.ts --replace [days] [folder for full copies]
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { addDays, GL, isMonthEnd } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { proof } from "./close.ts";
import { one } from "./db.ts";
import type { Bank } from "./db.ts";
import { deliver } from "./deliver.ts";
import { balance } from "./ledger.ts";
import { exportAll } from "./portable.ts";
import { outsideShare } from "./areas/plans/partners.ts";
import { makeBank, ORDER, Practice, START } from "./practice.ts";

if (process.argv[2] !== "--replace") { console.error("This erases the four practice databases and makes them again. Add --replace if you want that."); process.exit(2); }
const days = Number(process.argv[3] ?? 90), folder = process.argv[4], began = Date.now(), since = (): string => `${((Date.now() - began) / 1000).toFixed(0)} s`;
const banks = new Map<string, Bank>((await Promise.all(ORDER.map(makeBank))).map((b) => [b.id, b])), all = [...banks.values()], send = (): Promise<number> => deliver(banks);
console.log(`Made four institutions, ${since()}`);

/** The lead lenders and the partners must have the same numbers, each in its own books. */
async function partnersAgree(): Promise<void> {
  const sum = async (gl: string): Promise<Cents> => (await Promise.all(all.map((b) => balance(b.pool, gl)))).reduce((x, y) => x + y, 0);
  const [sold, bought, owe, owed] = await Promise.all([GL.partsSold, GL.partsBought, GL.toPartners, GL.fromPartners].map(sum));
  // Lenders outside our system have no books here. What they own comes off first.
  const out = (await Promise.all(all.map((b) => outsideShare(b.pool)))).reduce((x, y) => ({ principal: x.principal + y.principal, owed: x.owed + y.owed }));
  if (sold! + out.principal + bought! !== 0 || owe! + out.owed + owed! !== 0) throw new Error(`Partners do not agree: ${sold} ${bought} ${owe} ${owed}`);
}
const practice = new Practice(banks);
for (const b of all) await practice.areas(b, START, "start");
await practice.share(send);
let checked = 0;
for (let i = 0, day = START; i < days; i++, day = addDays(day, 1)) {
  await Promise.all(all.map(async (b) => { await practice.day(b, day); await practice.areas(b, day, "day"); })); await send();
  await Promise.all(all.map((b) => practice.close(b, day))); await send(); // a day cannot close if its books do not match
  await partnersAgree();
  if (isMonthEnd(day) || i === days - 1) for (const b of all) { const bad = await proof(b.pool, true); if (bad.length) throw new Error(`${b.id} ${day}: ${bad.join(" ")}`); }
  checked++;
  if (i % 15 === 14) console.log(`${day} closed, ${since()}`);
}
await practice.leaveWork(send);
for (const b of all) { await practice.areas(b, addDays(START, days), "end"); } await send();
for (const b of all) {
  const n = await one<{ entries: number; lines: number; closed: number }>(b.pool, "select (select count(*) from entry) entries, (select count(*) from line) lines, (select count(*) from close_log) closed"), bad = await proof(b.pool, true);
  console.log(`${b.cfg.name}: ${n!.closed} days closed, ${n!.entries} entries, ${n!.lines} lines. ${bad.length ? bad.join(" ") : "The books match."}`);
  if (bad.length) process.exitCode = 1;
  if (folder) await pipeline(Readable.from(exportAll(b.pool)), createWriteStream(`${folder}/${b.id}.ndjson`));
}
console.log(`${checked} days, ${practice.count} actions, ${practice.refused} refused by a rule, ${since()}`);
for (const b of all) await b.pool.end();
