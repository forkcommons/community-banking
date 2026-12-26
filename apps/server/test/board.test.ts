import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { one, many } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { buildServer } from "../src/server.ts";
import { sha256 } from "../src/secrets.ts";
import { sampleOf } from "../src/areas/board.ts";
import { proof } from "../src/close.ts";
import { act, answer, bank, clean, customer, dayOf, loan, ok, open, refused, until } from "./helpers.ts";
import type { Name } from "./helpers.ts";

let b: Bank, ann = "", ben = "";
before(async () => {
  b = await bank("boardtbank", "bank", "2026-10-01");
  ann = await customer(b, "Ann Packet", "person");
  ben = await customer(b, "Ben Packet", "person");
});
after(async () => { await clean(b); await b.pool.end(); });

test("the packet is frozen when it is sent, and it has no customer names", async () => {
  const acct = await open(b, ann, "checking", 1_000_000);
  const lo = await loan(b, ann);
  await ok(b, "lender", "loan.fund", { loan: lo, to: acct });
  const r = await ok<{ month: string }>(b, "boss", "packet.send", { month: "2026-10" });
  assert.equal(r.month, "2026-10");
  await refused(b, "boss", "packet.send", { month: "2026-10" }, /sent already/);
  await refused(b, "boss", "packet.send", { month: "2026-12" }, /has not come yet/);
  await assert.rejects(b.pool.query("update packet set numbers = '{}' where month = '2026-10'"), /cannot be changed/);
  await assert.rejects(b.pool.query("delete from packet where month = '2026-10'"), /cannot be changed/);
  const p = (await one<{ numbers: Record<string, unknown> }>(b.pool, "select numbers from packet where month = '2026-10'"))!.numbers;
  assert.equal(p["crimeReports"], "not built yet", "no sar table, so the count says not built yet");
  assert.equal(p["complaints"], "not built yet");
  assert.equal(p["lateLoans"], 0, "one loan is active and not late, and the late count ran on it");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from loan where status = 'active'"))!.n, 1, "the packet had an active loan to count");
  assert.ok(!JSON.stringify(p).includes("Ann Packet") && !JSON.stringify(p).includes("Ben Packet"), "no customer name in the packet");
});

test("a meeting needs its quorum, one vote each, and nobody who left the room for a conflict", async () => {
  await ok(b, "boss", "body.add", { id: "board", name: "Board", kind: "board", quorum: 2 });
  for (const [id, name, staff] of [["m-bea", "Bea", "board"], ["m-ruth", "Ruth", undefined], ["m-sam", "Sam", undefined]] as const) await ok(b, "boss", "member.add", { id, body: "board", name, staff, from: "2026-01-01" });
  const m1 = (await ok<{ meeting: number; enough: boolean }>(b, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["m-bea", "m-ruth"] })).meeting;
  await refused(b, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["m-nobody"] }, /not a member/);
  const motion = (await ok<{ motion: number }>(b, "boss", "motion.add", { meeting: m1, text: "Accept the budget" })).motion;
  await ok(b, "boss", "room.leave", { meeting: m1, member: "m-ruth", motion, why: "Her family is the borrower" });
  await refused(b, "boss", "motion.vote", { motion, votes: [{ member: "m-bea", how: "yes" }, { member: "m-ruth", how: "yes" }] }, /left the room/);
  await refused(b, "boss", "motion.vote", { motion, votes: [{ member: "m-bea", how: "yes" }, { member: "m-sam", how: "yes" }] }, /did not come/);
  await refused(b, "boss", "motion.vote", { motion, votes: [{ member: "m-bea", how: "yes" }, { member: "m-bea", how: "no" }] }, /votes once/);
  const r = await ok<{ result: string; yes: number; no: number }>(b, "boss", "motion.vote", { motion, votes: [{ member: "m-bea", how: "yes" }] });
  assert.equal(r.result, "passed");
  assert.equal(r.yes, 1);
  await refused(b, "boss", "motion.vote", { motion, votes: [{ member: "m-bea", how: "no" }] }, /decided already/);
  const thin = (await ok<{ meeting: number; enough: boolean }>(b, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["m-bea"] })).meeting;
  const thinMotion = (await ok<{ motion: number }>(b, "boss", "motion.add", { meeting: thin, text: "Pay a bonus" })).motion;
  await refused(b, "boss", "motion.vote", { motion: thinMotion, votes: [{ member: "m-bea", how: "yes" }] }, /not enough people/);
});

test("minutes are approved by a yes at a later meeting of the same board, and only once", async () => {
  const m1 = (await one<{ id: number }>(b.pool, "select min(id)::int id from meeting where body = 'board'"))!.id;
  await ok(b, "boss", "minutes.write", { meeting: m1, minutes: "The board met and accepted the budget." });
  await refused(b, "boss", "minutes.write", { meeting: m1, minutes: "Changed later" }, /written already/);
  await refused(b, "boss", "board.yes", { about: `minutes:${m1}`, meeting: m1, yes: 2, no: 0 }, /next meeting/);
  await until(b, "2026-10-20");
  await ok(b, "boss", "meeting.add", { body: "board", day: "2026-10-20", came: ["m-bea", "m-ruth", "m-sam"] });
  const m2 = (await one<{ id: number }>(b.pool, "select max(id)::int id from meeting where body = 'board'"))!.id;
  await ok(b, "boss", "body.add", { id: "fin", name: "Finance committee", kind: "committee", quorum: 1 });
  await ok(b, "boss", "member.add", { id: "m-fin", body: "fin", name: "Fin", from: "2026-01-01" });
  const other = (await ok<{ meeting: number }>(b, "boss", "meeting.add", { body: "fin", day: "2026-10-20", came: ["m-fin"] })).meeting;
  await refused(b, "boss", "board.yes", { about: `minutes:${m1}`, meeting: other, yes: 1, no: 0 }, /same board/);
  const yes = await ok<{ approved: boolean }>(b, "boss", "board.yes", { about: `minutes:${m1}`, meeting: m2, yes: 2, no: 1 });
  assert.equal(yes.approved, true);
  await refused(b, "boss", "board.yes", { about: `minutes:${m1}`, meeting: m2, yes: 3, no: 0 }, /counted at that meeting/);
});

test("policies: a new version needs a second person, and an unrenewed policy is a task", async () => {
  await ok(b, "boss", "policy.add", { id: "conflicts", name: "Conflicts of interest", owner: "boss", kind: "text", body: "Tell the board of any conflict.", rules: ["one-borrower"] });
  await refused(b, "boss", "policy.add", { id: "conflicts2", name: "No text", owner: "boss", kind: "text" }, /needs its text/);
  await refused(b, "boss", "policy.add", { id: "conflicts3", name: "Bad link", owner: "boss", kind: "text", body: "x", rules: ["no-such-number"] }, /no such number/);
  await refused(b, "boss", "policy.add", { id: "conflicts4", name: "No paper", owner: "boss", kind: "paper", paper: 999_999 }, /not in the documents/);
  const v2 = await ok<{ version: number }>(b, "boss", "policy.add", { id: "conflicts", name: "Conflicts of interest", owner: "boss", kind: "text", body: "Tell the board of any conflict, in writing." });
  assert.equal(v2.version, 2);
  await until(b, "2026-10-21");
  const task = await one<{ done: string | null }>(b.pool, "select done from task where area = 'board' and about = 'policy:conflicts:2'");
  assert.ok(task, "a task for the yearly yes exists");
  assert.equal(task.done, null);
  const m2 = (await one<{ id: number }>(b.pool, "select max(id)::int id from meeting where body = 'board'"))!.id;
  await ok(b, "boss", "board.yes", { about: "policy:conflicts:2", meeting: m2, yes: 3, no: 0 });
  const after1 = await one<{ done: string | null }>(b.pool, "select done from task where area = 'board' and about = 'policy:conflicts:2'");
  assert.ok(after1?.done, "the task is finished by the yes");
});

test("owners: shares add up to the setup, move with two people, and each share is one vote", async () => {
  const bankOwner = await bank("boardtowners", "bank", "2026-10-01");
  const a = await customer(bankOwner, "Owner A"), c2 = await customer(bankOwner, "Owner B");
  await ok(bankOwner, "admin", "shares.total", { total: 1000 });
  await ok(bankOwner, "office", "share.move", { from: null, to: a, shares: 600, why: "First issue" });
  await refused(bankOwner, "office", "share.move", { from: null, to: c2, shares: 500, why: "Too many" }, /not enough new shares/);
  await ok(bankOwner, "office", "share.move", { from: null, to: c2, shares: 400, why: "Second issue" });
  await ok(bankOwner, "office", "share.move", { from: a, to: c2, shares: 100, why: "Sale" });
  await refused(bankOwner, "office", "share.move", { from: a, to: c2, shares: 1000, why: "Too many" }, /has 500 shares/);
  await until(bankOwner, "2026-10-15");
  await ok(bankOwner, "boss", "yearly.meet", { year: 2026, day: "2026-10-15" });
  await until(bankOwner, "2026-10-16");
  const v = await ok<{ yes: number; no: number; passed: boolean }>(bankOwner, "boss", "yearly.vote", { year: 2026, votes: [{ voter: a, how: "yes" }, { voter: c2, how: "abstain" }] });
  assert.equal(v.yes, 500, "A has 500 shares on the day, so 500 votes");
  assert.equal(v.passed, true);
  await refused(bankOwner, "boss", "yearly.vote", { year: 2026, votes: [{ voter: a, how: "no" }] }, /voted already/);
  const issued = await one<{ n: number }>(bankOwner.pool, "select coalesce(sum(shares), 0)::int n from share_move where from_owner is null");
  assert.equal(issued!.n, 1000);
  await clean(bankOwner); await bankOwner.pool.end();
});

test("a credit union: a person who fails the check cannot open an account, and the audit and member checks are kept", async () => {
  const cu = await bank("boardtcu", "cu", "2026-10-01");
  const cal = await customer(cu, "Cal Field"), dee = await customer(cu, "Dee Field"), eve = await customer(cu, "Eve Field");
  await refused(cu, "boss", "join.check", { customer: cal, ok: true, basis: "Lives here" }, /field of membership first/);
  await ok(cu, "admin", "membership.set", { text: "People who live or work in the county." });
  await ok(cu, "office", "join.check", { customer: cal, ok: false, basis: "Lives in another state" });
  await refused(cu, "teller", "deposit.open", { customer: cal, product: "share", amount: 500 }, /not in the field of membership/);
  await ok(cu, "office", "join.check", { customer: dee, ok: true, basis: "Works in the county" });
  await open(cu, dee, "share", 500);
  await open(cu, eve, "share", 500);
  const joinTask = await one<{ n: number }>(cu.pool, "select count(*)::int n from task where about = $1 and done is null", [`join:${eve}`]);
  assert.equal(joinTask!.n, 1, "a person with no check makes a task");
  await ok(cu, "office", "volunteer.add", { name: "Gus Help", role: "Lobby", since: "2026-10-01" });
  await refused(cu, "office", "volunteer.end", { volunteer: 1, until: "2025-01-01" }, /before the start/);
  await ok(cu, "office", "volunteer.end", { volunteer: 1, until: "2026-10-05" });
  await ok(cu, "boss", "body.add", { id: "supervisory", name: "Supervisory committee", kind: "supervisory", quorum: 1 });
  await ok(cu, "boss", "member.add", { id: "m-gwen", body: "supervisory", name: "Gwen", from: "2026-01-01" });
  await until(cu, "2026-10-02");
  await refused(cu, "boss", "committee.check", { body: "supervisory", year: 2027, result: "Not yet" }, /has not come yet/);
  await ok(cu, "boss", "committee.check", { body: "supervisory", year: 2026, result: "Clean audit" });
  await refused(cu, "boss", "committee.check", { body: "supervisory", year: 2026, result: "Again" }, /recorded for that year/);
  const audit = await one<{ n: number }>(cu.pool, "select count(*)::int n from task where about = 'audit:2026' and done is not null");
  assert.equal(audit!.n, 1, "the annual audit task is done");
  await ok(cu, "boss", "confirm.make", { kind: "members", method: "random", count: 2, seed: 11 });
  const members = await one<{ n: number }>(cu.pool, "select count(*)::int n from task where about = 'members-check' and done is not null");
  assert.equal(members!.n, 1, "the two-year members check is done");
  await clean(cu); await cu.pool.end();
});

test("a nonprofit: a dealing with the owner that is not on market terms is refused, and covered dealings stop at 10%", async () => {
  const np = await bank("boardtnpo", "npo", "2026-10-01");
  const owner = await customer(np, "Owner Company", "nonprofit");
  const stranger = await customer(np, "Other Company", "business");
  await np.pool.query("update customer set is_owner = true where id = $1", [owner]);
  await refused(np, "boss", "dealing.add", { owner: stranger, kind: "service", what: "Printing", amount: 1000, bankPays: true }, /not the owner/);
  await refused(np, "boss", "dealing.add", { owner, kind: "service", what: "Core processing", amount: 100_000, bankPays: true, market: 80_000 }, /23B/);
  await refused(np, "boss", "dealing.add", { owner, kind: "rent", what: "Office", amount: 50_000, bankPays: false, market: 90_000 }, /23B/);
  await ok(np, "boss", "dealing.add", { owner, kind: "service", what: "Core processing", amount: 100_000, bankPays: true, market: 120_000 });
  await refused(np, "boss", "dealing.add", { owner, kind: "asset", what: "Building", amount: 200_000_000, bankPays: true }, /23A/);
  await ok(np, "boss", "dealing.add", { owner, kind: "asset", what: "Furniture", amount: 5_000_000, bankPays: true });
  await clean(np); await np.pool.end();
});

test("an audit packet: the same seed gives the same sample, made again from the same data", async () => {
  const xs = ["A-00001", "A-00002", "A-00003", "A-00004", "A-00005", "A-00006"];
  assert.deepEqual(sampleOf(7, xs, 3), sampleOf(7, xs, 3));
  assert.notDeepEqual(sampleOf(7, xs, 3), sampleOf(8, xs, 3));
  const a = await bank("boardtaudit", "bank", "2026-10-01");
  const person = await customer(a, "Audit Person");
  await open(a, person, "checking", 1_000_000);
  await ok(a, "auditor", "audit.make", { purpose: "Yearly visit", from: "2026-10-01", to: "2026-10-01", seed: 42 });
  await ok(a, "auditor", "audit.make", { purpose: "Yearly visit again", from: "2026-10-01", to: "2026-10-01", seed: 42 });
  const rows = await many<{ sample: unknown }>(a.pool, "select sample from audit_packet order by id");
  assert.deepEqual(rows[0]!.sample, rows[1]!.sample);
  await refused(a, "auditor", "audit.make", { purpose: "Future", from: "2026-10-01", to: "2026-12-01", seed: 1 }, /cannot end after today/);
  await clean(a); await a.pool.end();
});

test("letters to prove balances: a disagreement needs an amount, and a second letter waits 10 business days", async () => {
  const l = await bank("boardtletters", "bank", "2026-10-01");
  const p = await customer(l, "Letter Person"), q = await customer(l, "Other Person");
  const d1 = await open(l, p, "checking", 1_000_000), d2 = await open(l, q, "checking", 2_000_000);
  const round = (await ok<{ round: number; letters: number }>(l, "office", "confirm.make", { kind: "balances", method: "above", cutoff: 100, seed: 3 })).round;
  assert.equal((await one<{ n: number }>(l.pool, "select count(*)::int n from letter where kind = 'confirm'"))!.n, 2);
  await refused(l, "office", "confirm.answer", { round, deposit: d1, answer: "does not agree" }, /Write the amount/);
  await refused(l, "office", "confirm.answer", { round, deposit: d1, answer: "does not agree", said: 1_000_000 }, /same amount/);
  await ok(l, "office", "confirm.answer", { round, deposit: d1, answer: "does not agree", said: 999_000 });
  await refused(l, "office", "confirm.answer", { round, deposit: d1, answer: "agrees" }, /answer already/);
  await refused(l, "office", "confirm.second", { round, deposit: d2 }, /Wait for the answer/);
  await until(l, "2026-10-30");
  const second = await ok<{ letter: number }>(l, "office", "confirm.second", { round, deposit: d2 });
  assert.ok(second.letter > 0);
  await refused(l, "office", "confirm.second", { round, deposit: d2 }, /already|sent/);
  const disputed = await one<{ answer: string; said: number }>(l.pool, "select answer, said from confirm where round = $1 and deposit = $2", [round, d1]);
  assert.deepEqual(disputed, { answer: "does not agree", said: 999_000 });
  await clean(l); await l.pool.end();
});

test("findings: the owner answers, an auditor closes with the proof, and the owner cannot close it", async () => {
  const f = await bank("boardtfindings", "bank", "2026-10-01");
  const proof = await ok<{ paper: number }>(f, "office", "paper.add", { name: "proof.txt", type: "text/plain", data: Buffer.from("Fixed on Oct 2").toString("base64") });
  await refused(f, "auditor", "finding.add", { text: "Old date", risk: "low", source: "inside", owner: "office", due: "2026-09-01" }, /not be in the past/);
  const id = (await ok<{ finding: number }>(f, "auditor", "finding.add", { text: "Two forms are missing.", risk: "medium", source: "audit", owner: "office", due: "2026-11-30" })).finding;
  await refused(f, "boss", "finding.answer", { finding: id, answer: "Done" }, /Only the owner/);
  await refused(f, "auditor", "finding.close", { finding: id }, /has not answered/);
  await ok(f, "office", "finding.answer", { finding: id, answer: "Forms are now kept in the file." });
  await refused(f, "auditor", "finding.close", { finding: id }, /Keep the proof/);
  await ok(f, "office", "finding.answer", { finding: id, answer: "Forms are now kept in the file.", proof: proof.paper });
  await assert.rejects(act(f, "office", "finding.close", { finding: id }), /does not include/);
  await ok(f, "auditor", "finding.close", { finding: id });
  await refused(f, "auditor", "finding.close", { finding: id }, /closed already/);
  const row = await one<{ closed_by: string; closed: string }>(f.pool, "select closed_by, closed from finding where id = $1", [id]);
  assert.equal(row!.closed_by, "auditor");
  await clean(f); await f.pool.end();
});

test("the auditor can open the board pages and the audit files, and a stranger cannot", async () => {
  const w = await bank("boardtweb", "bank", "2026-10-01");
  const wp = await customer(w, "Web Visit Person");
  await open(w, wp, "checking", 1_000_000);
  await ok(w, "auditor", "audit.make", { purpose: "Visit", from: "2026-10-01", to: "2026-10-01", seed: 5 });
  const token = randomUUID();
  await w.pool.query("insert into session (token_hash, staff, made, expires) values ($1, 'auditor', now(), now() + interval '1 day')", [sha256(token)]);
  const app = buildServer(new Map([[w.id, w]]), { web: "C:/nonexistent-board-web" });
  const cookie = `cb_${w.id}=${token}`;
  for (const p of ["board/packets", "board/now", "meetings", "policies", "owners", "audit"]) {
    const r = await app.inject({ url: `/api/${w.id}/${p}`, headers: { cookie } });
    assert.equal(r.statusCode, 200, `${p}: ${r.body}`);
  }
  assert.equal((await app.inject({ url: `/api/${w.id}/board/packets` })).statusCode, 401);
  const csv = await app.inject({ url: `/api/${w.id}/audit/1/accounts`, headers: { cookie } });
  assert.equal(csv.statusCode, 200);
  assert.match(String(csv.headers["content-type"]), /text\/csv/);
  assert.match(csv.body.split("\r\n")[0]!, /^number,customer,product/);
  const day = await dayOf(w);
  assert.equal(day, "2026-10-01");
  await app.close();
  await clean(w); await w.pool.end();
});

async function okBy<T = Record<string, never>>(b: Bank, who: Name, type: string, input: object, decider: Name = "board"): Promise<T> {
  let o = await act(b, who, type, input);
  if (o.status === "waiting") o = await answer(b, decider, o.key);
  assert.equal(o.status, "done", `${type}: ${o.error}`);
  return o.result as T;
}

test("proof 1: an account that existed before the program gets no join task", async () => {
  const x = await bank("boardp1", "cu", "2026-10-01");
  await ok(x, "admin", "membership.set", { text: "People who live here." });
  const old = await customer(x, "Old Member");
  await x.pool.query("update customer set since = '2026-09-01' where id = $1", [old]);
  await open(x, old, "share", 500);
  const n = await one<{ n: number }>(x.pool, "select count(*)::int n from task where area = 'board' and about = $1", [`join:${old}`]);
  assert.equal(n!.n, 0, "a person from before the program does not make a join task");
  await clean(x); await x.pool.end();
});

test("proof 2: a share move on the meeting day cannot give the same shares a second vote", async () => {
  const x = await bank("boardp2", "bank", "2026-10-01");
  const a = await customer(x, "Owner A"), c2 = await customer(x, "Owner B");
  await ok(x, "admin", "shares.total", { total: 1000 });
  await ok(x, "office", "share.move", { from: null, to: a, shares: 500, why: "First issue" });
  await until(x, "2026-10-04");
  await ok(x, "boss", "yearly.meet", { year: 2026, day: "2026-10-05" });
  await until(x, "2026-10-05");
  const v = await ok<{ yes: number }>(x, "boss", "yearly.vote", { year: 2026, votes: [{ voter: a, how: "yes" }] });
  assert.equal(v.yes, 500);
  await ok(x, "office", "share.move", { from: a, to: c2, shares: 500, why: "Sold after the vote" });
  await refused(x, "boss", "yearly.vote", { year: 2026, votes: [{ voter: c2, how: "yes" }] }, /shares|record day/);
  await clean(x); await x.pool.end();
});

test("proof 3: one manager alone cannot pass a board yes, or add a body", async () => {
  const x = await bank("boardp3", "bank", "2026-10-01");
  await okBy(x, "boss", "body.add", { id: "board", name: "Board", kind: "board", quorum: 2 });
  for (const [id, name] of [["ma", "A"], ["mb", "B"]] as const) await okBy(x, "boss", "member.add", { id, body: "board", name, from: "2026-01-01" });
  const meet = (await ok(x, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["a", "b"] })).meeting;
  await ok(x, "boss", "minutes.write", { meeting: meet, minutes: "The board met." });
  const o = await act(x, "boss", "board.yes", { about: `minutes:${meet}`, meeting: meet, yes: 50, no: 0 });
  assert.notEqual(o.status, "done", "50 yes is not two people, and a board yes needs a board member to say yes");
  const ba = await act(x, "boss", "body.add", { id: "c2", name: "C2", kind: "committee", quorum: 1 });
  assert.equal(ba.status, "waiting", "a new body needs a second person with job board");
  await clean(x); await x.pool.end();
});

test("proof 7: dealings count against the owner limit when a loan is approved", async () => {
  const x = await bank("boardp7", "npo", "2026-10-01");
  const owner = await customer(x, "Owner Company", "nonprofit");
  await x.pool.query("update customer set is_owner = true where id = $1", [owner]);
  await ok(x, "boss", "dealing.add", { owner, kind: "guarantee", what: "Guarantee", amount: 100_000_000, bankPays: false });
  const lo = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: owner, purpose: "Shop", amount: 100_000_000, rate: "6", count: 60, dueDay: 1 })).loan;
  await refused(x, "boss", "loan.decide", { loan: lo, yes: true }, /owner|limit|law/);
  await clean(x); await x.pool.end();
});

test("proof 8: a recused member does not count for quorum", async () => {
  const x = await bank("boardp8", "bank", "2026-10-01");
  await okBy(x, "boss", "body.add", { id: "board", name: "Board", kind: "board", quorum: 2 });
  for (const [id, name] of [["ma", "A"], ["mb", "B"]] as const) await okBy(x, "boss", "member.add", { id, body: "board", name, from: "2026-01-01" });
  const mt = (await ok(x, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["a", "b"] })).meeting;
  const mo = (await ok(x, "boss", "motion.add", { meeting: mt, text: "Approve" })).motion;
  await ok(x, "boss", "room.leave", { meeting: mt, member: "mb", motion: mo, why: "Conflict" });
  await refused(x, "boss", "motion.vote", { motion: mo, votes: [{ member: "ma", how: "yes" }] }, /not enough people/);
  await clean(x); await x.pool.end();
});

test("proof 9: two share moves at once cannot sell the same shares twice", async () => {
  const x = await bank("boardp9", "bank", "2026-10-01");
  const a = await customer(x, "Owner A"), b2 = await customer(x, "Owner B"), c2 = await customer(x, "Owner C"), d2 = await customer(x, "Owner D");
  await ok(x, "admin", "shares.total", { total: 500 });
  await ok(x, "office", "share.move", { from: null, to: a, shares: 500, why: "First issue" });
  const keys = await Promise.all([b2, c2, d2].map(async (to) => (await act(x, "office", "share.move", { from: a, to, shares: 500, why: "Race" })).key));
  const out = await Promise.all(keys.map((k) => answer(x, "boss2", k)));
  assert.equal(out.filter((r) => r.status === "done").length, 1, "only one move of the same shares can work");
  assert.deepEqual(await proof(x.pool), []);
  await clean(x); await x.pool.end();
});
