// Practice data: loans with other plans, rates that move, credit lines, a building loan, government loans and a sale.
import { onPaper } from "../origination/core.ts";
import { practiceSector } from "../../naics.ts";
import { addDays, addMonths, isBusinessDay } from "@cb/engine";
import type { Cents, Day, Kind } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Area, PracticeKit } from "../../registry.ts";
import { floodZone } from "../origination/math.ts";

const INDEX = "Practice prime rate", OUTSIDE = "Prairie Capital (made up)";
const CHECKING: Partial<Record<Kind, string>> = { bank: "checking", npo: "checking", cu: "draft" };
const made = (r: Record<string, unknown> | null, key: string): string => String(r![key]);

async function borrower(k: PracticeKit, name: string, kind: "person" | "business" | "nonprofit"): Promise<{ id: string; to: string }> {
  const bank = k.b.cfg.kind, id = made(await k.act("demo-teller", "customer.add", { name, kind, address: "12 Mesa Street, Vista Verde", ...(kind === "business" ? { naics: practiceSector(name) } : {}) }), "customer");
  if (bank === "cu") await k.act("demo-teller", "deposit.open", { customer: id, product: "share", amount: 500 });
  const product = CHECKING[bank];
  return { id, to: product ? made(await k.act("demo-teller", "deposit.open", { customer: id, product, amount: 250_000 }), "deposit") : "cash" };
}
/** Application, yes and payout. `before` runs between the application and the yes. Gives the loan number, or null when a limit says no. */
async function lend(k: PracticeKit, who: { id: string; to: string }, ask: object, before?: (loan: string) => Promise<unknown>): Promise<string | null> {
  const loan = made(await k.act("demo-lender", "loan.ask", { customer: who.id, ...ask }), "loan");
  await before?.(loan);
  if (!(await k.act("demo-manager", "loan.decide", { loan, yes: true }, false))) return null;
  await k.act("demo-lender", "papers.sign", { loan, signers: await onPaper(k.b.pool, loan) }, false);
  await k.act("demo-lender", "loan.fund", { loan, to: who.to });
  if (who.to !== "cash") await k.act("demo-teller", "loan.autopay", { loan, deposit: who.to });
  return loan;
}
async function creditLine(k: PracticeKit, who: { id: string }, ask: object, draw: Cents, to: string, before?: (line: string) => Promise<unknown>): Promise<string> {
  const line = made(await k.act("demo-lender", "line.ask", { customer: who.id, ...ask }), "line");
  await before?.(line);
  if (!(await k.act("demo-manager", "line.decide", { line, yes: true }, false))) return line;
  // The paper with the costs is given (a person's overdraft line has one) and the agreement signed before any money goes out.
  await givePapers(k, line);
  await k.act("demo-lender", "papers.sign", { loan: line, signers: await onPaper(k.b.pool, line) }, false);
  await k.act("demo-teller", "line.draw", { line, amount: draw, to }, false);
  return line;
}
/** Gives the papers of a line that still wait. The agreement is signed, not handed over. */
async function givePapers(k: PracticeKit, line: string): Promise<void> {
  for (const x of await many<{ id: number }>(k.b.pool, "select id from letter where sent is null and kind <> 'line-agreement' and (about = $1 or about in (select 'col-' || collateral from pledge where loan = $1)) order by id", [line])) await k.act("demo-lender", "papers.give", { letter: x.id, way: "online" });
}
/** A home equity line with its house (in a flood zone, so that the flood steps show), the numbers, the papers and the signature. Money goes out on a later day, when the time to cancel is over. */
async function homeLine(k: PracticeKit, who: { id: string; to: string }, ask: object): Promise<void> {
  const line = made(await k.act("demo-lender", "line.ask", { customer: who.id, ...ask }), "line");
  await k.act("demo-lender", "col.add", { loan: line, kind: "house", what: floodHouse(), value: 30_000_000, valuedBy: "Pretend Appraisers", claimNo: "DT-7731", insuredBy: "Pretend Mutual Insurance", insuredUntil: addMonths(k.day, 12), insured: 20_000_000, building: 22_000_000 });
  await k.act("demo-lender", "line.numbers", { line, income: 900_000, debts: 60_000, propertyValue: 30_000_000, houseDebt: 8_000_000 });
  await givePapers(k, line);
  if (!(await k.act("demo-manager", "line.decide", { line, yes: true }, false))) return;
  await givePapers(k, line);
  await k.act("demo-lender", "papers.sign", { loan: line, signers: await onPaper(k.b.pool, line) }, false);
  await givePapers(k, line);
}
const floodHouse = (): string => { for (let i = 400; ; i++) if (floodZone(`House at ${i} Cottonwood Lane`) === "AE") return `House at ${i} Cottonwood Lane`; };

/** The city bank pays its loans out in cash from a small vault, because borrowers hold no accounts there. So it gets only two small things.
 * They are nonprofits: the daily practice lends in cash to businesses, and more of those would empty the vault. */
async function startCity(k: PracticeKit): Promise<void> {
  for (const [teller, amount] of [["demo-lender", 2_000_000], ["demo-teller", 1_000_000]] as const) {
    const drawer = (await one<{ id: string }>(k.b.pool, "select id from drawer where teller = $1", [teller]))?.id;
    if (drawer) await k.act(teller, "vault.move", { drawer, way: "to_drawer", amount, reason: "Cash for city loans and lines" });
  }
  await lend(k, await borrower(k, "Vista Verde Housing Trust", "nonprofit"), { purpose: "Roof work, paid every three months", amount: 1_000_000, rate: "6.8", count: 8, dueDay: 12, plan: { kind: "every", months: 3 } });
  await creditLine(k, await borrower(k, "Vista Verde Food Pantry", "nonprofit"), { kind: "business", purpose: "Food between grants", limit: 2_000_000, rate: "8.25", months: 24 }, 500_000, "cash");
}

async function start(k: PracticeKit): Promise<void> {
  const kind = k.b.cfg.kind;
  if (kind === "city") return startCity(k);
  const index = made(await k.act("demo-lender", "index.add", { name: INDEX, source: "Made up for this practice" }), "index");
  await k.act("demo-operations", "index.value", { index, day: addDays(k.day, -30), value: "6.5" });
  await k.act("demo-operations", "index.value", { index, day: k.day, value: "6.75" });

  const shop = await borrower(k, "Juniper Print Works", "business");
  const first = await lend(k, shop, { purpose: "New presses, interest only first", amount: 12_000_000, rate: "7.1", count: 60, dueDay: 5, plan: { kind: "interest-only", months: 12 } });
  await lend(k, await borrower(k, "Elk Run Storage", "business"), { purpose: "Storage building, one big last payment", amount: 15_000_000, rate: "6.9", count: 60, dueDay: 8, plan: { kind: "balloon", over: 240 } });
  const month = Number(addMonths(k.day, 2).slice(5, 7));
  await lend(k, await borrower(k, "High Mesa Orchard", "business"), { purpose: "Farm equipment, paid at harvest", amount: 8_000_000, rate: "7.4", count: 10, dueDay: 15, plan: { kind: "seasons", months: [month, (month % 12) + 1] } },
    kind === "bank" ? (loan) => k.act("demo-lender", "loan.guarantee", { loan, program: "fsa", percent: "90", number: "FSA-PRACTICE-1" }) : undefined);
  await lend(k, await borrower(k, "North Fork Dental", "business"), { purpose: "Office work, paid every three months", amount: 9_000_000, rate: "6.8", count: 20, dueDay: 12, plan: { kind: "every", months: 3 } });

  const builder = await borrower(k, "Sagebrush Child Care", "business");
  const build = await lend(k, builder, { purpose: "New building, paid out in steps", amount: 40_000_000, rate: "7.2", count: 120, dueDay: 20, plan: { kind: "build", months: 9 } },
    (loan) => k.act("demo-lender", "build.budget", { loan, items: [{ what: "Ground and foundation", amount: 10_000_000 }, { what: "Walls and roof", amount: 20_000_000 }, { what: "Inside work", amount: 10_000_000 }] }));
  if (build) {
    await k.act("demo-lender", "build.inspect", { loan: build, note: "Foundation poured and passed", items: [{ n: 1, done: 8_000_000 }] });
    await k.act("demo-lender", "build.draw", { loan: build, n: 1, amount: 8_000_000, to: builder.to }, false);
  }

  if (kind === "bank" || kind === "npo") {
    const sba = await lend(k, await borrower(k, "Tumbleweed Brewing", "business"), { purpose: "Start of a brewery, SBA loan", amount: 30_000_000, rate: "8.5", count: 84, dueDay: 3 },
      (loan) => k.act("demo-lender", "loan.guarantee", { loan, program: "sba", percent: "75", number: "1234567001", firstFee: 500_000, yearly: "0.55" }));
    if (sba) await k.act("demo-lender", "gov.first-fee", { loan: sba }, false);
  }

  await k.act("demo-lender", "outside.add", { name: OUTSIDE, routing: "990000555", account: "400012345" });
  if (first) {
    await k.act("demo-lender", "loan.sell", { loan: first, lender: OUTSIDE, amount: 4_000_000 });
    await k.act("demo-manager", "part.outside", { loan: first, lender: OUTSIDE, yes: true });
    await k.act("demo-lender", "loan.sell.close", { loan: first });
  }

  const owner = await borrower(k, "Rosa Quintero", "person");
  {
    const home = { purpose: "Home, the rate moves", amount: 22_000_000, rate: "6.5", count: 240, dueDay: 1 };
    await lend(k, owner, home, (loan) => k.act("demo-lender", "loan.float", { loan, index, margin: "0.25", firstChange: addDays(k.day, 200), every: 12, capEach: "2", capLife: "5", floor: "3", home: true }));
    await lend(k, await borrower(k, "Wren Dunmore", "person"), { ...home, purpose: "Small farm house, the rate moves every half year", amount: 9_000_000 }, (loan) => k.act("demo-lender", "loan.float", { loan, index, margin: "0", firstChange: addDays(k.day, 135), every: 6, capEach: "1", capLife: "5", floor: "3", home: true }));
    await homeLine(k, owner, { kind: "home", purpose: "Home equity, repairs", limit: 6_000_000, index, margin: "0.5", maxRate: "15", months: 180, drawMonths: 60 });
    await creditLine(k, owner, { kind: "overdraft", purpose: "Covers the checking account", limit: 100_000, rate: "14", months: 36, deposit: owner.to, minPercent: "5" }, 20_000, owner.to);
  }
  // The press owner also promises to pay the shop's line, and the presses protect it.
  const owns = await borrower(k, "Dario Juniper", "person");
  await creditLine(k, shop, { kind: "business", purpose: "Paper and ink between orders", limit: 10_000_000, rate: "8.25", months: 24, minPercent: "2" }, 3_500_000, shop.to, async (line) => {
    await k.act("demo-lender", "app.party.add", { loan: line, customer: owns.id, role: "guarantor", share: 100 });
    await k.act("demo-lender", "col.add", { loan: line, kind: "machine", what: "Two printing presses", value: 18_000_000, valuedBy: "Pretend Appraisers", claimNo: "UCC-5512", insuredBy: "Pretend Mutual Insurance", insuredUntil: addMonths(k.day, 12), insured: 18_000_000 });
  });
  // A "no" with its reasons and its letter.
  const short = made(await k.act("demo-lender", "line.ask", { customer: owns.id, kind: "business", purpose: "A second shop", limit: 4_000_000, rate: "9", months: 24 }), "line");
  await k.act("demo-manager", "line.decide", { line: short, yes: false, why: "No business of this kind yet", reasons: ["history-short"] }, false);
}

async function day(k: PracticeKit): Promise<void> {
  if (!isBusinessDay(k.day) || k.b.cfg.kind === "city") return;
  const q = k.b.pool;
  // A home line whose time to cancel is over gets its first draw.
  const waiting = await one<{ id: string; to: string }>(q, "select l.id, coalesce((select d.id from deposit d join product p on p.id = d.product where d.customer = l.customer and p.type = 'checking' and d.status = 'open' order by d.id limit 1), 'cash') \"to\" from credit_line l join app_file f on f.loan = l.id where l.status = 'open' and l.kind = 'home' and f.signed is not null and not exists (select 1 from line_event e where e.line = l.id and e.type = 'draw') order by l.id limit 1");
  if (waiting) await k.act("demo-teller", "line.draw", { line: waiting.id, amount: 1_500_000, to: waiting.to }, false);
  // Borrowers pay their line bills at the window. Now and then one is late.
  const bills = await many<{ id: string; owe: Cents; due: Day }>(q, "select l.id, sum((o->>'amount')::bigint - (o->>'paid')::bigint)::bigint owe, min(o->>'due') due from credit_line l, jsonb_array_elements(l.state->'owed') o where l.status = 'open' and (o->>'paid')::bigint < (o->>'amount')::bigint group by l.id having min(o->>'due') <= $1 order by l.id limit 4", [k.day]);
  for (const b of bills) if (k.dice.next() < 0.6) await k.act("demo-teller", "line.pay", { line: b.id, amount: b.owe, from: "cash" }, false);
  const lines = await many<{ id: string }>(q, "select id from credit_line where status = 'open' and kind = 'business' order by id");
  if (lines.length && k.dice.next() < 0.3) await k.act("demo-teller", "line.draw", { line: k.dice.pick(lines).id, amount: k.dice.int(10_000, 400_000), to: "cash" }, false);
  if (Number(k.day.slice(8)) <= 3) {
    const index = await one<{ id: string }>(q, "select id from rate_index where name = $1 and not exists (select 1 from index_value v where v.idx = rate_index.id and v.day >= $2)", [INDEX, `${k.day.slice(0, 7)}-01`]);
    if (index) await k.act("demo-operations", "index.value", { index: index.id, day: k.day, value: String(6.25 + 0.25 * k.dice.int(0, 3)) }, false);
  }
  const report = await one<{ month: string }>(q, "select month from gov_report where sent is null order by month limit 1");
  if (report && Number(k.day.slice(8)) >= 3) await k.act("demo-manager", "gov.send", { month: report.month }, false);
  const item = await one<{ loan: string; n: number; budget: Cents; done: Cents; drawn: Cents }>(q, "select i.* from build_item i join loan l on l.id = i.loan where l.status = 'active' and i.drawn < i.budget order by i.loan, i.n limit 1");
  if (item && k.dice.next() < 0.08) {
    const done = Math.min(item.budget, item.done + Math.round(item.budget / 4));
    await k.act("demo-lender", "build.inspect", { loan: item.loan, note: "Work seen on site", items: [{ n: item.n, done }] }, false);
    await k.act("demo-lender", "build.draw", { loan: item.loan, n: item.n, amount: done - item.drawn, to: (await one<{ to: string }>(q, "select coalesce((select d.id from deposit d join product p on p.id = d.product join loan l on l.customer = d.customer where l.id = $1 and p.type = 'checking' and d.status = 'open' order by d.id limit 1), 'cash') \"to\"", [item.loan]))!.to }, false);
  }
}

/** Leaves a line to say yes to, and a sale that waits for the other lender. */
async function end(k: PracticeKit): Promise<void> {
  if (k.b.cfg.kind === "city") return;
  // The drawers are closed after the last day, so make a customer without a cash deposit.
  const who = String((await k.act("demo-teller", "customer.add", { name: "Magpie Books", kind: "business", naics: practiceSector("Magpie Books"), address: "12 Mesa Street, Vista Verde" }))!["customer"]);
  await k.act("demo-lender", "line.ask", { customer: who, kind: "business", purpose: "Books before the holidays", limit: 3_000_000, rate: "8.5", months: 12 }, false);
  const loan = await one<{ id: string }>(k.b.pool, "select l.id from loan l where l.status = 'active' and jsonb_array_length(l.weights) = 1 and l.purpose like '%one big last payment' and not exists (select 1 from loan_part p where p.loan = l.id) order by l.id limit 1");
  if (loan) await k.act("demo-lender", "loan.sell", { loan: loan.id, lender: OUTSIDE, amount: 5_000_000 }, false);
}

export const practice: NonNullable<Area["practice"]> = { start, day, end };
