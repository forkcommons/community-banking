import { readFileSync } from "node:fs";
import { openBank } from "./db.ts";
import type { Bank } from "./db.ts";
import { deliver } from "./deliver.ts";
import { buildServer } from "./server.ts";
import { lookForSignals } from "./areas/house.ts";

const banks = new Map<string, Bank>();
for (const id of (process.env["CB_BANKS"] ?? "bank,cu,npo,city").split(",")) banks.set(id, await openBank(id));
await deliver(banks, (e, from, to) => { console.error(`A notice from ${from} to ${to} waits.`, e); }); // anything that was left when the program stopped
// With a certificate and its key the server speaks https itself. CB_HTTPS=1 is for a server behind another that does.
const cert = process.env["CB_TLS_CERT"], key = process.env["CB_TLS_KEY"], tls = cert && key ? { cert: readFileSync(cert), key: readFileSync(key) } : undefined;
if (!tls && (cert || key)) throw new Error("Give both CB_TLS_CERT and CB_TLS_KEY.");
const app = buildServer(banks, { secureCookies: !!tls || process.env["CB_HTTPS"] === "1", ...(tls ? { tls } : {}) });
await app.listen({ host: process.env["HOST"] ?? "127.0.0.1", port: Number(process.env["PORT"] ?? 4170) });
console.log(`Open ${tls ? "https" : "http"}://${process.env["HOST"] ?? "127.0.0.1"}:${process.env["PORT"] ?? 4170}/`);
// Attacks and backups are looked at when the program starts and each hour, not only when the day is closed.
const look = (): void => { for (const b of banks.values()) lookForSignals(b).catch((e: unknown) => console.error("The look for attack signals failed.", e)); };
look();
setInterval(look, 3_600_000).unref();
for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => { void app.close().then(() => Promise.all([...banks.values()].map((b) => b.pool.end()))).then(() => process.exit(0)); });
