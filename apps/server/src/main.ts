import { openBank } from "./db.ts";
import type { Bank } from "./db.ts";
import { deliver } from "./deliver.ts";
import { buildServer } from "./server.ts";

const banks = new Map<string, Bank>();
for (const id of (process.env["CB_BANKS"] ?? "bank,cu,npo,city").split(",")) banks.set(id, await openBank(id));
await deliver(banks, (e, from, to) => { console.error(`A notice from ${from} to ${to} waits.`, e); }); // anything that was left when the program stopped
const app = buildServer(banks, { secureCookies: process.env["CB_HTTPS"] === "1" });
await app.listen({ host: process.env["HOST"] ?? "127.0.0.1", port: Number(process.env["PORT"] ?? 4170) });
console.log(`Open http://${process.env["HOST"] ?? "127.0.0.1"}:${process.env["PORT"] ?? 4170}/`);
for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => { void app.close().then(() => Promise.all([...banks.values()].map((b) => b.pool.end()))).then(() => process.exit(0)); });
