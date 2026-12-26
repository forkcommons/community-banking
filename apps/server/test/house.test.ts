import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { createDatabase, one, many } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { exportAll, importAll } from "../src/portable.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { incidentHours } from "../src/areas/house.ts";
import { consentLabel, fileLaw, fileResult, insuranceSign, securityExplain, securityLaw } from "../../web/src/areas/houseText.ts";
import { act, answer, bank, clean, dayOf, ok, refused } from "./helpers.ts";

let b: Bank, app: FastifyInstance;
const STEPS = ["outside look", "all-clear sign", "alarm", "vault", "lights", "cameras"];
const HOST = { host: "bank.test", origin: "http://bank.test" };
/** Signs a person in without a password, for tests of pages and routes. */
const session = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_house=${t}`; };

before(async () => { b = await bank("house", "bank", "2026-10-01"); app = buildServer(new Map([["house", b]]), { web: "/nowhere" }); });
after(async () => { await app.close(); await clean(b); await b.pool.end(); });

test("open and close: two different people, times, missing check makes a task, a later day can finish it", async () => {
  await assert.rejects(act(b, "teller", "building.place", { name: "Main office" }), /job/);
  await ok(b, "office", "building.place", { name: "Main office" });
  await ok(b, "office", "building.place", { name: "North branch" });
  await refused(b, "teller", "building.check", { place: "Nowhere", kind: "open", steps: ["alarm"], atTime: "08:00" }, /no such place/);
  await refused(b, "teller", "building.check", { place: "Main office", kind: "close", steps: STEPS, atTime: "17:00" }, /opening checklist first/);
  await ok(b, "teller", "building.check", { place: "Main office", kind: "open", steps: STEPS, atTime: "08:15" });
  await refused(b, "teller", "building.check", { place: "Main office", kind: "open", steps: ["alarm"], atTime: "08:16" }, /done already/);
  await refused(b, "teller", "building.check", { place: "Main office", kind: "close", steps: STEPS, atTime: "17:30" }, /person who opened/);
  await ok(b, "boss", "building.check", { place: "Main office", kind: "close", steps: STEPS, atTime: "17:30" });
  await refused(b, "teller", "building.confirm", { place: "Main office", kind: "open" }, /second person/);
  await ok(b, "office", "building.confirm", { place: "Main office", kind: "open" });
  await ok(b, "office", "building.confirm", { place: "Main office", kind: "close" });
  await ok(b, "boss", "building.test", { place: "Main office", kind: "alarm", ok: true });
  await ok(b, "boss", "building.test", { place: "Main office", kind: "vault_light", ok: false, note: "Bulb out" });
  await ok(b, "boss", "building.test", { place: "Main office", kind: "locks", ok: true });
  await ok(b, "boss", "day.close", { day: "2026-10-01" });
  const texts = (await many<{ text: string }>(b.pool, "select text from task where area = 'house' and done is null")).map((x) => x.text);
  assert.ok(texts.includes("Finish the open checklist for North branch on 2026-10-01"));
  assert.ok(texts.includes("Finish the close checklist for North branch on 2026-10-01"));
  assert.ok(texts.includes("Fix the vault light test for Main office"));
  assert.ok(texts.includes("Do the monthly alarm test for North branch"));
  assert.ok(!texts.includes("Do the monthly alarm test for Main office"));
  // The next bank day can still finish yesterday's checklist task.
  await ok(b, "teller", "building.check", { place: "North branch", kind: "open", steps: STEPS, atTime: "08:20", day: "2026-10-01" });
  await ok(b, "boss", "building.check", { place: "North branch", kind: "close", steps: STEPS, atTime: "17:40", day: "2026-10-01" });
  for (const kind of ["open", "close"]) await ok(b, "office", "building.confirm", { place: "North branch", kind, day: "2026-10-01" });
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about like 'check:North branch:2026-10-01:%' and done is null")).length, 0);
  await refused(b, "teller", "building.check", { place: "Main office", kind: "open", steps: ["alarm"], atTime: "08:00", day: "2026-10-03" }, /future/);
});

test("keys and codes: no code stored, given back, leaving person, visitors with in and out times", async () => {
  const k = await ok<{ key: number }>(b, "office", "key.give", { kind: "key", name: "Front door key", holder: "teller" });
  await ok(b, "office", "key.give", { kind: "code", name: "Alarm code", holder: "boss" });
  await refused(b, "office", "key.give", { kind: "code", name: "Alarm code 1234", holder: "teller" }, /code itself/);
  await refused(b, "office", "key.give", { kind: "key", name: "Back door key", holder: "nobody" }, /no staff/);
  await b.pool.query("insert into staff (id, name, role) values ('leaver', 'Lee Ving', 'teller')");
  await ok(b, "office", "key.give", { kind: "key", name: "Vault key", holder: "leaver" });
  await b.pool.query("update staff set active = false where id = 'leaver'");
  const v = await ok<{ visit: number }>(b, "teller", "visitor.in", { name: "Pat Cleanwell", company: "Clean Co", what: "Cleaning", place: "Main office", inTime: "18:30" });
  const v2 = await ok<{ visit: number }>(b, "teller", "visitor.in", { name: "Sam Fix", what: "Repair", place: "Main office", inTime: "19:00" });
  await ok(b, "teller", "visitor.out", { id: v.visit, outTime: "20:15" });
  await refused(b, "teller", "visitor.out", { id: v.visit, outTime: "20:20" }, /no such visitor/);
  await ok(b, "boss", "day.close", { day: "2026-10-02" });
  const tasks = await many<{ text: string; about: string; done: string | null }>(b.pool, "select text, about, done from task where area = 'house' and done is null");
  assert.ok(tasks.some((t) => t.text.includes("Take back keys and change codes: Lee Ving")));
  assert.ok(tasks.some((t) => t.text === "Visitor Sam Fix has no out time"));
  const ids = await many<{ id: number }>(b.pool, "select id from house_key where holder = 'leaver' and returned is null");
  for (const r of ids) await ok(b, "office", "key.back", { id: r.id });
  const left = await many<{ done: string | null }>(b.pool, "select done from task where area = 'house' and about = 'keys:leaver'");
  assert.ok(left.length > 0 && left.every((x) => x.done !== null));
  await ok(b, "teller", "visitor.out", { id: v2.visit, outTime: "21:00" });
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about = $1 and done is null", [`visit:${v2.visit}`])).length, 0);
  await refused(b, "office", "key.back", { id: 99999 }, /no such key/);
  assert.ok(k.key > 0);
});

test("shredding, clean desk: two people, failed check follow-up, weekend adds no checklist task", async () => {
  await refused(b, "teller", "shred.log", { what: "Old slips", with: "teller", atTime: "16:00" }, /two people/);
  await refused(b, "teller", "shred.log", { what: "Old slips", with: "leaver", atTime: "16:00" }, /does not work/);
  const s = await ok<{ shred: number }>(b, "teller", "shred.log", { what: "Old slips", with: "boss", atTime: "16:00" });
  assert.ok(s.shred > 0);
  await ok(b, "boss", "desk.check", { place: "Main office", ok: true });
  await ok(b, "boss", "day.close", { day: "2026-10-03" });
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about = 'desk' and done is null")).length, 0);
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about like 'check:%:2026-10-03:%'")).length, 0, "no checklist task on a Saturday");
  await b.pool.query("update house_desk set day = '2026-09-20', ok = true");
  await ok(b, "boss", "day.close", { day: "2026-10-04" });
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about = 'desk' and done is null")).length, 1);
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about like 'check:%:2026-10-04:%'")).length, 0, "no checklist task on a Sunday");
  // A failed desk check makes a follow-up task. A pass finishes it.
  await ok(b, "boss", "desk.check", { place: "Main office", ok: false, note: "Papers on a desk" });
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about = 'desk' and done is null and text like 'Fix the clean desk%'")).length, 1);
  await ok(b, "boss", "desk.check", { place: "Main office", ok: true });
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about = 'desk' and done is null")).length, 0);
  // A failed check does not count as that week's check: the next night asks again.
  await b.pool.query("update house_desk set day = '2026-10-04', ok = false");
});

test("robbery and disaster plans: versions, yearly yes, drills, call list, a form for each teller", async () => {
  const p1 = await ok<{ name: string; version: number }>(b, "boss", "plan.write", { name: "robbery", title: "Robbery steps", body: "Stay calm." });
  assert.equal(p1.version, 1);
  assert.equal((await ok<{ version: number }>(b, "board", "plan.yes", { name: "robbery" })).version, 1);
  await assert.rejects(act(b, "teller", "plan.write", { name: "robbery", title: "x", body: "y" }), /job/);
  assert.equal((await ok<{ version: number }>(b, "boss", "plan.write", { name: "robbery", title: "Robbery steps", body: "Stay calm. Call 911." })).version, 2);
  await ok(b, "boss", "plan.write", { name: "no-computers", title: "A day without computers", body: "Use paper slips." });
  await ok(b, "board", "plan.yes", { name: "no-computers" });
  await ok(b, "boss", "drill.log", { kind: "Robbery drill", people: "Tess and Mina" });
  const call = await ok<{ call: number }>(b, "office", "call.add", { name: "Police", what: "Emergency", phone: "911", position: 1 });
  await ok(b, "office", "robbery.form", { teller: "teller" });
  await refused(b, "office", "robbery.form", { teller: "boss" }, /for tellers/);
  await ok(b, "boss", "day.close", { day: "2026-10-05" });
  const tasks = await many<{ text: string; about: string }>(b.pool, "select text, about from task where area = 'house' and done is null");
  assert.ok(tasks.some((t) => t.text === 'Confirm the safety plan "robbery" for 2026'));
  assert.ok(tasks.some((t) => t.text === "Do the weekly desk check"), "a failed desk check did not count as the weekly check");
  assert.ok(!tasks.some((t) => t.about === "plan:no-computers"));
  assert.ok(!tasks.some((t) => t.text.includes("robbery form")));
  await ok(b, "board", "plan.yes", { name: "robbery" });
  const done = await many<{ done: string | null }>(b.pool, "select done from task where area = 'house' and about = 'plan:robbery'");
  assert.ok(done.every((t) => t.done !== null));
  await ok(b, "office", "call.drop", { id: call.call });
  const plans = await many<{ name: string; version: number }>(b.pool, "select distinct on (name) name, version from house_plan order by name, version desc");
  assert.equal(plans.find((p) => p.name === "robbery")!.version, 2);
  assert.ok(plans.some((p) => p.name === "no-computers"));
});

test("training by job, late list, two weeks away in one block, background check date without secrets and only its jobs see it", async () => {
  const c = await ok<{ course: number }>(b, "office", "course.add", { name: "Robbery safety", roles: ["teller", "manager"], everyMonths: 12 });
  await refused(b, "office", "course.add", { name: "Robbery safety", roles: ["teller"], everyMonths: 12 }, /already/);
  await ok(b, "office", "course.done", { course: c.course, staff: "teller" });
  await refused(b, "office", "course.done", { course: c.course, staff: "boss", on: "2026-12-31" }, /future/);
  await ok(b, "boss", "day.close", { day: "2026-10-06" });
  const tasks = await many<{ about: string }>(b.pool, "select about from task where area = 'house' and done is null");
  assert.ok(tasks.some((t) => t.about === "training:boss"));
  assert.ok(!tasks.some((t) => t.about === "training:teller"));
  await ok(b, "office", "course.done", { course: c.course, staff: "boss" });
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about = 'training:boss' and done is null")).length, 0);
  await refused(b, "office", "away.add", { staff: "teller", start: "2026-10-10", end: "2026-10-19" }, /14 days/);
  await ok(b, "office", "away.add", { staff: "teller", start: "2026-10-10", end: "2026-10-23" });
  await refused(b, "office", "away.add", { staff: "teller", start: "2026-11-01", end: "2026-11-14" }, /booked this year/);
  await refused(b, "office", "stafffile.set", { staff: "teller", checked: "2026-10-01", result: "clear", note: "ID 123456789" }, /Do not keep ID numbers/);
  await ok(b, "office", "stafffile.set", { staff: "teller", checked: "2026-10-01", result: "clear", note: "Checked." });
  assert.equal((await one<{ result: string; checked: string }>(b.pool, "select result, checked from house_file where staff = 'teller'"))!.result, "clear");
  const trT = (await app.inject({ url: "/api/house/house/training", headers: { cookie: await session("teller") } })).json();
  assert.equal(trT.files.length, 0, "a teller sees no background check results");
  assert.ok(!JSON.stringify(trT).includes("Checked."), "a teller sees no background check notes");
  const trM = (await app.inject({ url: "/api/house/house/training", headers: { cookie: await session("boss") } })).json();
  assert.ok(trM.files.some((f: { staff: string; result: string }) => f.staff === "teller" && f.result === "clear"));
});

test("suppliers: risk, notice day, yearly check, SOC paper kept safely, exit plan", async () => {
  const s = await ok<{ supplier: number }>(b, "office", "supplier.add", { name: "Prairie Cloud", what: "Runs servers", risk: "critical", contractEnd: "2027-12-31", noticeDays: 90, exitPlan: "Move to another host." });
  await refused(b, "office", "supplier.add", { name: "Prairie Cloud", what: "Runs servers", risk: "critical", contractEnd: "2027-12-31", noticeDays: 90, exitPlan: "Move." }, /already/);
  const privateText = "PRIVATE-SOC-TEXT";
  const privateData = Buffer.from(privateText).toString("base64");
  const doc = await ok<{ document: number }>(b, "office", "supplier.soc", { id: s.supplier, name: "soc.txt", type: "text/plain", data: privateData });
  const d = await one<{ about: string; name: string; size: number; keep_until: string; sha256: string }>(b.pool, "select about, name, size, keep_until, sha256 from document where id = $1", [doc.document]);
  assert.equal(d!.about, `supplier:${s.supplier}`);
  assert.equal(d!.keep_until, "2032-12-31");
  assert.equal(d!.sha256.length, 64);
  const cmd = await one<{ input: unknown }>(b.pool, "select input from command where type = 'supplier.soc' order by made_at desc limit 1");
  assert.ok(!JSON.stringify(cmd!.input).includes(privateText) && !JSON.stringify(cmd!.input).includes(privateData), "the file data stays out of the action log");
  const acts = await app.inject({ url: "/api/house/actions", headers: { cookie: await session("boss") } });
  assert.ok(!acts.body.includes(privateText) && !acts.body.includes(privateData), "actions do not show file data");
  // A report for a contract that ended already is still kept 5 years.
  const old = await ok<{ supplier: number }>(b, "office", "supplier.add", { name: "Ended Co", what: "Old service", risk: "low", contractEnd: "2026-09-01", noticeDays: 10, exitPlan: "Leave." });
  const oldDoc = await ok<{ document: number }>(b, "office", "supplier.soc", { id: old.supplier, name: "old-soc.txt", type: "text/plain", data: Buffer.from("old").toString("base64") });
  assert.equal((await one<{ keep_until: string }>(b.pool, "select keep_until from document where id = $1", [oldDoc.document]))!.keep_until, "2031-10-07");
  // Make the first report due, so that the records test deletes it.
  await b.pool.query("update document set keep_until = '2026-10-01' where id = $1", [doc.document]);
  await ok(b, "office", "supplier.exit", { id: s.supplier, exitPlan: "Move in 30 days with a full copy." });
  await ok(b, "office", "supplier.check", { id: s.supplier });
  const s2 = await ok<{ supplier: number }>(b, "office", "supplier.add", { name: "New Alarm Co", what: "Watches alarms", risk: "high", contractEnd: "2028-01-01", noticeDays: 30, exitPlan: "Use the panel on site." });
  const soon = await ok<{ supplier: number }>(b, "office", "supplier.add", { name: "Soon Alarm Co", what: "Watches alarms", risk: "high", contractEnd: "2026-11-15", noticeDays: 30, exitPlan: "Use the panel on site." });
  await ok(b, "boss", "day.close", { day: "2026-10-07" });
  const tasks = await many<{ text: string }>(b.pool, "select text from task where area = 'house' and about = $1 and done is null", [`supplier:${s2.supplier}`]);
  assert.ok(tasks.some((t) => t.text.includes("yearly check for New Alarm Co")));
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about = $1 and done is null", [`supplier:${s.supplier}`])).length, 0);
  const notice = await many<{ text: string; due: string }>(b.pool, "select text, due from task where area = 'house' and about = $1 and done is null", [`supplier-notice:${soon.supplier}`]);
  assert.ok(notice.some((t) => t.text.includes("Give notice to Soon Alarm Co") && t.due === "2026-10-16"));
  await ok(b, "office", "supplier.check", { id: s2.supplier });
  await ok(b, "office", "supplier.check", { id: soon.supplier });
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about = $1 and done is null", [`supplier-notice:${soon.supplier}`])).length, 0);
});

test("records: keep times, legal hold needs two people, two-person delete, ledger stays, purge keeps only counts and days", async () => {
  const keep = await many<{ kind: string; years: number | null; months: number | null; source: string }>(b.pool, "select kind, years, months, source from house_keep");
  assert.ok(keep.some((k) => k.kind === "Bank Secrecy Act records" && k.years === 5));
  assert.ok(keep.some((k) => k.kind === "Consumer loan applications (ECOA)" && k.months === 25));
  assert.ok(keep.some((k) => k.kind === "Look log" && k.years === 5));
  assert.ok(keep.some((k) => k.kind === "Supplier safety reports (SOC)" && k.years === 5));
  const add = async (name: string, keepUntil: string | null): Promise<number> => {
    const data = Buffer.from(`paper ${name}`);
    return (await one<{ id: number }>(b.pool, "insert into document (customer, about, name, type, size, sha256, data, day, keep_until) values (null, 'test', $1, 'text/plain', $2, $3, $4, '2026-09-01', $5) returning id", [name, data.length, "a".repeat(64), data, keepUntil]))!.id;
  };
  const past = await add("old.txt", "2026-09-30"), future = await add("new.txt", "2027-01-01"), never = await add("keep.txt", null);
  await b.pool.query("insert into customer (id, name, kind, since) values ('C-90001', 'Redact Me', 'person', '2026-10-01') on conflict do nothing");
  await b.pool.query("insert into document (customer, about, name, type, size, sha256, data, day, keep_until) values ('C-90001', 'test', 'named-file.txt', 'text/plain', 5, $1, $2, '2026-09-01', '2027-01-01')", ["a".repeat(64), Buffer.from("named")]);
  await b.pool.query("insert into log (at, staff, what, about) values (now() - interval '6 years', 'teller', 'looked at a customer', 'C-00001')");
  await b.pool.query("insert into log (at, staff, what, about) values (now(), 'teller', 'looked at a customer', 'C-00001')");
  await b.pool.query("insert into log (at, staff, what) values (now() - interval '6 years', 'teller', 'signed in')");
  await b.pool.query("insert into log (at, staff, what) values (now() - interval '6 years', 'admin', 'took a full copy of all data')");
  const entriesBefore = (await one<{ n: number }>(b.pool, "select count(*)::int n from entry"))!.n;
  const hold = await ok<{ hold: number }>(b, "boss", "hold.start", { why: "Court case", scope: "all" });
  await refused(b, "boss", "records.purge", {}, /legal hold/);
  assert.equal((await one<{ name: string }>(b.pool, "select name from document where id = $1", [past]))!.name, "old.txt");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from log where what = 'looked at a customer' and about = 'C-00001' and at < now() - interval '5 years'"))!.n, 1);
  // Lifting a legal hold also needs two people.
  const lift = await act(b, "boss", "hold.end", { id: hold.hold });
  assert.equal(lift.status, "waiting", "lifting a legal hold waits for a second person");
  await refused(b, "boss", "records.purge", {}, /legal hold/);
  await assert.rejects(answer(b, "boss", lift.key, true), /second person/);
  assert.equal((await one<{ released: string | null }>(b.pool, "select released from house_hold where id = $1", [hold.hold]))!.released, null);
  assert.equal((await answer(b, "boss2", lift.key, true)).status, "done");
  // Deleting records needs two different people.
  await assert.rejects(act(b, "teller", "records.purge", {}), /job/);
  const ask = await act(b, "boss", "records.purge", {});
  assert.equal(ask.status, "waiting");
  assert.equal((await one<{ name: string }>(b.pool, "select name from document where id = $1", [past]))!.name, "old.txt");
  await assert.rejects(answer(b, "boss", ask.key, true), /second person/);
  const done = await answer(b, "boss2", ask.key, true);
  assert.equal(done.status, "done");
  const r = done.result as { papers: number; logs: number };
  assert.ok(r.papers >= 2 && r.logs >= 1, JSON.stringify(r));
  const old = await one<{ name: string; size: number; sha256: string; day: string; data: Buffer }>(b.pool, "select name, size, sha256, day, data from document where id = $1", [past]);
  assert.equal(old!.name, "deleted");
  assert.equal(old!.size, 1);
  assert.equal(old!.data.length, 1);
  assert.equal(old!.sha256, "a".repeat(64));
  assert.equal(old!.day, "2026-09-01");
  assert.equal((await one<{ name: string }>(b.pool, "select name from document where id = $1", [future]))!.name, "new.txt");
  assert.equal((await one<{ name: string }>(b.pool, "select name from document where id = $1", [never]))!.name, "keep.txt");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from entry"))!.n, entriesBefore);
  // Recent looks and other log lines stay. Old look logs are deleted.
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from log where what = 'looked at a customer' and about = 'C-00001' and at > now() - interval '1 day'"))!.n, 1, "recent look log stays");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from log where what = 'looked at a customer' and about = 'C-00001' and at < now() - interval '5 years'"))!.n, 0, "old look log is deleted");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from log where what = 'signed in' and staff = 'teller' and at < now() - interval '5 years'"))!.n, 1, "sign-in line stays");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from log where what = 'took a full copy of all data'"))!.n, 1, "full copy line stays");
  const p = await one<{ papers: number; paper_from: string | null; paper_to: string | null; logs: number; log_from: string | null; log_to: string | null; made_by: string; raw: string }>(b.pool, "select papers, paper_from, paper_to, logs, log_from, log_to, made_by, row_to_json(p)::text raw from house_purge p order by id desc limit 1");
  assert.ok(p!.papers >= 2 && p!.logs >= 1);
  assert.equal(p!.paper_from, "2026-09-01");
  assert.equal(p!.paper_to, "2026-10-07");
  assert.ok(p!.log_from && p!.log_to);
  assert.equal(p!.made_by, "boss");
  assert.ok(!p!.raw.includes("old.txt") && !p!.raw.includes("soc.txt") && !p!.raw.includes("PRIVATE-SOC-TEXT") && !p!.raw.includes("looked at a customer") && !p!.raw.includes("teller") && !p!.raw.includes("C-00001"), "no deleted rows are kept");
  const rec = await app.inject({ url: "/api/house/house/records", headers: { cookie: await session("auditor") } });
  assert.equal(rec.statusCode, 200);
  assert.ok(rec.body.includes("deleted") && rec.body.includes("Bank Secrecy Act records"));
  assert.ok(rec.body.includes("named-file.txt"), "the auditor sees paper names");
  for (const who of ["admin", "board"] as const) {
    const r2 = await app.inject({ url: "/api/house/house/records", headers: { cookie: await session(who) } });
    assert.equal(r2.statusCode, 200);
    assert.ok(!r2.body.includes("Redact Me") && !r2.body.includes("C-90001") && !r2.body.includes("named-file.txt") && !r2.body.includes("new.txt") && !r2.body.includes("soc.txt"), `${who} sees no customer or file names`);
  }
});

test("records purge uses the real clock, deletes only looks, and a missing keep rule deletes nothing", async () => {
  const t = await bank("housepurge", "bank", "2026-10-01");
  try {
    await t.pool.query("insert into log (at, staff, what, about) values (now() - interval '6 years', 'teller', 'looked at a customer', 'C-00001')");
    await t.pool.query("insert into log (at, staff, what, about) values (now() - interval '1 day', 'teller', 'looked at a customer', 'C-00002')");
    await t.pool.query("insert into log (at, staff, what) values (now() - interval '6 years', 'teller', 'signed in')");
    const first = await act(t, "boss", "records.purge", {});
    assert.equal(first.status, "waiting");
    assert.equal((await answer(t, "boss2", first.key, true)).status, "done");
    assert.equal((await one<{ n: number }>(t.pool, "select count(*)::int n from log where about = 'C-00001'"))!.n, 0);
    assert.equal((await one<{ n: number }>(t.pool, "select count(*)::int n from log where about = 'C-00002'"))!.n, 1);
    assert.equal((await one<{ n: number }>(t.pool, "select count(*)::int n from log where what = 'signed in'"))!.n, 1);
    // A bank day far ahead must not delete new look lines: the cutoff uses the real clock.
    await t.pool.query("update bank_day set day = '2040-01-01'");
    await t.pool.query("insert into log (at, staff, what, about) values (now(), 'teller', 'looked at a customer', 'C-00003')");
    const second = await act(t, "boss", "records.purge", {});
    assert.equal((await answer(t, "boss2", second.key, true)).status, "done");
    assert.equal((await one<{ n: number }>(t.pool, "select count(*)::int n from log where about = 'C-00003'"))!.n, 1, "a new look stays");
    // A missing Look log rule deletes nothing.
    await t.pool.query("delete from house_keep where kind = 'Look log'");
    await t.pool.query("insert into log (at, staff, what, about) values (now() - interval '6 years', 'teller', 'looked at a customer', 'C-00004')");
    const third = await act(t, "boss", "records.purge", {});
    assert.equal((await answer(t, "boss2", third.key, true)).status, "done");
    assert.equal((await one<{ n: number }>(t.pool, "select count(*)::int n from log where about = 'C-00004'"))!.n, 1, "a missing rule deletes nothing");
    await clean(t);
  } finally { await t.pool.end(); }
});

test("speak-up: no name, no log line, strong code stored only as hash, only auditor and board read, answer hidden in log", async () => {
  const logBefore = (await one<{ n: number }>(b.pool, "select count(*)::int n from log"))!.n;
  const r = await app.inject({ method: "POST", url: "/api/house/speak-up", payload: { what: "A manager shouts at staff.", about: "the loan desk" }, headers: HOST });
  assert.equal(r.statusCode, 200, "no sign-in is needed to send a report");
  const code = r.json().code as string;
  assert.match(code, /^([A-HJ-NP-Z2-9]{4}-){3}[A-HJ-NP-Z2-9]{4}$/);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from log"))!.n, logBefore, "no log line");
  const cols = await many<{ c: string }>(b.pool, "select column_name c from information_schema.columns where table_name = 'house_concern'");
  assert.ok(!cols.some((c) => /staff|user|by/.test(c.c)), "no staff id column");
  assert.ok(!cols.some((c) => c.c === "code" || c.c === "made_at"), "no plain code and no exact time");
  assert.ok(cols.some((c) => c.c === "code_hash") && cols.some((c) => c.c === "made_day"));
  const hash = sha256(code);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from house_concern where code_hash = $1", [hash]))!.n, 1, "only the hash is stored");
  const id = (await one<{ id: number }>(b.pool, "select id from house_concern where code_hash = $1", [hash]))!.id;
  const raw = await one<{ r: string }>(b.pool, "select row_to_json(c)::text r from house_concern c where id = $1", [id]);
  assert.ok(!raw!.r.includes(code), "the code is not stored");
  const pub = await app.inject({ method: "GET", url: `/api/house/speak-up/${code.toLowerCase()}`, headers: HOST });
  assert.equal(pub.statusCode, 200);
  assert.equal(pub.json().answered, false);
  assert.ok(pub.json().made_day && !("made_at" in pub.json()), "only the day is kept");
  assert.equal((await app.inject({ url: "/api/house/house/concerns", headers: { cookie: await session("teller") } })).statusCode, 403);
  const auditor = await session("auditor");
  const listA = await app.inject({ url: "/api/house/house/concerns", headers: { cookie: auditor } });
  assert.equal(listA.statusCode, 200);
  assert.ok(listA.body.includes("A manager shouts"));
  assert.ok(!listA.body.includes(code), "no code list on the page");
  await assert.rejects(act(b, "teller", "concern.answer", { id, reply: "We will look." }), /job/);
  await ok(b, "auditor", "concern.answer", { id, reply: "Thank you. The board will look at this." });
  const pub2 = await app.inject({ method: "GET", url: `/api/house/speak-up/${code}`, headers: HOST });
  assert.equal(pub2.json().answered, true);
  assert.match(pub2.json().reply, /board will look/);
  const cmd = await one<{ input: unknown }>(b.pool, "select input from command where type = 'concern.answer' order by made_at desc limit 1");
  assert.ok(!JSON.stringify(cmd!.input).includes("board will look"), "the reply is hidden in the action log");
  for (const who of ["boss", "watch", "admin"] as const) {
    const a = await app.inject({ url: "/api/house/actions", headers: { cookie: await session(who) } });
    assert.equal(a.statusCode, 200);
    assert.ok(!a.body.includes("board will look"), `${who} must not read the reply`);
  }
  assert.equal((await app.inject({ url: "/api/house/house/concerns", headers: { cookie: await session("board") } })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/house/speak-up/nope-000", headers: HOST })).statusCode, 404);
});

test("insurance sign windows are checked and listed", async () => {
  await ok(b, "teller", "sign.check", { place: "Main office", name: "Teller window 1", ok: true });
  await ok(b, "teller", "sign.check", { place: "Main office", name: "Teller window 2", ok: false, note: "Torn" });
  const w = await many<{ ok: boolean; place: string; name: string }>(b.pool, "select place, name, ok from house_window order by name");
  assert.equal(w.length, 2);
  assert.equal(w[0]!.ok, true);
  assert.equal(w[1]!.ok, false);
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about = 'window:Main office:Teller window 2' and done is null")).length, 1);
  await ok(b, "teller", "sign.check", { place: "Main office", name: "Teller window 2", ok: true });
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about = 'window:Main office:Teller window 2' and done is null")).length, 0);
});

test("insurance signs and law words match the kind of institution", () => {
  assert.equal(insuranceSign("city"), null);
  const bank = insuranceSign("bank", true, "screen");
  assert.ok(bank);
  assert.equal(bank.agency, "FDIC");
  assert.equal(bank.pretend, true);
  assert.ok(bank.lines.some((l) => l.text.includes("FDIC-Insured")));
  const cu = insuranceSign("cu", false, "window");
  assert.ok(cu);
  assert.equal(cu.agency, "NCUA");
  assert.equal(cu.pretend, false);
  assert.match(securityLaw("cu"), /748\.0/);
  assert.match(securityLaw("bank"), /326/);
  assert.match(securityExplain("cu"), /748\.0/);
  assert.match(fileLaw("cu"), /1785/);
  assert.match(fileLaw("bank"), /1829/);
  assert.equal(consentLabel("cu"), "Needs NCUA consent");
  assert.equal(consentLabel("bank"), "Needs FDIC consent");
  assert.equal(fileResult("needs consent", "cu"), "Needs NCUA consent");
  assert.equal(fileResult("clear", "bank"), "Clear");
});

test("safety watch finds signals from the database and has settings, parts, updates and outside tests", async () => {
  await b.pool.query("insert into log (at, staff, what) select now() - interval '1 day', null, 'sign-in failed' from generate_series(1, 3)");
  // 02:00 and 15:00 in the bank's Mountain time, whatever the database server time zone is.
  await b.pool.query("insert into log (at, staff, what) values ((date_trunc('day', now() at time zone 'America/Denver') + interval '2 hours') at time zone 'America/Denver', 'teller', 'signed in')");
  await b.pool.query("insert into log (at, staff, what) values ((date_trunc('day', now() at time zone 'America/Denver') - interval '1 day' + interval '15 hours') at time zone 'America/Denver', 'lender', 'signed in')");
  await b.pool.query("insert into log (at, staff, what, about) select now() - interval '2 hours', 'teller', 'looked at a customer', 'C-00001' from generate_series(1, 25)");
  await b.pool.query("update staff set locked_until = now() + interval '10 minutes' where id = 'watch'");
  for (let i = 0; i < 5; i++) await b.pool.query("insert into command (key, type, input, status, day, made_by, made_at) values (gen_random_uuid(), 'cash.in', '{}', 'refused', $1, 'lender', now())", [await dayOf(b)]);
  await b.pool.query("insert into command (key, type, input, status, day, made_by, decided_by, made_at, decided_at) values (gen_random_uuid(), 'export.make', '{\"why\":\"test copy\"}', 'done', $1, 'admin', 'boss', now(), now())", [await dayOf(b)]);
  const admin = await session("admin"), teller = await session("teller");
  assert.equal((await app.inject({ url: "/api/house/house/safety", headers: { cookie: teller } })).statusCode, 403);
  const r = await app.inject({ url: "/api/house/house/safety", headers: { cookie: admin } });
  assert.equal(r.statusCode, 200);
  const d = r.json();
  assert.ok(d.failedBy.some((x: { n: number }) => x.n >= 3));
  assert.ok(d.locks.some((x: { id: string }) => x.id === "watch"));
  assert.ok(d.strange.some((x: { staff: string; hour: number }) => x.staff === "teller" && x.hour === 2), "night sign-in in Mountain time is found");
  assert.ok(!d.strange.some((x: { staff: string }) => x.staff === "lender"), "afternoon in Mountain time is not a strange hour");
  assert.ok(d.looks.some((x: { staff: string; n: number }) => x.staff === "teller" && x.n >= 25));
  assert.ok(d.refused.some((x: { made_by: string; n: number }) => x.made_by === "lender" && x.n >= 5));
  assert.ok(d.copies.some((x: { why: string }) => x.why === "test copy"));
  assert.ok(d.parts.length > 100 && d.parts.every((p: { version: string; license: string }) => p.version && p.license));
  assert.equal(d.outside.length, 0);
  await ok(b, "admin", "safety.set", { key: "look_threshold", value: "40" });
  const r2 = (await app.inject({ url: "/api/house/house/safety", headers: { cookie: admin } })).json();
  assert.equal(r2.thresholds.look, 40);
  assert.ok(!r2.looks.some((x: { staff: string }) => x.staff === "teller"));
  await refused(b, "admin", "safety.set", { key: "night_start", value: "24" }, /hour is from 0 to 23/);
  await ok(b, "admin", "update.add", { version: "0.1.1", what: "Fixed a thing." });
  await ok(b, "watch", "house.outside.add", { who: "Outside firm", what: "Tested the web pages", result: "No big problem." });
  const r3 = (await app.inject({ url: "/api/house/house/safety", headers: { cookie: admin } })).json();
  assert.equal(r3.outside.length, 1);
  assert.ok(r3.updates.some((u: { version: string }) => u.version === "0.1.1"));
});

test("incident clock: 36 hours for banks, 72 for credit unions, from the decision, stopped when told, and one person cannot hide it", async () => {
  assert.equal(incidentHours("bank"), 36);
  assert.equal(incidentHours("npo"), 36);
  assert.equal(incidentHours("city"), 36);
  assert.equal(incidentHours("cu"), 72);
  const admin = await session("admin");
  const incOf = async (id: number): Promise<{ elapsed_hours: number | null; late: boolean }> => {
    const d = (await app.inject({ url: "/api/house/house/safety", headers: { cookie: admin } })).json();
    return d.incidents.find((x: { id: number }) => x.id === id);
  };
  const o = await ok<{ incident: number }>(b, "teller", "incident.open", { what: "Ransom note on a computer." });
  await b.pool.query("update house_incident set found_at = now() - interval '40 hours' where id = $1", [o.incident]);
  await refused(b, "boss", "incident.tell", { incident: o.incident, toldTo: "FDIC", how: "email", notice: "We had a problem." }, /Decide first/);
  await refused(b, "boss", "incident.close", { incident: o.incident }, /Decide first/);
  await ok(b, "watch", "incident.decide", { incident: o.incident, decision: "report", why: "Files are locked." });
  const inc = await incOf(o.incident);
  assert.equal(inc.elapsed_hours, 0, "the clock starts at the decision, not at the finding");
  assert.equal(inc.late, false);
  await refused(b, "watch", "incident.decide", { incident: o.incident, decision: "not reportable", why: "Changed my mind." }, /decision already/);
  await refused(b, "boss", "incident.close", { incident: o.incident }, /Tell the regulator first/);
  const d = (await app.inject({ url: "/api/house/house/safety", headers: { cookie: admin } })).json();
  assert.equal(d.incidentHours, 36);
  assert.match(d.incidentCite, /36 hours/);
  // A decision 40 hours ago is late.
  await b.pool.query("update house_incident set decided_at = now() - interval '40 hours' where id = $1", [o.incident]);
  const late = await incOf(o.incident);
  assert.ok(late.elapsed_hours !== null && late.elapsed_hours >= 40);
  assert.equal(late.late, true);
  await ok(b, "boss", "day.close", { day: "2026-10-08" });
  const tasks = await many<{ text: string }>(b.pool, "select text from task where area = 'house' and about = $1 and done is null", [`incident:${o.incident}`]);
  assert.ok(tasks.some((t) => t.text.includes("Tell the regulator")));
  await ok(b, "watch", "incident.tell", { incident: o.incident, toldTo: "FDIC", how: "email", notice: "We found a ransomware attack at 9 am. Files are locked. We shut the network." });
  assert.equal((await many(b.pool, "select 1 from task where area = 'house' and about = $1 and done is null", [`incident:${o.incident}`])).length, 0);
  const row = await one<{ told_to: string; told_how: string; notice: string; told_at: Date }>(b.pool, "select told_to, told_how, notice, told_at from house_incident where id = $1", [o.incident]);
  assert.equal(row!.told_to, "FDIC");
  assert.match(row!.notice, /ransomware/);
  assert.ok(row!.told_at);
  await refused(b, "watch", "incident.tell", { incident: o.incident, toldTo: "NCUA", how: "phone", notice: "A second notice." }, /told already/);
  assert.equal((await one<{ notice: string }>(b.pool, "select notice from house_incident where id = $1", [o.incident]))!.notice, row!.notice);
  const toldLate = await incOf(o.incident);
  assert.ok(toldLate.elapsed_hours !== null && toldLate.elapsed_hours >= 40, "the clock stops at the notice");
  assert.equal(toldLate.late, true, "a late notice is marked");
  await b.pool.query("update house_incident set decided_at = now() - interval '40 hours', told_at = now() - interval '35 hours' where id = $1", [o.incident]);
  const onTime = await incOf(o.incident);
  assert.equal(onTime.elapsed_hours, 5);
  assert.equal(onTime.late, false);
  await ok(b, "boss", "incident.close", { incident: o.incident, note: "Network fixed." });
  await refused(b, "boss", "incident.close", { incident: o.incident }, /closed already/);
});

test("the building, training and supplier pages load for a person", async () => {
  const teller = await session("teller");
  const bld = await app.inject({ url: "/api/house/house/building", headers: { cookie: teller } });
  assert.equal(bld.statusCode, 200);
  const bd = bld.json();
  assert.ok(bd.staff.some((s: { id: string }) => s.id === "teller"));
  assert.ok(bd.places.some((p: { name: string }) => p.name === "Main office"));
  assert.ok(bd.plans.some((p: { name: string }) => p.name === "no-computers"));
  assert.equal(bd.windows.length, 2);
  const tr = await app.inject({ url: "/api/house/house/training", headers: { cookie: teller } });
  assert.equal(tr.statusCode, 200);
  const td = tr.json();
  assert.ok(td.courses.length >= 1);
  assert.ok(td.awayMissing.some((s: { id: string }) => s.id === "boss"));
  assert.equal(td.files.length, 0);
  const su = await app.inject({ url: "/api/house/house/suppliers", headers: { cookie: teller } });
  assert.equal(su.statusCode, 200);
  const sd = su.json();
  assert.equal(sd.suppliers.length, 4);
  assert.ok(sd.suppliers.some((s: { soc_doc: number | null }) => s.soc_doc !== null));
  assert.equal((await app.inject({ url: "/api/house/house/records", headers: { cookie: teller } })).statusCode, 403);
});

test("the full copy holds house rows and a purge and loads into an empty database", async () => {
  const text = (await Array.fromAsync(exportAll(b.pool))).join("");
  assert.ok(text.includes('"table":"house_concern"'));
  assert.ok(text.includes('"table":"house_purge"'));
  assert.ok(text.includes('"table":"house_incident"'));
  assert.ok(!text.includes("PRIVATE-SOC-TEXT"), "a purged paper file is gone from the copy");
  const lines = (t: string): AsyncIterable<Buffer> => Readable.from([Buffer.from(t)]);
  const pool = await createDatabase("house_copy", true);
  try {
    await importAll(pool, lines(text));
    assert.ok((await one<{ n: number }>(pool, "select count(*)::int n from house_concern"))!.n >= 1);
    assert.ok((await one<{ n: number }>(pool, "select count(*)::int n from house_purge"))!.n >= 1);
    assert.ok((await one<{ n: number }>(pool, "select count(*)::int n from house_incident"))!.n >= 1);
    assert.equal((await Array.fromAsync(exportAll(pool))).join(""), text);
  } finally { await pool.end(); }
});

test("speak-up abuse: wrong code tries and post floods are limited, and the list pages older reports", async () => {
  await b.pool.query("insert into house_concern (code_hash, what, made_day) select 'bulk-' || i, 'junk ' || i, '2026-10-09' from generate_series(1, 60) i");
  const auditor = await session("auditor");
  const page1 = (await app.inject({ url: "/api/house/house/concerns", headers: { cookie: auditor } })).json();
  assert.ok(Array.isArray(page1.rows) && page1.rows.length <= 50 && page1.total >= 61);
  const page2 = (await app.inject({ url: "/api/house/house/concerns?skip=50", headers: { cookie: auditor } })).json();
  assert.ok(page2.rows.length >= 1);
  assert.ok(JSON.stringify(page2.rows).includes("A manager shouts at staff."), "an older report is still reachable");
  let got429 = false;
  for (let i = 0; i < 25 && !got429; i++) {
    const r = await app.inject({ url: `/api/house/speak-up/wrong-${i}`, headers: HOST });
    assert.ok(r.statusCode === 404 || r.statusCode === 429, `status ${r.statusCode}`);
    if (r.statusCode === 429) got429 = true;
  }
  assert.ok(got429, "wrong code tries are limited");
  let blocked = false;
  for (let i = 0; i < 20 && !blocked; i++) {
    const r = await app.inject({ method: "POST", url: "/api/house/speak-up", payload: { what: `flood ${i}` }, headers: HOST });
    if (r.statusCode === 429) blocked = true; else assert.equal(r.statusCode, 200);
  }
  assert.ok(blocked, "a flood of reports is limited");
});
