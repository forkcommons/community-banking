// Practice data for loan care: a little of each thing at all four institutions, kept light and deterministic.
import { practiceSector } from "../../naics.ts";
import { NORMAL } from "../../shared.ts";
import { addDays } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { PracticeKit } from "../../registry.ts";
import { callList } from "./collect.ts";

const PROPERTY_NAMES = ["Willow Creek Storage", "Pine Ridge Motors", "Sagebrush Laundry", "Cedar Lane Bakery", "Elk Run Apartments"];

async function startEscrow(k: PracticeKit): Promise<void> {
  const loan = await one<{ id: string }>(k.b.pool, `select l.id from loan l
    where l.status = 'active' and l.autopay is not null and (l.purpose ilike 'home%' or l.purpose ilike 'housing%')
      and not exists (select 1 from escrow e where e.loan = l.id)
    order by (exists (select 1 from jsonb_array_elements(coalesce(l.owed, '[]'::jsonb)) o where (o->>'paid')::bigint < (o->>'amount')::bigint and (o->>'due')::date <= $1::date + 7)) desc, md5(l.id || 'escrow') limit 1`, [k.day]);
  if (!loan) return;
  const r = await k.act("demo-lender", "escrow.open", { loan: loan.id, cushionMonths: 2 }, false);
  if (!r) return;
  const escrow = String(r["escrow"]);
  await k.act("demo-lender", "escrow.item", { escrow, what: "Water district fee", payee: "Quarry Creek Water District", amount: 8_000, due: addDays(k.day, 6) }, false);
  await k.act("demo-lender", "escrow.item", { escrow, what: "City property tax", payee: "Alder County Treasurer", amount: 60_000, due: addDays(k.day, 50) }, false);
  await k.act("demo-lender", "escrow.item", { escrow, what: "Home insurance", payee: "Prairie Mutual Insurance", amount: 40_000, due: addDays(k.day, 66) }, false);
}

async function startTaken(k: PracticeKit): Promise<void> {
  const name = k.dice.pick(PROPERTY_NAMES);
  const c = await k.act("demo-lender", "customer.add", { name, kind: "business", naics: practiceSector(name) }, false);
  if (!c) return;
  const customer = String(c["customer"]);
  if (k.b.cfg.kind === "cu") await k.act("demo-teller", "deposit.open", { customer, product: "share", amount: 100_000 }, false);
  const asked = await k.act("demo-lender", "loan.ask", { customer, purpose: k.b.cfg.kind === "city" ? "Small business" : "Business", amount: 2_000_000, rate: "6.5", count: 36, dueDay: 10 }, false);
  if (!asked) return;
  const loan = String(asked["loan"]);
  if (!(await k.act("demo-manager", "loan.decide", { loan, yes: true }, false))) return;
  await k.act("demo-lender", "papers.sign", { loan }, false);
  await k.act("demo-lender", "loan.fund", { loan, to: "cash" }, false);
  await k.act("demo-lender", "loan.lose", { loan, why: "The borrower cannot pay" }, false);
  await k.act("demo-lender", "taken.take", { loan, kind: "real_estate", what: "Small building and lot", value: 1_900_000, costToSell: 120_000, why: "Deed in lieu of foreclosure" }, false);
}

async function startGrades(k: PracticeKit): Promise<void> {
  const loans = await many<{ id: string }>(k.b.pool, "select l.id from loan l where l.status = 'active' and l.state is not null order by md5(l.id || 'grade') limit 6");
  const grades = [1, 2, 3, 4, 5, 6], why = ["Strong history", "Pays on time", "Pays on time", "Watch the farm income", "Some payments late", "Trouble paying"];
  for (const [i, l] of loans.entries()) await k.act("demo-lender", "grade.set", { loan: l.id, grade: grades[i] ?? 3, reason: why[i] ?? "Pays on time" }, false);
}

async function startPapers(k: PracticeKit): Promise<void> {
  const loans = await many<{ id: string }>(k.b.pool, "select l.id from loan l where l.status = 'active' and l.state is not null order by md5(l.id || 'paper') limit 2");
  if (loans[0]) await k.act("demo-lender", "paper.need", { loan: loans[0].id, name: "Yearly financial statement", kind: "financial" }, false);
  if (loans[1]) await k.act("demo-lender", "paper.need", { loan: loans[1].id, name: "Proof of insurance", kind: "insurance" }, false);
}

async function dayWork(k: PracticeKit): Promise<void> {
  const late = await callList(k.b.pool, k.day);
  if (late.length) {
    if (!late[0]!.owner) await k.act("demo-lender", "collect.owner", { loan: late[0]!.loan, owner: "demo-lender" }, false);
    const pick = k.dice.pick(late);
    if (k.dice.next() < 0.6) {
      const time = k.dice.pick(["09:15", "11:40", "14:05", "16:30", "19:45"]);
      const note = k.dice.pick(["Left a message.", "Talked to the borrower. Asked for a payment date.", "Borrower says work is slow.", "Reviewed the late letters with the borrower."]);
      await k.act("demo-lender", "collect.note", { loan: pick.loan, kind: "call", time, note }, false);
    }
    if (!pick.promise && k.dice.next() < 0.3) await k.act("demo-lender", "promise.add", { loan: pick.loan, due: addDays(k.day, 5), amount: Math.max(100, pick.pastDue), note: "Promise on the phone" }, false);
    const veryLate = late.find((r) => r.daysLate >= 10);
    if (veryLate && k.dice.next() < 0.25) await k.act("demo-lender", "collect.cure", { loan: veryLate.loan }, false);
    const old = late.find((r) => r.daysLate >= 20);
    if (old && k.dice.next() < 0.08) await k.act("demo-lender", "collect.legal", { loan: old.loan, stage: "demand", note: "Demand letter from the lawyer" }, false);
    if (veryLate && k.dice.next() < 0.08) {
      const one1 = await one<{ id: string }>(k.b.pool, "select l.id from loan l where l.id = $1 and jsonb_array_length(l.weights) = 1", [veryLate.loan]);
      if (one1) await k.act("demo-lender", "help.terms", { loan: one1.id, skipPayments: 2, note: "Borrower lost work" }, false);
    }
  }
  const held = await one<{ id: string; book: number; rented: boolean }>(k.b.pool, `select t.id, t.book, exists (select 1 from taken_move m where m.property = t.id and m.kind = 'rent') rented from taken t where t.status = 'held' order by t.id limit 1`);
  if (held && !held.rented) {
    // Rent comes in once the property has been held for a day.
    const first = await one<{ started: string }>(k.b.pool, "select taken as started from taken where id = $1", [held.id]);
    if (first && addDays(first.started, 1) <= k.day) await k.act("demo-lender", "taken.rent", { property: held.id, payee: "Tenant of the property", amount: 45_000 }, false);
  }
}

async function endWork(k: PracticeKit): Promise<void> {
  const month = k.day.slice(0, 7);
  if (!(await one(k.b.pool, "select 1 from bureau_file where month = $1", [month]))) {
    const made = await k.act("demo-operations", "bureau.make", {}, false);
    if (made) await k.act("demo-operations", "bureau.send", { file: made["file"] }, false);
  }
  const late = await callList(k.b.pool, k.day);
  const active = await one<{ id: string }>(k.b.pool, "select id from loan l where l.status = 'active' and l.state is not null order by l.id limit 1");
  const target = late[0]?.loan ?? active?.id;
  if (target) await k.act("demo-operations", "bureau.dispute", { loan: target, what: "The late payment shown on my credit report is not right." }, false);
  if (late.length) {
    const first = late[0]!;
    if (!first.promise) await k.act("demo-lender", "promise.add", { loan: first.loan, due: addDays(k.day, 4), amount: Math.max(100, first.pastDue), note: "Will pay after the next check" }, false);
    const single = await one<{ id: string; rate: string }>(k.b.pool, "select l.id, l.state->>'rate' rate from loan l where l.id = $1 and jsonb_array_length(l.weights) = 1 and not exists (select 1 from loan_help h where h.old_loan = l.id)", [first.loan]);
    if (single) {
      const lower = Math.max(0, Number(single.rate) - 0.5).toFixed(2);
      await k.act("demo-lender", "help.terms", { loan: single.id, rate: lower, skipPayments: 1, note: "Borrower lost work" }, false);
    }
    const second = late.find((r) => r.loan !== first.loan) ?? first;
    const acct = await one<{ id: string; free: number }>(k.b.pool, "select d.id, (-a.balance - p.min_balance)::bigint free from deposit d join acct a on a.id = d.id join product p on p.id = d.product join loan l on l.customer = d.customer where l.id = $1 and d.status = 'open' and p.type <> 'certificate'" + NORMAL + " order by free desc limit 1", [second.loan]);
    if (acct && acct.free > 0) {
      const amount = Math.min(Math.max(100, second.pastDue), acct.free, 50_000);
      if (amount > 0) await k.act("demo-lender", "setoff.run", { loan: second.loan, deposit: acct.id, amount }, false);
    }
  }
  if (active) await k.act("demo-lender", "paper.need", { loan: active.id, name: "Proof of insurance", kind: "insurance" }, false);
  const held = await one<{ id: string; book: number }>(k.b.pool, "select id, book from taken where status = 'held' order by id limit 1");
  if (held && held.book > 50_000) await k.act("demo-lender", "taken.value", { property: held.id, value: held.book - 50_000, why: "The market went down" }, false);
}

export const practice = {
  start: async (k: PracticeKit): Promise<void> => { await startEscrow(k); await startTaken(k); await startGrades(k); await startPapers(k); },
  day: dayWork,
  end: endWork,
};
