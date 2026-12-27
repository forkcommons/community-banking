// Area loancare: bills and statements, collections, help for a borrower in trouble, risk grades,
// credit bureau files, property taken back, escrow accounts, and setoff.
import { daysLate, payoff } from "@cb/engine";
import type { Day, LoanState } from "@cb/engine";
import { area } from "../../registry.ts";
import type { Tools } from "../../registry.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { LOAN } from "../../loans.ts";
import type { LoanRow } from "../../loans.ts";
import { billsNight, billCommands, changesNight, yearRowsNight, yearlyNight } from "./bills.ts";
import { callList, collectCommands, collectNight } from "./collect.ts";
import { bureauCommands, bureauLists, bureauNight } from "./credit.ts";
import { escrowCommands, escrowNight, escrowPanel, escrowProof } from "./escrow.ts";
import { GRADE_NAMES, GRADE_PLAIN, gradeCommands, gradeHistory, gradeRows, gradesNight, latestGrade } from "./grades.ts";
import { helpCommands, helpWatch } from "./help.ts";
import { setoffCommands } from "./setoff.ts";
import { takenCommands, takenNight, takenProof } from "./taken.ts";
import { REVIEW_LIMIT_DEFAULT, REVIEW_LIMIT_KEY, SEE, getSetting, ruleNum } from "./common.ts";
import { practice } from "./practice.ts";
import { theirNumbers } from "../../limits.ts";

const lettersFor = (q: Q, about: string): Promise<{ id: number; kind: string; title: string; body: string; day: Day; sent: Day | null; way: string | null }[]> =>
  many(q, "select id, kind, title, body, day, sent, way from letter where about = $1 order by id desc limit 40", [about]);

function reads(t: Tools): void {
  t.read("loancare/collect", SEE, async (b, w, _r, _reply) => {
    const d = await t.today(b), rules = await loadRules(b.pool, b.cfg.kind);
    const out = {
      day: d,
      rows: await callList(b.pool, d),
      notes: await many(b.pool, "select n.id, n.loan, c.name borrower, n.day, n.time, n.kind, n.note, n.by, n.warning from collect_note n join credits l on l.id = n.loan join customer c on c.id = l.customer order by n.day desc, n.id desc limit 50"),
      promises: await many(b.pool, "select p.id, p.loan, c.name borrower, p.made, p.due, p.amount, p.status, p.note, p.checked from promise p join credits l on l.id = p.loan join customer c on c.id = l.customer order by p.status = 'open' desc, p.due desc, p.id desc limit 50"),
      repos: await many(b.pool, "select r.loan, c.name borrower, r.day, r.step, r.earliest_sale, r.proceeds, r.note, r.by from repo_step r join credits l on l.id = r.loan join customer c on c.id = l.customer order by r.id desc limit 50"),
      legal: await many(b.pool, "select s.loan, c.name borrower, s.day, s.stage, s.note, s.by from legal_step s join credits l on l.id = s.loan join customer c on c.id = l.customer order by s.id desc limit 50"),
      cures: await many(b.pool, "select u.loan, c.name borrower, u.day, u.deadline, u.amount from cure_notice u join credits l on l.id = u.loan join customer c on c.id = l.customer order by u.id desc limit 20"),
      cases: await many(b.pool, "select k.loan, c.name borrower, k.owner, k.lawyer, k.legal_stage, k.opened from collect_case k join credits l on l.id = k.loan join customer c on c.id = l.customer order by k.loan limit 200"),
      letters: await many(b.pool, "select l.customer, l.id, l.about, c.name borrower, l.kind, l.title, l.body, l.day, l.sent from letter l left join customer c on c.id = l.customer where l.kind in ('collect','cure','repo-notice','credit-neg','setoff') order by l.id desc limit 30"),
      staff: await many(b.pool, "select id, name from staff where active and role in ('teller','lender','manager','operations') and id <> 'system' order by id"),
      rules: { cureDefault: ruleNum(rules, "cure-default-days", b.cfg.kind, d, 10), cureDays: ruleNum(rules, "cure-days", b.cfg.kind, d, 20), callFrom: ruleNum(rules, "call-from", b.cfg.kind, d, 8), callTo: ruleNum(rules, "call-to", b.cfg.kind, d, 21), callWeek: ruleNum(rules, "call-week", b.cfg.kind, d, 7), repoNotice: ruleNum(rules, "repo-notice-days", b.cfg.kind, d, 10), smallServicer: ruleNum(rules, "small-servicer-loans", b.cfg.kind, d, 5000), forecloseWait: ruleNum(rules, "foreclose-wait-days", b.cfg.kind, d, 120) },
    };
    await t.hide(b, w, [out.rows, (x) => [x.loan, x.customer], "borrower purpose pastDue payoff lastNote promise"], [out.notes, (x) => [x.loan], "borrower note warning"], [out.promises, (x) => [x.loan], "borrower amount note"], [out.repos, (x) => [x.loan], "borrower proceeds note"], [out.legal, (x) => [x.loan], "borrower note"], [out.cures, (x) => [x.loan], "borrower amount"], [out.cases, (x) => [x.loan], "borrower"], [out.letters, (x) => [x.about, x.customer], "borrower title body"]); for (const x of out.letters) delete x["customer"];
    return out;
  });
  t.read("loancare/grades", SEE, async (b, w) => {
    const d = await t.today(b), rows = await gradeRows(b.pool, d), limit = await getSetting(b.pool, REVIEW_LIMIT_KEY, REVIEW_LIMIT_DEFAULT), rules = await loadRules(b.pool, b.cfg.kind);
    const out = {
      day: d, rows, watch: rows.filter((r) => r.grade !== null && r.grade >= 4), limit, names: GRADE_NAMES, plain: GRADE_PLAIN,
      papers: await many(b.pool, "select p.id, p.loan, c.name borrower, p.name, p.kind, p.as_of, p.missing, p.got from loan_paper p join credits l on l.id = p.loan join customer c on c.id = l.customer order by p.missing desc, p.loan, p.id limit 200"),
      help: await many(b.pool, "select h.id, h.old_loan, h.new_loan, c.name borrower, h.day, h.rate_before, h.rate_after, h.extend_months, h.skip_payments, h.forgiven from loan_help h join customer c on c.id = h.customer order by h.id desc limit 50"),
      bureau: await bureauLists(b.pool), small: ruleNum(rules, "small-servicer-loans", b.cfg.kind, d, 5000), delinquent: ruleNum(rules, "mortgage-delinquent-days", b.cfg.kind, d, 45),
    };
    await t.hide(b, w, [out.rows, (x) => [x.loan, x.customer], "borrower purpose principal reason"], [out.papers, (x) => [x.loan], "borrower name"], [out.help, (x) => [x.old_loan, x.new_loan], "borrower rate_before rate_after forgiven"], [out.bureau.fixes, (x) => [x.loan], "new_value why"], [out.bureau.disputes, (x) => [x.loan], "borrower what result"]);
    return out;
  });
  t.read("loancare/taken", SEE, async (b, w) => {
    const d = await t.today(b), rules = await loadRules(b.pool, b.cfg.kind);
    const out = {
      day: d,
      rows: await many(b.pool, "select t.id, t.loan, t.customer, c.name borrower, t.kind, t.what, t.taken, t.value_start, t.book, t.surplus, t.surplus_paid, a.balance, t.status, t.sold, t.sold_price, t.gain, t.limit_date, t.by from taken t join customer c on c.id = t.customer join acct a on a.id = t.id order by t.status, t.id"),
      moves: await many(b.pool, "select m.id, m.property, m.day, m.kind, m.acct, m.amount, m.entry, m.memo from taken_move m order by m.id desc limit 60"),
      rules: { realYears: ruleNum(rules, "taken-real-years", b.cfg.kind, d, 10), otherYears: ruleNum(rules, "taken-other-years", b.cfg.kind, d, 2) },
    };
    await t.hide(b, w, [out.rows, (x) => [x.id, x.loan, x.customer], "borrower what value_start book surplus surplus_paid balance sold_price gain"], [out.moves, (x) => [x.property], "amount memo"]);
    return out;
  });
  // A credit line has the same grade, contacts and repossession steps. Its screen is the line's own page.
  t.read("loancare/line/:id", SEE, async (b, w, { params, query }) => {
    const id = params["id"] ?? "";
    const l = t.need(await one<{ customer: string }>(b.pool, "select customer from credit_line where id = $1", [id]), "credit line");
    await t.staffGate(b, w, [l.customer], query, `loan care of ${id}`);
    await t.log(b, w.id, "looked at a loan care panel", id);
    return { contacts: await contactsOf(b.pool, id), grade: { current: await latestGrade(b.pool, id) ?? null, history: await gradeHistory(b.pool, id) } };
  });
  t.read("loancare/loan/:id", SEE, async (b, w, { params, query }) => {
    const id = params["id"] ?? "";
    const l = t.need(await one<LoanRow>(b.pool, `${LOAN} where l.id = $1`, [id]), "loan");
    await t.staffGate(b, w, [l.customer], query, `loan care of ${id}`);
    await t.log(b, w.id, "looked at a loan care panel", id);
    const d = await t.today(b), rules = await loadRules(b.pool, b.cfg.kind), state = l.state as (LoanState & { owed: LoanState["owed"] }) | null;
    const opt = await one<{ bill_days: number; bill_on: boolean }>(b.pool, "select bill_days, bill_on from loan_opt where loan = $1", [id]);
    return {
      day: d, loan: { id: l.id, customer: l.customer, borrower: l.borrower, purpose: l.purpose, status: l.status, principal: state?.principal ?? 0, rate: state?.rate ?? l.terms.rate, daysLate: state ? daysLate(state, d) : 0, payoff: state && l.status === "active" ? payoff(state) : 0 },
      bills: await many(b.pool, "select due, day, amount, letter from loan_bill where loan = $1 order by due desc limit 24", [id]),
      billDays: opt?.bill_days ?? 15,
      letters: await lettersFor(b.pool, id),
      contacts: await contactsOf(b.pool, id),
      grade: { current: await latestGrade(b.pool, id) ?? null, history: await gradeHistory(b.pool, id), papers: await many(b.pool, "select id, name, kind, as_of, got, missing from loan_paper where loan = $1 order by id desc", [id]) },
      help: {
        rows: await many(b.pool, "select id, old_loan, new_loan, day, rate_before, rate_after, extend_months, skip_payments, forgiven, note from loan_help where old_loan = $1 or new_loan = $1 order by id desc", [id]),
      },
      escrow: await escrowPanel(b.pool, id),
      setoffs: await many(b.pool, "select day, deposit, amount, protected_amount, letter from setoff where loan = $1 order by id desc", [id]),
      rules: { cureDefault: ruleNum(rules, "cure-default-days", b.cfg.kind, d, 10), cureDays: ruleNum(rules, "cure-days", b.cfg.kind, d, 20), repoNotice: ruleNum(rules, "repo-notice-days", b.cfg.kind, d, 10), forecloseWait: ruleNum(rules, "foreclose-wait-days", b.cfg.kind, d, 120) },
    };
  });
  t.read("loancare/bureau-files/:id", ["manager", "operations", "auditor", "lender", "compliance"], async (b, w, { params, query }, reply) => {
    const f = t.need(await one<{ id: number; month: string; content: string }>(b.pool, "select id, month, content from bureau_file where id = $1", [t.skip(params["id"])]), "credit report file");
    // The file names borrowers. A colleague among them needs a reason from a lender.
    // The second field of each line is the account number of the loan.
    const numbers = f.content.split("\n").map((l) => l.split("|")[1] ?? "");
    if ((await theirNumbers(b.pool, numbers)).size) await t.staffGate(b, w, await t.hidden(b, w), query, `credit bureau file ${f.month}`);
    await t.log(b, w.id, "took a credit bureau file", f.month);
    return reply.type("text/plain").header("content-disposition", `attachment; filename="credit-report-${f.month}.txt"`).send(f.content);
  });
}

async function contactsOf(q: Q, id: string): Promise<object> {
  return {
    kase: await one(q, "select owner, lawyer, legal_stage, opened from collect_case where loan = $1", [id]) ?? null,
    notes: await many(q, "select id, day, time, kind, note, by, warning from collect_note where loan = $1 order by id desc limit 10", [id]),
    promises: await many(q, "select id, made, due, amount, status, note, checked from promise where loan = $1 order by id desc limit 10", [id]),
    cures: await many(q, "select day, deadline, amount from cure_notice where loan = $1 order by id desc limit 5", [id]),
    repos: await many(q, "select day, step, earliest_sale, proceeds, note from repo_step where loan = $1 order by id desc limit 10", [id]),
    legal: await many(q, "select day, stage, note from legal_step where loan = $1 order by id desc limit 10", [id]),
  };
}

const commands = { ...billCommands, ...collectCommands, ...gradeCommands, ...helpCommands, ...bureauCommands, ...takenCommands, ...escrowCommands, ...setoffCommands };

const TABLES: [string, string][] = [
  ["loan_opt", "loan"], ["loan_bill", "loan, due"], ["loan_year", "loan, year"], ["loan_change_letter", "loan, n"],
  ["collect_case", "loan"], ["collect_note", "id"], ["promise", "id"], ["collect_letter", "id"], ["cure_notice", "id"], ["repo_step", "id"], ["legal_step", "id"],
  ["loan_help", "id"], ["loan_grade", "id"], ["loan_paper", "id"],
  ["bureau_file", "id"], ["bureau_fix", "id"], ["bureau_dispute", "id"],
  ["taken", "id"], ["taken_move", "id"],
  ["escrow", "id"], ["escrow_item", "id"], ["escrow_paid", "id"], ["escrow_month", "escrow, month"], ["escrow_move", "id"], ["escrow_check", "id"], ["escrow_miss", "escrow, month"],
  ["setoff", "id"],
];
const SEQUENCES = ["collect_note_id_seq", "promise_id_seq", "collect_letter_id_seq", "cure_notice_id_seq", "repo_step_id_seq", "legal_step_id_seq", "loan_help_id_seq", "loan_grade_id_seq", "loan_paper_id_seq", "bureau_file_id_seq", "bureau_fix_id_seq", "bureau_dispute_id_seq", "taken_move_id_seq", "escrow_item_id_seq", "escrow_paid_id_seq", "escrow_move_id_seq", "escrow_check_id_seq", "setoff_id_seq", "property_no", "escrow_no"];

export default area({
  id: "loancare",
  commands,
  tables: TABLES,
  sequences: SEQUENCES,
  fixed: ["loan_grade"],
  reads,
  reports: {
    "help-watch": { title: "Modifications to borrowers in financial trouble", who: ["manager", "operations", "compliance", "auditor", "lender"], run: helpWatch },
  },
  night: async (c, n) => {
    await yearRowsNight(c);
    const bills = await billsNight(c);
    const changes = await changesNight(c);
    const collect = await collectNight(c, n.next);
    const grades = await gradesNight(c);
    const taken = await takenNight(c);
    const escrow = await escrowNight(c, n);
    const yearly = n.yearEnd ? await yearlyNight(c) : 0;
    const bureau = await bureauNight(c, n.monthEnd);
    return { bills, changes, yearly, ...collect, ...grades, ...taken, ...escrow, ...bureau };
  },
  proof: async (q) => [...(await escrowProof(q)), ...(await takenProof(q))],
  practice,
});
