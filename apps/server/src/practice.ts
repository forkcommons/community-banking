// The four made-up institutions, and what their staff do on a made-up day. Same start, same numbers, every time.
import { practiceSector } from "./naics.ts";
import { NORMAL } from "./shared.ts";
import { addDays, addMonths, isBusinessDay, isMonthEnd, routing, split, writeAch } from "@cb/engine";
import type { AchEntry, Cents, Day, Kind } from "@cb/engine";
import { COMMANDS, decide, run } from "./commands.ts";
import { yesFrom } from "./define.ts";
import type { Outcome, Role } from "./commands.ts";
import { many, one, tx } from "./db.ts";
import type { Bank, Config } from "./db.ts";
import { post } from "./ledger.ts";
import { AREAS } from "./registry.ts";
import type { PracticeKit } from "./registry.ts";
import type { Ctx } from "./ledger.ts";
import { bringLoan, buyBond, newBank } from "./setup.ts";
import type { Product } from "./setup.ts";
import { hide } from "./secrets.ts";
import { openDeposit } from "./work.ts";

export const START: Day = "2026-09-26";
export const CITY = "Vista Verde";
interface Plan { name: string; what: string; owner?: string; people: { one: string; many: string }; seed: number; accounts: number; loans: number; capital: number; deposits: number; safe: number; local: number; lent: number; safeRate: string; localRate: string; loanRate: number; fees: number; cost: number; reserve: string; products: Product[] }
const products = (a: string, b: string, c: string): Product[] => [{ id: "checking", name: "Checking", type: "checking", rate: a }, { id: "savings", name: "Savings", type: "savings", rate: b }, { id: "cd12", name: "12-month certificate", type: "certificate", months: 12, penaltyDays: 90, min: 50_000, rate: c }];
const PLANS: Record<Kind, Plan> = {
  bank: { name: "Alder County Community Bank", seed: 20261225, what: `Local owners hold this bank. It serves families, farms and shops in and around ${CITY}.`, people: { one: "Customer", many: "customers" }, accounts: 4800, loans: 540, capital: 18_900_000, deposits: 156_000_000, safe: 38_000_000, local: 8_000_000, lent: 106_000_000, safeRate: "3.6", localRate: "3.2", loanRate: 6.35, fees: 650_000, cost: 4_850_000, reserve: "1.25", products: products("0.1", "1.75", "3.75") },
  cu: { name: `${CITY} Neighbors Credit Union`, seed: 20261226, what: "The members own this credit union. Each member has one vote.", people: { one: "Member", many: "members" }, accounts: 3600, loans: 610, capital: 6_700_000, deposits: 42_900_000, safe: 18_500_000, local: 0, lent: 24_000_000, safeRate: "3.7", localRate: "0", loanRate: 6.6, fees: 380_000, cost: 1_730_000, reserve: "0.77", products: [{ id: "share", name: "Share savings", type: "savings", min: 500, rate: "0.25" }, { id: "draft", name: "Share draft", type: "checking", rate: "0.05" }, { id: "cert", name: "Share certificate", type: "certificate", months: 12, penaltyDays: 90, min: 50_000, rate: "2.7" }] },
  npo: { name: "Larkspur Community Bank", seed: 20261227, owner: "Larkspur Neighbors Fund", what: "A nonprofit, the Larkspur Neighbors Fund, owns all of this bank. It is a normal bank. It pays tax and serves everyone. Its profit stays in the bank or goes to the nonprofit.", people: { one: "Customer", many: "customers" }, accounts: 7600, loans: 820, capital: 27_000_000, deposits: 250_000_000, safe: 80_000_000, local: 13_600_000, lent: 170_000_000, safeRate: "3.5", localRate: "3.2", loanRate: 6.7, fees: 990_000, cost: 6_920_000, reserve: "1.21", products: products("0.1", "1.9", "4") },
  city: { name: `${CITY} Public Bank`, seed: 20261224, what: "This one is an extra. The software is made for the other three. The city owns this bank and is its only depositor. It has no branches, no cash machines and no cards.", people: { one: "City fund", many: "city funds" }, accounts: 8, loans: 22, capital: 25_000_000, deposits: 75_000_000, safe: 78_000_000, local: 4_000_000, lent: 13_000_000, safeRate: "4.45", localRate: "4", loanRate: 5.5, fees: 0, cost: 3_000_000, reserve: "1", products: [{ id: "city", name: "City fund account", type: "savings", rate: "3.57" }] },
};
const ORDER: Kind[] = ["bank", "cu", "npo", "city"];
/** Numbers that start with 99 belong to no real bank. */
const ROUTE: Record<Kind, string> = { bank: routing("99000011"), cu: routing("99000012"), npo: routing("99000013"), city: routing("99000014") }, FAR = routing("99000099");
export const STAFF: [string, string, Role][] = [["demo-teller", "Tess Marchetti", "teller"], ["demo-lender", "Leo Kowalke", "lender"], ["demo-manager", "Mina Okonjo", "manager"], ["demo-manager2", "Marta Greenlee", "manager"], ["demo-manager3", "Milo Tremblay", "manager"], ["demo-operations", "Omar Pellworth", "operations"], ["demo-compliance", "Cora Lindqvist", "compliance"], ["demo-admin", "Noel Yarrow", "admin"], ["demo-board", "Bea Hathorne", "board"], ["demo-auditor", "Opal Iverley", "auditor"]];
const FIRST = ["Ada", "Ben", "Carla", "Dev", "Elena", "Farid", "Grace", "Hugo", "Imani", "Jonas", "Kira", "Leo", "Mina", "Noel", "Opal", "Pablo", "Quinn", "Rosa", "Sam", "Tess", "Uma", "Victor", "Wren", "Yusuf", "Zoe"];
const LAST = ["Abernethy", "Bolanos", "Castellan", "Dunmore", "Eastwick", "Farrow", "Greenlee", "Hathorne", "Iverley", "Jessup", "Kowalke", "Lindqvist", "Marchetti", "Norcross", "Okonjo", "Pellworth", "Quintero", "Rademaker", "Silvanus", "Tremblay", "Underhay", "Vasquell", "Wetherly", "Yarrow", "Zelinka"];
const BIZ1 = ["Alder", "Bluestem", "Cottonwood", "Dry Creek", "Elk Run", "Foothill", "Granite", "High Mesa", "Juniper", "Larkspur", "Magpie", "North Fork", "Prairie", "Red Clay", "Sagebrush", "Tumbleweed"];
const BIZ2 = ["Bakery", "Auto Repair", "Dental", "Hardware", "Farm Supply", "Brewing", "Plumbing", "Books", "Child Care", "Roofing", "Print Shop", "Grocery", "Welding", "Cafe"];
const FUNDS: [string, number][] = [["General Fund", 0.30], ["Water Fund", 0.20], ["Sewer Fund", 0.13], ["Street Fund", 0.12], ["Parks Fund", 0.07], ["Building Projects Fund", 0.09], ["Library Fund", 0.03], ["Housing Fund", 0.06]];
const ISSUERS: [string, string, number][] = [[`${CITY} School District`, "School building bonds", 24], [`City of ${CITY}`, "Street bonds", 22], ["Alder County", "Road bonds", 20], ["Quarry Creek Water District", "Pipe repair bonds", 18], ["Foothill Fire District", "Fire station bonds", 16]];
const SHARED = [
  { borrower: "Riverbend Affordable Homes", purpose: "Housing", rate: "5.3", count: 300, lead: "npo", bank: 1_900_000, npo: 2_600_000, cu: 400_000, city: 1_000_000 },
  { borrower: "Blue Spruce Business Center", purpose: "Small business", rate: "6.1", count: 180, lead: "bank", bank: 900_000, npo: 1_200_000, cu: 300_000, city: 0 },
  { borrower: "Alder Solar Cooperative", purpose: "Clean energy", rate: "5.6", count: 240, lead: "cu", bank: 700_000, npo: 1_500_000, cu: 300_000, city: 0 },
] as const;

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
class Dice {
  readonly next: () => number;
  constructor(seed: number) { this.next = rng(seed); }
  pick<T>(xs: readonly T[]): T { return xs[Math.floor(this.next() * xs.length)] as T; }
  int(a: number, b: number): number { return a + Math.floor(this.next() * (b - a + 1)); }
  key(): string { const h = Array.from({ length: 32 }, () => Math.floor(this.next() * 16).toString(16)); h[12] = "4"; h[16] = "8"; const s = h.join(""); return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`; }
}
const person = (d: Dice): string => `${d.pick(FIRST)} ${d.pick(LAST)}`, business = (d: Dice): string => `${d.pick(BIZ1)} ${d.pick(BIZ2)}`;

export async function makeBank(kind: Kind): Promise<Bank> {
  const p = PLANS[kind], d = new Dice(p.seed), usd = (x: number): Cents => Math.round(x * 100), isBank = kind === "bank" || kind === "npo";
  const cfg: Config = { id: kind, kind, name: p.name, what: p.what, ...(p.owner ? { owner: p.owner } : {}), people: p.people, tellerLimit: 500_000, reservePercent: p.reserve, demo: true, drawers: true, routing: ROUTE[kind], partners: ORDER.filter((k) => k !== kind).map((id) => ({ id, name: PLANS[id].name })) };
  const reserve = usd(p.lent * Number(p.reserve) / 100);
  const b = await newBank(kind, cfg, START, p.products, { capital: usd(p.capital), kept: reserve }, true);
  for (const s of STAFF) await b.pool.query("insert into staff (id, name, role) values ($1, $2, $3)", s);
  await tx(b.pool, async (q) => {
    const c: Ctx = { q, bank: b, day: START, staff: "system", command: null };
    // Deposits that are already there. Money comes in first, then it buys bonds and pays for loans.
    const add = async (name: string, what: string, more: { owner?: boolean; root?: string } = {}): Promise<string> => {
      const id = `C-${String((await one<{ n: number }>(q, "select nextval('customer_no') n"))!.n).padStart(5, "0")}`, tax = `9${String(d.int(0, 99_999_999)).padStart(8, "0")}`;
      await q.query("insert into customer (id, name, kind, tax_secret, tax_last4, address, phone, is_owner, linked_to, since, naics) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", [id, name, what, hide(tax), tax.slice(-4), `${d.int(100, 990)} ${d.pick(["Aspen", "Main", "Mesa", "River", "School", "Third"])} Street, ${CITY}`, `303-555-01${String(d.int(0, 99)).padStart(2, "0")}`, more.owner ?? false, more.root ?? null, addDays(START, -d.int(60, 7000)), what === "business" ? practiceSector(name) : null]);
      return id;
    };
    const spread = split(usd(p.deposits), Array.from({ length: p.accounts }, (_, i) => Math.round(1e6 * (kind === "city" ? FUNDS[i]![1] : Math.exp((d.next() + d.next() + d.next()) * 2.2)))));
    const holders: { id: string; biz: boolean; acct: string | null }[] = [];
    // Bonds come first, because government money needs them from the first day.
    await buyBond(c, { issuer: "US Treasury", what: "Short bonds", safe: true, amount: usd(p.safe), rate: p.safeRate, matures: "2031-06-30" }, 1);
    if (p.local) for (const [i, amount] of split(usd(p.local), ISSUERS.map((x) => x[2])).entries()) await buyBond(c, { issuer: ISSUERS[i]![0], what: ISSUERS[i]![1], safe: false, amount, rate: p.localRate, matures: `20${31 + i}-12-01` }, i + 2);
    if (kind === "city") {
      const root = await add(`City of ${CITY}: ${FUNDS[0]![0]}`, "government");
      for (const [i, [f]] of FUNDS.entries()) await openDeposit(c, { customer: i ? await add(`City of ${CITY}: ${f}`, "government", { root }) : root, product: "city", amount: spread[i]!, from: "fed" });
    } else {
      if (p.owner) await add(p.owner, "nonprofit", { owner: true });
      for (let i = 0; i < spread.length;) {
        const biz = isBank && d.next() < 0.22, who = await add(biz ? business(d) : person(d), biz ? "business" : "person");
        let first: string | null = null;
        for (let k = 0, many = d.int(1, 3); k < many && i < spread.length; k++, i++) {
          const product = kind === "cu" ? (k === 0 ? "share" : d.pick(["draft", "cert"])) : k === 0 ? "checking" : d.pick(["savings", "cd12"]), big = spread[i]! >= 50_000 || !["cert", "cd12"].includes(product);
          const id = await openDeposit(c, { customer: who, product: big ? product : p.products[0]!.id, amount: spread[i]!, from: "fed" });
          first ??= id;
        }
        holders.push({ id: who, biz, acct: first });
      }
    }
    // Loans that came from the old system.
    const types: [string, number, number][] = kind === "city" ? [["Small business", 1, 180], ["Housing", 1, 240], ["Clean energy", 0.7, 180]] : isBank ? [["Business", 1, 120], ["Farm", 0.9, 180], ["Home", 0.8, 300], ["Building", 1.6, 240]] : [["Car", 0.35, 60], ["Home", 1.8, 240], ["Personal", 0.08, 36]];
    const picks = Array.from({ length: p.loans }, () => d.pick(types)), sizes = split(usd(p.lent), picks.map((t) => Math.round(1e6 * t[1] * (0.3 + d.next() * 1.4))));
    for (const [i, t] of picks.entries()) {
      const who = holders.length ? d.pick(holders) : { id: await add(business(d), "business"), acct: null }, dueDay = d.int(1, 28);
      const brought = await bringLoan(c, { customer: who.id, purpose: t[0], principal: sizes[i]!, rate: (p.loanRate + (d.next() - 0.5) * 2).toFixed(2), count: d.int(Math.ceil(t[2] * 0.4), t[2]), firstDue: addMonths("2026-10-01", 0, dueDay), dueDay, autopay: d.next() < 0.6 ? who.acct : null });
      // What the old system said about each home loan: most are first on the house, every eighth one is behind another loan.
      if (t[0] === "Home" || t[0] === "Housing") await q.query("insert into home_place (id, place, day) values ($1, $2, $3)", [brought, i % 8 === 0 ? 2 : 1, START]);
    }
    await post(c, { kind: "start", memo: "Money that was set aside for bad loans in the old system" }, [["3100", reserve], ["1290", -reserve]]);
  });
  return b;
}

const ROLE = new Map(STAFF.map(([id, , role]) => [id, role]));
export class Practice {
  readonly banks: ReadonlyMap<string, Bank>;
  readonly dice = new Map<string, Dice>();
  count = 0; refused = 0;
  constructor(banks: ReadonlyMap<string, Bank>) { this.banks = banks; for (const b of banks.values()) this.dice.set(b.id, new Dice(PLANS[b.cfg.kind].seed + 1)); }
  private async ask(b: Bank, who: string, type: string, input: object): Promise<Outcome> { this.count++; return run(b, { id: who, role: ROLE.get(who)! }, this.dice.get(b.id)!.key(), type, input); }
  /** Someone asks, and if it needs a second person, the manager or the admin says yes. */
  async act(b: Bank, who: string, type: string, input: object, must = true): Promise<Record<string, never> | null> {
    let o = await this.ask(b, who, type, input);
    if (o.status === "waiting") { const type_ = COMMANDS[type]!, first = yesFrom(type_).includes("manager") ? "demo-manager" : STAFF.find(([, , r]) => yesFrom(type_).includes(r))![0], boss = who === first ? "demo-manager2" : first; o = await decide(b, { id: boss, role: ROLE.get(boss)! }, o.key, true); }
    if (o.status !== "done") { this.refused++; if (must) throw new Error(`${b.id} ${type}: ${o.error}`); return null; }
    return o.result as Record<string, never>;
  }

  /** What each area gets to make its own practice data. */
  private kit(b: Bank, day: Day): PracticeKit {
    return { b, day, dice: this.dice.get(b.id)!, act: (who, type, input, must = true) => this.act(b, who, type, input, must), ask: async (who, type, input) => { await this.ask(b, who, type, input); } };
  }
  /** Runs one kind of practice work in all areas. */
  async areas(b: Bank, day: Day, when: "start" | "open" | "day" | "end"): Promise<void> {
    // The drawers open before other work and close after it.
    const cash = AREAS.filter((a) => a.id === "cash"), rest = AREAS.filter((a) => a.id !== "cash");
    for (const a of when === "day" ? [...rest, ...cash] : [...cash, ...rest]) await a.practice?.[when]?.(this.kit(b, day));
  }

  /** One day at one institution, before the day closes. */
  async day(b: Bank, day: Day): Promise<void> {
    await this.areas(b, day, "open");
    const kind = b.cfg.kind, d = this.dice.get(b.id)!, p = PLANS[kind], q = b.pool, open = isBusinessDay(day);
    const accts = kind === "city" ? [] : await many<{ id: string; number: string; free: Cents; type: string }>(q, "select d.id, d.number, p.type, (-a.balance - p.min_balance)::bigint free from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type <> 'certificate'" + NORMAL + " order by md5(d.id || $1) limit 60", [day]);
    const some = (): { id: string; number: string; free: Cents } => d.pick(accts), spend = (a: { free: Cents }): Cents => Math.max(100, Math.min(Math.floor(a.free * d.next() * 0.3), d.int(2_000, 300_000)));
    if (open && accts.length) {
      for (let i = 0; i < 12; i++) await this.act(b, "demo-teller", "cash.in", { deposit: some().id, amount: d.next() < 0.02 ? d.int(1_000_100, 1_400_000) : d.int(2_000, 300_000) }, false);
      for (let i = 0; i < 8; i++) { const a = some(); await this.act(b, "demo-teller", "cash.out", { deposit: a.id, amount: spend(a) }, false); }
      for (let i = 0; i < 8; i++) await this.act(b, "demo-teller", "check.in", { deposit: some().id, amount: d.int(3_000, 900_000) }, false);
      for (let i = 0; i < 6; i++) { const a = some(); await this.act(b, "demo-teller", "move", { from: a.id, to: some().id, amount: spend(a) }, false); }
      for (let i = 0; i < 3; i++) { const a = some(); await this.act(b, "demo-teller", "transfer.send", { deposit: a.id, name: person(d), routing: FAR, account: String(d.int(10_000_000, 99_999_999)), type: "checking", amount: spend(a) }, false); }
    }
    if (open) await this.act(b, "demo-manager", "ach.receive", { content: await this.file(b, day, accts, d) });
    if (kind === "city" && open && d.next() < 0.3) await this.act(b, "demo-teller", "transfer.send", { deposit: `A-0000${d.int(1, 8)}`, name: business(d), routing: FAR, account: "5550100", type: "checking", amount: d.int(500_000, 15_000_000) }, false);
    // Borrowers who pay by hand. About one in thirty has a bad autumn and stops.
    const due = await many<{ id: string; owe: Cents; due: Day }>(q, "select l.id, (o->>'amount')::bigint - (o->>'paid')::bigint owe, o->>'due' due from loan l, lateral (select o from jsonb_array_elements(l.owed) o where (o->>'paid')::bigint < (o->>'amount')::bigint limit 1) x where l.status = 'active' and l.autopay is null and o->>'due' <= $1 order by l.id", [day]);
    for (const l of due) {
      const luck = rng(Number(l.id.slice(2)) * 7919 + p.seed)(), wait = luck < 0.035 ? 9999 : luck < 0.1 ? 19 : luck < 0.25 ? 6 : 0;
      if (addDays(l.due, wait) <= day) await this.act(b, "demo-teller", "loan.pay", { loan: l.id, amount: l.owe, from: "cash" }, false);
    }
    if (open && d.next() < 0.3) await this.lend(b, day, d);
    if (open && d.next() < 0.15) {
      const e = await one<{ id: number }>(q, "select e.id from entry e where e.kind = 'cash-in' and e.day >= $1 and not exists (select 1 from entry u where u.undoes = e.id) order by md5(e.id::text) limit 1", [addDays(day, -5)]);
      if (e) await this.act(b, "demo-teller", "entry.undo", { entry: e.id, why: "It went to the wrong account" }, false);
      const x = await one<{ loan: string; n: number }>(q, "select e.loan, e.n from loan_event e where e.type = 'pay' and (e.cash = '1000' or e.cash like 'T-%') and e.day >= $1 and not exists (select 1 from loan_event u where u.loan = e.loan and (u.undoes = e.n or u.n > e.n)) order by md5(e.loan) limit 1", [addDays(day, -5)]);
      if (x) await this.act(b, "demo-lender", "loan.undo", { ...x, why: "The check came back" }, false);
    }
    if (isMonthEnd(day)) {
      // Running costs come from the books area: payroll, bills and wear.
      const month = (year: number): Cents => Math.round((year * 100) / 12);
      if (p.fees) await this.act(b, "demo-manager", "books.journal", { memo: "Account fees for the month", lines: [{ account: "1005", amount: month(p.fees) }, { account: "4100", amount: -month(p.fees) }] });
    }
    if (day === "2026-12-15" && kind !== "city") {
      const l = await one<{ id: string }>(q, "select id from loan l where status = 'active' and jsonb_array_length(weights) = 1 and (owed->0->>'paid')::bigint = 0 and (owed->0->>'due') < '2026-10-28' order by (state->>'principal')::bigint limit 1");
      if (l) await this.act(b, "demo-lender", "loan.lose", { loan: l.id, why: "The borrower cannot pay" });
    }
  }
  private async lend(b: Bank, day: Day, d: Dice): Promise<void> {
    const kind = b.cfg.kind, acct = await one<{ customer: string; id: string }>(b.pool, "select d.customer, d.id from deposit d join product p on p.id = d.product join customer c on c.id = d.customer where d.status = 'open' and p.type <> 'certificate'" + NORMAL + " and c.kind <> 'government' and c.id not in (select customer from staff where customer is not null) and not exists (select 1 from product_info i where i.product = d.product and (i.trust or i.ira is not null or i.payout is not null)) order by md5(d.id || $1) limit 1", [`lend${day}`]);
    const who = acct ?? await one<{ customer: string; id: string }>(b.pool, "select id customer, 'cash' id from customer where kind = 'business' order by md5(id || $1) limit 1", [day]);
    if (!who) return;
    const amount = kind === "cu" ? d.int(800_000, 4_000_000) : d.int(3_000_000, 30_000_000);
    const r = await this.act(b, "demo-lender", "loan.ask", { customer: who.customer, purpose: kind === "cu" ? "Car" : "Business", amount, rate: (PLANS[kind].loanRate + d.next()).toFixed(2), count: kind === "cu" ? 60 : 120, dueDay: d.int(1, 28), fee: kind === "cu" ? 0 : 25_000 });
    const loan = r!["loan"];
    // A person's loan needs the numbers first. With a low score it stays open for a visitor.
    await this.act(b, "demo-lender", "app.numbers", { loan, use: kind === "cu" ? "car" : "personal", income: 2_500_000, debts: 40_000, summary: "Steady income. The payment fits.", papers: ["id", "income", "debts"] }, false);
    if (!(await this.act(b, "demo-manager", "loan.decide", { loan, yes: true }, false))) return;
    // A person's loan gets its cost paper and signed note before the money goes out. A car loan gets its car.
    const whoKind = await one<{ kind: string }>(b.pool, "select kind from customer where id = $1", [who.customer]);
    if (whoKind?.kind === "person") {
      if (kind === "cu") await this.act(b, "demo-lender", "col.add", { loan, kind: "car", what: "Practice car", value: amount * 2, valuedBy: "Price book" }, false);
      for (const x of await many<{ id: number }>(b.pool, "select id from letter where about = $1 and sent is null and kind = 'truth-in-lending' order by id", [loan])) await this.act(b, "demo-lender", "papers.give", { letter: x.id, way: "online" }, false);
    }
    // Every loan, also to a business, needs its signed note.
    await this.act(b, "demo-lender", "papers.sign", { loan }, false);
    // A bank that pays out in cash can run short in its vault. Then the loan waits.
    if (!(await this.act(b, "demo-lender", "loan.fund", { loan, to: who.id }, who.id !== "cash"))) return;
    if (who.id !== "cash") await this.act(b, "demo-teller", "loan.autopay", { loan, deposit: who.id });
  }
  /** A file from other banks: pay for workers, bills, one wrong number, and now and then a transfer that came back. */
  private async file(b: Bank, day: Day, accts: { number: string; type?: string }[], d: Dice): Promise<string> {
    const city = b.cfg.kind === "city", own: { number: string; type?: string }[] = city ? await many<{ number: string; type: string }>(b.pool, "select d.number, p.type from deposit d join product p on p.id = d.product order by d.id") : accts, eight = FAR.slice(0, 8), stamp = Number(day.slice(5).replace("-", "")) * 1000;
    const row = (i: number, code: number, account: string, amount: Cents): AchEntry => ({ code, routing: b.cfg.routing, account, amount, id: `N${i}`, name: person(d), trace: eight + String(stamp + i).padStart(7, "0") });
    // The code says checking or savings, so it must fit the account that we picked.
    const to = (i: number, last: 2 | 7, amount: Cents): AchEntry => { const a = d.pick(own); return row(i, (a.type === "savings" ? 30 : 20) + last, a.number, amount); };
    const entries = city ? [to(1, 2, d.int(5_000_000, 40_000_000))] : [...Array.from({ length: 10 }, (_, i) => to(i, 2, d.int(80_000, 420_000))), to(11, 7, d.int(2_000, 40_000)), to(12, 7, d.int(2_000, 40_000)), row(13, 22, "7999999999", d.int(10_000, 90_000))];
    const back = d.next() < 0.1 ? await one<{ trace: string; amount: Cents; account: string }>(b.pool, "select trace, amount, account from transfer where status = 'settled' order by id desc limit 1") : undefined;
    if (back) entries.push({ ...row(14, 21, back.account, back.amount), returns: { reason: "R03", trace: back.trace } });
    return writeAch({ to: b.cfg.routing, from: FAR, toName: b.cfg.name, fromName: "Practice Bank", day, modifier: "A", batches: [{ company: city ? "County Treasurer" : "Local Employers", companyId: "990000001", kind: "PPD", what: city ? "TAXES" : "PAYROLL", effective: day, odfi: eight, entries }] });
  }

  /** The three shared loans. The lead asks, each partner answers, and the lead pays out. */
  async share(deliver: () => Promise<number>): Promise<void> {
    for (const s of SHARED) {
      const lead = this.banks.get(s.lead)!, parts = ORDER.filter((k) => k !== s.lead && s[k] > 0), cu = s.lead === "cu";
      const customer = (await this.act(lead, "demo-lender", "customer.add", { name: s.borrower, kind: "business", naics: practiceSector(s.borrower) }))!["customer"];
      const deposit = (await this.act(lead, "demo-lender", "deposit.open", { customer, product: cu ? "share" : "checking", amount: 20_000_000 }))!["deposit"];
      const loan = (await this.act(lead, "demo-lender", "loan.ask", { customer, purpose: s.purpose, amount: ORDER.reduce((t, k) => t + s[k], 0) * 100, rate: s.rate, count: s.count, dueDay: 15, parts: parts.map((k) => ({ lender: k, amount: s[k] * 100 })) }))!["loan"];
      if (s[s.lead] > 2_000_000) await this.act(lead, "demo-board", "board.yes", { about: loan }); // above the amount where the board votes too
      await this.act(lead, "demo-manager", "loan.decide", { loan, yes: true }); await deliver();
      for (const k of parts) { const x = this.banks.get(k)!, offer = await one<{ id: string }>(x.pool, "select id from bought where lender = $1 and loan = $2", [s.lead, loan]); await this.act(x, "demo-manager", "part.answer", { part: offer!.id, yes: true }); }
      await deliver();
      await this.act(lead, "demo-lender", "papers.sign", { loan }, false); await this.act(lead, "demo-lender", "loan.fund", { loan, to: deposit }); await this.act(lead, "demo-teller", "loan.autopay", { loan, deposit }); await deliver();
    }
  }
  /** Leaves some work open, so that a visitor has something to do. */
  async leaveWork(deliver: () => Promise<number>): Promise<void> {
    for (const b of this.banks.values()) {
      const city = b.cfg.kind === "city", acct = await one<{ id: string; customer: string }>(b.pool, "select d.id, d.customer from deposit d join acct a on a.id = d.id join product p on p.id = d.product where p.type <> 'certificate'" + NORMAL + " and d.status = 'open' order by a.balance limit 1");
      await this.ask(b, "demo-teller", "transfer.send", { deposit: acct!.id, name: "Bluestem Roofing", routing: FAR, account: "5550142", type: "checking", amount: 1_250_000 });
      const biz = await one<{ id: string }>(b.pool, "select id from customer where kind in ('business','person') and not is_owner order by id limit 1"), t = b.cfg.kind === "cu" ? 12_000_000 : 0;
      await this.act(b, "demo-lender", "loan.ask", { customer: biz!.id, purpose: city ? "Small business" : "Business", amount: t || 24_000_000, rate: "6.9", count: 120, dueDay: 10 });
      await this.act(b, "demo-lender", "loan.ask", { customer: biz!.id, purpose: "Too large on purpose", amount: PLANS[b.cfg.kind].capital * 100 * 0.2, rate: "6.5", count: 180, dueDay: 10 });
    }
    const lead = this.banks.get("bank")!, who = await one<{ id: string }>(lead.pool, "select id from customer where kind = 'business' order by id desc limit 1");
    const loan = (await this.act(lead, "demo-lender", "loan.ask", { customer: who!.id, purpose: "New barn, shared", amount: 90_000_000, rate: "6.2", count: 180, dueDay: 15, parts: [{ lender: "cu", amount: 20_000_000 }, { lender: "npo", amount: 30_000_000 }] }))!["loan"];
    await this.act(lead, "demo-manager", "loan.decide", { loan, yes: true }); await deliver();
  }
  async close(b: Bank, day: Day): Promise<void> { await this.act(b, "demo-manager", "day.close", { day }); }
}
export { ORDER };
