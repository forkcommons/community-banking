import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { addDays, addMonths, RETURN_REASONS } from "@cb/engine";
import { one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { GRACE_DAYS } from "../src/close.ts";
import { bank, clean, customer, dayOf, open, ok, refused } from "./helpers.ts";

let b: Bank;
before(async () => { b = await bank("smallfix", "bank", "2027-04-01"); });
after(async () => { await b.pool.end(); });

async function get(staff: string, path: string): Promise<{ statusCode: number; body: string; json: () => never }> {
  const app = buildServer(new Map([[b.id, b]]), { web: "/nowhere" }), t = randomUUID();
  await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]);
  const r = await app.inject({ url: `/api/${b.id}/${path}`, headers: { cookie: `cb_${b.id}=${t}` } });
  await app.close(); return r as never;
}
const letterOf = async (customerId: string, kind: string): Promise<{ body: string }> => (await one<{ body: string }>(b.pool, "select body from letter where customer = $1 and kind = $2 order by id desc limit 1", [customerId, kind]))!;

test("A9: a logged complaint shows on the customer's page, for the people who see the complaint log only", async () => {
  const ann = await customer(b, "Ann Lee", "person", { taxId: "900114444", address: "4 Mesa Street, Vista Verde, CO 80000" });
  await open(b, ann, "checking", 1_000_000);
  const { complaint } = await ok<{ complaint: string }>(b, "teller", "complaint.add", { customer: ann, how: "phone", about: "fee", what: "A fee I did not expect.", owner: "office", fair: false });
  const view = (await get("teller", `cust/customer/${ann}`)).json() as { complaints: { id: string; about: string; closed: string | null }[] };
  assert.deepEqual(view.complaints.map((x) => [x.id, x.about, x.closed]), [[complaint, "fee", null]]);
  assert.equal((await get("auditor", `cust/customer/${ann}`)).statusCode, 200, "auditor may see the complaint log, so may see this");
  assert.equal((await get("board", `cust/customer/${ann}`)).statusCode, 403, "the board may not open a customer, so it may not see complaints there");
  await clean(b);
});

test("C6: a certificate's opening paper gives the program's grace period, in English and Spanish", async () => {
  assert.equal(GRACE_DAYS, 10);
  const ann = await customer(b, "Grace Test", "person", { taxId: "900115555", address: "5 Mesa Street, Vista Verde, CO 80000" });
  const luz = await customer(b, "Luz Prueba", "person", { taxId: "900116666" });
  await ok(b, "teller", "letter.prefs", { customer: luz, language: "es", large: false, combined: false });
  await open(b, ann, "cd12", 1_000_000); await open(b, luz, "cd12", 1_000_000);
  const en = (await letterOf(ann, "paper-rates")).body, es = (await letterOf(luz, "paper-rates")).body;
  assert.match(en, new RegExp(`you have ${GRACE_DAYS} days to take the money out without a penalty`));
  assert.doesNotMatch(en, /no grace period/);
  assert.match(es, new RegExp(`tiene ${GRACE_DAYS} días para sacar el dinero sin penalidad`));
  assert.doesNotMatch(es, /período de gracia/);
  await clean(b);
});

test("F3: the return codes we added are there, with their confirmed time limits", () => {
  const find = (code: string) => RETURN_REASONS.find((r) => r.code === code);
  assert.deepEqual([find("R21")?.days, find("R21")?.count], [2, "bank"]);
  assert.deepEqual([find("R22")?.days, find("R22")?.count], [2, "bank"]);
  assert.deepEqual([find("R39")?.days, find("R39")?.count], [2, "bank"]);
  for (const code of ["R33", "R37", "R38"]) assert.deepEqual([find(code)?.days, find(code)?.count], [60, "calendar"], code);
  // Faults in the file go back with the next file, and staff do not choose them for one payment.
  for (const code of ["R18", "R19", "R25", "R26", "R27", "R28", "R30", "R32", "R34", "R35", "R36"]) assert.deepEqual([find(code)?.days, find(code)?.count], [0, "file"], code);
  assert.equal(new Set(RETURN_REASONS.map((r) => r.code)).size, RETURN_REASONS.length, "no code twice");
});

test("Stop screen: the written-confirmation box works on the server: on means 14 days, off means no 14-day end", async () => {
  const ann = await customer(b, "Stop Test", "person", { taxId: "900117777", address: "6 Mesa Street, Vista Verde, CO 80000" });
  const dep = await open(b, ann, "checking", 1_000_000), day = await dayOf(b);
  const asked = await ok<{ end: string }>(b, "teller", "stop.add", { deposit: dep, kind: "ach", company: "Vista Verde Utility", amount: 50_000, reason: "Phone stop", written: false, askConfirm: true });
  assert.equal(asked.end, addDays(day, 14));
  const plain = await ok<{ end: string }>(b, "teller", "stop.add", { deposit: dep, kind: "ach", company: "Other Co", amount: 50_000, reason: "Phone stop", written: false, askConfirm: false });
  assert.equal(plain.end, addMonths(day, 6));
  await refused(b, "teller", "stop.add", { deposit: dep, kind: "check", check: "900", reason: "Phone", written: false, askConfirm: true }, /written/);
  await clean(b);
});
