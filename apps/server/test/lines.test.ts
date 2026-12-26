// Credit lines count in every part that looks after loans: collections, grades, the credit bureaus, the risk figures,
// tax forms, lending by place, the audit packet, the activity report, the board paper and the owner report.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { linePastDue, lineDaysLate } from "@cb/engine";
import type { LineState } from "@cb/engine";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { AREAS } from "../src/registry.ts";
import { buildServer } from "../src/server.ts";
import { sha256 } from "../src/secrets.ts";
import { standing } from "../src/standing.ts";
import { callList } from "../src/areas/loancare/collect.ts";
import { gradeRows } from "../src/areas/loancare/grades.ts";
import { bal, bank, clean, customer, dayOf, ok, open, refused, until } from "./helpers.ts";

let b: Bank, np: Bank;
let app: ReturnType<typeof buildServer>;
before(async () => {
  [b, np] = await Promise.all([bank("lines", "bank", "2026-10-01"), bank("linesnpo", "npo", "2026-10-01")]);
  app = buildServer(new Map([[b.id, b], [np.id, np]]), { web: "/nowhere" });
});
after(async () => { await app.close(); for (const x of [b, np]) await x.pool.end(); });

const session = async (x: Bank, staff: string): Promise<string> => { const t = randomUUID(); await x.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_${x.id}=${t}`; };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const get = async (x: Bank, path: string, staff = "auditor"): Promise<any> => { const r = await app.inject({ url: `/api/${x.id}/${path}`, headers: { cookie: await session(x, staff) } }); assert.equal(r.statusCode, 200, `${path}: ${r.body}`); return r.headers["content-type"]?.toString().startsWith("application/json") ? r.json() : r.body; };
const report = async (x: Bank, area: string, name: string, from: string, to: string): Promise<{ rows: unknown[][] }> => AREAS.find((a) => a.id === area)!.reports![name]!.run(x.pool, x, from, to) as Promise<{ rows: unknown[][] }>;
const lineState = async (x: Bank, id: string): Promise<LineState> => (await one<{ state: LineState }>(x.pool, "select state from credit_line where id = $1", [id]))!.state;
async function line(x: Bank, who: string, kind: string, limit: number, more: object = {}): Promise<string> {
  const id = (await ok<{ line: string }>(x, "lender", "line.ask", { customer: who, kind, purpose: kind === "home" ? "Repairs" : kind === "business" ? "Business" : "Cover", limit, months: 60, ...(kind === "home" ? {} : { rate: "9" }), ...more })).line;
  await ok(x, "boss", "line.decide", { line: id, yes: true });
  return id;
}

test("a home line, a business line and an overdraft line are counted in every part", async () => {
  const index = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Test rate", source: "Made up" })).index;
  await ok(b, "office", "index.value", { index, day: "2026-10-01", value: "6" });
  const hw = await customer(b, "Hana Home", "person", { address: "12 Mesa Street, Vista Verde" }), ha = await open(b, hw, "checking", 2_000_000);
  const bw = await customer(b, "Bolt Works", "business"), ba = await open(b, bw, "checking", 2_000_000);
  const ow = await customer(b, "Otto Over", "person"), oa = await open(b, ow, "checking", 10_000);
  const lw = await customer(b, "Lost Goods", "business"), la = await open(b, lw, "checking", 10_000);
  await ok(b, "admin", "staff.link", { staff: "office", customer: ow });
  const home = await line(b, hw, "home", 15_000_000, { index, margin: "1", maxRate: "12" });
  const biz = await line(b, bw, "business", 10_000_000);
  const od = await line(b, ow, "overdraft", 300_000, { deposit: oa, months: 24 });
  const lost = await line(b, lw, "business", 200_000);
  await ok(b, "teller", "line.draw", { line: home, amount: 10_000_000, to: ha });
  await ok(b, "teller", "line.draw", { line: biz, amount: 5_000_000, to: ba });
  await ok(b, "teller", "line.draw", { line: od, amount: 200_000, to: oa });
  await ok(b, "teller", "line.draw", { line: lost, amount: 200_000, to: la });
  await ok(b, "lender", "line.lose", { line: lost, why: "Gone" });
  // A building loan with nothing drawn yet is a promise too.
  const build = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: bw, purpose: "Barn", amount: 4_000_000, rate: "7", count: 24, dueDay: 1, plan: { kind: "build", months: 9 } })).loan;
  await ok(b, "boss", "loan.decide", { loan: build, yes: true });
  await ok(b, "lender", "build.budget", { loan: build, items: [{ what: "All", amount: 4_000_000 }] });
  await ok(b, "lender", "loan.fund", { loan: build, to: ba });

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
  assert.ok(cure.amount >= linePastDue(odState));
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
  assert.equal(bureau(od)[3], "71"); assert.equal(bureau(lost)[3], "97"); assert.equal(bureau(biz)[4], "1");

  // M1: the full risk test.
  const spread = await get(b, "spread"), full = spread.full;
  const cls = (c: string): number => full.exposures.filter((x: { cls: string }) => x.cls === c).reduce((n: number, x: { amount: number }) => n + x.amount, 0);
  assert.equal(cls("loan_residential"), P.home); assert.equal(cls("loan_commercial"), P.biz); assert.equal(cls("loan_consumer"), P.od);
  const off = Object.fromEntries(full.offBalance.map((x: { id: string; unused: number; factor: number; amount: number }) => [x.id, [x.unused, x.factor, x.amount]]));
  const unused = { home: 15_000_000 - P.home, biz: 10_000_000 - P.biz, od: 300_000 - P.od };
  assert.deepEqual(off[home], [unused.home, 0, 0]); assert.deepEqual(off[od], [unused.od, 0, 0]);
  assert.deepEqual(off[biz], [unused.biz, 50, Math.round(unused.biz / 2)]); assert.deepEqual(off[build], [4_000_000, 50, 2_000_000]);
  const weight: Record<string, number> = { cash: 0, govt: 0, depository: 20, muni: 20, loan_residential: 50 };
  const onBooks = full.exposures.reduce((n: number, x: { cls: string; amount: number }) => n + (x.amount * (weight[x.cls] ?? 100)) / 100, 0);
  assert.ok(Math.abs(full.rwa - onBooks - Math.round(unused.biz / 2) - 2_000_000) <= 1, "the promises are weighed");

  // M7 and Q1: shares and largest borrowers.
  assert.equal(spread.totalLoans, drawn);
  assert.equal(spread.purposes.reduce((n: number, x: { amount: number }) => n + x.amount, 0), drawn);
  assert.equal(spread.places.reduce((n: number, x: { amount: number }) => n + x.amount, 0), drawn);
  assert.equal(spread.largestBorrowers.find((x: { name: string }) => x.name === "Bolt Works").amount, 10_000_000 + 4_000_000);
  assert.equal(spread.businessLoans, P.biz);

  // M3: payments of the lines come in, and money is taken from promises in the bad cases.
  const plan = await get(b, "cash-plan");
  assert.ok(plan.scenarios[0].totalIn >= P.od, "the overdraft line ends within two years, the business line pays each month");
  assert.ok(plan.scenarios[0].totalIn > 1_000_000);
  const severe = plan.scenarios[2].totalOut;
  await ok(b, "boss", "cash.assume", { ...plan.assumptions.value, severeDraw: 0 });
  const promises = unused.home + unused.biz + unused.od + 4_000_000;
  assert.ok(Math.abs(severe - (await get(b, "cash-plan")).scenarios[2].totalOut - Math.round(promises * 0.3)) <= 3, "30% of the promises");

  // M4: the lines are in the rate what-if, and the floating one changes next month.
  const what = await get(b, "rates-what-if"), item = (id: string) => what.repricing.find((x: { name: string }) => x.name === id);
  assert.equal(item(home).balance, P.home); assert.equal(item(home).matures, "2027-02-01"); assert.equal(item(biz).balance, P.biz); assert.equal(item(od).balance, P.od);

  // M6: money set aside for bad loans.
  const cecl = await get(b, "loss-money"), aside = (id: string) => cecl.rows.find((x: { loan: string }) => x.loan === id);
  assert.equal(aside(home).principal, P.home); assert.equal(aside(biz).principal, P.biz); assert.equal(aside(od).principal, P.od); assert.ok(aside(od).individual);
  assert.equal(aside(`${biz} unused`).principal, Math.round(unused.biz / 2)); assert.equal(aside(`${build} unused`).principal, 2_000_000);
  assert.equal(aside(`${home} unused`), undefined);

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
  assert.equal((await get(b, "board/now", "boss")).lateLoans, 1);

  // I10 again: after 90 days the grade goes down by itself, and tasks name the line.
  await until(b, "2027-02-26", pay);
  assert.equal((await gradeRows(b.pool, await dayOf(b))).find((x) => x.loan === od)!.grade, 6);
  const tasks = (await many<{ text: string }>(b.pool, "select text from task where area in ('grade', 'paper')")).map((x) => x.text);
  assert.ok(tasks.includes(`Yearly review of credit line ${home}`)); assert.ok(tasks.includes(`Missing paper for credit line ${biz}: Tax return`));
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
  await clean(np);
});
