// What the books area does on the made-up days. Fixed made-up numbers, so that each run is the same.
import { addDays, dayOfMonth, isMonthEnd, routing, writeStatement } from "@cb/engine";
import type { Kind } from "@cb/engine";
import { many, one, tx } from "../../db.ts";
import { post } from "../../ledger.ts";
import type { PracticeKit } from "../../registry.ts";
import { ourOpen } from "./match.ts";
import { DUE_DAYS, STEPS } from "./year.ts";

/** Dollars in a year: pay, computer systems, other running costs. */
const COSTS: Record<Kind, [number, number, number]> = { bank: [2_670_000, 580_000, 1_600_000], cu: [950_000, 210_000, 570_000], npo: [3_800_000, 830_000, 2_290_000], city: [1_650_000, 360_000, 990_000] };
const JOBS: [string, number, string][] = [["President", 16, "24"], ["Head of lending", 12, "22"], ["Head of operations", 11, "22"], ["Branch manager", 9, "20"], ["Loan officer", 9, "20"], ["Accountant", 8, "19"], ["Operations clerk", 6, "16"], ["Teller, first window", 5, "14"], ["Teller, second window", 5, "14"], ["Other staff together", 19, "18"]];
const VENDORS = ["Pretend Core Systems Co", "Foothill Power and Water", "High Mesa Cleaning", "Cottonwood Insurance Agency", "Granite Office Supply"];
const cents = (dollars: number): number => Math.round(dollars * 100);
const vendor = (i: number): string => `V-${String(i + 1).padStart(4, "0")}`;

export async function practiceStart(k: PracticeKit): Promise<void> {
  const kind = k.b.cfg.kind, [pay, tech, other] = COSTS[kind], m = k.day.slice(0, 7);
  for (const [i, [title, part, held]] of JOBS.entries()) {
    const r = await k.act("demo-operations", "payroll.person", { id: `P-${String(i + 1).padStart(2, "0")}`, title, yearly: cents((pay * part) / 100), heldPercent: held });
    if (r?.["request"]) await k.act("demo-manager", "payroll.person.ok", { request: r["request"] });
  }
  for (const [i, name] of VENDORS.entries()) {
    const r = await k.act("demo-operations", "vendor.add", { name, routing: routing(`9900002${i}`), account: String(40_000_000 + i * 1117) });
    if (r?.["request"]) await k.act("demo-manager", "vendor.ok", { vendor: vendor(i), request: r["request"] });
  }
  const assets: [string, "building" | "equipment", number, number][] = kind === "city" ? [["Computers", "equipment", 90_000, 48]] : [["Main office building", "building", kind === "cu" ? 900_000 : 2_100_000, 360], ["Vault and counters", "equipment", 240_000, 120], ["Computers", "equipment", 130_000, 48]];
  for (const [name, what, cost, months] of assets) await k.act("demo-operations", "asset.buy", { name, kind: what, cost: cents(cost), months });
  await k.act("demo-operations", "bill.add", { vendor: vendor(3), number: "POL-2026", amount: cents(other * 0.12), line: "5120", due: k.day, months: 12, dept: "Management" });
  for (const [line, yearly] of [["5100", pay], ["5110", tech], ["5120", other * 0.75], ["5130", kind === "city" ? 22_000 : 130_000]] as const) await k.act("demo-operations", "budget.set", { line, month: m, months: 12, amount: cents(yearly / 12) });
  await k.act("demo-operations", "budget.set", { line: "4000", month: m, months: 12, amount: cents((kind === "city" ? 880_000 : kind === "cu" ? 1_580_000 : kind === "npo" ? 11_400_000 : 6_700_000) / 12) });
  // Some money of ours stands at another bank. The city bank keeps none there.
  if (kind !== "city") await k.act("demo-operations", "books.hand", { memo: "Money placed at another bank (pretend)", dept: "Operations", lines: [{ account: "1008", amount: cents(250_000) }, { account: "1005", amount: -cents(250_000) }] });
  if (kind !== "cu") await history(k);
}
/** The old system kept some profit of earlier years. Here that part of the owners' money gets its right name, with what was kept in each year. */
async function history(k: PracticeKit): Promise<void> {
  const capital = -(await one<{ balance: number }>(k.b.pool, "select balance from acct where id = '3000'"))!.balance, kept = Math.floor(capital / 10), year = Number(k.day.slice(0, 4));
  await tx(k.b.pool, async (q) => {
    await post({ q, bank: k.b, day: k.day, staff: "system", command: null }, { kind: "start", memo: "Profit of earlier years, from the old system" }, [["3000", kept], ["3100", -kept]]);
    for (const y of [year - 1, year - 2]) await q.query("insert into past_year values ($1, $2) on conflict do nothing", [y, Math.floor(kept * 0.3)]);
  });
}

/** The statement of yesterday, made from our own entries. Now and then an item is late, or they charge a fee that we do not know yet. */
async function statements(k: PracticeKit): Promise<void> {
  const q = k.b.pool, day = addDays(k.day, -1);
  for (const s of await many<{ id: number }>(q, "select id from stmt where reviewed_by is null and day < $1 order by id limit 3", [day])) await k.act("demo-manager", "stmt.review", { statement: s.id }, false);
  const open = await many<{ stmt: number; n: number; kind: string }>(q, "select l.stmt, l.n, l.kind from stmt_line l join stmt h on h.id = l.stmt where l.entry is null and h.reviewed_by is null and h.day < $1 order by 1, 2", [addDays(day, -1)]);
  for (const o of open.slice(0, 1)) await k.act("demo-operations", "match.book", { statement: o.stmt, line: o.n, to: "5120", memo: `${o.kind}, from the statement` }, false);
  for (const account of ["1005", "1008", "2320"]) {
    const last = await one<{ day: string; closing: number }>(q, "select day, closing from stmt where account = $1 order by day desc limit 1", [account]);
    const from = (await one<{ d: string | null }>(q, "select min(day) d from stmt where account = $1", [account]))!.d;
    // The first Fed statement starts on the second day. Other accounts start when they have something to match.
    const todays = await ourOpen(q, account, day, day);
    // The first day of the books holds everything that came from the old system, so statements start after it.
    if (!last && (day <= (await one<{ d: string }>(q, "select min(day) d from entry"))!.d || (account !== "1005" && !todays.length))) continue;
    if (last && (day <= last.day || (account !== "1005" && !(await ourOpen(q, account, from!, day)).length))) continue;
    const opening = last?.closing ?? (await one<{ n: number }>(q, "select coalesce(sum(l.amount), 0)::bigint n from line l join entry e on e.id = l.entry join acct a on a.id = l.acct where a.gl = $1 and e.day < $2", [account, day]))!.n;
    const late = from ? (await ourOpen(q, account, from, addDays(day, -1))).filter(() => k.dice.next() < 0.8) : [];
    const now = todays.filter((_, i) => !(i === 0 && k.dice.next() < 0.25));
    const items = [...late, ...now].map((e) => ({ amount: e.amount, kind: e.memo, ref: `E${e.entry}` }));
    if (account === "1005" && k.dice.next() < 0.15) items.push({ amount: -k.dice.int(500, 9_000), kind: "Fed service fee", ref: `FEE-${day}` });
    await k.act("demo-operations", "stmt.load", { account, content: writeStatement({ account, day, opening, closing: opening + items.reduce((t, i) => t + i.amount, 0), items }) });
  }
}

async function bills(k: PracticeKit): Promise<void> {
  const q = k.b.pool, [, tech, other] = COSTS[k.b.cfg.kind], m = k.day.slice(0, 7);
  // The monthly bills come once, on the first practice day of each month.
  if (!(await one(q, "select 1 from bill where number = $1", [`SYS-${m}`]))) {
    await k.act("demo-operations", "bill.add", { vendor: vendor(0), number: `SYS-${m}`, amount: cents(tech / 12), line: "5110", due: addDays(k.day, 6), dept: "Operations" });
    await k.act("demo-operations", "bill.add", { vendor: vendor(1), number: `UTL-${m}`, amount: cents((other * 0.45) / 12), line: "5120", due: addDays(k.day, 9), dept: "Branch services" });
    await k.act("demo-operations", "bill.add", { vendor: vendor(2), number: `CLN-${m}`, amount: cents((other * 0.3) / 12), line: "5120", due: addDays(k.day, 20), dept: "Branch services" });
  }
  if (k.dice.next() < 0.15) await k.act("demo-operations", "bill.add", { vendor: vendor(4), number: `OS-${k.day}`, amount: k.dice.int(20_000, 400_000), line: "5120", due: addDays(k.day, 14) }, false);
  const due = await many<{ id: string }>(q, "select id from bill where paid is null and due <= $1 order by id limit 2", [addDays(k.day, 2)]);
  for (const [i, b] of due.entries()) await k.act("demo-operations", "bill.pay", { bill: b.id, how: i ? "check" : "transfer" });
  const out = await one<{ id: string }>(q, "select id from bill where how = 'check' and cashed is null and paid <= $1 order by id limit 1", [addDays(k.day, -3)]);
  if (out) await k.act("demo-operations", "bill.cashed", { bill: out.id });
}

async function people(k: PracticeKit): Promise<void> {
  const q = k.b.pool, d = dayOfMonth(k.day);
  if (d === 15 || isMonthEnd(k.day)) {
    const r = await k.act("demo-operations", "payroll.run", { period: `${k.day.slice(0, 7)}-${d === 15 ? 1 : 2}` }, false);
    if (r?.["request"]) await k.act("demo-manager", "payroll.run.ok", { request: r["request"] }, false);
  }
  if (d === 3) {
    const held = -(await one<{ balance: number }>(q, "select balance from acct where id = '2340'"))!.balance;
    if (held > 0) await k.act("demo-operations", "payroll.taxpay", { amount: held }, false);
  }
}

async function suspense(k: PracticeKit): Promise<void> {
  const q = k.b.pool;
  for (const x of await many<{ id: string }>(q, "select u.id from unclear u where u.cleared is null and u.day <= $1 and not exists (select 1 from unclear_note n where n.item = u.id and n.day > $2) order by u.id limit 4", [addDays(k.day, -24), addDays(k.day, -20)])) await k.act("demo-manager", "unclear.note", { item: x.id, note: "We asked the sender again. We wait for the answer." });
  const mine = await one<{ id: string; side: string }>(q, "select id, side from unclear where cleared is null and about is null and day <= $1 and id like 'X-%' and memo like 'Practice:%' order by id limit 1", [addDays(k.day, -4)]);
  if (mine && k.dice.next() < 0.5) await k.act("demo-operations", "unclear.clear", { item: mine.id, to: mine.side === "in" ? "4210" : "5120", memo: "The sender could not be found" });
  const count = (await one<{ n: number }>(q, "select count(*) n from unclear where cleared is null"))!.n;
  if (count === 0 || (count < 4 && k.dice.next() < 0.1)) {
    const side = k.dice.next() < 0.7 ? "in" : "out";
    await k.act("demo-operations", "unclear.add", { side, amount: k.dice.int(2_000, 250_000), through: "fed", memo: `Practice: money ${side === "in" ? "came in" : "went out"} with no clear account` });
  }
}

async function monthEndList(k: PracticeKit): Promise<void> {
  const last = addDays(`${k.day.slice(0, 7)}-01`, -1).slice(0, 7);
  if (dayOfMonth(k.day) < 3 || last < "2026-09" || (await one(k.b.pool, "select 1 from month_close where month = $1", [last]))) return;
  const done = new Set((await many<{ step: string }>(k.b.pool, "select step from month_step where month = $1", [last])).map((s) => s.step));
  for (const [step] of STEPS) if (!done.has(step)) await k.act("demo-operations", "month.step", { month: last, step }, false);
  await k.act("demo-manager", "month.close", { month: last }, false);
}

async function owners(k: PracticeKit, amount: number): Promise<void> {
  const kind = k.b.cfg.kind, q = k.b.pool;
  if (kind === "cu") return;
  const who = await many<{ id: string }>(q, kind === "npo" ? "select id from customer where is_owner order by id limit 1" : kind === "city" ? "select id from customer order by id limit 1" : "select id from customer where kind = 'person' order by id limit 5");
  if (who.length) await k.act("demo-operations", "dividend.declare", { vote: `${k.day.slice(0, 4)}-${kind}-${k.day.slice(5)}`, voteDay: k.day, payees: who.map((w) => ({ customer: w.id, amount })) }, false);
}

export async function practiceDay(k: PracticeKit): Promise<void> {
  await statements(k);
  await bills(k);
  await people(k);
  await suspense(k);
  await monthEndList(k);
  if (DUE_DAYS.includes(k.day.slice(5))) {
    const owed = -(await one<{ balance: number }>(k.b.pool, "select balance from acct where id = '2360'"))!.balance;
    if (owed > 0) await k.act("demo-operations", "tax.pay", { amount: owed }, false);
  }
  const waiting = await one<{ id: string }>(k.b.pool, "select id from dividend where paid is null order by id limit 1");
  if (waiting) await k.act("demo-operations", "dividend.pay", { dividend: waiting.id }, false);
  else if (!(await one(k.b.pool, "select 1 from dividend"))) await owners(k, cents(2_000));
}
/** One payment to owners stays declared and not paid, for a visitor to try. */
export async function practiceEnd(k: PracticeKit): Promise<void> {
  if (!(await one(k.b.pool, "select 1 from dividend where paid is null"))) await owners(k, cents(1_500));
}
