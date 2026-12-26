import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { addDays, addMonths, advance, daysLate, openLoan, payoff, schedule } from "@cb/engine";
import type { Cents, Day, LoanState, LoanTerms } from "@cb/engine";
import { many, one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { closeDay } from "../src/close.ts";
import { getLoan, moveLoan } from "../src/loans.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { escrowProof } from "../src/areas/loancare/escrow.ts";
import { callList } from "../src/areas/loancare/collect.ts";
import { gradeRows } from "../src/areas/loancare/grades.ts";
import { room } from "../src/areas/loancare/setoff.ts";
import { takenProof } from "../src/areas/loancare/taken.ts";
import { act, answer, bal, bank, clean, customer, dayOf, ok, open, refused } from "./helpers.ts";

let bf: Bank, bl: Bank, bh: Bank, bc: Bank, bt: Bank, be: Bank, bs: Bank, bs2: Bank, bset: Bank, by: Bank;
const ALL: Bank[] = [];

before(async () => {
  [bf, bl, bh, bc, bt, be, bs, bs2, bset, by] = await Promise.all([
    bank("lcf", "bank", "2026-10-10"), bank("lcl", "bank", "2026-10-15"), bank("lch", "bank", "2026-10-15"),
    bank("lcc", "bank", "2026-10-31"), bank("lct", "bank", "2026-10-15"), bank("lce", "bank", "2026-10-30"),
    bank("lcs", "bank", "2026-12-29"), bank("lcs2", "bank", "2026-12-29"), bank("lcso", "bank", "2026-10-15"), bank("lcy", "bank", "2026-12-10"),
  ]);
  ALL.push(bf, bl, bh, bc, bt, be, bs, bs2, bset, by);
});
after(async () => { for (const b of ALL) { await b.pool.end(); } });

const closeDays = async (b: Bank, to: Day): Promise<void> => {
  for (let d = await dayOf(b); d < to; d = await dayOf(b)) await tx(b.pool, (q) => closeDay({ q, bank: b, day: d, staff: "system", command: null }));
};
/** A loan that came from the old system, already advanced to today. It can be late or current. */
const oldLoan = async (b: Bank, x: { customer: string; purpose?: string; principal?: number; rate?: string; count?: number; firstDue: Day; dueDay?: number; autopay?: string | null }): Promise<string> => tx(b.pool, async (q) => {
  const day = (await one<{ day: Day }>(q, "select day from bank_day"))!.day;
  const firstDue = x.firstDue, dueDay = x.dueDay ?? Number(firstDue.slice(8, 10)), principal = x.principal ?? 1_000_000, rate = x.rate ?? "6";
  const before = addMonths(firstDue, -1, dueDay), start = before <= day ? before : day;
  const terms: LoanTerms = { principal, rate, basis: "actual/365", start, firstDue, count: x.count ?? 36, dueDay, lateFee: 2500, graceDays: 15, order: ["interest", "principal", "fees"] };
  const n = (await one<{ no: number }>(q, "select nextval('loan_no') no"))!.no, id = `L-${String(n).padStart(4, "0")}`;
  await q.query("insert into acct (id, gl) values ($1, '1200')", [id]);
  await q.query("insert into loan (id, customer, purpose, status, terms, apr, autopay, asked, own_part, weights) values ($1,$2,$3,'approved',$4,$5,$6,$7,$8,$9)", [id, x.customer, x.purpose ?? "Shop", terms, rate, x.autopay ?? null, day, principal, JSON.stringify([principal])]);
  const c = { q, bank: b, day, staff: "system", command: null };
  await moveLoan(c, await getLoan(c, id), advance(terms, openLoan(terms), day), "1005", { kind: "loan-in", memo: `Loan ${id} came from the old system` });
  return id;
});
/** Runs a command and approves it as the second person when it waits. */
const tried = async (b: Bank, who: "teller" | "lender" | "boss" | "office", type: string, input: object) => { let o = await act(b, who, type, input); if (o.status === "waiting") o = await answer(b, "boss2", o.key); return o; };
const stateOf = async (b: Bank, loan: string): Promise<LoanState & { owed: LoanState["owed"] }> => (await one<{ s: LoanState & { owed: LoanState["owed"] } }>(b.pool, "select state || jsonb_build_object('owed', owed) s from loan where id = $1", [loan]))!.s;

let bfLoan = "", bfHome = "", bfFile = 0, blFresh = "";

test("bills: a bill before each due day, a home loan statement with 12 CFR 1026.41, once only", async () => {
  const c = await customer(bf, "Bill Person"), acct = await open(bf, c, "checking", 20_000_000);
  assert.ok(acct);
  const l = (await ok<{ loan: string }>(bf, "lender", "loan.ask", { customer: c, purpose: "Shop", amount: 10_000_000, rate: "6", count: 60, dueDay: 1 })).loan;
  await ok(bf, "boss", "loan.decide", { loan: l, yes: true });
  await ok(bf, "lender", "loan.fund", { loan: l, to: "cash" });
  bfLoan = l;
  await ok(bf, "teller", "bill.set", { loan: l, days: 20 });
  const h = (await ok<{ loan: string }>(bf, "lender", "loan.ask", { customer: c, purpose: "Home", amount: 20_000_000, rate: "6", count: 120, dueDay: 1 })).loan;
  await ok(bf, "boss", "loan.decide", { loan: h, yes: true });
  await ok(bf, "lender", "loan.fund", { loan: h, to: "cash" });
  bfHome = h;
  await closeDays(bf, "2026-10-17");
  const billL = await one<{ due: Day; day: Day; amount: Cents; letter: number }>(bf.pool, "select due, day, amount, letter from loan_bill where loan = $1", [l]);
  assert.equal(billL?.due, "2026-11-01");
  assert.equal(billL?.day, "2026-10-12", "20 days before the due day");
  const termsL = (await one<{ terms: LoanTerms }>(bf.pool, "select terms from loan where id = $1", [l]))!.terms;
  const first = schedule(termsL).rows[0]!;
  assert.equal(billL?.amount, first.principal + first.interest);
  const letterL = await one<{ body: string; kind: string }>(bf.pool, "select body, kind from letter where id = $1", [billL!.letter]);
  assert.equal(letterL?.kind, "bill");
  assert.match(letterL!.body, /Amount due: \$[\d,]+\.\d\d/);
  await closeDays(bf, "2026-10-18");
  assert.equal((await many(bf.pool, "select 1 from loan_bill where loan = $1", [l])).length, 1, "no second bill for the same due day");
  const billH = await one<{ due: Day; day: Day; letter: number }>(bf.pool, "select due, day, letter from loan_bill where loan = $1", [h]);
  assert.equal(billH?.due, "2026-11-01");
  assert.equal(billH?.day, "2026-10-17", "15 days before the due day by default");
  const letterH = await one<{ body: string }>(bf.pool, "select body from letter where id = $1", [billH!.letter]);
  for (const part of ["12 CFR 1026.41", "Small servicer", "AMOUNT DUE", "Explanation of amount due", "Past payment breakdown", "Transaction activity", "Account information", "outstanding principal", "prepayment penalty", "5,000 or fewer"]) assert.ok(letterH!.body.includes(part), part);
});

test("payoff letter for a later day adds interest for each day; letters for each change", async () => {
  const r = await ok<{ letter: number; today: Cents; chosen: Cents; perDay: Cents }>(bf, "teller", "loan.payoffLetter", { loan: bfHome, on: "2026-11-10" });
  assert.ok(r.perDay > 0);
  assert.ok(r.chosen > r.today);
  const body = (await one<{ body: string }>(bf.pool, "select body from letter where id = $1", [r.letter]))!.body;
  assert.ok(body.includes("2026-11-10:"));
  assert.ok(body.includes("2026-10-19:"));
  const days = body.split("\n").filter((x) => /^\d{4}-\d{2}-\d{2}: \$/.test(x));
  assert.equal(days.length, 24, "today (Oct 18) plus 23 later days");
  await refused(bf, "teller", "loan.payoffLetter", { loan: bfHome, on: "2026-10-01" }, /today or a later day/);
  await refused(bf, "teller", "loan.payoffLetter", { loan: bfHome, on: "2028-01-01" }, /within one year/);
  await ok(bf, "lender", "loan.rate", { loan: bfLoan, rate: "5.5" });
  await closeDays(bf, "2026-10-19");
  const made = await many<{ n: number; letter: number }>(bf.pool, "select n, letter from loan_change_letter where loan = $1", [bfLoan]);
  assert.equal(made.length, 1);
  const l = await one<{ kind: string; body: string }>(bf.pool, "select kind, body from letter where id = $1", [made[0]!.letter]);
  assert.equal(l?.kind, "change");
  assert.match(l!.body, /5\.5%/);
  await closeDays(bf, "2026-10-20");
  assert.equal((await many(bf.pool, "select 1 from loan_change_letter where loan = $1", [bfLoan])).length, 1, "no second letter for the same change");
});

test("grades: 1 to 8, history, second person for a better grade, watch list, yearly review, papers, old statements", async () => {
  const first = await act(bf, "lender", "grade.set", { loan: bfLoan, grade: 3, reason: "Pays on time" });
  assert.equal(first.status, "done");
  assert.equal((await act(bf, "lender", "grade.set", { loan: bfLoan, grade: 4, reason: "A little slow" })).status, "done");
  const up = await act(bf, "lender", "grade.set", { loan: bfLoan, grade: 2, reason: "Better now" });
  assert.equal(up.status, "waiting");
  assert.match(up.why ?? "", /second person/);
  assert.equal((await answer(bf, "boss2", up.key)).status, "done");
  await assert.rejects(act(bf, "teller", "grade.set", { loan: bfLoan, grade: 2, reason: "Teller cannot" }), /job does not include/);
  assert.equal((await act(bf, "lender", "grade.set", { loan: bfLoan, grade: 5, reason: "Some bills late" })).status, "done");
  const hist = await many<{ grade: number; reason: string }>(bf.pool, "select grade, reason from loan_grade where loan = $1 order by id desc", [bfLoan]);
  assert.deepEqual(hist.map((h) => h.grade), [5, 2, 4, 3]);
  const d = await dayOf(bf), rows = await gradeRows(bf.pool, d);
  assert.equal(rows.find((x) => x.loan === bfLoan)?.grade, 5);
  assert.ok(rows.find((x) => x.loan === bfLoan && x.grade! >= 4));
  await ok(bf, "boss", "grade.limit", { amount: 500_000 });
  const c2 = await customer(bf, "Grade Gus");
  const l2 = await oldLoan(bf, { customer: c2, purpose: "Shop", principal: 10_000_000, firstDue: "2026-11-15", dueDay: 15 });
  await closeDays(bf, addDays(d, 1));
  const rev = await one<{ text: string; due: Day }>(bf.pool, "select text, due from task where area = 'grade' and about = $1 and done is null", [l2]);
  assert.equal(rev?.text, `Yearly review of loan ${l2}`);
  await ok(bf, "lender", "paper.need", { loan: l2, name: "Yearly financial statement", kind: "financial" });
  const day2 = await dayOf(bf);
  await closeDays(bf, addDays(day2, 1));
  const miss = await one<{ text: string; area: string }>(bf.pool, "select text, area from task where area = 'paper' and about = $1 and done is null", [l2]);
  assert.match(miss?.text ?? "", /Missing paper for loan /);
  const paper = await one<{ id: number }>(bf.pool, "select id from loan_paper where loan = $1 and missing", [l2]);
  await ok(bf, "lender", "paper.get", { paper: paper!.id, asOf: "2025-01-01" });
  const day3 = await dayOf(bf);
  await closeDays(bf, addDays(day3, 1));
  const old = await one<{ text: string }>(bf.pool, "select text from task where area = 'paper' and about = $1 and done is null order by id desc limit 1", [l2]);
  assert.match(old?.text ?? "", /New financial statement/);
  const rows2 = await gradeRows(bf.pool, await dayOf(bf));
  assert.equal(rows2.find((x) => x.loan === l2)?.oldFinancial, "2025-01-01");
  assert.equal((await act(bf, "lender", "grade.set", { loan: l2, grade: 3, reason: "Good history" })).status, "done");
  assert.equal(await one(bf.pool, "select done from task where area = 'grade' and about = $1 order by id desc limit 1", [l2]).then((x) => (x as { done: Day | null } | undefined)?.done !== null), true, "review task finished by the grade");
});

test("collections: call list, notes with warnings, promises kept or broken, letters at 10, 30, 60 days", async () => {
  const a = await customer(bl, "Late Ann"), b = await customer(bl, "Business Bob", "business");
  const lateA = await oldLoan(bl, { customer: a, purpose: "Car", firstDue: "2026-08-01", dueDay: 1 }); // 75 days late on 2026-10-15
  const lateB = await oldLoan(bl, { customer: b, purpose: "Truck", firstDue: "2026-08-01", dueDay: 1 });
  blFresh = await oldLoan(bl, { customer: a, purpose: "Shop", principal: 500_000, firstDue: "2026-10-10", dueDay: 10 }); // 5 days late
  const home = await oldLoan(bl, { customer: a, purpose: "Home", principal: 5_000_000, count: 240, firstDue: "2026-09-01", dueDay: 1 }); // 44 days late
  const rows = (await callList(bl.pool, "2026-10-15")).filter((r) => [lateA, lateB, home].includes(r.loan));
  assert.equal(rows[0]?.loan, lateA, "days late sorts first");
  assert.ok(rows[0]!.daysLate >= 75);
  assert.equal(rows.find((r) => r.loan === home)?.home, true);
  await refused(bl, "lender", "collect.owner", { loan: lateA, owner: "nobody" }, /staff member/);
  await ok(bl, "lender", "collect.owner", { loan: lateA, owner: "lender" });
  const lateNight = await ok<{ warning: string | null }>(bl, "teller", "collect.note", { loan: lateA, kind: "call", time: "22:15", note: "Called late" });
  assert.match(lateNight.warning ?? "", /12 CFR 1006\.6/);
  const day = await ok<{ warning: string | null }>(bl, "teller", "collect.note", { loan: lateA, kind: "call", time: "10:00", note: "Called" });
  assert.equal(day.warning, null);
  for (let i = 0; i < 5; i++) await ok(bl, "teller", "collect.note", { loan: lateA, kind: "call", time: "10:05", note: "Called again" });
  const eighth = await ok<{ warning: string | null }>(bl, "teller", "collect.note", { loan: lateA, kind: "call", time: "10:10", note: "Too many calls" });
  assert.match(eighth.warning ?? "", /12 CFR 1006\.14/);
  await ok(bl, "teller", "promise.add", { loan: lateA, due: "2026-10-15", amount: 10_000 });
  await ok(bl, "teller", "loan.pay", { loan: lateA, amount: 10_000, from: "cash" });
  await ok(bl, "teller", "promise.add", { loan: lateB, due: "2026-10-15", amount: 50_000 });
  await closeDays(bl, "2026-10-16");
  assert.equal((await one<{ status: string }>(bl.pool, "select status from promise where loan = $1", [lateA]))?.status, "kept");
  assert.equal((await one<{ status: string }>(bl.pool, "select status from promise where loan = $1", [lateB]))?.status, "broken");
  assert.ok(await one(bl.pool, "select 1 from task where area = 'collect' and about like 'promise:%' and done is null"), "broken promise makes a task");
  const kinds = await many<{ kind: string; day: Day }>(bl.pool, "select kind, day from collect_letter where loan = $1 order by kind", [lateA]);
  assert.deepEqual(kinds.map((k) => k.kind), ["10", "30", "60"]);
  assert.equal(kinds.find((k) => k.kind === "10")?.day, "2026-10-15", "all three letters on the first night, because this loan was already more than 60 days late");
  assert.equal((await many(bl.pool, "select 1 from collect_letter where loan = $1 and kind = '60'", [blFresh])).length, 0);
  const homeKinds = await many<{ kind: string }>(bl.pool, "select kind from collect_letter where loan = $1 order by kind", [home]);
  assert.ok(homeKinds.some((k) => k.kind === "early-call") && homeKinds.some((k) => k.kind === "early-notice"), "home loan early contact rules");
  const earlyLetter = await one<{ body: string; title: string }>(bl.pool, "select body, title from letter where kind = 'collect' and about = $1 and title like 'Early intervention%'", [home]);
  assert.ok(earlyLetter?.body.includes("small servicer") && earlyLetter.body.includes("5,000") && earlyLetter.body.includes("large servicers only"));
  assert.ok(await one(bl.pool, "select 1 from task where area = 'collect' and about = $1 and text like '%1024.39%'", [home]));
  await closeDays(bl, "2026-10-17");
  assert.equal((await many(bl.pool, "select 1 from collect_letter where loan = $1 and kind in ('10','30','60')", [lateA])).length, 3, "no second letters");
  const grades = await many<{ grade: number; reason: string }>(bl.pool, "select grade, reason from loan_grade where loan = $1", [lateA]);
  assert.equal(grades.length, 0, "not yet 90 days late");
});

test("automatic lower grade at 90 days late", async () => {
  const c = await customer(bl, "Very Late Vic");
  const l = await oldLoan(bl, { customer: c, purpose: "Car", firstDue: "2026-08-01", dueDay: 1 });
  await closeDays(bl, "2026-10-31"); // 91 days late on 2026-10-31
  const g = await one<{ grade: number; reason: string; by: string }>(bl.pool, "select grade, reason, by from loan_grade where loan = $1 order by id desc limit 1", [l]);
  assert.equal(g?.grade, 6);
  assert.match(g?.reason ?? "", /90 days late/);
  assert.equal(g?.by, "system");
  assert.equal((await one<{ status: string }>(bl.pool, "select status from loan where id = $1", [l]))?.status, "active");
  const fresh10 = await one<{ kind: string; day: Day }>(bl.pool, "select kind, day from collect_letter where loan = $1 and kind = '10'", [blFresh]);
  assert.equal(fresh10?.day, "2026-10-19", "the day-10 letter goes out on the night the loan first reaches 10 days late");
  assert.equal((await many(bl.pool, "select 1 from collect_letter where loan = $1 and kind in ('30','60')", [blFresh])).length, 0);
});

test("right to cure, repossession steps, legal steps and the lawyer", async () => {
  const a = await customer(bl, "Cure Carla"), b = await customer(bl, "Business Ben", "business");
  const l = await oldLoan(bl, { customer: a, purpose: "Car", firstDue: "2026-08-01", dueDay: 1 });
  const biz = await oldLoan(bl, { customer: b, purpose: "Truck", firstDue: "2026-08-01", dueDay: 1 });
  const fresh = await oldLoan(bl, { customer: a, purpose: "Shop", firstDue: "2026-10-25", dueDay: 25 });
  await refused(bl, "lender", "collect.cure", { loan: biz }, /consumers/);
  await refused(bl, "lender", "collect.cure", { loan: fresh }, /not 10 days late yet/);
  const cure = await ok<{ letter: number; deadline: Day; amount: Cents }>(bl, "lender", "collect.cure", { loan: l });
  assert.equal(cure.deadline, "2026-11-20", "20 days after the notice on 2026-10-31");
  const s = await stateOf(bl, l);
  assert.equal(cure.amount, s.owed.filter((o) => o.due < s.day).reduce((t, o) => t + (o.amount - o.paid), 0) + s.fees);
  const cureLetter = await one<{ body: string; kind: string }>(bl.pool, "select body, kind from letter where id = $1", [cure.letter]);
  assert.equal(cureLetter?.kind, "cure");
  assert.ok(cureLetter!.body.includes("C.R.S. 5-5-110") && cureLetter!.body.includes(cure.deadline));
  await ok(bl, "lender", "repo.step", { loan: l, step: "order", note: "2019 pickup" });
  await refused(bl, "lender", "repo.step", { loan: l, step: "taken" }, /right-to-cure notice gives the borrower until 2026-11-20/);
  await closeDays(bl, "2026-11-20");
  await ok(bl, "lender", "repo.step", { loan: l, step: "taken" });
  const notice = await ok<{ earliest_sale: Day; letter: number }>(bl, "lender", "repo.step", { loan: l, step: "notice" });
  assert.equal(notice.earliest_sale, "2026-11-30");
  const nLetter = await one<{ body: string }>(bl.pool, "select body from letter where id = $1", [notice.letter]);
  assert.ok(nLetter!.body.includes("4-9-610") && nLetter!.body.includes("4-9-611") && nLetter!.body.includes("2026-11-30"));
  await refused(bl, "lender", "repo.step", { loan: l, step: "sale", proceeds: 10_000 }, /Wait until 2026-11-30/);
  await closeDays(bl, "2026-11-30");
  const before = await stateOf(bl, l), sale = await ok<{ entry: number | null }>(bl, "lender", "repo.step", { loan: l, step: "sale", payee: "Buyer Bob", proceeds: 20_000 });
  assert.ok(sale.entry);
  const after = await stateOf(bl, l);
  assert.equal(payoff(before) - payoff(after), 20_000, "sale money paid on the loan");
  // Business loans need no right-to-cure notice.
  await ok(bl, "lender", "collect.legal", { loan: biz, stage: "lawsuit", note: "Filed" });
  await ok(bl, "lender", "collect.lawyer", { loan: biz, lawyer: "Practice Law Firm" });
  await refused(bl, "lender", "collect.legal", { loan: fresh, stage: "lawsuit" }, /right to cure/);
  const kase = await one<{ lawyer: string; legal_stage: string }>(bl.pool, "select lawyer, legal_stage from collect_case where loan = $1", [biz]);
  assert.equal(kase?.lawyer, "Practice Law Firm");
  assert.equal(kase?.legal_stage, "lawsuit");
  await clean(bl);
});

let bhOld = "", bhNew = "", bhExt = "", bhExtNew = "";

test("help: new terms pay off the old loan through GL-neutral steps; rate, more time, skipped payments, part forgiven", async () => {
  const c = await customer(bh, "Help Hannah");
  bhOld = await oldLoan(bh, { customer: c, purpose: "Car", principal: 1_000_000, rate: "8", count: 36, firstDue: "2026-08-01", dueDay: 1 });
  bhExt = await oldLoan(bh, { customer: c, purpose: "Shop", principal: 500_000, rate: "7", count: 24, firstDue: "2026-09-15", dueDay: 15 });
  await closeDays(bh, "2026-10-16");
  const no = await tried(bh, "lender", "help.terms", { loan: bhOld });
  assert.equal(no.status, "refused"); assert.match(no.error ?? "", /at least one change/);
  const high = await tried(bh, "lender", "help.terms", { loan: bhOld, rate: "9" });
  assert.equal(high.status, "refused"); assert.match(high.error ?? "", /lower rate/);
  const all = await tried(bh, "lender", "help.terms", { loan: bhOld, forgive: 100_000_000 });
  assert.equal(all.status, "refused"); assert.match(all.error ?? "", /whole loan/);
  // More time only on bhExt, and a second person must say yes.
  const extWait = await act(bh, "lender", "help.terms", { loan: bhExt, extendMonths: 6 });
  assert.equal(extWait.status, "waiting");
  await assert.rejects(answer(bh, "teller", extWait.key, true), /does not include/);
  const extBefore = await stateOf(bh, bhExt);
  const extDone = await answer(bh, "boss2", extWait.key, true);
  assert.equal(extDone.status, "done", extDone.error ?? "");
  const extRes = extDone.result as { newLoan: string; count: number; firstDue: Day; principal: Cents };
  bhExtNew = extRes.newLoan;
  assert.equal(extRes.count, extBefore.owed.filter((o) => o.amount > o.paid).length + 6);
  assert.equal((await one<{ status: string }>(bh.pool, "select status from loan where id = $1", [bhExt]))?.status, "paid");
  assert.equal(await bal(bh, bhExt), 0);
  // The full change on bhOld: a lower rate, more time, two skipped payments at the end and part forgiven.
  const s1 = await stateOf(bh, bhOld);
  const oldPayoff = payoff(s1), unpaid = s1.owed.filter((o) => o.amount > o.paid).length;
  const fedBefore = await bal(bh, "1005"), lossBefore = await bal(bh, "5200");
  const res = await ok<{ oldLoan: string; newLoan: string; principal: Cents; forgiven: Cents; rate: string; firstDue: Day; count: number }>(bh, "lender", "help.terms", { loan: bhOld, rate: "5", extendMonths: 6, skipPayments: 2, forgive: 50_000, note: "Lost work" });
  bhNew = res.newLoan;
  assert.equal(res.principal, oldPayoff - 50_000);
  assert.equal(res.forgiven, 50_000);
  assert.equal(res.rate, "5");
  assert.equal(res.count, unpaid + 6);
  assert.equal(res.firstDue, "2027-01-01", "two skipped payments moved the first due day from 2026-11-01 to 2027-01-01");
  assert.equal(await bal(bh, "1005"), fedBefore, "the change does not take money from or add money to the Fed account");
  assert.equal(await bal(bh, "5200"), lossBefore + 50_000, "the forgiven part goes to losses");
  const row = await one<{ status: string; terms: LoanTerms }>(bh.pool, "select status, terms from loan where id = $1", [res.newLoan]);
  assert.equal(row?.status, "active");
  assert.equal(row?.terms.principal, res.principal);
  assert.equal(row?.terms.rate, "5");
  assert.equal(row?.terms.count, unpaid + 6);
  assert.equal((await one<{ status: string }>(bh.pool, "select status from loan where id = $1", [bhOld]))?.status, "paid");
  assert.equal(await bal(bh, bhOld), 0);
  assert.equal((await stateOf(bh, bhOld)).principal, 0);
  const h = await one<{ old_loan: string; new_loan: string; rate_before: string; rate_after: string; extend_months: number; skip_payments: number; forgiven: Cents; note: string }>(bh.pool, "select * from loan_help where old_loan = $1", [bhOld]);
  assert.deepEqual([h?.old_loan, h?.new_loan, h?.rate_before, h?.rate_after, h?.extend_months, h?.skip_payments, h?.forgiven, h?.note], [bhOld, res.newLoan, "8", "5", 6, 2, 50_000, "Lost work"]);
  const letter = await one<{ kind: string; body: string }>(bh.pool, "select kind, body from letter where kind = 'help' and about = $1", [res.newLoan]);
  assert.match(letter?.body ?? "", /500\.00/);
  const ev = await one(bh.pool, "select 1 from loan_event where loan = $1 and type = 'new-terms'", [bhOld]);
  assert.ok(ev, "the payoff is a new-terms event on the old loan");
  await clean(bh);
});

test("credit bureaus: pretend monthly file, correction, dispute with 30 days, negative information notice", async () => {
  const c = await customer(bc, "Credit Kim"), acct = await open(bc, c, "checking", 1_000_000); assert.ok(acct);
  const late = await oldLoan(bc, { customer: c, purpose: "Car", firstDue: "2026-08-01", dueDay: 1 });
  const current = await oldLoan(bc, { customer: c, purpose: "Shop", principal: 500_000, firstDue: "2026-11-01", dueDay: 1 });
  const fix = await ok<{ fix: number }>(bc, "office", "bureau.correct", { loan: current, field: "Scheduled Monthly Payment Amount", value: "123.45", why: "Shown wrong" });
  assert.ok(fix.fix);
  const disp = await ok<{ dispute: number; due: Day }>(bc, "office", "bureau.dispute", { loan: late, what: "The late payment is not right." });
  assert.equal(disp.due, "2026-11-30");
  const task = await one<{ due: Day; text: string }>(bc.pool, "select due, text from task where area = 'bureau' and about = $1 and done is null", [`dispute:${disp.dispute}`]);
  assert.equal(task?.due, "2026-11-30");
  assert.match(task?.text ?? "", /30 days|1681s-2/);
  await refused(bc, "office", "bureau.send", { file: 99 }, /no such/);
  await closeDays(bc, "2026-11-01");
  const file = await one<{ id: number; month: string; content: string; items: number; status: string }>(bc.pool, "select id, month, content, items, status from bureau_file where month = '2026-10'", []);
  assert.ok(file);
  assert.equal(file.items, 2);
  assert.match(file.content, /PRETEND FORM/);
  assert.match(file.content, /not the Metro 2/);
  assert.ok(file.content.includes("Identification Number|Consumer Account Number|Portfolio Type|Account Status|Payment Rating"));
  const lines = file.content.split("\n").filter((x) => x.includes(`|${late}|`));
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.split("|")[2], "I");
  assert.equal(lines[0]!.split("|")[3], "80");
  assert.equal(lines[0]!.split("|")[4], "3", "90-119 days late is status 80, payment rating 3");
  const cur = file.content.split("\n").find((x) => x.includes(`|${current}|`))!.split("|");
  assert.equal(cur[8], "123.45", "the correction is in the file");
  assert.equal((await one<{ file: number | null }>(bc.pool, "select file from bureau_fix where id = $1", [fix.fix]))?.file, file.id);
  const neg = await one<{ body: string; title: string }>(bc.pool, "select body, title from letter where kind = 'credit-neg' and about = $1", [late]);
  assert.ok(neg);
  assert.ok(neg!.body.includes("1681s-2"));
  assert.ok(await one(bc.pool, "select 1 from collect_letter where loan = $1 and kind = 'credit-neg'", [late]));
  const done = await ok(bc, "office", "bureau.resolve", { dispute: disp.dispute, result: "The report was right." });
  assert.ok(done.dispute);
  assert.equal((await one<{ status: string; closed: Day }>(bc.pool, "select status, closed from bureau_dispute where id = $1", [disp.dispute]))?.status, "resolved");
  const made = await ok<{ file: number; items: number }>(bc, "office", "bureau.make", {});
  assert.ok(made.file > file.id);
  await refused(bc, "office", "bureau.make", {}, /made already/);
  const sent = await ok<{ ack: string }>(bc, "office", "bureau.send", { file: made.file });
  assert.match(sent.ack, /^PRETEND-/);
  await refused(bc, "office", "bureau.send", { file: made.file }, /went out already/);
  await clean(bc);
});

test("property taken back: its own account, value less cost to sell, reserve, lower value, costs, rent, sale gain or loss, limits, proof", async () => {
  const c = await customer(bt, "Taken Tom");
  const a = await oldLoan(bt, { customer: c, purpose: "Business", firstDue: "2026-08-01", dueDay: 1 });
  const b = await oldLoan(bt, { customer: c, purpose: "Business", firstDue: "2026-08-01", dueDay: 1 });
  const d = await oldLoan(bt, { customer: c, purpose: "Business", firstDue: "2026-08-01", dueDay: 1 });
  const reserveBefore = await bal(bt, "1290"), fedBefore = await bal(bt, "1005"), lossBefore = await bal(bt, "5210"), gainBefore = await bal(bt, "4200"), otherBefore = await bal(bt, "4210");
  const t1 = await ok<{ property: string; book: Cents; limit: Day }>(bt, "lender", "taken.take", { loan: a, kind: "real_estate", what: "House and lot", value: 800_000, costToSell: 100_000, why: "Deed in lieu" });
  assert.match(t1.property, /^P-\d{5}$/);
  assert.equal(t1.book, 700_000);
  assert.equal(t1.limit, "2036-10-15");
  assert.equal(await bal(bt, t1.property), 700_000);
  assert.equal((await one<{ gl: string }>(bt.pool, "select gl from acct where id = $1", [t1.property]))?.gl, "1300");
  assert.equal((await one<{ status: string }>(bt.pool, "select status from loan where id = $1", [a]))?.status, "lost");
  assert.equal(await bal(bt, a), 0);
  assert.equal(await bal(bt, "1290"), reserveBefore + 1_000_000 - 700_000, "the difference goes to the reserve");
  assert.equal(await bal(bt, "1005"), fedBefore, "taking property moves no cash");
  const wd = await ok<{ loss: Cents }>(bt, "lender", "taken.value", { property: t1.property, value: 600_000, why: "Roof damage" });
  assert.equal(wd.loss, 100_000);
  assert.equal(await bal(bt, "5210"), lossBefore + 100_000);
  assert.equal(await bal(bt, t1.property), 600_000);
  await refused(bt, "lender", "taken.value", { property: t1.property, value: 650_000, why: "Higher" }, /lower value/);
  const fedCost = await bal(bt, "1005");
  await ok(bt, "lender", "taken.cost", { property: t1.property, payee: "Roof Fix Co", amount: 50_000, what: "Roof repair" });
  assert.equal(await bal(bt, t1.property), 650_000);
  assert.equal(await bal(bt, "1005"), fedCost - 50_000);
  await ok(bt, "lender", "taken.rent", { property: t1.property, payee: "Tenant Tess", amount: 30_000 });
  assert.equal(await bal(bt, "4210"), otherBefore - 30_000);
  assert.equal(await bal(bt, "1005"), fedCost - 20_000);
  const task = await one<{ due: Day; text: string }>(bt.pool, "select due, text from task where area = 'taken' and about = $1 and done is null", [t1.property]);
  assert.equal(task?.due, "2036-10-15");
  // Gain on sale.
  const t2 = await ok<{ property: string; limit: Day }>(bt, "lender", "taken.take", { loan: b, kind: "other", what: "Box truck", value: 400_000, costToSell: 50_000 });
  assert.match(t2.property, /^P-\d{5}$/);
  assert.notEqual(t2.property, t1.property);
  assert.equal(t2.limit, "2028-10-15");
  await ok(bt, "lender", "taken.cost", { property: t2.property, payee: "Tire Shop", amount: 20_000, what: "Tires" });
  const sold2 = await ok<{ gain: Cents }>(bt, "lender", "taken.sell", { property: t2.property, payee: "Truck Buyer", price: 500_000 });
  assert.equal(sold2.gain, 130_000);
  assert.equal(await bal(bt, "4200"), gainBefore - 130_000);
  assert.equal(await bal(bt, t2.property), 0);
  assert.equal((await one<{ status: string; sold: Day; gain: Cents }>(bt.pool, "select status, sold, gain from taken where id = $1", [t2.property]))?.status, "sold");
  await refused(bt, "lender", "taken.value", { property: t2.property, value: 10_000, why: "Late" }, /sold already/);
  assert.ok(await one(bt.pool, "select 1 from task where area = 'taken' and about = $1 and done is not null", [t2.property]), "the sale finishes the task");
  // Loss on sale.
  const t3 = await ok<{ property: string }>(bt, "lender", "taken.take", { loan: d, kind: "other", what: "Van", value: 400_000, costToSell: 50_000 });
  const lossNow = await bal(bt, "5210");
  const sold3 = await ok<{ gain: Cents }>(bt, "lender", "taken.sell", { property: t3.property, payee: "Van Buyer", price: 300_000 });
  assert.equal(sold3.gain, -50_000);
  assert.equal(await bal(bt, "5210"), lossNow + 50_000);
  // Proof catches a wrong account balance, and a rollback leaves the data as it was.
  await assert.rejects(tx(bt.pool, async (q) => { await q.query("update acct set balance = balance + 1 where id = $1", [t1.property]); const bad = await takenProof(q); assert.ok(bad.length > 0); assert.match(bad.join(" "), new RegExp(t1.property)); throw new Error("rollback ok"); }), /rollback ok/);
  await clean(bt);
});

test("escrow: monthly part on top of the loan payment from the same account, own entry, bills paid out", async () => {
  const c = await customer(be, "Escrow Eve"), acct = await open(be, c, "checking", 50_000_000);
  const car = await oldLoan(be, { customer: c, purpose: "Car", principal: 500_000, firstDue: "2026-12-01", dueDay: 1 });
  await refused(be, "lender", "escrow.open", { loan: car }, /home loans/);
  const l = await oldLoan(be, { customer: c, purpose: "Home", principal: 20_000_000, count: 240, firstDue: "2026-11-01", dueDay: 1, autopay: acct });
  const opened = await ok<{ escrow: string }>(be, "lender", "escrow.open", { loan: l, cushionMonths: 2 });
  assert.equal(opened.escrow, "E-00001");
  assert.equal((await one<{ gl: string }>(be.pool, "select gl from acct where id = 'E-00001'"))?.gl, "2330");
  await refused(be, "lender", "escrow.open", { loan: l }, /already/);
  const i1 = await ok<{ item: number; monthly: Cents; annual: Cents }>(be, "lender", "escrow.item", { escrow: opened.escrow, what: "Water district fee", payee: "Quarry Creek Water District", amount: 12_000, due: "2026-11-05" });
  await ok(be, "lender", "escrow.item", { escrow: opened.escrow, what: "City tax", payee: "Alder County Treasurer", amount: 60_000, due: "2026-11-15" });
  const i3 = await ok<{ item: number; monthly: Cents; annual: Cents }>(be, "lender", "escrow.item", { escrow: opened.escrow, what: "Home insurance", payee: "Prairie Mutual", amount: 30_000, due: "2026-12-01" });
  assert.equal(i3.annual, 102_000);
  assert.equal(i3.monthly, 8_500, "one-twelfth of the year's bills; the cushion is a balance, not a monthly charge");
  assert.ok(i1.monthly > 0);
  await refused(be, "lender", "escrow.item", { escrow: opened.escrow, what: "Late bill", payee: "X", amount: 100, due: "2026-10-01" }, /after today/);
  await closeDays(be, "2026-11-01");
  const depBefore = await bal(be, acct);
  const terms = (await one<{ terms: LoanTerms }>(be.pool, "select terms from loan where id = $1", [l]))!.terms;
  const firstPay = schedule(terms).rows[0]!;
  await closeDays(be, "2026-11-02");
  const depAfter = await bal(be, acct);
  assert.equal(depAfter, depBefore + firstPay.principal + firstPay.interest + 8_500, "loan payment and escrow part both leave the same account");
  const month = await one<{ amount: Cents; entry: number; deposit: string }>(be.pool, "select amount, entry, deposit from escrow_month where escrow = $1 and month = '2026-11'", [opened.escrow]);
  assert.equal(month?.amount, 8_500);
  assert.equal(month?.deposit, acct);
  const kinds = await many<{ kind: string }>(be.pool, "select kind from entry where id = $1", [month!.entry]);
  assert.equal(kinds[0]?.kind, "escrow-collect");
  assert.equal(await bal(be, opened.escrow), -8_500, "the escrow account holds the money");
  await closeDays(be, "2026-11-06");
  assert.equal(await bal(be, opened.escrow), -8_500 + 12_000, "the water bill is paid out");
  const paid = await one<{ amount: Cents; paid: Day }>(be.pool, "select amount, paid from escrow_paid where item = $1", [i1.item]);
  assert.deepEqual([paid?.amount, paid?.paid], [12_000, "2026-11-05"]);
  assert.equal((await one<{ due: Day }>(be.pool, "select due from escrow_item where id = $1", [i1.item]))?.due, "2027-11-05");
  assert.ok(await one(be.pool, "select 1 from entry where kind = 'escrow-bill' and day = '2026-11-05'"));
  await assert.rejects(tx(be.pool, async (q) => { await q.query("update acct set balance = balance + 1 where id = 'E-00001'"); const bad = await escrowProof(q); assert.ok(bad.length > 0); throw new Error("rollback ok"); }), /rollback ok/);
  await clean(be);
});

test("escrow yearly check: surplus of $50 or more goes back within 30 days", async () => {
  const c = await customer(bs, "Surplus Sue"), acct = await open(bs, c, "checking", 50_000_000);
  const l = (await ok<{ loan: string }>(bs, "lender", "loan.ask", { customer: c, purpose: "Home", amount: 5_000_000, rate: "6", count: 120, dueDay: 1 })).loan;
  await ok(bs, "boss", "loan.decide", { loan: l, yes: true });
  await ok(bs, "lender", "loan.fund", { loan: l, to: "cash" });
  await ok(bs, "teller", "loan.autopay", { loan: l, deposit: acct });
  const opened = await ok<{ escrow: string }>(bs, "lender", "escrow.open", { loan: l, cushionMonths: 2, first: 100_000 });
  await ok(bs, "lender", "escrow.item", { escrow: opened.escrow, what: "City property tax", payee: "Treasurer", amount: 120_000, due: "2027-06-01" });
  assert.equal(await bal(bs, acct), -50_000_000 + 100_000, "the first escrow money came from the account");
  await closeDays(bs, "2027-01-01");
  const check = await one<{ start_balance: Cents; target: Cents; surplus: Cents; shortage: Cents; refund: Cents; new_monthly: Cents }>(bs.pool, "select * from escrow_check where escrow = $1 and year = 2026", [opened.escrow]);
  assert.equal(check?.start_balance, 100_000);
  assert.equal(check?.target, 80_000, "needed start: two-month cushion $200 plus the $600 the trial dips to in June");
  assert.equal(check?.surplus, 20_000, "only $200 is above the $800 the account needs, not $800");
  assert.equal(check?.shortage, 0);
  assert.equal(check?.refund, 20_000);
  assert.equal(check?.new_monthly, 10_000);
  assert.equal(await bal(bs, opened.escrow), -80_000);
  assert.equal(await bal(bs, acct), -50_000_000 + 100_000 - 20_000, "the surplus went back to the borrower's account");
  const letters = await many<{ kind: string; body: string }>(bs.pool, "select kind, body from letter where about = $1 and kind like 'escrow-%' order by id", [l]);
  assert.ok(letters.some((x) => x.kind === "escrow-check" && x.body.includes("Surplus: $200.00")));
  const sur = letters.find((x) => x.kind === "escrow-surplus");
  assert.ok(sur?.body.includes("30 days") && sur.body.includes("1024.17(f)(2)"));
  assert.ok(!letters.some((x) => x.kind === "escrow-shortage"));
  assert.equal((await one<{ monthly: Cents }>(bs.pool, "select monthly from escrow where id = $1", [opened.escrow]))?.monthly, 10_000);
  await clean(bs);
});

test("escrow yearly check: a shortage is spread over 12 monthly payments with a shortage letter", async () => {
  const c = await customer(bs2, "Short Sam"), acct = await open(bs2, c, "checking", 50_000_000);
  const l = (await ok<{ loan: string }>(bs2, "lender", "loan.ask", { customer: c, purpose: "Home", amount: 5_000_000, rate: "6", count: 120, dueDay: 1 })).loan;
  await ok(bs2, "boss", "loan.decide", { loan: l, yes: true });
  await ok(bs2, "lender", "loan.fund", { loan: l, to: "cash" });
  await ok(bs2, "teller", "loan.autopay", { loan: l, deposit: acct });
  const opened = await ok<{ escrow: string }>(bs2, "lender", "escrow.open", { loan: l, cushionMonths: 2 });
  await ok(bs2, "lender", "escrow.item", { escrow: opened.escrow, what: "City property tax", payee: "Treasurer", amount: 120_000, due: "2027-03-01" });
  await closeDays(bs2, "2027-01-01");
  const check = await one<{ surplus: Cents; shortage: Cents; refund: Cents; new_monthly: Cents }>(bs2.pool, "select * from escrow_check where escrow = $1 and year = 2026", [opened.escrow]);
  assert.equal(check?.surplus, 0);
  assert.equal(check?.shortage, 110_000, "needed start $1,100: $200 cushion plus the $900 the trial dips to in March");
  assert.equal(check?.refund, 0);
  assert.equal(check?.new_monthly, 19_167, "one-twelfth of $1,200 + $1,100");
  const sh = await one<{ body: string }>(bs2.pool, "select body from letter where kind = 'escrow-shortage' and about = $1", [l]);
  assert.ok(sh?.body.includes("12 monthly payments") && sh.body.includes("1024.17(f)(3)"));
  assert.equal((await one<{ monthly: Cents }>(bs2.pool, "select monthly from escrow where id = $1", [opened.escrow]))?.monthly, 19_167);
  await clean(bs2);
});

test("setoff: late loan, borrower's own account, no credit card, manager yes, protected money left, letter after", async () => {
  const p = await customer(bset, "Setoff Pat"), other = await customer(bset, "Other Olive");
  const mine = await open(bset, p, "checking", 500_000), theirs = await open(bset, other, "checking", 500_000);
  const car = await oldLoan(bset, { customer: p, purpose: "Car", principal: 1_000_000, firstDue: "2026-08-01", dueDay: 1 });
  const card = await oldLoan(bset, { customer: p, purpose: "Credit card", principal: 200_000, firstDue: "2026-08-01", dueDay: 1 });
  const current = await oldLoan(bset, { customer: p, purpose: "Shop", principal: 200_000, firstDue: "2026-12-01", dueDay: 1 });
  assert.equal(room(100_000, 40_000), 60_000);
  assert.equal(room(30_000, 40_000), 0);
  const bad1 = await tried(bset, "lender", "setoff.run", { loan: card, deposit: mine });
  assert.equal(bad1.status, "refused"); assert.match(bad1.error ?? "", /credit card/);
  const bad2 = await tried(bset, "lender", "setoff.run", { loan: current, deposit: mine });
  assert.equal(bad2.status, "refused"); assert.match(bad2.error ?? "", /not late/);
  const bad3 = await tried(bset, "lender", "setoff.run", { loan: car, deposit: theirs });
  assert.equal(bad3.status, "refused"); assert.match(bad3.error ?? "", /belong to the borrower/);
  const bad4 = await tried(bset, "lender", "setoff.run", { loan: car, deposit: mine, amount: 600_000 });
  assert.equal(bad4.status, "refused"); assert.match(bad4.error ?? "", /Only .* can leave|more than the borrower owes/);
  const ask = await act(bset, "lender", "setoff.run", { loan: car, deposit: mine, amount: 20_000 });
  assert.equal(ask.status, "waiting");
  assert.equal((await answer(bset, "boss2", ask.key)).status, "done");
  assert.equal(await bal(bset, mine), -480_000);
  const so = await one<{ amount: Cents; protected_amount: Cents; letter: number }>(bset.pool, "select amount, protected_amount, letter from setoff where loan = $1 order by id desc limit 1", [car]);
  assert.deepEqual([so?.amount, so?.protected_amount], [20_000, 0]);
  const letter = await one<{ kind: string; body: string }>(bset.pool, "select kind, body from letter where id = $1", [so!.letter]);
  assert.equal(letter?.kind, "setoff");
  assert.ok(letter!.body.includes("200.00") && letter!.body.includes("days late"));
  // Held money cannot leave.
  await bset.pool.query("insert into hold (deposit, amount, until, why) values ($1, 50000, '2026-10-20', 'Test hold')", [mine]);
  await ok(bset, "lender", "setoff.run", { loan: car, deposit: mine });
  const all = await one<{ amount: Cents }>(bset.pool, "select amount from setoff where loan = $1 order by id desc limit 1", [car]);
  assert.equal(all?.amount, 430_000, "all that can leave the account today");
  assert.equal(await bal(bset, mine), -50_000);
  await clean(bset);
});

test("yearly statement with the interest paid in the year", async () => {
  const c = await customer(by, "Yearly Yara");
  const l = (await ok<{ loan: string }>(by, "lender", "loan.ask", { customer: c, purpose: "Shop", amount: 1_000_000, rate: "6", count: 12, dueDay: 1 })).loan;
  await ok(by, "boss", "loan.decide", { loan: l, yes: true });
  await ok(by, "lender", "loan.fund", { loan: l, to: "cash" });
  await closeDays(by, "2026-12-16");
  await ok(by, "teller", "loan.pay", { loan: l, amount: 50_000, from: "cash" });
  await closeDays(by, "2027-01-01");
  const y = await one<{ statement_letter: number | null }>(by.pool, "select statement_letter from loan_year where loan = $1 and year = 2026", [l]);
  assert.ok(y?.statement_letter);
  const letter = await one<{ kind: string; title: string; body: string }>(by.pool, "select kind, title, body from letter where id = $1", [y!.statement_letter]);
  assert.equal(letter?.kind, "yearly");
  assert.match(letter!.title, /2026/);
  assert.match(letter!.body, /Interest paid in 2026: \$[1-9]/);
  assert.match(letter!.body, /Principal paid in 2026: \$/);
  await clean(by);
});

test("the screens' data reads open for staff, keep board and admin out, and every page logs a look at a loan", async () => {
  bfFile = (await ok<{ file: number }>(bf, "office", "bureau.make", {})).file;
  const app = buildServer(new Map([["lcf", bf], ["lch", bh]]), { web: "/nowhere" });
  const session = async (b: Bank, staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1,$2,now()+interval '5 minutes')", [sha256(t), staff]); return `cb_${b.id}=${t}`; };
  const get = (url: string, cookie?: string) => app.inject({ url, headers: cookie ? { cookie } : {} });
  const auditor = await session(bf, "auditor"), board = await session(bf, "board"), admin = await session(bf, "admin");
  const pages = ["loancare/collect", "loancare/grades", "loancare/taken", `loancare/loan/${bfLoan}`, "reports/help-watch?from=2026-01-01"];
  for (const p of pages) {
    assert.equal((await get(`/api/lcf/${p}`)).statusCode, 401, p);
    const r = await get(`/api/lcf/${p}`, auditor);
    assert.equal(r.statusCode, 200, `${p}: ${r.body}`);
  }
  const collect = (await get("/api/lcf/loancare/collect", auditor)).json();
  assert.ok(Array.isArray(collect.rows) && collect.rules.cureDays === 20);
  const grades = (await get("/api/lcf/loancare/grades", auditor)).json();
  assert.equal(grades.names["1"], "Strong");
  assert.equal(grades.plain["6"], "Poor");
  assert.ok(grades.rows.some((r: { loan: string }) => r.loan === bfLoan));
  const panel = (await get(`/api/lcf/loancare/loan/${bfLoan}`, auditor)).json();
  assert.ok(panel.loan && panel.bills.length >= 1 && panel.grade.current.grade === 5 && panel.letters.length >= 1);
  assert.equal((await get("/api/lcf/loancare/loan/L-9999", auditor)).statusCode, 404);
  const file = await get(`/api/lcf/loancare/bureau-files/${bfFile}`, auditor);
  assert.equal(file.statusCode, 200);
  assert.match(file.body, /PRETEND FORM/);
  for (const who of [board, admin]) {
    for (const p of ["loancare/collect", "loancare/grades", "loancare/taken", `loancare/loan/${bfLoan}`, `loancare/bureau-files/${bfFile}`]) assert.equal((await get(`/api/lcf/${p}`, who)).statusCode, 403, p);
  }
  assert.ok((await one<{ n: number }>(bf.pool, "select count(*)::int n from log where staff = 'auditor' and what = 'looked at a loan care panel' and about = $1", [bfLoan]))!.n >= 1);
  const boss = await session(bh, "boss");
  const report = await get("/api/lch/reports/help-watch?from=2026-01-01", boss);
  assert.equal(report.statusCode, 200, report.body);
  const body = report.json();
  assert.match(body.title, /Modifications to borrowers in financial trouble/);
  assert.ok(body.note.includes("ASU 2022-02"));
  assert.equal(body.rows.length, 2, "one combined change and one more time");
  assert.ok(body.heads.includes("M12"));
  assert.ok(body.rows.some((r: string[]) => r[1] === bhNew && r.some((v) => v === "Due" || String(v).startsWith("Late"))));
  await app.close();
});

test("the full copy holds every loan care table and its sequences", async () => {
  const lines = (await Array.fromAsync((await import("../src/portable.ts")).exportAll(bf.pool))).join("").trimEnd().split("\n"), end = JSON.parse(lines.at(-1)!) as { counts: Record<string, number>; next: Record<string, number> };
  for (const t of ["loan_opt", "loan_bill", "loan_year", "loan_change_letter", "collect_case", "collect_note", "promise", "collect_letter", "cure_notice", "repo_step", "legal_step", "loan_help", "loan_grade", "loan_paper", "bureau_file", "bureau_fix", "bureau_dispute", "taken", "taken_move", "escrow", "escrow_item", "escrow_paid", "escrow_month", "escrow_move", "escrow_check", "escrow_miss", "setoff"]) assert.ok(Object.hasOwn(end.counts, t), t);
  for (const s of ["property_no", "escrow_no", "loan_grade_id_seq", "setoff_id_seq"]) assert.ok(Object.hasOwn(end.next, s), s);
  await clean(bf);
});
