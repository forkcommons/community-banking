// What the lending area shows at a practice institution. All people, houses and numbers are made up.
import { onPaper } from "./core.ts";
import { addDays, addMonths } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { PracticeKit } from "../../registry.ts";
import { floodZone, militaryOf, scoreOf } from "./math.ts";

const PAPERS_HOME = ["id", "income", "debts", "appraisal"], PAPERS = ["id", "income", "debts"];
type Want = (tax: string) => boolean;
const good: Want = (t) => scoreOf(t) >= 680 && !militaryOf(t), poor: Want = (t) => scoreOf(t) < 600 && !militaryOf(t), soldier: Want = (t) => militaryOf(t) && scoreOf(t) >= 680;
const house = (n: number, flood: boolean): string => { for (let i = n; ; i++) { const what = `House at ${i} Creek Road`; if ((floodZone(what) === "AE") === flood) return what; } };

async function person(k: PracticeKit, name: string, want: Want): Promise<{ id: string; account: string }> {
  let tax = "";
  while (!tax || !want(tax)) tax = `9${String(k.dice.int(0, 99_999_999)).padStart(8, "0")}`;
  const id = String((await k.act("demo-teller", "customer.add", { name, kind: "person", taxId: tax, born: `${k.dice.int(1955, 2000)}-0${k.dice.int(1, 9)}-15` }))!["customer"]);
  const account = String((await k.act("demo-teller", "deposit.open", { customer: id, product: k.b.cfg.kind === "cu" ? "share" : "checking", amount: 300_000 }))!["deposit"]);
  return { id, account };
}
async function ask(k: PracticeKit, customer: string, purpose: string, amount: number, count: number): Promise<string> {
  return String((await k.act("demo-lender", "loan.ask", { customer, purpose, amount, rate: "6.75", count, dueDay: 5 }))!["loan"]);
}
const numbers = (k: PracticeKit, loan: string, use: string, more: object = {}): Promise<unknown> =>
  k.act("demo-lender", "app.numbers", { loan, use, income: 900_000, debts: 45_000, summary: "Steady work for five years. The payment fits the income.", papers: use.includes("home") ? PAPERS_HOME : PAPERS, ...more });
/** Gives every paper of a loan that still waits. */
async function give(k: PracticeKit, loan: string): Promise<void> {
  const rows = await many<{ id: number }>(k.b.pool, "select id from letter where sent is null and kind <> 'note' and (about = $1 or about in (select 'col-' || collateral from pledge where loan = $1)) order by id", [loan]);
  for (const r of rows) await k.act("demo-lender", "papers.give", { letter: r.id, way: "online" });
}
const yes = (k: PracticeKit, loan: string): Promise<unknown> => k.act("demo-manager", "loan.decide", { loan, yes: true }, false);

async function homeApplication(k: PracticeKit, who: { id: string }, use: "buy-home" | "refinance-home" | "home-equity", what: string, answers: boolean, flood = false): Promise<string> {
  const loan = await ask(k, who.id, "Home", use === "home-equity" ? 4_000_000 : 12_000_000, use === "home-equity" ? 120 : 240);
  await numbers(k, loan, use);
  await k.act("demo-lender", "col.add", { loan, kind: "house", what, value: 25_000_000, valuedBy: "Pretend Appraisers", claimNo: `DT-${k.dice.int(1000, 9999)}`, insuredBy: "Pretend Mutual Insurance", insuredUntil: addMonths(k.day, 12), insured: 20_000_000, building: flood ? 18_000_000 : 20_000_000 });
  if (answers) await k.act("demo-lender", "fair.answers", { loan, ethnicity: k.dice.pick(["hispanic", "not-hispanic", "not-hispanic"]), race: k.dice.pick(["white", "white", "black", "asian", "not-given"]), sex: k.dice.pick(["female", "male"]), marital: k.dice.pick(["married", "unmarried"]) });
  return loan;
}

export const practice = {
  start: async (k: PracticeKit): Promise<void> => {
    if (k.b.cfg.kind === "city") return;
    await k.act("demo-admin", "app.require", { on: true });
    // A car loan, paid out, with insurance that ends soon.
    const ann = await person(k, "Imani Farrow", good), car = await ask(k, ann.id, "Car", 1_800_000, 60);
    await numbers(k, car, "car");
    await k.act("demo-lender", "col.add", { loan: car, kind: "car", what: "Blue 2024 compact car", value: 2_400_000, valuedBy: "Price book", claimNo: "TITLE-204", insuredBy: "Pretend Mutual Insurance", insuredUntil: addDays(k.day, 40), insured: 2_400_000 });
    await yes(k, car); await give(k, car); await k.act("demo-lender", "papers.sign", { loan: car }, false); await k.act("demo-lender", "loan.fund", { loan: car, to: ann.account }, false);
    // A loan from before military service, so that a visitor can lower its rate.
    const vet = await person(k, "Victor Norcross", soldier), old = await ask(k, vet.id, "Personal", 900_000, 36);
    await numbers(k, old, "personal"); await yes(k, old); await give(k, old); await k.act("demo-lender", "papers.sign", { loan: old }, false); await k.act("demo-lender", "loan.fund", { loan: old, to: vet.account }, false);
    // A loan on a house in a flood zone: it waits for its papers and for the time to cancel.
    const ben = await person(k, "Ben Silvanus", good), equity = await homeApplication(k, ben, "home-equity", house(100, true), false, true);
    await give(k, equity); await yes(k, equity); await give(k, equity);
    // One to buy a home, one refused, one not complete, and one with a second signature that we should not ask for.
    const rosa = await person(k, "Rosa Tremblay", good), buy = await homeApplication(k, rosa, "buy-home", house(200, false), true);
    await give(k, buy); await yes(k, buy); await give(k, buy);
    const jon = await person(k, "Jonas Wetherly", poor), no = await ask(k, jon.id, "Personal", 1_200_000, 36);
    await numbers(k, no, "personal", { income: 300_000, debts: 120_000 });
    await k.act("demo-manager", "loan.decide", { loan: no, yes: false, why: "Debts are high and payments were late", reasons: ["debts-high", "late-others"] });
    const kira = await person(k, "Kira Dunmore", good), open = await ask(k, kira.id, "Personal", 500_000, 24);
    await numbers(k, open, "personal", { papers: ["id"] });
    await k.act("demo-lender", "app.incomplete", { loan: open, need: ["income", "debts"], days: 30 });
    const sam = await person(k, "Sam Castellan", good), mate = await person(k, "Uma Castellan", good), joint = await ask(k, sam.id, "Personal", 700_000, 36);
    await numbers(k, joint, "personal");
    await k.act("demo-lender", "app.party.add", { loan: joint, customer: mate.id, role: "guarantor", share: 100, spouse: true });
  },
  day: async (k: PracticeKit): Promise<void> => {
    if (k.b.cfg.kind === "city") return;
    const q = k.b.pool;
    // Home loans that are approved move on when the law allows it.
    for (const l of await many<{ id: string; customer: string; signed: string | null }>(q, "select l.id, l.customer, f.signed from loan l join app_file f on f.loan = l.id where l.status = 'approved' and f.use in ('buy-home','refinance-home','home-equity') and f.asked <= $1 order by l.id limit 2", [addDays(k.day, -10)])) {
      await give(k, l.id);
      // The home purchase waits, so that a visitor can sign and pay it out.
      if ((await one(q, "select 1 from app_file where loan = $1 and use = 'buy-home' and asked = (select min(asked) from app_file)", [l.id]))) continue;
      if (!l.signed) await k.act("demo-lender", "papers.sign", { loan: l.id, signers: await onPaper(k.b.pool, l.id) }, false);
      const d = await one<{ id: string }>(q, "select id from deposit where customer = $1 and status = 'open' order by id limit 1", [l.customer]);
      // Money goes out some days after the signing, when the time to cancel is over.
      if (d && l.signed && l.signed <= addDays(k.day, -5)) {
        await k.act("demo-lender", "papers.again", { loan: l.id }, false);
        await k.act("demo-lender", "loan.fund", { loan: l.id, to: d.id }, false);
      }
    }
    // Now and then a new home application, so that the fair-treatment figures have something in them.
    if (k.dice.next() < 0.2) {
      const who = await person(k, `${k.dice.pick(["Ada", "Dev", "Elena", "Farid", "Grace", "Hugo"])} ${k.dice.pick(["Abernethy", "Bolanos", "Eastwick", "Jessup", "Quintero"])}`, k.dice.next() < 0.7 ? good : poor);
      const loan = await homeApplication(k, who, k.dice.next() < 0.5 ? "buy-home" : "refinance-home", house(k.dice.int(300, 9000), false), true);
      const score = (await one<{ score: number }>(q, "select score from app_file where loan = $1", [loan]))!.score;
      if (score < 620) await k.act("demo-manager", "loan.decide", { loan, yes: false, why: "The credit score is below our policy", reasons: ["late-others"] });
      else { await give(k, loan); await yes(k, loan); await give(k, loan); }
    }
  },
};
