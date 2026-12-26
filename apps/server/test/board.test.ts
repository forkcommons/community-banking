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

async function okBy<T = Record<string, never>>(x: Bank, who: Name, type: string, input: object, decider: Name = "board"): Promise<T> {
  let o = await act(x, who, type, input);
  if (o.status === "waiting") o = await answer(x, decider, o.key);
  assert.equal(o.status, "done", `${type}: ${o.error}`);
  return o.result as T;
}
const session = async (x: Bank, staff: string): Promise<string> => { const token = randomUUID(); await x.pool.query("insert into session (token_hash, staff, made, expires) values ($1, $2, now(), now() + interval '1 day')", [sha256(token), staff]); return `cb_${x.id}=${token}`; };
const get = (app: ReturnType<typeof buildServer>, x: Bank, cookie: string, path: string): ReturnType<ReturnType<typeof buildServer>["inject"]> => app.inject({ url: `/api/${x.id}/${path}`, headers: { cookie } }) as never;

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

test("a meeting needs its quorum, one vote each, and nobody who left the room for a conflict votes", async () => {
  await okBy(b, "boss", "body.add", { id: "board", name: "Board", kind: "board", quorum: 2 });
  for (const [id, name, staff] of [["m-bea", "Bea", "board"], ["m-ruth", "Ruth", undefined], ["m-sam", "Sam", undefined], ["m-tom", "Tom", undefined]] as const) await okBy(b, "boss", "member.add", { id, body: "board", name, staff, from: "2026-01-01" });
  await refused(b, "boss", "member.add", { id: "m-bad", body: "board", name: "Bad", from: "2026-10-01", to: "2026-10-01" }, /after it starts/);
  const m1 = (await ok<{ meeting: number; enough: boolean }>(b, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["m-bea", "m-ruth", "m-sam"] })).meeting;
  await refused(b, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["m-nobody"] }, /not a member/);
  const motion = (await ok<{ motion: number }>(b, "boss", "motion.add", { meeting: m1, text: "Accept the budget" })).motion;
  await ok(b, "boss", "room.leave", { meeting: m1, member: "m-ruth", motion, why: "Her family is the borrower" });
  await refused(b, "boss", "motion.vote", { motion, votes: [{ member: "m-bea", how: "yes" }, { member: "m-ruth", how: "yes" }] }, /left the room/);
  await refused(b, "boss", "motion.vote", { motion, votes: [{ member: "m-bea", how: "yes" }, { member: "m-tom", how: "yes" }] }, /did not come/);
  await refused(b, "boss", "motion.vote", { motion, votes: [{ member: "m-bea", how: "yes" }, { member: "m-bea", how: "no" }] }, /votes once/);
  await refused(b, "boss", "motion.vote", { motion, votes: [{ member: "m-bea", how: "yes" }] }, /must vote/);
  const req = await act(b, "boss", "motion.vote", { motion, votes: [{ member: "m-bea", how: "yes" }, { member: "m-sam", how: "abstain" }] });
  assert.equal(req.status, "waiting", "a vote result needs a board member to say yes");
  await assert.rejects(answer(b, "boss2", req.key), /job does not include/);
  const done = await answer(b, "board", req.key);
  assert.equal(done.status, "done", done.error ?? "");
  const r = done.result as { result: string; yes: number; no: number };
  assert.equal(r.result, "passed");
  assert.equal(r.yes, 1);
  await refused(b, "boss", "motion.vote", { motion, votes: [{ member: "m-bea", how: "no" }, { member: "m-sam", how: "yes" }] }, /decided already/);
  await refused(b, "boss", "room.leave", { meeting: m1, member: "m-bea", why: "Late conflict" }, /before the vote|already/);
  const thin = (await ok<{ meeting: number; enough: boolean }>(b, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["m-bea"] })).meeting;
  const thinMotion = (await ok<{ motion: number }>(b, "boss", "motion.add", { meeting: thin, text: "Pay a bonus" })).motion;
  await refused(b, "boss", "motion.vote", { motion: thinMotion, votes: [{ member: "m-bea", how: "yes" }] }, /not enough people/);
  const two = (await ok<{ meeting: number }>(b, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["m-bea", "m-ruth"] })).meeting;
  const twoMotion = (await ok<{ motion: number }>(b, "boss", "motion.add", { meeting: two, text: "Recusal test" })).motion;
  await ok(b, "boss", "room.leave", { meeting: two, member: "m-ruth", why: "Whole-meeting conflict" });
  await refused(b, "boss", "motion.vote", { motion: twoMotion, votes: [{ member: "m-bea", how: "yes" }] }, /not enough people/);
});

test("minutes are approved by a yes at a later meeting of the same board, and only once", async () => {
  const m1 = (await one<{ id: number }>(b.pool, "select min(id)::int id from meeting where body = 'board'"))!.id;
  await ok(b, "boss", "minutes.write", { meeting: m1, minutes: "The board met and accepted the budget." });
  await refused(b, "boss", "minutes.write", { meeting: m1, minutes: "Changed later" }, /written already/);
  await refused(b, "boss", "meeting.yes", { about: `minutes:${m1}`, meeting: m1, yes: 3, no: 0 }, /next meeting/);
  await until(b, "2026-10-20");
  await ok(b, "boss", "meeting.add", { body: "board", day: "2026-10-20", came: ["m-bea", "m-ruth", "m-sam"] });
  const m2 = (await one<{ id: number }>(b.pool, "select max(id)::int id from meeting where body = 'board'"))!.id;
  await okBy(b, "boss", "body.add", { id: "fin", name: "Finance committee", kind: "committee", quorum: 1 });
  await okBy(b, "boss", "member.add", { id: "m-fin", body: "fin", name: "Fin", from: "2026-01-01" });
  const other = (await ok<{ meeting: number }>(b, "boss", "meeting.add", { body: "fin", day: "2026-10-20", came: ["m-fin"] })).meeting;
  await refused(b, "boss", "meeting.yes", { about: `minutes:${m1}`, meeting: other, yes: 1, no: 0 }, /same board/);
  await refused(b, "boss", "meeting.yes", { about: `minutes:${m1}`, meeting: m2, yes: 2, no: 0 }, /must add up/);
  const yes = await okBy<{ approved: boolean }>(b, "boss", "meeting.yes", { about: `minutes:${m1}`, meeting: m2, yes: 2, no: 1 }, "board");
  assert.equal(yes.approved, true);
  await refused(b, "boss", "meeting.yes", { about: `minutes:${m1}`, meeting: m2, yes: 3, no: 0 }, /counted at that meeting/);
});

test("policies: a new version needs a second person, an old yes task is closed, and a yes has limits", async () => {
  await ok(b, "boss", "policy.add", { id: "conflicts", name: "Conflicts of interest", owner: "boss", kind: "text", body: "Tell the board of any conflict.", rules: ["one-borrower"] });
  await refused(b, "boss", "policy.add", { id: "conflicts2", name: "No text", owner: "boss", kind: "text" }, /needs its text/);
  await refused(b, "boss", "policy.add", { id: "conflicts3", name: "Bad link", owner: "boss", kind: "text", body: "x", rules: ["no-such-number"] }, /no such number/);
  await refused(b, "boss", "policy.add", { id: "conflicts4", name: "No paper", owner: "boss", kind: "paper", paper: 999_999 }, /not in the documents/);
  await until(b, "2026-10-21");
  const oldTask = await one<{ done: string | null }>(b.pool, "select done from task where area = 'board' and about = 'policy:conflicts:1'");
  assert.ok(oldTask && oldTask.done === null, "a task for version 1 exists");
  const v2 = await ok<{ version: number }>(b, "boss", "policy.add", { id: "conflicts", name: "Conflicts of interest", owner: "boss", kind: "text", body: "Tell the board of any conflict, in writing." });
  assert.equal(v2.version, 2);
  const oldAfter = await one<{ done: string | null }>(b.pool, "select done from task where area = 'board' and about = 'policy:conflicts:1'");
  assert.ok(oldAfter?.done, "the task of the old version is finished");
  await until(b, "2026-10-22");
  const task = await one<{ done: string | null }>(b.pool, "select done from task where area = 'board' and about = 'policy:conflicts:2'");
  assert.ok(task && task.done === null, "a task for the yearly yes exists");
  const m2 = (await one<{ id: number }>(b.pool, "select max(id)::int id from meeting where body = 'board' and day = '2026-10-20'"))!.id;
  await refused(b, "boss", "meeting.yes", { about: "policy:conflicts:2", meeting: m2, yes: 3, no: 0 }, /before this policy/);
  const oldM = (await ok<{ meeting: number }>(b, "boss", "meeting.add", { body: "board", day: "2026-08-01", came: ["m-bea", "m-ruth", "m-sam"] })).meeting;
  await refused(b, "boss", "meeting.yes", { about: "policy:conflicts:2", meeting: oldM, yes: 3, no: 0 }, /60 days/);
  const m3 = (await ok<{ meeting: number }>(b, "boss", "meeting.add", { body: "board", day: "2026-10-22", came: ["m-bea", "m-ruth", "m-sam"] })).meeting;
  const finMeet = (await ok<{ meeting: number }>(b, "boss", "meeting.add", { body: "fin", day: "2026-10-22", came: ["m-fin"] })).meeting;
  await refused(b, "boss", "meeting.yes", { about: "policy:conflicts:2", meeting: finMeet, yes: 1, no: 0 }, /main board/);
  const yesReq = await act(b, "boss", "meeting.yes", { about: "policy:conflicts:2", meeting: m3, yes: 3, no: 0 });
  assert.equal(yesReq.status, "waiting", "a board yes needs a board member to say yes");
  assert.equal((await answer(b, "board", yesReq.key)).status, "done");
  const after1 = await one<{ done: string | null }>(b.pool, "select done from task where area = 'board' and about = 'policy:conflicts:2'");
  assert.ok(after1?.done, "the task is finished by the yes");
});

test("owners: shares add up to the setup, move with two people, and each share is one vote on the record day", async () => {
  const bankOwner = await bank("boardtowners", "bank", "2026-10-01");
  const a = await customer(bankOwner, "Owner A"), c2 = await customer(bankOwner, "Owner B");
  await ok(bankOwner, "admin", "shares.total", { total: 1000 });
  await ok(bankOwner, "office", "share.move", { from: null, to: a, shares: 600, why: "First issue" });
  await refused(bankOwner, "office", "share.move", { from: null, to: c2, shares: 500, why: "Too many" }, /not enough new shares/);
  await ok(bankOwner, "office", "share.move", { from: null, to: c2, shares: 400, why: "Second issue" });
  await ok(bankOwner, "office", "share.move", { from: a, to: c2, shares: 100, why: "Sale" });
  await refused(bankOwner, "office", "share.move", { from: a, to: c2, shares: 1000, why: "Too many" }, /has 500 shares/);
  await until(bankOwner, "2026-10-04");
  await refused(bankOwner, "boss", "yearly.meet", { year: 2026, day: "2026-10-04" }, /after today/);
  const ym = await ok<{ record_day: string }>(bankOwner, "boss", "yearly.meet", { year: 2026, day: "2026-10-05" });
  assert.equal(ym.record_day, "2026-10-04");
  await until(bankOwner, "2026-10-05");
  const v1 = await ok<{ yes: number; no: number; passed: boolean }>(bankOwner, "boss", "yearly.vote", { year: 2026, votes: [{ voter: a, how: "no" }] });
  assert.equal(v1.no, 500, "A has 500 shares on the record day");
  assert.equal(v1.passed, false);
  const v2 = await ok<{ yes: number; no: number; passed: boolean }>(bankOwner, "boss", "yearly.vote", { year: 2026, votes: [{ voter: c2, how: "yes" }] });
  assert.equal(v2.yes, 500);
  assert.equal(v2.no, 500);
  assert.equal(v2.passed, false, "the result covers all votes, not only this batch");
  await refused(bankOwner, "boss", "yearly.vote", { year: 2026, votes: [{ voter: a, how: "yes" }] }, /voted already/);
  const closed = await okBy<{ passed: boolean }>(bankOwner, "boss", "yearly.close", { year: 2026 }, "board");
  assert.equal(closed.passed, false);
  await refused(bankOwner, "boss", "yearly.close", { year: 2026 }, /closed already/);
  await refused(bankOwner, "boss", "yearly.vote", { year: 2026, votes: [{ voter: a, how: "yes" }] }, /closed/);
  const row = await one<{ closed: string | null; result: { passed: boolean } | null }>(bankOwner.pool, "select closed, result from yearly_meeting where year = 2026");
  assert.equal(row!.closed, "2026-10-05");
  assert.equal(row!.result!.passed, false);
  const issued = await one<{ n: number }>(bankOwner.pool, "select coalesce(sum(shares), 0)::int n from share_move where from_owner is null");
  assert.equal(issued!.n, 1000);
  await clean(bankOwner); await bankOwner.pool.end();
});

test("a credit union: a person who fails the check cannot open an account, and the audit, members and yearly votes are kept", async () => {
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
  assert.equal(joinTask!.n, 1, "a new person with no check makes a task");
  await ok(cu, "office", "volunteer.add", { name: "Gus Help", role: "Lobby", since: "2026-10-01" });
  await refused(cu, "office", "volunteer.end", { volunteer: 1, until: "2025-01-01" }, /before the start/);
  await ok(cu, "office", "volunteer.end", { volunteer: 1, until: "2026-10-05" });
  await okBy(cu, "boss", "body.add", { id: "supervisory", name: "Supervisory committee", kind: "supervisory", quorum: 1 });
  await refused(cu, "boss", "committee.check", { body: "supervisory", year: 2026, result: "Clean audit" }, /no members/);
  await okBy(cu, "boss", "member.add", { id: "m-gwen", body: "supervisory", name: "Gwen", from: "2026-01-01" });
  await until(cu, "2026-10-02");
  await refused(cu, "boss", "committee.check", { body: "supervisory", year: 2027, result: "Not yet" }, /has not come yet/);
  await ok(cu, "boss", "committee.check", { body: "supervisory", year: 2026, result: "Clean audit" });
  await refused(cu, "boss", "committee.check", { body: "supervisory", year: 2026, result: "Again" }, /recorded for that year/);
  const audit = await one<{ n: number }>(cu.pool, "select count(*)::int n from task where about = 'audit:2026' and done is not null");
  assert.equal(audit!.n, 1, "the annual audit task is done");
  await ok(cu, "boss", "confirm.make", { kind: "members", method: "random", count: 2, seed: 11 });
  const members = await one<{ n: number }>(cu.pool, "select count(*)::int n from task where about = 'members-check' and done is not null");
  assert.equal(members!.n, 1, "the two-year members check is done");
  const ym = await ok<{ record_day: string }>(cu, "boss", "yearly.meet", { year: 2026, day: "2026-10-04" });
  assert.equal(ym.record_day, "2026-10-03");
  await until(cu, "2026-10-04");
  await refused(cu, "boss", "yearly.vote", { year: 2026, votes: [{ voter: eve, how: "yes" }] }, /join check/);
  await ok(cu, "office", "join.check", { customer: eve, ok: true, basis: "Moved into the county" });
  const v = await ok<{ yes: number; abstain: number; passed: boolean }>(cu, "boss", "yearly.vote", { year: 2026, votes: [{ voter: dee, how: "yes" }, { voter: eve, how: "abstain" }] });
  assert.equal(v.yes, 1);
  assert.equal(v.passed, true);
  const closed = await okBy<{ passed: boolean }>(cu, "boss", "yearly.close", { year: 2026 }, "board");
  assert.equal(closed.passed, true);
  await clean(cu); await cu.pool.end();
});

test("a nonprofit: dealings need a market price, covered dealings stop at the limit, and lending counts them", async () => {
  const np = await bank("boardtnpo", "npo", "2026-10-01");
  const owner = await customer(np, "Owner Company", "nonprofit");
  const stranger = await customer(np, "Other Company", "business");
  await np.pool.query("update customer set is_owner = true where id = $1", [owner]);
  await refused(np, "boss", "dealing.add", { owner: stranger, kind: "service", what: "Printing", amount: 1000, bankPays: true }, /not the owner/);
  await refused(np, "boss", "dealing.add", { owner, kind: "service", what: "Core processing", amount: 100_000, bankPays: true, market: 80_000 }, /23B/);
  await refused(np, "boss", "dealing.add", { owner, kind: "rent", what: "Office", amount: 50_000, bankPays: false, market: 90_000 }, /23B/);
  await refused(np, "boss", "dealing.add", { owner, kind: "asset", what: "Van", amount: 1_000_000, bankPays: true }, /market price/);
  const did = (await ok<{ dealing: number }>(np, "boss", "dealing.add", { owner, kind: "service", what: "Core processing", amount: 100_000, bankPays: true, market: 120_000 })).dealing;
  await refused(np, "boss", "dealing.add", { owner, kind: "asset", what: "Building", amount: 200_000_000, bankPays: true, market: 200_000_000 }, /23A/);
  await ok(np, "boss", "dealing.add", { owner, kind: "asset", what: "Furniture", amount: 5_000_000, bankPays: true, market: 5_000_000 });
  await ok(np, "boss", "dealing.add", { owner, kind: "guarantee", what: "Guarantee", amount: 95_000_000, bankPays: false });
  const lo = (await ok<{ loan: string }>(np, "lender", "loan.ask", { customer: owner, purpose: "Shop", amount: 100_000_000, rate: "6", count: 60, dueDay: 1 })).loan;
  await refused(np, "boss", "loan.decide", { loan: lo, yes: true }, /owner|limit|law/);
  await okBy(np, "boss", "body.add", { id: "board", name: "Board", kind: "board", quorum: 1 });
  await okBy(np, "boss", "member.add", { id: "m-one", body: "board", name: "One", from: "2026-01-01" });
  const mt = (await ok<{ meeting: number }>(np, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["m-one"] })).meeting;
  const approved = await okBy<{ approved: boolean }>(np, "boss", "meeting.yes", { about: `dealing:${did}`, meeting: mt, yes: 1, no: 0 });
  assert.equal(approved.approved, true);
  await okBy(np, "boss", "body.add", { id: "cmte", name: "Committee", kind: "committee", quorum: 1 });
  await okBy(np, "boss", "member.add", { id: "m-two", body: "cmte", name: "Two", from: "2026-01-01" });
  const cmt = (await ok<{ meeting: number }>(np, "boss", "meeting.add", { body: "cmte", day: "2026-10-01", came: ["m-two"] })).meeting;
  await refused(np, "boss", "meeting.yes", { about: `dealing:${did}`, meeting: cmt, yes: 1, no: 0 }, /main board/);
  await clean(np); await np.pool.end();
  const np2 = await bank("boardtnpo2", "npo", "2026-10-01");
  const o1 = await customer(np2, "Owner One", "nonprofit"), o2 = await customer(np2, "Owner Two", "nonprofit"), o3 = await customer(np2, "Owner Three", "nonprofit");
  await np2.pool.query("update customer set is_owner = true where id = any($1)", [[o1, o2, o3]]);
  for (const who of [o1, o2]) await ok(np2, "boss", "dealing.add", { owner: who, kind: "asset", what: "Machine", amount: 80_000_000, bankPays: true, market: 80_000_000 });
  await refused(np2, "boss", "dealing.add", { owner: o3, kind: "asset", what: "Machine", amount: 80_000_000, bankPays: true, market: 80_000_000 }, /together/);
  await clean(np2); await np2.pool.end();
});

test("an audit packet: the same seed gives the same sample, made again from the same data", async () => {
  const xs = ["A-00001", "A-00002", "A-00003", "A-00004", "A-00005", "A-00006"];
  assert.deepEqual(sampleOf(7, xs, 3), sampleOf(7, xs, 3));
  assert.notDeepEqual(sampleOf(7, xs, 3), sampleOf(8, xs, 3));
  const a = await bank("boardtaudit", "bank", "2026-10-01");
  for (let i = 0; i < 12; i++) { const person = await customer(a, `Audit Person ${i}`); await open(a, person, "checking", 1_000_000); }
  const ids = (await many<{ id: string }>(a.pool, "select id from deposit order by id")).map((r) => r.id);
  await ok(a, "auditor", "audit.make", { purpose: "Yearly visit", from: "2026-10-01", to: "2026-10-01", seed: 42 });
  await ok(a, "auditor", "audit.make", { purpose: "Yearly visit again", from: "2026-10-01", to: "2026-10-01", seed: 42 });
  await ok(a, "auditor", "audit.make", { purpose: "Another seed", from: "2026-10-01", to: "2026-10-01", seed: 43 });
  const rows = await many<{ sample: { deposits: string[]; loans: string[] } }>(a.pool, "select sample from audit_packet order by id");
  assert.deepEqual(rows[0]!.sample, rows[1]!.sample);
  assert.deepEqual(rows[0]!.sample, { deposits: sampleOf(42, ids, 10), loans: [] }, "the sample is the seeded pick from all 12 accounts");
  await refused(a, "auditor", "audit.make", { purpose: "Future", from: "2026-10-01", to: "2026-12-01", seed: 1 }, /cannot end after today/);
  await clean(a); await a.pool.end();
});

test("letters to prove balances: a disagreement needs an amount, a second letter waits, and the task is finished", async () => {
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
  const waitTask = await one<{ n: number }>(l.pool, "select count(*)::int n from task where area = 'audit' and about = $1 and done is null", [`confirm:${round}:${d2}`]);
  assert.equal(waitTask!.n, 1, "the night work asks for the second letter");
  const second = await ok<{ letter: number }>(l, "office", "confirm.second", { round, deposit: d2 });
  assert.ok(second.letter > 0);
  await refused(l, "office", "confirm.second", { round, deposit: d2 }, /already|sent/);
  const doneTask = await one<{ done: string | null }>(l.pool, "select done from task where area = 'audit' and about = $1 order by id desc limit 1", [`confirm:${round}:${d2}`]);
  assert.ok(doneTask?.done, "the second letter finishes its task");
  const disputed = await one<{ answer: string; said: number }>(l.pool, "select answer, said from confirm where round = $1 and deposit = $2", [round, d1]);
  assert.deepEqual(disputed, { answer: "does not agree", said: 999_000 });
  await clean(l); await l.pool.end();
});

test("findings: the owner answers, an auditor closes with the proof, the owner cannot close, and the job is checked", async () => {
  const f = await bank("boardtfindings", "bank", "2026-10-01");
  const proofPaper = await ok<{ paper: number }>(f, "office", "board.paper", { name: "proof.txt", type: "text/plain", data: Buffer.from("Fixed on Oct 2").toString("base64") });
  await refused(f, "auditor", "finding.add", { text: "Old date", risk: "low", source: "inside", owner: "office", due: "2026-09-01" }, /not be in the past/);
  const id = (await ok<{ finding: number }>(f, "auditor", "finding.add", { text: "Two forms are missing.", risk: "medium", source: "audit", owner: "office", due: "2026-11-30" })).finding;
  await refused(f, "boss", "finding.answer", { finding: id, answer: "Done" }, /Only the owner/);
  await refused(f, "auditor", "finding.close", { finding: id }, /has not answered/);
  await ok(f, "office", "finding.answer", { finding: id, answer: "Forms are now kept in the file." });
  await refused(f, "auditor", "finding.close", { finding: id }, /Keep the proof/);
  await ok(f, "office", "finding.answer", { finding: id, answer: "Forms are now kept in the file.", proof: proofPaper.paper });
  await assert.rejects(act(f, "office", "finding.close", { finding: id }), /does not include/, "the office job cannot close a finding");
  await ok(f, "auditor", "finding.close", { finding: id });
  await refused(f, "auditor", "finding.close", { finding: id }, /closed already/);
  const row = await one<{ closed_by: string; closed: string }>(f.pool, "select closed_by, closed from finding where id = $1", [id]);
  assert.equal(row!.closed_by, "auditor");
  const id2 = (await ok<{ finding: number }>(f, "auditor", "finding.add", { text: "Audit file is missing a page.", risk: "low", source: "inside", owner: "auditor", due: "2026-11-30" })).finding;
  await ok(f, "auditor", "finding.answer", { finding: id2, answer: "The page is back in the file.", proof: proofPaper.paper });
  await refused(f, "auditor", "finding.close", { finding: id2 }, /owner cannot close/);
  await clean(f); await f.pool.end();
});

test("the auditor can open the board pages and the audit files, wrong jobs are stopped, and looks are logged", async () => {
  const w = await bank("boardtweb", "bank", "2026-10-01");
  const wp = await customer(w, "Web Visit Person");
  const acct = await open(w, wp, "checking", 1_000_000);
  await ok(w, "admin", "shares.total", { total: 100 });
  await ok(w, "office", "share.move", { from: null, to: wp, shares: 100, why: "First issue" });
  await ok(w, "auditor", "audit.make", { purpose: "Visit", from: "2026-10-01", to: "2026-10-01", seed: 5 });
  await ok(w, "office", "confirm.make", { kind: "balances", method: "above", cutoff: 100, seed: 3 });
  await ok(w, "boss", "policy.add", { id: "textpol", name: "Text policy", owner: "boss", kind: "text", body: "Keep good records." });
  const policyPaper = (await ok<{ paper: number }>(w, "office", "board.paper", { name: "policy.txt", type: "text/plain", data: Buffer.from("Paper policy text.").toString("base64") })).paper;
  await ok(w, "boss", "policy.add", { id: "paperpol", name: "Paper policy", owner: "boss", kind: "paper", paper: policyPaper });
  const proofPaper = (await ok<{ paper: number }>(w, "office", "board.paper", { name: "proof.txt", type: "text/plain", data: Buffer.from("Fixed.").toString("base64") })).paper;
  const fid = (await ok<{ finding: number }>(w, "auditor", "finding.add", { text: "Fix this.", risk: "low", source: "inside", owner: "office", due: "2026-11-30" })).finding;
  await ok(w, "office", "finding.answer", { finding: fid, answer: "Fixed.", proof: proofPaper });
  const app = buildServer(new Map([[w.id, w]]), { web: "C:/nonexistent-board-web" });
  const aud = await session(w, "auditor"), brd = await session(w, "board"), adm = await session(w, "admin"), office = await session(w, "office"), tel = await session(w, "teller");
  try {
    for (const p of ["board/packets", "board/now", "meetings", "policies", "owners", "audit", "my-findings"]) {
      const r = await get(app, w, aud, p); assert.equal(r.statusCode, 200, `${p}: ${r.body}`);
    }
    for (const p of ["board/packets", "meetings", "policies", "owners", "audit"]) assert.equal((await get(app, w, tel, p)).statusCode, 403, `teller ${p}`);
    assert.equal((await get(app, w, tel, "my-findings")).statusCode, 200);
    for (const p of ["board/packets", "meetings", "policies", "owners"]) assert.equal((await get(app, w, brd, p)).statusCode, 200, `board ${p}`);
    assert.equal((await get(app, w, brd, "audit")).statusCode, 403);
    assert.equal((await get(app, w, adm, "board/packets")).statusCode, 403);
    const bOwners = await get(app, w, brd, "owners"), aOwners = await get(app, w, adm, "owners"), oOwners = await get(app, w, office, "owners");
    assert.equal(bOwners.statusCode, 200); assert.equal(aOwners.statusCode, 200); assert.equal(oOwners.statusCode, 200);
    assert.ok(!bOwners.body.includes("Web Visit Person"), "the board sees no customer name");
    assert.ok(!aOwners.body.includes("Web Visit Person"), "the admin sees no customer name");
    assert.ok(oOwners.body.includes("Web Visit Person"), "operations sees the name");
    assert.equal((await get(app, w, adm, "owners?day=")).statusCode, 200, "an empty day falls back to today");
    const pol = await get(app, w, brd, "policies");
    assert.ok(pol.body.includes("Keep good records."), "the board reads the policy text");
    assert.equal((await get(app, w, brd, `board/paper/${policyPaper}`)).statusCode, 200);
    assert.ok((await get(app, w, brd, `board/paper/${policyPaper}`)).body.includes("Paper policy text."));
    assert.equal((await get(app, w, brd, `board/paper/${proofPaper}`)).statusCode, 403, "the board cannot open a finding proof");
    assert.equal((await get(app, w, aud, `board/paper/${proofPaper}`)).statusCode, 200);
    assert.equal((await get(app, w, office, `board/paper/${proofPaper}`)).statusCode, 200, "the owner opens the proof");
    assert.equal((await get(app, w, tel, `board/paper/${policyPaper}`)).statusCode, 403);
    assert.equal((await get(app, w, brd, "audit/1/accounts")).statusCode, 403);
    const csv = await get(app, w, aud, "audit/1/accounts");
    assert.equal(csv.statusCode, 200);
    assert.match(String(csv.headers["content-type"]), /text\/csv/);
    assert.match(csv.body.split("\r\n")[0]!, /^number,customer,product/);
    const entries = await get(app, w, aud, "audit/1/entries");
    assert.equal(entries.statusCode, 200);
    assert.equal(entries.body.split("\r\n")[0], "entry,day,kind,memo,undoes,account,gl,amount_cents");
    assert.ok(entries.body.includes(acct), "entries name the account");
    const audit = (await get(app, w, aud, "audit")).json() as { letters: { deposit: string; amount: number }[] };
    assert.equal(audit.letters.length, 1);
    assert.equal(audit.letters[0]!.deposit, acct);
    assert.equal(audit.letters[0]!.amount, 1_000_000);
    const myOffice = (await get(app, w, office, "my-findings")).json() as { findings: { id: number }[] };
    assert.equal(myOffice.findings.length, 1);
    assert.equal(((await get(app, w, tel, "my-findings")).json() as { findings: unknown[] }).findings.length, 0);
    const logs = await many<{ what: string; staff: string | null }>(w.pool, "select what, staff from log where what in ('opened the meetings page','opened the audit page','took an audit file')");
    assert.ok(logs.some((l) => l.what === "opened the meetings page" && l.staff === "board"), "the meetings look has a staff name");
    assert.ok(logs.some((l) => l.what === "opened the audit page" && l.staff === "auditor"), "the audit look has a staff name");
    assert.ok(logs.some((l) => l.what === "took an audit file" && l.staff === "auditor" && l.what.length > 0), "the audit file download is logged with a staff name");
    assert.equal((await app.inject({ url: `/api/${w.id}/board/packets` })).statusCode, 401);
  } finally { await app.close(); await clean(w); await w.pool.end(); }
});

test("the board and admin see numbers only on a credit union owners page, and the owners forms open for admin", async () => {
  const n = await bank("boardtnc", "cu", "2026-10-01");
  await ok(n, "admin", "membership.set", { text: "People who live here." });
  const secret = await customer(n, "Secret Member"), other = await customer(n, "Other Member");
  await ok(n, "office", "join.check", { customer: secret, ok: true, basis: "Lives on Secret Street" });
  await open(n, secret, "share", 500);
  await open(n, other, "share", 500);
  await ok(n, "boss", "yearly.meet", { year: 2026, day: "2026-10-03" });
  const app = buildServer(new Map([[n.id, n]]), { web: "C:/nonexistent-board-web" });
  const brd = await session(n, "board"), adm = await session(n, "admin"), office = await session(n, "office");
  try {
    const bOwners = await get(app, n, brd, "owners"), aOwners = await get(app, n, adm, "owners"), oOwners = await get(app, n, office, "owners");
    assert.equal(bOwners.statusCode, 200); assert.equal(aOwners.statusCode, 200); assert.equal(oOwners.statusCode, 200);
    for (const body of [bOwners.body, aOwners.body]) { assert.ok(!body.includes("Secret Member")); assert.ok(!body.includes("Secret Street")); }
    assert.ok(oOwners.body.includes("Secret Member") && oOwners.body.includes("Secret Street"));
    const json = aOwners.json() as { kind: string; meetings: unknown[] };
    assert.equal(json.kind, "cu");
    assert.equal(json.meetings.length, 1, "the credit union yearly meeting is on the page");
    assert.equal((await get(app, n, adm, "owners?day=")).statusCode, 200);
  } finally { await app.close(); await clean(n); await n.pool.end(); }
});

test("audit files keep the period, and entries name the accounts and amounts", async () => {
  const p = await bank("boardtperiod", "bank", "2026-10-01");
  const c1 = await customer(p, "Period One"), c2 = await customer(p, "Period Two");
  const a1 = await open(p, c1, "checking", 1_000_000);
  await until(p, "2026-10-02");
  await open(p, c2, "checking", 2_000_000);
  await until(p, "2026-10-03");
  await ok(p, "auditor", "audit.make", { purpose: "Period visit", from: "2026-10-01", to: "2026-10-02", seed: 9 });
  await ok(p, "teller", "cash.in", { deposit: a1, amount: 500_000 });
  const num1 = (await one<{ number: string }>(p.pool, "select number from deposit where id = $1", [a1]))!.number;
  const app = buildServer(new Map([[p.id, p]]), { web: "C:/nonexistent-board-web" });
  const aud = await session(p, "auditor");
  try {
    const accounts = await get(app, p, aud, "audit/1/accounts");
    assert.equal(accounts.statusCode, 200);
    const row = accounts.body.split("\r\n").find((line) => line.startsWith(`${num1},`));
    assert.ok(row, "the account is in the list");
    assert.equal(row!.split(",")[5], "1000000", "the balance is at the end of the visit, not today");
    const entries = await get(app, p, aud, "audit/1/entries");
    assert.equal(entries.body.split("\r\n")[0], "entry,day,kind,memo,undoes,account,gl,amount_cents");
    assert.ok(entries.body.includes(a1) && entries.body.includes("-1000000"), "the entries file has the account and the amount");
  } finally { await app.close(); await clean(p); await p.pool.end(); }
});

test("a packet for a past month shows that month's numbers, not today's", async () => {
  const q = await bank("boardtpast", "bank", "2026-09-28");
  const c1 = await customer(q, "Past One"), c2 = await customer(q, "Past Two"), c3 = await customer(q, "Past Three");
  await open(q, c1, "checking", 1_000_000);
  await until(q, "2026-09-29");
  await open(q, c2, "checking", 2_000_000);
  await until(q, "2026-10-01");
  await open(q, c3, "checking", 4_000_000);
  await ok(q, "boss", "packet.send", { month: "2026-09" });
  const row = await one<{ as_of: string; numbers: { money: { deposits: number } } }>(q.pool, "select as_of, numbers from packet where month = '2026-09'");
  assert.equal(row!.as_of, "2026-09-30");
  assert.equal(row!.numbers.money.deposits, 3_000_000, "the October deposit is not in the September packet");
  await clean(q); await q.pool.end();
});

test("second-person commands wait, refuse the same person and wrong jobs, and then finish", async () => {
  const s = await bank("boardtsecond", "bank", "2026-10-01");
  const own = await customer(s, "Owner One");
  const o1 = await act(s, "admin", "shares.total", { total: 100 });
  assert.equal(o1.status, "waiting");
  assert.match(o1.why ?? "", /second person/);
  await assert.rejects(answer(s, "admin", o1.key), /second person/);
  await assert.rejects(answer(s, "teller", o1.key), /job does not include/);
  assert.equal((await answer(s, "admin2", o1.key)).status, "done");
  const o2 = await act(s, "office", "share.move", { from: null, to: own, shares: 100, why: "First issue" });
  assert.equal(o2.status, "waiting");
  await assert.rejects(answer(s, "office", o2.key), /job does not include/);
  await assert.rejects(answer(s, "teller", o2.key), /job does not include/);
  assert.equal((await answer(s, "boss2", o2.key)).status, "done");
  const o3 = await act(s, "boss", "body.add", { id: "board", name: "Board", kind: "board", quorum: 2 });
  assert.equal(o3.status, "waiting");
  await assert.rejects(answer(s, "boss2", o3.key), /job does not include/);
  assert.equal((await answer(s, "board", o3.key)).status, "done");
  const sc = await bank("boardtsecondcu", "cu", "2026-10-01");
  const o4 = await act(sc, "admin", "membership.set", { text: "People here." });
  assert.equal(o4.status, "waiting");
  await assert.rejects(answer(sc, "admin", o4.key), /second person/);
  await assert.rejects(answer(sc, "teller", o4.key), /job does not include/);
  assert.equal((await answer(sc, "boss2", o4.key)).status, "done");
  await clean(s); await s.pool.end(); await clean(sc); await sc.pool.end();
});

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
  await x.pool.query("insert into yearly_vote values (2026, $1, 500, 'yes')", [c2]);
  const bad = await proof(x.pool);
  assert.ok(bad.some((s) => /record day/.test(s)), "proof sees a vote with more shares than the owner held on the record day");
  await x.pool.query("delete from yearly_vote where year = 2026 and voter = $1", [c2]);
  await clean(x); await x.pool.end();
});

test("proof 3: one manager alone cannot pass a board yes, or add a body", async () => {
  const x = await bank("boardp3", "bank", "2026-10-01");
  await okBy(x, "boss", "body.add", { id: "board", name: "Board", kind: "board", quorum: 2 });
  for (const [id, name] of [["ma", "A"], ["mb", "B"]] as const) await okBy(x, "boss", "member.add", { id, body: "board", name, from: "2026-01-01" });
  const meet = (await ok(x, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["ma", "mb"] })).meeting;
  await ok(x, "boss", "minutes.write", { meeting: meet, minutes: "The board met." });
  const o = await act(x, "boss", "meeting.yes", { about: `minutes:${meet}`, meeting: meet, yes: 50, no: 0 });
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
  const mt = (await ok(x, "boss", "meeting.add", { body: "board", day: "2026-10-01", came: ["ma", "mb"] })).meeting;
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
