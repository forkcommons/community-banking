// Credit lines count in every part that looks after loans: collections, grades, the credit bureaus, the risk figures,
// tax forms, lending by place, the audit packet, the activity report, the board paper and the owner report.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { addDays, advanceLine, applyLine, lineDaysLate, lineFeesNotDue, linePastDue, linePayoff, openLine, payoff, routing } from "@cb/engine";
import type { LineState, LineTerms, LoanState } from "@cb/engine";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { AREAS } from "../src/registry.ts";
import { buildServer } from "../src/server.ts";
import { sha256 } from "../src/secrets.ts";
import { standing } from "../src/standing.ts";
import { callList } from "../src/areas/loancare/collect.ts";
import { gradeRows } from "../src/areas/loancare/grades.ts";
import { credits, isLine, linePlan } from "../src/credits.ts";
import { offBalance } from "../src/areas/risk.ts";
import { COMMANDS } from "../src/commands.ts";
import { neededBy } from "../src/limits.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, papersDone, refused, until } from "./helpers.ts";

let b: Bank, np: Bank, cu: Bank, tk: Bank, pl: Bank, re: Bank, re2: Bank, re3: Bank;
let app: ReturnType<typeof buildServer>;
before(async () => {
  [b, np, cu, tk, pl, re, re2, re3] = await Promise.all([bank("lines", "bank", "2026-09-25"), bank("linesnpo", "npo", "2026-09-25"), bank("linescu", "cu", "2026-09-25"), bank("linestake", "bank", "2026-09-25"), bank("linesplan", "bank", "2026-09-25"), bank("linesre", "bank", "2026-09-25"), bank("linesre2", "bank", "2026-09-25"), bank("linesre3", "bank", "2026-09-25")]);
  app = buildServer(new Map([b, np, cu, tk, pl, re, re2, re3].map((x) => [x.id, x])), { web: "/nowhere" });
});
after(async () => { await app.close(); for (const x of [b, np, cu, tk, pl, re, re2, re3]) await x.pool.end(); });

const session = async (x: Bank, staff: string): Promise<string> => { const t = randomUUID(); await x.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_${x.id}=${t}`; };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const get = async (x: Bank, path: string, staff = "auditor"): Promise<any> => { const r = await app.inject({ url: `/api/${x.id}/${path}`, headers: { cookie: await session(x, staff) } }); assert.equal(r.statusCode, 200, `${path}: ${r.body}`); return r.headers["content-type"]?.toString().startsWith("application/json") ? r.json() : r.body; };
const report = async (x: Bank, area: string, name: string, from: string, to: string): Promise<{ rows: unknown[][] }> => AREAS.find((a) => a.id === area)!.reports![name]!.run(x.pool, x, from, to) as Promise<{ rows: unknown[][] }>;
const otherAssets = async (x: Bank): Promise<number> => (await one<{ n: number }>(x.pool, "select coalesce(sum(balance), 0)::bigint n from acct where gl in ('1010', '1220', '1230', '1245', '1290', '1300', '1310', '1315', '1320', '1330', '1400')"))!.n;
const lineState = async (x: Bank, id: string): Promise<LineState> => (await one<{ state: LineState }>(x.pool, "select state from credit_line where id = $1", [id]))!.state;
async function line(x: Bank, who: string, kind: string, limit: number, more: object = {}): Promise<string> {
  const id = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: who, kind, purpose: kind === "home" ? "Repairs" : kind === "business" ? "Business" : "Cover", limit, months: 60, ...(kind === "home" ? {} : { rate: "9" }), ...more })).line;
  if (kind === "home") await ok(x, "lender", "col.add", { loan: id, kind: "house", what: "3 Dry Hill Road", value: 60_000_000, valuedBy: "Pretend Appraisers", claimNo: "DT-9", insuredBy: "Pretend Mutual", insuredUntil: "2027-12-28", insured: 60_000_000, building: 40_000_000 });
  await ok(x, "boss", "line.decide", { line: id, yes: true });
  if (kind === "home") {
    // A home line gives no money before the papers are given and signed, and the three days to cancel are over.
    const give = async (paper: string): Promise<void> => { for (const l of await many<{ id: number }>(x.pool, "select id from letter where about = $1 and kind = $2 and sent is null order by id", [id, paper])) await ok(x, "lender", "papers.give", { letter: l.id, way: "window" }); };
    await give("line-application"); await give("line-opening");
    await ok(x, "lender", "papers.sign", { loan: id });
    await give("right-to-cancel");
    await until(x, "2026-10-01");
  } else await papersDone(x, id);
  return id;
}

test("a home line, a business line and an overdraft line are counted in every part", async () => {
  const index = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Test rate", source: "Made up" })).index;
  await ok(b, "office", "index.value", { index, day: "2026-09-25", value: "6" });
  const hw = await customer(b, "Hana Home", "person", { address: "12 Mesa Street, Vista Verde" }), ha = await open(b, hw, "checking", 2_000_000);
  const bw = await customer(b, "Bolt Works", "business"), ba = await open(b, bw, "checking", 2_000_000);
  const ow = await customer(b, "Otto Over", "person"), oa = await open(b, ow, "checking", 10_000);
  const lw = await customer(b, "Lost Goods", "business"), la = await open(b, lw, "checking", 10_000);
  await ok(b, "admin", "staff.link", { staff: "office", customer: ow });
  const home = await line(b, hw, "home", 15_000_000, { index, margin: "1", maxRate: "12" });
  const biz = await line(b, bw, "business", 10_000_000);
  const od = await line(b, ow, "overdraft", 300_000, { deposit: oa, months: 24 });
  const lost = await line(b, lw, "business", 200_000);
  await papersDone(b, home); await ok(b, "teller", "line.draw", { line: home, amount: 10_000_000, to: ha });
  await papersDone(b, biz); await ok(b, "teller", "line.draw", { line: biz, amount: 5_000_000, to: ba });
  await papersDone(b, od); await ok(b, "teller", "line.draw", { line: od, amount: 200_000, to: oa });
  await papersDone(b, lost); await ok(b, "teller", "line.draw", { line: lost, amount: 200_000, to: la });
  await ok(b, "lender", "line.lose", { line: lost, why: "Gone" });
  // A building loan with nothing drawn yet is a promise too.
  const build = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: bw, purpose: "Barn", amount: 4_000_000, rate: "7", count: 24, dueDay: 1, plan: { kind: "build", months: 9 } })).loan;
  await ok(b, "boss", "loan.decide", { loan: build, yes: true });
  await ok(b, "lender", "build.budget", { loan: build, items: [{ what: "All", amount: 4_000_000 }] });
  await papersDone(b, build); await ok(b, "lender", "loan.fund", { loan: build, to: ba });

  // The home and business lines pay their bills. The overdraft line does not.
  const pay = async (): Promise<void> => {
    for (const [id, from] of [[home, ha], [biz, ba]] as const) {
      const owed = (await lineState(b, id)).owed.reduce((n, o) => n + o.amount - o.paid, 0);
      if (owed > 0) await ok(b, "teller", "line.pay", { line: id, amount: owed, from });
    }
  };
  await until(b, "2026-12-01", pay);
  await ok(b, "lender", "tax.forgive", { loan: lost, amount: 150_000, what: "Business line" });
  await refused(b, "teller", "line.pay", { line: lost, amount: 60_000, from: la }, /still owed/);
  await until(b, "2027-01-06", pay);

  const day = await dayOf(b), odState = await lineState(b, od), P = { home: await bal(b, home), biz: await bal(b, biz), od: await bal(b, od) };
  assert.equal(P.od, 200_000); assert.equal(await bal(b, lost), 0);
  const drawn = P.home + P.biz + P.od;
  const books = (await one<{ n: number }>(b.pool, "select coalesce(sum(balance), 0)::bigint n from acct where gl in ('1200', '1240')"))!.n;
  assert.equal(drawn, books, "the lines add up to the books");

  // I8: collections.
  const calls = await callList(b.pool, day);
  assert.deepEqual(calls.map((x) => x.loan), [od]);
  assert.equal(calls[0]!.daysLate, lineDaysLate(odState)); assert.equal(calls[0]!.pastDue, linePastDue(odState));
  const letters = await many<{ title: string; body: string }>(b.pool, "select title, body from letter where about = $1 and kind = 'collect' order by id", [od]);
  assert.deepEqual(letters.map((x) => x.title), [`Late payment letter (day 10) for credit line ${od}`, `Late payment letter (day 30) for credit line ${od}`]);
  assert.match(letters[0]!.body, /Overdraft line .* days late/); assert.match(letters[0]!.body, /cannot take more money/);
  await ok(b, "teller", "collect.note", { loan: od, kind: "call", time: "10:00", note: "Will pay" });
  await ok(b, "teller", "promise.add", { loan: od, due: day, amount: 1000, note: "Friday" });
  await ok(b, "lender", "collect.owner", { loan: od, owner: "lender" });
  const cure = await ok<{ amount: number }>(b, "lender", "collect.cure", { loan: od });
  // Here the only fee is in the bill that is not due yet. The test of the engine below has one in a past due bill.
  const notDue = odState.owed.filter((o) => o.due >= odState.day).reduce((n, o) => n + (o.fees ?? 0), 0);
  assert.equal(cure.amount, linePastDue(odState) + notDue);
  await refused(b, "lender", "collect.cure", { loan: biz }, /consumers/);
  await ok(b, "lender", "collect.legal", { loan: od, stage: "demand" });
  const panel = await get(b, "loancare/collect", "lender");
  for (const k of ["notes", "promises", "cures", "legal", "cases"]) assert.equal(panel[k][0].loan, od, k);

  // I10: grades, watch list, yearly review and missing papers.
  await ok(b, "lender", "grade.set", { loan: od, grade: 5, reason: "Late" });
  await ok(b, "lender", "paper.need", { loan: biz, name: "Tax return", kind: "tax" });
  await ok(b, "boss", "grade.limit", { amount: 100_000 });
  const graded = await gradeRows(b.pool, day), row = (id: string) => graded.find((x) => x.loan === id)!;
  assert.equal(row(od).principal, P.od); assert.equal(row(od).grade, 5); assert.equal(row(home).principal, P.home); assert.equal(row(biz).missing, 1);
  assert.ok((await get(b, "loancare/grades", "lender")).watch.some((x: { loan: string }) => x.loan === od));

  // I11: the credit bureau file, correction and dispute.
  await ok(b, "office", "bureau.correct", { loan: biz, field: "Payment Rating", value: "1", why: "Test" });
  await ok(b, "teller", "bureau.dispute", { loan: od, what: "Not late" });
  const file = (await ok<{ file: number }>(b, "office", "bureau.make", {})).file;
  const rows = (await one<{ content: string }>(b.pool, "select content from bureau_file where id = $1", [file]))!.content.split("\n").map((x) => x.split("|"));
  const bureau = (id: string): string[] => rows.find((x) => x[1] === id)!;
  for (const id of [home, biz, od, lost]) assert.equal(bureau(id)[2], "C", id);
  assert.equal(bureau(home)[5], (P.home / 100).toFixed(2)); assert.equal(bureau(od)[6], (linePastDue(odState) / 100).toFixed(2)); assert.equal(bureau(od)[7], "2000.00");
  assert.equal(rows.find((x) => x[0] === "Identification Number")![16], "Credit Limit");
  assert.equal(bureau(home)[16], "150000.00"); assert.equal(bureau(od)[16], "3000.00");
  assert.equal(bureau(od)[3], "71"); assert.equal(bureau(lost)[3], "97"); assert.equal(bureau(biz)[4], "1");

  // M1: the full risk test.
  const spread = await get(b, "spread"), full = spread.full;
  const cls = (c: string): number => full.exposures.filter((x: { cls: string }) => x.cls === c).reduce((n: number, x: { amount: number }) => n + x.amount, 0);
  // A home line with no place written down is behind the first loan on the house: 100%.
  assert.equal(cls("loan_residential"), 0); assert.equal(cls("loan_junior"), P.home); assert.equal(cls("other"), (await otherAssets(b)), "the line balances are listed once"); assert.equal(cls("loan_commercial"), P.biz); assert.equal(cls("loan_consumer"), P.od);
  const off = Object.fromEntries(full.offBalance.map((x: { id: string; unused: number; factor: number; amount: number }) => [x.id, [x.unused, x.factor, x.amount]]));
  const unused = { home: 15_000_000 - P.home, biz: 10_000_000 - P.biz, od: 300_000 - P.od };
  assert.deepEqual(off[home], [unused.home, 0, 0]); assert.deepEqual(off[od], [unused.od, 0, 0]);
  assert.deepEqual(off[biz], [unused.biz, 50, Math.round(unused.biz / 2)]); assert.deepEqual(off[build], [4_000_000, 50, 2_000_000]);
  const weight: Record<string, number> = { cash: 0, govt: 0, depository: 20, muni: 20, loan_residential: 50 };
  const onBooks = full.exposures.reduce((n: number, x: { cls: string; amount: number }) => n + (x.amount * (weight[x.cls] ?? 100)) / 100, 0);
  assert.equal(full.rwa, Math.round(onBooks + Math.round(unused.biz / 2) + 2_000_000), "the promises are weighed");
  await ok(b, "lender", "home.place", { loan: home, place: "first" });
  const first = (await get(b, "spread")).full;
  assert.equal(first.rwa, Math.round(full.rwa - P.home / 2), "a first loan on a home counts half");

  // M7 and Q1: shares and largest borrowers.
  assert.equal(spread.totalLoans, drawn);
  assert.equal(spread.purposes.reduce((n: number, x: { amount: number }) => n + x.amount, 0), drawn);
  assert.equal(spread.places.reduce((n: number, x: { amount: number }) => n + x.amount, 0), drawn);
  assert.equal(spread.largestBorrowers.find((x: { name: string }) => x.name === "Bolt Works").amount, 10_000_000 + 4_000_000);
  assert.equal(spread.businessLoans, P.biz);

  // M3: payments of the lines come in, and money is taken from promises in the bad cases.
  const plan = await get(b, "cash-plan"), year = addDays(day, 365);
  // Money in is the payments that are expected: the building loan's bills and each line's plan.
  let expected = (await many<{ due: string; left: number }>(b.pool, "select o->>'due' due, ((o->>'amount')::bigint - (o->>'paid')::bigint) left from loan l, jsonb_array_elements(l.owed) o where l.status = 'active'")).filter((o) => o.due >= day && o.due <= year).reduce((n, o) => n + Number(o.left), 0);
  for (const x of (await credits(b.pool)).filter(isLine)) {
    const pays = linePlan(x);
    assert.equal(pays.reduce((n, p) => n + p.principal, 0), x.state!.principal, `the plan of ${x.id} pays back all of it`);
    expected += pays.filter((p) => p.due >= day && p.due <= year).reduce((n, p) => n + p.amount, 0);
  }
  assert.equal((await one<{ n: number }>(b.pool, "select count(*)::int n from bond where amount > 0"))!.n, 0);
  assert.equal(plan.scenarios[0].totalIn, expected);
  // Money taken in a bad time: 10% from the business promises (12 CFR 50.32(e)(1)(iii)), nothing from lines that we can stop.
  // The building loan goes out by its budget over its building months in every case, so it is no extra draw of a bad time.
  const taken = Math.round(unused.biz / 10);
  assert.match(plan.scenarios[2].note, /has not typed its own severe number/); assert.match(plan.scenarios[1].note, /rule for large banks/);
  const severeWith = async (severeDraw: number): Promise<number> => { await ok(b, "boss", "cash.assume", { ...plan.assumptions.value, severeDraw }); return (await get(b, "cash-plan")).scenarios[2].totalOut; };
  const none = await severeWith(0), all = await severeWith(100);
  assert.equal(plan.scenarios[2].totalOut - none, taken);
  assert.equal(all - none, unused.home + unused.biz + unused.od);
  assert.match((await get(b, "cash-plan")).scenarios[2].note, /the bank's own guess/);

  // M4: the lines are in the rate what-if, and the floating one changes next month.
  const what = await get(b, "rates-what-if"), item = (id: string) => what.repricing.find((x: { name: string }) => x.name === id);
  assert.equal(item(home).balance, P.home); assert.equal(item(home).matures, "2027-02-01"); assert.equal(item(biz).balance, P.biz); assert.equal(item(od).balance, P.od);

  // M6: money set aside for bad loans.
  const cecl = await get(b, "loss-money"), aside = (id: string) => cecl.rows.find((x: { loan: string }) => x.loan === id);
  assert.equal(aside(home).principal, P.home); assert.equal(aside(biz).principal, P.biz); assert.equal(aside(od).principal, P.od); assert.ok(aside(od).individual);
  assert.equal(aside(`${biz} unused`).principal, Math.round(unused.biz / 2)); assert.equal(aside(`${build} unused`).principal, 2_000_000);
  assert.equal(aside(`${home} unused`), undefined);
  assert.match(cecl.drawNote, /conversion factors/);
  await ok(b, "boss", "cecl.draw", { lines: 40, building: 100, reason: "Made up: what our borrowers took before." });
  const own = await get(b, "loss-money"), mine = (id: string) => own.rows.find((x: { loan: string }) => x.loan === id);
  assert.equal(mine(`${biz} unused`).principal, Math.round(unused.biz * 0.4)); assert.equal(mine(`${build} unused`).principal, 4_000_000); assert.equal(mine(`${home} unused`), undefined);
  assert.match(own.drawNote, /expects 40% of unused lines/);

  // N3: tax forms.
  await ok(b, "office", "tax.make", { year: 2026 });
  const forms = await many<{ type: string; about: string; boxes: Record<string, number> }>(b.pool, "select type, about, boxes from tax_form where year = 2026 and type in ('1098','1099-C') order by type");
  const kept = (await one<{ interest: number }>(b.pool, "select interest from home_year where loan = $1 and year = 2026", [home]))!.interest;
  assert.ok(kept >= 60_000);
  assert.deepEqual(forms.map((f) => [f.type, f.about]), [["1098", home], ["1099-C", lost]]);
  assert.equal(forms[0]!.boxes["1"], kept); assert.equal(forms[0]!.boxes["2"], 10_000_000); assert.equal(forms[1]!.boxes["2"], 150_000);

  // N6: community lending.
  const com = await get(b, "returns/community", "watch");
  assert.equal(com.totals.loans, drawn);
  assert.equal(com.small.rows.find((x: { id: string }) => x.id === biz).owed, P.biz);
  assert.equal(com.small.rows.find((x: { id: string }) => x.id === biz).original, 10_000_000);

  // P1: the audit packet.
  const audit = await ok<{ audit: number; loans: number }>(b, "auditor", "audit.make", { purpose: "Visit", from: "2026-10-01", to: day, seed: 7 });
  assert.equal(audit.loans, 5);
  const list = await get(b, `audit/${audit.audit}/loans`);
  for (const id of [home, biz, od, lost, build]) assert.ok(list.includes(id), `${id} is in the packet`);
  assert.equal((await one<{ n: number }>(b.pool, "select jsonb_array_length(sample->'loans') n from audit_packet where id = $1", [audit.audit]))!.n, 5);

  // P6: activity on staff accounts.
  const activity = (await report(b, "access", "insider-activity", "2026-10-01", day)).rows;
  assert.ok(activity.some((r) => r[4] === od && r[6] === 200_000), "the draw on the staff member's line shows");

  // Q1: the board paper.
  const board = await get(b, "board/now", "boss");
  assert.equal(board.lateLoans, 1);
  // The largest borrower is the home line at its whole limit.
  assert.equal(board.limits.find((x: { name: string }) => x.name === "Not too much to one borrower").now, "$150,000");

  // I10 again: after 90 days the grade goes down by itself, and tasks name the line.
  await until(b, "2027-02-26", pay);
  assert.equal((await gradeRows(b.pool, await dayOf(b))).find((x) => x.loan === od)!.grade, 6);
  const tasks = (await many<{ text: string }>(b.pool, "select text from task where area in ('grade', 'paper')")).map((x) => x.text);
  assert.ok(tasks.includes(`Yearly review of credit line ${home}`)); assert.ok(tasks.includes(`Missing paper for credit line ${biz}: Tax return`));
  // The bank's own people cannot touch a line that is their own money.
  await refused(b, "office", "bureau.correct", { loan: od, field: "Payment Rating", value: "0", why: "Mine" }, /your own money/);
  // Box 2 of the next year's 1098 is what was owed at the end of the year before.
  await until(b, "2028-01-03", pay);
  await ok(b, "office", "tax.make", { year: 2027 });
  const second = (await one<{ boxes: Record<string, number> }>(b.pool, "select boxes from tax_form where year = 2027 and type = '1098' and about = $1", [home]))!.boxes;
  assert.equal(second["2"], (await one<{ n: number }>(b.pool, "select principal::bigint n from home_year where loan = $1 and year = 2026", [home]))!.n);
  await clean(b);
});

test("Q6: lines to the owner count in the owner report", async () => {
  const owner = await customer(np, "The Owner", "nonprofit");
  await np.pool.query("update customer set is_owner = true where id = $1", [owner]);
  const before = (await standing(np.pool)).toOwner;
  await line(np, owner, "business", 5_000_000);
  assert.equal((await standing(np.pool)).toOwner, before + 5_000_000);
  const limits = (await report(np, "board", "owner-report", "2026-10-01", "2026-10-01")).rows.map((r) => String(r[7]));
  assert.ok(limits.every((x) => x.includes("$50,000.00 now")), limits.join("; "));
  const page = await get(np, "owners", "boss");
  assert.equal(page.ownLoans.length, 1); assert.match(page.ownLoans[0].id, /^R-/); assert.equal(Number(page.ownLoans[0].rate), 9);
  await clean(np);
});

test("a late fee in a bill: a notice counts it once, and a waived fee leaves the bill", () => {
  const t: LineTerms = { limit: 300_000, rate: "0", start: "2026-10-01", drawUntil: "2028-10-01", ends: "2029-10-01", dueDay: 15, minPercent: "10", minAmount: 0, lateFee: 2500, graceDays: 10 };
  const drawn = applyLine(openLine(t), t, { type: "draw", day: "2026-10-01", amount: 100_000 });
  const s = advanceLine(t, drawn, "2027-01-06");
  // Nov bill 10,000. Dec bill: the fee of 2,500. Jan bill: the next fee of 2,500 (not due until the 15th).
  assert.deepEqual(s.owed.map((o) => [o.due, o.amount, o.fees ?? 0]), [["2026-11-15", 10_000, 0], ["2026-12-15", 2500, 2500], ["2027-01-15", 2500, 2500]]);
  assert.equal(linePastDue(s), 12_500); assert.equal(s.fees, 5000);
  assert.equal(lineFeesNotDue(s), 2500, "past due plus this is 15,000, not 17,500");
  // Waive the oldest fee, pay the rest of the bills, and the line is not late.
  const early = advanceLine(t, drawn, "2026-12-20");
  const waived = applyLine(early, t, { type: "waive", day: "2026-12-20", amount: 2500 });
  const paid = applyLine(waived, t, { type: "pay", day: "2026-12-20", amount: 10_000 });
  assert.equal(linePastDue(paid), 0); assert.equal(lineDaysLate(paid), 0); assert.equal(paid.fees, 0);
});

test("a credit union: the factors, the place on the house, a raised limit, small interest, a returned payment and free words", async () => {
  await ok(cu, "admin", "membership.set", { text: "People who live or work in the county." });
  const member = async (name: string, kind = "person"): Promise<[string, string]> => {
    const c = await customer(cu, name, kind);
    await ok(cu, "office", "join.check", { customer: c, ok: true, basis: "Works in the county" });
    return [c, await open(cu, c, "share", 500)];
  };
  const [person] = await member("Pia Member"), pa = await open(cu, person, "checking", 1_000_000);
  const [shop] = await member("Shop Member", "business"), sa = await open(cu, shop, "checking", 1_000_000);
  const index = (await ok<{ index: string }>(cu, "lender", "index.add", { name: "Test rate", source: "Made up" })).index;
  await ok(cu, "office", "index.value", { index, day: "2026-09-25", value: "6" });
  const home = await line(cu, person, "home", 10_000_000, { index, margin: "1", maxRate: "12", purpose: "Landscaping" });
  const biz = await line(cu, shop, "business", 5_000_000);
  await papersDone(cu, home); await ok(cu, "teller", "line.draw", { line: home, amount: 100_000, to: pa });
  await papersDone(cu, biz); await ok(cu, "teller", "line.draw", { line: biz, amount: 100_000, to: sa });
  const cabin = (await ok<{ loan: string }>(cu, "lender", "loan.ask", { customer: person, purpose: "Cabin", amount: 3_000_000, rate: "7", count: 24, dueDay: 1, plan: { kind: "build", months: 9 } })).loan;
  await ok(cu, "boss", "loan.decide", { loan: cabin, yes: true });
  await papersDone(cu, cabin);
  await ok(cu, "lender", "build.budget", { loan: cabin, items: [{ what: "All", amount: 3_000_000 }] });
  await papersDone(cu, cabin); await ok(cu, "lender", "loan.fund", { loan: cabin, to: pa });

  // Conversion factors of 12 CFR 702.104(c)(4): consumer 10%, commercial 50%, a line that we can stop 0%.
  const factors = async (): Promise<Record<string, [number, string]>> => Object.fromEntries((await offBalance(cu.pool, cu, await dayOf(cu))).map((o) => [o.id, [o.factor, o.cls]]));
  let f = await factors();
  assert.deepEqual(f[cabin], [10, "loan_consumer"]); assert.deepEqual(f[biz], [50, "loan_commercial"]); assert.deepEqual(f[home], [0, "loan_junior"]);
  // A home line whose agreement does not let us refuse counts 10%.
  await cu.pool.query("update credit_line set may_refuse = false where id = $1", [home]);
  f = await factors(); assert.deepEqual(f[home], [10, "loan_junior"]);
  await cu.pool.query("update credit_line set may_refuse = true where id = $1", [home]);
  // "Landscaping" is not land for building.
  assert.equal((await get(cu, "spread")).cre.construction, 0);

  // A raised limit is the size of the line for the yearly review and the audit list.
  await ok(cu, "boss", "line.limit", { line: biz, limit: 20_000_000 });
  assert.equal((await one<{ original: number }>(cu.pool, "select original::bigint original from credits where id = $1", [biz]))!.original, 20_000_000);
  await ok(cu, "boss", "grade.limit", { amount: 10_000_000 });

  // A payment that came back does not keep a promise.
  await ok(cu, "teller", "promise.add", { loan: biz, due: await dayOf(cu), amount: 1000, note: "Today" });
  const entry = (await one<{ id: number }>(cu.pool, "with e as (insert into entry (day, kind, memo) values ($1, 'line-back', 'Made up: a payment came back') returning id), l as (insert into line (entry, acct, amount) select e.id, a.id, a.n from e, (values ('5110', 1000), ('4210', -1000)) a(id, n)) select id from e", [await dayOf(cu)]))!.id;
  await cu.pool.query("insert into line_event (line, n, day, type, data, entry) values ($1, 999, $2, 'pay', '{\"amount\": 1000}', $3)", [biz, await dayOf(cu), entry]);
  await ok(cu, "boss", "day.close", { day: await dayOf(cu) });
  assert.equal((await one<{ status: string }>(cu.pool, "select status from promise where loan = $1", [biz]))!.status, "broken");
  assert.ok((await many<{ text: string }>(cu.pool, "select text from task")).some((x) => x.text === `Yearly review of credit line ${biz}`));

  // A home line with less than $600 of interest in the year gets no 1098.
  const payAll = async (): Promise<void> => {
    for (const [id, from] of [[home, pa], [biz, sa]] as const) {
      const owed = (await lineState(cu, id)).owed.reduce((n, o) => n + o.amount - o.paid, 0);
      if (owed > 0) await ok(cu, "teller", "line.pay", { line: id, amount: owed, from });
    }
  };
  await until(cu, "2027-01-04", payAll);
  assert.ok((await lineState(cu, home)).interestPaid > 0);
  await ok(cu, "office", "tax.make", { year: 2026 });
  assert.equal((await one<{ n: number }>(cu.pool, "select count(*)::int n from tax_form where type = '1098'"))!.n, 0);
});

test("I8: a credit line's collateral is taken and sold with the same steps and state limits as a loan's, and I10: its grade shows on the line", async () => {
  const who = await customer(tk, "Cora Cure", "person"), acct = await open(tk, who, "checking", 10_000);
  const od = await line(tk, who, "overdraft", 300_000, { deposit: acct, months: 24 });
  await ok(tk, "teller", "line.draw", { line: od, amount: 200_000, to: acct });
  await refused(tk, "lender", "repo.step", { loan: od, step: "order", note: "Trailer" }, /This credit line is not late/);
  await until(tk, "2026-12-01");
  await ok(tk, "lender", "repo.step", { loan: od, step: "order", note: "Trailer" });
  // Colorado's right to cure holds for a person's line.
  await refused(tk, "lender", "repo.step", { loan: od, step: "taken" }, /cure/);
  const cure = await ok<{ deadline?: string }>(tk, "lender", "collect.cure", { loan: od });
  await refused(tk, "lender", "repo.step", { loan: od, step: "taken" }, /until/);
  await until(tk, addDays(cure.deadline ?? await dayOf(tk), 1));
  await ok(tk, "lender", "repo.step", { loan: od, step: "taken" });
  assert.equal((await lineState(tk, od)).frozen, true, "nothing more goes out");
  await refused(tk, "teller", "line.draw", { line: od, amount: 1000, to: acct }, /./);
  const notice = await ok<{ earliest_sale: string; letter: number }>(tk, "lender", "repo.step", { loan: od, step: "notice" });
  const said = await one<{ title: string; body: string }>(tk.pool, "select title, body from letter where id = $1", [notice.letter]);
  assert.equal(said!.title, `Notice of our plan to sell collateral for credit line ${od}`);
  await refused(tk, "lender", "repo.step", { loan: od, step: "sale", payee: "Buyer Bob", proceeds: 500_000 }, /Wait until/);
  await until(tk, notice.earliest_sale);
  const owed = await lineState(tk, od), payoff = linePayoff(owed);
  await ok(tk, "lender", "repo.step", { loan: od, step: "sale", payee: "Buyer Bob", proceeds: 500_000 });
  const after = await lineState(tk, od);
  assert.equal(linePayoff(after), 0); assert.equal(await bal(tk, od), 0);
  const surplus = await ok<{ paid: number }>(tk, "lender", "repo.surplus", { loan: od });
  assert.equal(surplus.paid, 500_000 - payoff);
  await clean(tk);

  // I10: the grade and its history are read for the screen of the line.
  await ok(tk, "lender", "grade.set", { loan: od, grade: 5, reason: "Late" });
  await ok(tk, "lender", "grade.set", { loan: od, grade: 4, reason: "Sold the collateral" });
  const screen = await get(tk, `loancare/line/${od}`, "lender");
  assert.equal(screen.grade.current.grade, 4); assert.deepEqual(screen.grade.history.map((x: { grade: number }) => x.grade).sort(), [4, 5]);
  assert.deepEqual(screen.contacts.repos.map((x: { step: string }) => x.step).reverse(), ["order", "taken", "notice", "sale"]);
});

test("I8: property is taken back for a late business line; the value pays the write-off and the surplus goes to the borrower", async () => {
  const who = await customer(tk, "Plow Co", "business"), acct = await open(tk, who, "checking", 10_000);
  const id = await line(tk, who, "business", 200_000);
  await ok(tk, "teller", "line.draw", { line: id, amount: 200_000, to: acct });
  await refused(tk, "lender", "taken.take", { loan: id, kind: "other", what: "Plow truck", value: 300_000 }, /late line/);
  // The bank takes the money of a late payment from no account here, so the line falls behind.
  await ok(tk, "teller", "cash.out", { deposit: acct, amount: 210_000 });
  const day = await dayOf(tk);
  await until(tk, addDays(day, 75));
  assert.ok(lineDaysLate(await lineState(tk, id)) > 0);
  const t = await ok<{ property: string }>(tk, "lender", "taken.take", { loan: id, kind: "other", what: "Plow truck", value: 300_000 });
  const s = await lineState(tk, id);
  assert.equal(s.status, "lost"); assert.equal(s.recovered, s.lost);
  const paid = await ok<{ paid?: number; amount?: number }>(tk, "lender", "taken.surplus", { property: t.property });
  assert.equal(paid.paid ?? paid.amount, 300_000 - s.lost);
  const word = await one<{ body: string }>(tk.pool, "select body from letter where about = $1 and kind = 'taken-surplus' order by id desc limit 1", [id]);
  assert.match(word!.body, new RegExp(`taken back for credit line ${id}`));
  await clean(tk);
});

test("M1 and M3: an approved loan is a promise in the risk figures and money out in the cash plan, with bills and payroll, each once", async () => {
  const who = await customer(pl, "Wait Works", "business"), acct = await open(pl, who, "checking", 100_000);
  const out = async (name: string): Promise<number> => (await get(pl, "cash-plan")).scenarios.find((x: { name: string }) => x.name === name).totalOut;
  const base = await out("Base"), moderate = await out("Moderate bad time"), rwa = (await get(pl, "spread")).full.rwa;
  const loan = (await ok<{ loan: string }>(pl, "lender", "loan.ask", { customer: who, purpose: "Machines", amount: 4_000_000, rate: "7", count: 24, dueDay: 1 })).loan;
  await ok(pl, "boss", "loan.decide", { loan, yes: true });
  assert.equal(await out("Base") - base, 4_000_000);
  assert.equal(await out("Moderate bad time") - moderate, 4_000_000, "not drawn a second time");
  const spread = await get(pl, "spread");
  assert.deepEqual(spread.full.offBalance.filter((x: { id: string }) => x.id === loan).map((x: { unused: number; factor: number; amount: number }) => [x.unused, x.factor, x.amount]), [[4_000_000, 50, 2_000_000]]);
  assert.equal(spread.full.rwa - rwa, 2_000_000);
  assert.ok(spread.largestBorrowers.some((x: { name: string; amount: number }) => x.name === "Wait Works" && x.amount === 4_000_000));
  assert.ok((await get(pl, "cash-plan")).upcoming.some((x: { what: string; amount: number }) => x.what === `Loan ${loan}: approved, not paid out yet` && x.amount === 4_000_000));

  const { vendor, request } = await ok<{ vendor: string; request: string }>(pl, "office", "vendor.add", { name: "Ink Shop", routing: routing("99000021"), account: "123456789" });
  await ok(pl, "boss", "vendor.ok", { vendor, request });
  const bill = (await ok<{ bill: string }>(pl, "office", "bill.add", { vendor, number: "7", amount: 250_000, line: (await one<{ code: string }>(pl.pool, "select code from gl where grp = 'cost' and active order by code limit 1"))!.code, due: addDays(await dayOf(pl), 20) })).bill;
  assert.equal(await out("Base") - base, 4_250_000);
  await ok(pl, "office", "bill.pay", { bill, how: "transfer" });
  assert.equal(await out("Base") - base, 4_000_000, "a paid bill is not counted");

  const pay = await ok<{ request: string }>(pl, "office", "payroll.person", { id: "P-90", title: "Clerk", yearly: 2_400_000, heldPercent: "20" });
  await ok(pl, "boss", "payroll.person.ok", { request: pay.request });
  const start = await dayOf(pl);
  assert.equal(start, "2026-09-25");
  // From the second half of September to the first half of the next September: 24 half months of $1,000.
  const withPay = await out("Base");
  assert.equal(withPay - base - 4_000_000, 2_400_000);
  const run = await ok<{ request: string }>(pl, "office", "payroll.run", { period: "2026-09-2" });
  assert.equal(await out("Base"), withPay, "a run that waits is the same half month");
  await ok(pl, "boss", "payroll.run.ok", { request: run.request });
  assert.equal(await out("Base") - base - 4_000_000, 2_300_000 + 20_000, "23 half months, and the tax held from the one that was paid");
});

test("M3: a bank check sold and not paid yet is money out in the cash plan, the day after, once; a voided one is gone", async () => {
  const who = await customer(pl, "Check Cara"), acct = await open(pl, who, "checking", 100_000);
  const sold = await ok<{ check: string }>(pl, "teller", "bankcheck.sell", { kind: "bank_check", amount: 50_000, from: acct, payee: "Landlord", buyer: who });
  const what = `Bank check ${sold.check}: sold, not cashed yet`, next = addDays(await dayOf(pl), 1);
  const mine = async (): Promise<{ day: string; amount: number }[]> => (await get(pl, "cash-plan")).upcoming.filter((x: { what: string }) => x.what === what);
  assert.deepEqual((await mine()).map((x) => [x.day, x.amount]), [[next, 50_000]], "one line, the day after, the sold amount");
  await ok(pl, "teller", "bankcheck.void", { number: sold.check, why: "Test" });
  assert.deepEqual(await mine(), [], "a check that is no longer open is not counted");
});
test("O5: a waived line fee follows the person's own limit and the second person's limit", async () => {
  const who = await customer(pl, "Fee Fern", "person"), acct = await open(pl, who, "checking", 100);
  const id = await line(pl, who, "overdraft", 300_000, { deposit: acct, months: 24, lateFee: 6000 });
  await ok(pl, "teller", "line.draw", { line: id, amount: 200_000, to: "cash" });
  await until(pl, "2026-12-20");
  assert.ok((await lineState(pl, id)).fees >= 6000);
  // By default every fee given back needs a second person. This test is about the limit of the person.
  await ok(pl, "boss", "fee.back-alone", { amount: 100_000 });
  assert.equal((await act(pl, "lender", "line.waive", { line: id, amount: 2000 })).status, "done");
  const over = await act(pl, "lender", "line.waive", { line: id, amount: 600 });
  assert.equal(over.status, "waiting", "more than the lender's $25 in one day");
  await pl.pool.query("insert into staff_limit (staff, what, amount) values ('boss', 'waive', 100)");
  await assert.rejects(answer(pl, "boss", over.key), /above your limit/);
  assert.equal((await answer(pl, "boss2", over.key)).status, "done");
});

/** Commands that give money out or take off a fee, and what holds one person back. */
const HELD_BY: Record<string, string> = {
  "bankcheck.pay": "the money was set aside when the check was sold, and the amount must match the check",
  "payroll.run.ok": "it is itself the second person's yes to a payroll that another person asked for",
  "payroll.run": "asks only; a second person approves",
  "payroll.person": "asks only; a second person approves",
  "payroll.person.ok": "changes pay, pays nothing",
  "loan.autopay": "sets up payments from the borrower's own account",
};
/** These match the words but move no money. */
const NO_MONEY = ["alert.take", "fraud.take", "papers.again", "col.claim", "promise.add", "bureau.send", "card.chargeback.send", "letter.send", "letter.send-all", "statement.send", "statement.send-all", "key.back", "visitor.out", "packet.send", "cecl.draw", "parent.send", "apply.take", "order.levy"];

test("O5: every command that gives money or takes off a fee is known to a limit", async () => {
  const words = /waive|give .*back|refund|surplus|forgive|take off|payroll|\bpay\b|payout|pay out|\.pay\b|\.draw\b|\.fund\b|\.send\b|send (a )?(wire|instant|money)|take money|\.out\b|\.take\b|\.claim\b|\.back\b|dividend|cash\.out/i;
  const unknown = Object.entries(COMMANDS).filter(([k, d]) => words.test(`${k} ${d.title}`) && !d.second && !HELD_BY[k] && !NO_MONEY.includes(k)).map(([k]) => k);
  assert.deepEqual(unknown, [], "a new command that gives money needs a second-person rule, or a reason here");
  // Taking off a late fee counts against the limit of the person who says yes too.
  const none = { query: async () => ({ rows: [] }) } as never;
  const waivers = Object.keys(COMMANDS).filter((k) => /waive/.test(k));
  assert.deepEqual(waivers, ["loan.waive", "line.waive"]);
  for (const k of waivers) assert.deepEqual(await neededBy(none, k, { amount: 5 }), { what: "waive", amount: 5 }, k);
});

/** A business loan and a business line that one machine protects, the loan's claim written first. */
async function shared(x: Bank, name: string): Promise<{ loan: string; line: string; thing: number; acct: string }> {
  const who = await customer(x, name, "business"), acct = await open(x, who, "checking", 10_000);
  const loan = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Machines", amount: 2_000_000, rate: "7", count: 24, dueDay: 1 })).loan;
  const thing = (await ok<{ collateral: number }>(x, "lender", "col.add", { loan, kind: "machine", what: "Press", value: 5_000_000, valuedBy: "Pretend Appraisers", claimNo: "UCC-1" })).collateral;
  await ok(x, "boss", "loan.decide", { loan, yes: true });
  await papersDone(x, loan); await ok(x, "lender", "loan.fund", { loan, to: acct });
  const id = await line(x, who, "business", 500_000);
  await ok(x, "lender", "col.pledge", { collateral: thing, loan: id });
  await ok(x, "teller", "line.draw", { line: id, amount: 200_000, to: acct });
  await ok(x, "teller", "cash.out", { deposit: acct, amount: await x.pool.query("select -balance::bigint n from acct where id = $1", [acct]).then((r) => Number(r.rows[0].n)) });
  await until(x, addDays(await dayOf(x), 75));
  return { loan, line: id, thing, acct };
}
const loanRow = async (x: Bank, id: string): Promise<{ status: string; state: LoanState }> => (await one<{ status: string; state: LoanState }>(x.pool, "select status, state from loan where id = $1", [id]))!;

test("review 1 and 4: money of a sold thing pays every debt it secures first, and its line stays frozen for good", async () => {
  const s = await shared(re, "Press One");
  await ok(re, "lender", "repo.step", { loan: s.line, step: "order" });
  await ok(re, "lender", "repo.step", { loan: s.line, step: "taken" });
  const notice = await ok<{ earliest_sale: string }>(re, "lender", "repo.step", { loan: s.line, step: "notice" });
  await until(re, notice.earliest_sale);
  const owedLoan = payoff((await loanRow(re, s.loan)).state), owedLine = linePayoff(await lineState(re, s.line));
  const sale = await ok<{ surplus: number; paid: { id: string; amount: number }[] }>(re, "lender", "repo.step", { loan: s.line, step: "sale", payee: "Buyer Bob", proceeds: 3_000_000 });
  assert.deepEqual(sale.paid, [{ id: s.loan, amount: owedLoan }, { id: s.line, amount: owedLine }]);
  assert.equal(sale.surplus, 3_000_000 - owedLoan - owedLine);
  assert.equal((await loanRow(re, s.loan)).status, "paid");
  await refused(re, "lender", "line.freeze", { line: s.line, on: false }, /stays frozen/);
  assert.ok((await one<{ released: string | null }>(re.pool, "select released::text released from collateral where id = $1", [s.thing]))!.released);
  await clean(re);

  // Taking the property back follows the same order. The value is not enough for both: the line, second, gets the rest.
  const t = await shared(re, "Press Two");
  const first = payoff((await loanRow(re, t.loan)).state);
  const took = await ok<{ surplus: number; recovered: number }>(re, "lender", "taken.take", { loan: t.line, kind: "other", what: "Press", value: first + 50_000 });
  assert.equal(took.recovered, 50_000); assert.equal(took.surplus, 0);
  assert.equal((await loanRow(re, t.loan)).status, "paid");
  await refused(re, "lender", "line.freeze", { line: t.line, on: false }, /not open|stays frozen/);
  await clean(re);
});

test("review 2 and 3: a house never goes through the repossession steps, and a written-off consumer line can still get its cure notice", async () => {
  const x = re2;
    const who = await customer(x, "Hugo House", "person", { address: "4 Mesa Street, Vista Verde" }), acct = await open(x, who, "checking", 10_000);
    const index = (await ok<{ index: string }>(x, "lender", "index.add", { name: "Test rate", source: "Made up" })).index;
    await ok(x, "office", "index.value", { index, day: await dayOf(x), value: "6" });
    const home = await line(x, who, "home", 5_000_000, { index, margin: "1", maxRate: "12" });
    await ok(x, "teller", "line.draw", { line: home, amount: 1_000_000, to: acct });
    await ok(x, "teller", "cash.out", { deposit: acct, amount: 1_010_000 });
    const other = await customer(x, "Lou Lost", "person"), oacct = await open(x, other, "checking", 10_000);
    const od = await line(x, other, "overdraft", 300_000, { deposit: oacct, months: 24 });
    await ok(x, "teller", "line.draw", { line: od, amount: 200_000, to: "cash" });
    await until(x, addDays(await dayOf(x), 75));
    await refused(x, "lender", "repo.step", { loan: home, step: "order", note: "The house" }, /public trustee/);
    await ok(x, "lender", "line.lose", { line: od, why: "Gone" });
    await refused(x, "lender", "taken.take", { loan: od, kind: "other", what: "Boat", value: 50_000 }, /cure first/);
    const cure = await ok<{ amount: number; deadline: string }>(x, "lender", "collect.cure", { loan: od });
    assert.ok(cure.amount > 0);
    await until(x, cure.deadline);
    await ok(x, "lender", "taken.take", { loan: od, kind: "other", what: "Boat", value: 50_000 });
    await clean(x);
});

test("review 5 and 6: a building loan goes out over its building months at the typed share, and a check not cashed still goes out", async () => {
  const x = re3;
    const base = async (): Promise<{ totalOut: number; buckets: { days: { out: number } } }> => (await get(x, "cash-plan")).scenarios[0];
    const who = await customer(x, "Barn Co", "business"), was = await base();
    const loan = (await ok<{ loan: string }>(x, "lender", "loan.ask", { customer: who, purpose: "Barn", amount: 4_000_000, rate: "7", count: 24, dueDay: 1, plan: { kind: "build", months: 9 } })).loan;
    await ok(x, "boss", "loan.decide", { loan, yes: true });
    assert.equal((await base()).totalOut - was.totalOut, 4_000_000);
    assert.equal((await base()).buckets.days.out, was.buckets.days.out, "nothing goes out this week");
    await ok(x, "boss", "cecl.draw", { lines: 50, building: 50, reason: "Half is used in the year" });
    assert.equal((await base()).totalOut - was.totalOut, 2_000_000);

    const { vendor, request } = await ok<{ vendor: string; request: string }>(x, "office", "vendor.add", { name: "Ink Shop", routing: routing("99000021"), account: "123456789" });
    await ok(x, "boss", "vendor.ok", { vendor, request });
    const code = (await one<{ code: string }>(x.pool, "select code from gl where grp = 'cost' and active order by code limit 1"))!.code;
    const bill = (await ok<{ bill: string }>(x, "office", "bill.add", { vendor, number: "9", amount: 70_000, line: code, due: await dayOf(x) })).bill;
    await ok(x, "office", "bill.pay", { bill, how: "check" });
    assert.equal((await base()).totalOut - was.totalOut, 2_070_000, "the check is not cashed yet");
    await ok(x, "office", "bill.cashed", { bill });
    assert.equal((await base()).totalOut - was.totalOut, 2_000_000);
});

test("review open point: giving a fee back needs a yes from a person whose limit covers it", async () => {
  const who = await customer(re, "Fee Flo", "person"), acct = await open(re, who, "checking", 10_000);
  const from = addDays(await dayOf(re), 200);
  await ok(re, "boss", "fee.set", { product: "checking", kind: "copy", from, amount: 500 });
  await until(re, from);
  await ok(re, "teller", "fee.charge", { deposit: acct, kind: "copy", about: "Copies" });
  const fee = (await one<{ id: number }>(re.pool, "select id::int id from fee_taken where deposit = $1", [acct]))!.id;
  const asked = await act(re, "teller", "fee.back", { fee, why: "Our mistake" });
  assert.equal(asked.status, "waiting");
  await re.pool.query("insert into staff_limit (staff, what, amount) values ('boss', 'waive', 1)");
  await assert.rejects(answer(re, "boss", asked.key), /above your limit/);
  assert.equal((await answer(re, "boss2", asked.key)).status, "done");
});
