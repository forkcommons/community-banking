// I8: collections: the daily call list, contact notes, promises, late letters, right to cure,
// repossession steps, legal steps, and the early contact rules for home loans.
import { addDays, daysLate, pastDue, payoff, RuleError } from "@cb/engine";
import type { Cents, Day, LoanState, Rule } from "@cb/engine";
import { z } from "zod";
import { date, def, id, LENDERS, TELLERS, text } from "../../define.ts";
import { addLetter, addTask } from "../../shared.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { LOAN } from "../../loans.ts";
import { payLoan } from "../../work.ts";
import type { LoanRow } from "../../loans.ts";
import { ADDRESS, HUD_COUNSELOR, HUD_PHONE, PHONE, borrowerKind, homeLoan, lateLoan, ruleNum, usd } from "./common.ts";

type FullLoan = LoanRow & { state: LoanState & { owed: LoanState["owed"] } };

export interface CallRow {
  loan: string; customer: string; borrower: string; purpose: string; daysLate: number; pastDue: Cents; payoff: Cents;
  owner: string | null; lawyer: string | null; legalStage: string | null; repoStep: string | null;
  lastNote: { day: Day; time: string | null; kind: string; note: string; warning: string | null } | null;
  promise: { id: number; due: Day; amount: Cents } | null; home: boolean;
}

/** Late loans by days late and amount, with the owner and the last contact. */
export async function callList(q: Q, _day: Day): Promise<CallRow[]> {
  const loans = await many<FullLoan>(q, `${LOAN} where l.status = 'active' and l.state is not null order by l.id`);
  const cases = new Map((await many<{ loan: string; owner: string | null; lawyer: string | null; legal_stage: string | null }>(q, "select loan, owner, lawyer, legal_stage from collect_case")).map((c) => [c.loan, c]));
  const notes = new Map((await many<{ loan: string; day: Day; time: string | null; kind: string; note: string; warning: string | null }>(q, "select distinct on (loan) loan, day, time, kind, note, warning from collect_note order by loan, day desc, id desc")).map((n) => [n.loan, n]));
  const promises = new Map((await many<{ id: number; loan: string; due: Day; amount: Cents }>(q, "select id, loan, due, amount from promise where status = 'open' order by due, id")).map((p) => [p.loan, p]));
  const repos = new Map((await many<{ loan: string; step: string }>(q, "select distinct on (loan) loan, step from repo_step order by loan, id desc")).map((r) => [r.loan, r.step]));
  const rows: CallRow[] = [];
  for (const l of loans) {
    const s = l.state, n = daysLate(s);
    if (n <= 0) continue;
    const c = cases.get(l.id), last = notes.get(l.id), p = promises.get(l.id);
    rows.push({
      loan: l.id, customer: l.customer, borrower: l.borrower, purpose: l.purpose, daysLate: n, pastDue: pastDue(s), payoff: payoff(s),
      owner: c?.owner ?? null, lawyer: c?.lawyer ?? null, legalStage: c?.legal_stage ?? null, repoStep: repos.get(l.id) ?? null,
      lastNote: last ? { day: last.day, time: last.time, kind: last.kind, note: last.note, warning: last.warning } : null,
      promise: p ? { id: p.id, due: p.due, amount: p.amount } : null, home: homeLoan(l.purpose),
    });
  }
  return rows.sort((a, b) => b.daysLate - a.daysLate || b.pastDue - a.pastDue || a.loan.localeCompare(b.loan));
}

const callListRules = async (c: Ctx): Promise<Rule[]> => loadRules(c.q, c.bank.cfg.kind);

/** Checks the call hours and the number of calls in seven days. It only warns: these rules are written for debt collectors. */
export async function callWarning(c: Ctx, loan: string, time: string, rules?: readonly Rule[]): Promise<string | null> {
  const list = rules ?? await callListRules(c);
  const minutes = Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  const from = ruleNum(list, "call-from", c.bank.cfg.kind, c.day, 8), to = ruleNum(list, "call-to", c.bank.cfg.kind, c.day, 21), week = ruleNum(list, "call-week", c.bank.cfg.kind, c.day, 7);
  const parts: string[] = [];
  if (minutes < from * 60) parts.push(`Before ${from}:00 is outside the call hours of 12 CFR 1006.6.`);
  if (minutes > to * 60) parts.push(`After ${to}:00 is outside the call hours of 12 CFR 1006.6.`);
  const n = (await one<{ n: number }>(c.q, "select count(*)::int n from collect_note where loan = $1 and kind = 'call' and day between $2 and $3", [loan, addDays(c.day, -6), c.day]))!.n;
  if (n >= week) parts.push(`This is call ${n + 1} in seven days. The warning line is ${week} calls in seven days (12 CFR 1006.14).`);
  return parts.length ? parts.join(" ") : null;
}

/** Promises due today or before are checked: kept if enough money came in since the promise. */
export async function promiseNight(c: Ctx): Promise<number> {
  const rows = await many<{ id: number; loan: string; amount: Cents; paid_start: Cents; paid_now: Cents; borrower: string }>(c.q, `select p.id, p.loan, p.amount, p.paid_start, c.name borrower,
      coalesce((select sum((e.data->>'amount')::bigint) from loan_event e where e.loan = p.loan and e.type = 'pay' and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n)), 0)::bigint paid_now
    from promise p join loan l on l.id = p.loan join customer c on c.id = l.customer where p.status = 'open' and p.due <= $1`, [c.day]);
  let broken = 0;
  for (const p of rows) {
    const kept = p.paid_now - p.paid_start >= p.amount;
    await c.q.query("update promise set status = $2, checked = $3 where id = $1", [p.id, kept ? "kept" : "broken", c.day]);
    if (!kept) {
      broken++;
      await addTask(c, { area: "collect", text: `Call ${p.borrower}: promise of ${usd(p.amount)} for loan ${p.loan} was broken`, due: addDays(c.day, 1), who: "lender", page: "collect", about: `promise:${p.id}` });
    }
  }
  return broken;
}

const THRESHOLDS = [10, 30, 60] as const;

/** Letters at 10, 30 and 60 days late, and the early contact rules for home loans (large servicers only). */
export async function lettersNight(c: Ctx, _next: Day): Promise<number> {
  const rules = await callListRules(c);
  const loans = await many<FullLoan>(c.q, `${LOAN} where l.state is not null and l.status in ('active','lost') order by l.id`);
  const have = new Map<string, Set<string>>();
  for (const x of await many<{ loan: string; kind: string }>(c.q, "select loan, kind from collect_letter")) {
    const set = have.get(x.loan) ?? new Set<string>();
    set.add(x.kind); have.set(x.loan, set);
  }
  const small = ruleNum(rules, "small-servicer-loans", c.bank.cfg.kind, c.day, 5000);
  const homes = loans.filter((l) => homeLoan(l.purpose)).length;
  const earlyCall = ruleNum(rules, "early-contact-days", c.bank.cfg.kind, c.day, 36);
  const earlyNotice = ruleNum(rules, "early-notice-days", c.bank.cfg.kind, c.day, 45);
  let made = 0;
  for (const l of loans) {
    if (l.status !== "active") continue;
    const s = l.state, late = daysLate(s);
    if (late <= 0) continue;
    const set = have.get(l.id) ?? new Set<string>();
    const add = async (kind: string, body: string[] | null, title: string): Promise<void> => {
      const letter = body ? await addLetter(c, { customer: l.customer, about: l.id, kind: "collect", title, body }) : null;
      await c.q.query("insert into collect_letter (loan, kind, day, letter) values ($1,$2,$3,$4) on conflict do nothing", [l.id, kind, c.day, letter]);
      set.add(kind);
    };
    for (const k of THRESHOLDS) {
      if (late >= k && !set.has(String(k))) {
        made++;
        await add(String(k), [
          c.bank.cfg.name,
          `Loan ${l.id} for ${l.borrower} is ${late} days late.`,
          `Unpaid payments now total ${usd(pastDue(s))}. The full payoff today is ${usd(payoff(s))}.`,
          `Please pay now, or call ${PHONE} so we can talk about a plan. If you cannot pay, ask us about new terms.`,
          `Questions? Call ${PHONE} or write to ${ADDRESS}.`,
        ], `Late payment letter (day ${k}) for loan ${l.id}`);
      }
    }
    if (homeLoan(l.purpose)) {
      const smallNote = `${c.bank.cfg.name} services ${homes} mortgage loans. A small servicer with ${small.toLocaleString()} or fewer is excused from 12 CFR 1024.39 (12 CFR 1024.30(b)(1)). This rule is for large servicers only.`;
      if (late >= earlyCall && !set.has("early-call")) {
        await add("early-call", null, "");
        await addTask(c, { area: "collect", text: `Call homeowner about loss mitigation: loan ${l.id} is ${late} days late (12 CFR 1024.39(a), large servicers only)`, due: addDays(c.day, 1), who: "lender", page: "collect", about: l.id });
        made++;
      }
      if (late >= earlyNotice && !set.has("early-notice")) {
        made++;
        await add("early-notice", [
          c.bank.cfg.name,
          `Loan ${l.id} for ${l.borrower} is ${late} days late. Please contact us at ${PHONE} or ${ADDRESS}.`,
          "We can talk about ways to help, such as a longer time to pay, a lower rate, skipped payments or part forgiven. Ask us how to apply.",
          `For free help from a housing counselor, see ${HUD_COUNSELOR} or call the HUD housing counselor line at ${HUD_PHONE}.`,
          smallNote,
        ], `Early intervention notice for loan ${l.id}`);
      }
    }
  }
  return made;
}

export async function collectNight(c: Ctx, next: Day): Promise<{ promisesBroken: number; collectLetters: number }> {
  const promisesBroken = await promiseNight(c);
  const collectLetters = await lettersNight(c, next);
  return { promisesBroken, collectLetters };
}

const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;

export const collectCommands = {
  "collect.owner": def({
    title: "Give a late loan to a collector", who: LENDERS, input: z.strictObject({ loan: id, owner: text }),
    run: async (c, x) => {
      const l = await lateLoan(c, x.loan);
      if (!(await one(c.q, "select 1 from staff where id = $1 and active and role in ('teller','lender','manager','operations')", [x.owner]))) throw new RuleError("There is no such staff member.");
      await c.q.query("insert into collect_case (loan, owner, opened) values ($1,$2,$3) on conflict (loan) do update set owner = excluded.owner, opened = coalesce(collect_case.opened, excluded.opened)", [l.id, x.owner, c.day]);
      return { loan: l.id, owner: x.owner };
    },
  }),
  "collect.lawyer": def({
    title: "Name the lawyer for a loan", who: LENDERS, input: z.strictObject({ loan: id, lawyer: text }),
    run: async (c, x) => {
      const l = await lateLoan(c, x.loan);
      await c.q.query("insert into collect_case (loan, lawyer, opened) values ($1,$2,$3) on conflict (loan) do update set lawyer = excluded.lawyer, opened = coalesce(collect_case.opened, excluded.opened)", [l.id, x.lawyer, c.day]);
      return { loan: l.id, lawyer: x.lawyer };
    },
  }),
  "collect.note": def({
    title: "Write a note about a contact", who: TELLERS,
    input: z.strictObject({ loan: id, kind: z.enum(["call", "visit", "letter", "email", "other"]), time: z.string().regex(timeRe, "Use a time like 09:30 or 14:05."), note: text }),
    run: async (c, x) => {
      const l = await lateLoan(c, x.loan);
      const warning = x.kind === "call" ? await callWarning(c, l.id, x.time) : null;
      const row = await one<{ id: number }>(c.q, "insert into collect_note (loan, day, time, kind, note, by, warning) values ($1,$2,$3,$4,$5,$6,$7) returning id", [l.id, c.day, x.time, x.kind, x.note, c.staff, warning]);
      return { note: row!.id, warning };
    },
  }),
  "promise.add": def({
    title: "Record a promise to pay", who: TELLERS,
    input: z.strictObject({ loan: id, due: date, amount: z.number().int().positive().max(100_000_000_000), note: text.optional() }),
    run: async (c, x) => {
      const l = await lateLoan(c, x.loan);
      if (x.due < c.day) throw new RuleError("Choose today or a later day for the promise.");
      if (x.amount > payoff(l.state)) throw new RuleError("That is more than the borrower owes on this loan.");
      const paid = (await one<{ n: Cents }>(c.q, "select coalesce(sum((e.data->>'amount')::bigint), 0)::bigint n from loan_event e where e.loan = $1 and e.type = 'pay' and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n)", [l.id]))!.n;
      const row = await one<{ id: number }>(c.q, "insert into promise (loan, made, due, amount, paid_start, note) values ($1,$2,$3,$4,$5,$6) returning id", [l.id, c.day, x.due, x.amount, paid, x.note ?? null]);
      return { promise: row!.id, due: x.due };
    },
  }),
  "collect.cure": def({
    title: "Send a notice of right to cure", who: LENDERS, input: z.strictObject({ loan: id }),
    run: async (c, x) => {
      const l = await lateLoan(c, x.loan);
      if ((await borrowerKind(c.q, l.customer)) !== "person") throw new RuleError("Colorado's right to cure (C.R.S. 5-5-110) is for consumers. This borrower is a business.");
      const rules = await callListRules(c);
      const minDays = ruleNum(rules, "cure-default-days", c.bank.cfg.kind, c.day, 10), cureDays = ruleNum(rules, "cure-days", c.bank.cfg.kind, c.day, 20);
      const late = daysLate(l.state, c.day);
      if (late < minDays) throw new RuleError(`The borrower is not ${minDays} days late yet. C.R.S. 5-5-110 allows this notice after ${minDays} days late.`);
      const amount = pastDue(l.state) + l.state.fees;
      if (amount <= 0) throw new RuleError("Nothing is unpaid on this loan, so there is nothing to cure.");
      const deadline = addDays(c.day, cureDays);
      const letter = await addLetter(c, { customer: l.customer, about: l.id, kind: "cure", title: `Notice of right to cure for loan ${l.id}`, body: [
        `${c.bank.cfg.name}, ${ADDRESS}. Phone ${PHONE}.`,
        `Loan account ${l.id}, a consumer credit loan for ${l.purpose}. Date: ${c.day}.`,
        `LAST DATE FOR PAYMENT: ${deadline}. AMOUNT NOW DUE: ${usd(amount)}.`,
        "You are late in making your payments. If you pay the amount now due by the last date for payment, you may continue with the contract as though you were not late. If you do not pay by that date, we may exercise our rights under the law.",
        `If you are late again within 12 months of this notice, we may exercise our rights without sending another notice like this one (C.R.S. 5-5-111(2)).`,
        "Your rights are in the Colorado Consumer Credit Code, C.R.S. 5-5-110 and 5-5-111. If you have questions, write or telephone us promptly.",
      ] });
      await c.q.query("insert into cure_notice (loan, day, deadline, amount, letter, by) values ($1,$2,$3,$4,$5,$6)", [l.id, c.day, deadline, amount, letter, c.staff]);
      return { letter, deadline, amount };
    },
  }),
  "repo.step": def({
    title: "Record a repossession step", who: LENDERS,
    input: z.strictObject({ loan: id, step: z.enum(["order", "taken", "notice", "sale"]), note: text.optional(), proceeds: z.number().int().min(0).max(100_000_000_000).optional() }),
    run: async (c, x) => {
      const l = await lateLoan(c, x.loan);
      const s = l.state, rules = await callListRules(c), cureDays = ruleNum(rules, "cure-days", c.bank.cfg.kind, c.day, 20);
      const noticeDays = ruleNum(rules, "repo-notice-days", c.bank.cfg.kind, c.day, 10);
      const last = await one<{ step: string; earliest_sale: Day | null; note: string | null }>(c.q, "select step, earliest_sale, note from repo_step where loan = $1 order by id desc limit 1", [l.id]);
      if (daysLate(s, c.day) <= 0 && x.step !== "sale") throw new RuleError("This loan is not late.");
      const requireCure = async (): Promise<void> => {
        if ((await borrowerKind(c.q, l.customer)) !== "person") return;
        const cure = await one<{ day: Day }>(c.q, "select day from cure_notice where loan = $1 order by id desc limit 1", [l.id]);
        if (!cure) throw new RuleError("Send the notice of right to cure first (C.R.S. 5-5-110).");
        const until = addDays(cure.day, cureDays);
        if (c.day < until) throw new RuleError(`The right-to-cure notice gives the borrower until ${until} (C.R.S. 5-5-111).`);
      };
      if (x.step === "order") {
        if (last && last.step !== "sale") throw new RuleError("There is a repossession step open already.");
        await c.q.query("insert into repo_step (loan, day, step, note, by) values ($1,$2,'order',$3,$4)", [l.id, c.day, x.note ?? null, c.staff]);
        return { step: "order" };
      }
      if (x.step === "taken") {
        if (last?.step !== "order") throw new RuleError("First record the order to repossess.");
        await requireCure();
        await c.q.query("insert into repo_step (loan, day, step, note, by) values ($1,$2,'taken',$3,$4)", [l.id, c.day, x.note ?? null, c.staff]);
        return { step: "taken" };
      }
      if (x.step === "notice") {
        if (last?.step !== "taken") throw new RuleError("Record that we took the collateral first.");
        const earliest = addDays(c.day, noticeDays);
        const what = last.note ?? `the collateral for loan ${l.id}`;
        const letter = await addLetter(c, { customer: l.customer, about: l.id, kind: "repo-notice", title: `Notice of our plan to sell collateral for loan ${l.id}`, body: [
          `${c.bank.cfg.name}, ${ADDRESS}. Phone ${PHONE}.`,
          `To ${l.borrower}: we took ${what} because loan ${l.id} is in default. Amount owed: ${usd(payoff(s))}.`,
          `We will sell ${what} on or after ${earliest}. We will sell it in a commercially reasonable way (Colorado UCC 4-9-610).`,
          `This is the written notice that Colorado UCC 4-9-611 requires. You may pay the amount owed and keep the property before the sale.`,
          `We will tell you how the money from the sale was used.`,
        ] });
        await c.q.query("insert into repo_step (loan, day, step, earliest_sale, note, by) values ($1,$2,'notice',$3,$4,$5)", [l.id, c.day, earliest, x.note ?? null, c.staff]);
        return { step: "notice", earliest_sale: earliest, letter };
      }
      if (last?.step !== "notice") throw new RuleError("Send the notice of a sale before selling (UCC 4-9-611).");
      if (!last.earliest_sale || c.day < last.earliest_sale) throw new RuleError(`The notice gives ${noticeDays} days before a sale. Wait until ${last.earliest_sale}.`);
      if (!x.proceeds || x.proceeds <= 0) throw new RuleError("Give the money that the sale brought.");
      let entry: number | null;
      try { entry = await payLoan(c, l.id, x.proceeds, "fed", false, "Sale of repossessed collateral"); }
      catch (e) { if (e instanceof RuleError && /more than/i.test(e.message)) throw new RuleError("The sale brought more than the loan still owes. Return the extra to the borrower."); throw e; }
      await c.q.query("insert into repo_step (loan, day, step, proceeds, note, by) values ($1,$2,'sale',$3,$4,$5)", [l.id, c.day, x.proceeds, x.note ?? null, c.staff]);
      return { step: "sale", entry };
    },
  }),
  "collect.legal": def({
    title: "Record a legal step", who: LENDERS,
    input: z.strictObject({ loan: id, stage: z.enum(["demand", "lawsuit", "judgment", "garnishment", "closed"]), note: text.optional() }),
    run: async (c, x) => {
      const l = await lateLoan(c, x.loan);
      if (x.stage === "lawsuit" && (await borrowerKind(c.q, l.customer)) === "person") {
        const rules = await callListRules(c), cureDays = ruleNum(rules, "cure-days", c.bank.cfg.kind, c.day, 20);
        const cure = await one<{ day: Day }>(c.q, "select day from cure_notice where loan = $1 order by id desc limit 1", [l.id]);
        if (!cure) throw new RuleError("Send the notice of right to cure first (C.R.S. 5-5-110).");
        const until = addDays(cure.day, cureDays);
        if (c.day < until) throw new RuleError(`The right-to-cure notice gives the borrower until ${until} (C.R.S. 5-5-111).`);
      }
      await c.q.query("insert into legal_step (loan, day, stage, note, by) values ($1,$2,$3,$4,$5)", [l.id, c.day, x.stage, x.note ?? null, c.staff]);
      await c.q.query("insert into collect_case (loan, legal_stage, opened) values ($1,$2,$3) on conflict (loan) do update set legal_stage = excluded.legal_stage, opened = coalesce(collect_case.opened, excluded.opened)", [l.id, x.stage, c.day]);
      return { loan: l.id, stage: x.stage };
    },
  }),
};
