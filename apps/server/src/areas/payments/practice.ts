// Made-up wires, instant payments and bill payments for the four practice institutions.
import { NORMAL } from "../../shared.ts";
import { addDays, routing, weekday } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { PracticeKit } from "../../registry.ts";

/** Numbers that start with 99 belong to no real bank. */
const FAR = routing("99000099");
const BILLS = ["Vista Verde Water", "Prairie Power", "Alder County Tax", "Foothill Insurance", "Main Street Books", "Quarry Creek Cafe", "Bluestem Hardware", "Sagebrush Print Shop"];
const PEOPLE = ["Ada Farrow", "Ben Jessup", "Carla Dunmore", "Dev Marchetti", "Elena Okonjo", "Farid Quintero", "Grace Iverley", "Hugo Tremblay"];
const REASONS = ["Pay for goods", "Family help", "Farm supply bill", "Rent", "Repair work"];

interface Acct { id: string; number: string; customer: string; name: string; phone: string | null; free: Cents }
const accounts = (k: PracticeKit, salt: string): Promise<Acct[]> => many<Acct>(k.b.pool,
  `select d.id, d.number, d.customer, c.name, c.phone, (-a.balance - p.min_balance)::bigint free
   from deposit d join acct a on a.id = d.id join product p on p.id = d.product join customer c on c.id = d.customer
   where d.status = 'open' and p.type <> 'certificate'${NORMAL} and ($2 = 'city' or c.kind <> 'government') and (-a.balance - p.min_balance) > 50000
   order by md5(d.id || $1) limit 20`, [salt, k.b.cfg.kind]);

export async function start(k: PracticeKit): Promise<void> {
  const accts = await accounts(k, "pay-start"), d = k.dice, big = k.b.cfg.kind === "city";
  for (const a of accts.slice(0, 2)) {
    for (let i = 0; i < 2; i++) {
      const r = await k.act("demo-teller", "payee.add", { customer: a.customer, name: d.pick(BILLS), address: `${d.int(100, 990)} Main Street, Vista Verde`, routing: FAR, account: String(d.int(10_000_000, 99_999_999)) }, false);
      if (r && i === 0) {
        const amount = Math.max(1000, Math.min(big ? 400_000 : 9_000, Math.floor(a.free / 4)));
        await k.act("demo-teller", "plan.add", { deposit: a.id, payee: r.payee, amount, way: d.pick(["transfer", "transfer", "check"]), first: addDays(k.day, 2 + d.int(0, 4)) }, false);
      }
    }
  }
}

export async function day(k: PracticeKit): Promise<void> {
  const accts = await accounts(k, k.day), d = k.dice, big = k.b.cfg.kind === "city";
  if (!accts.length) return;
  const size = (a: Acct): Cents => Math.max(1000, Math.min(big ? d.int(50_000, 200_000) : d.int(2_000, 30_000), Math.floor(a.free / 10)));
  const open = await one<{ id: string }>(k.b.pool, "select id from pay_instant where direction = 'out' and status = 'notsure' order by id limit 1");
  if (open) await k.act("demo-operations", "instant.recall", { instant: open.id, returned: true }, false);
  // Instant payments: one or two in, and one or two out, every day.
  for (let i = 0, n = 1 + Math.floor(d.next() * 2); i < n; i++) {
    const a = d.pick(accts), r = await k.act("demo-operations", "instant.receive", { account: a.number, name: d.pick(PEOPLE), bank: "Practice Bank", routing: FAR, amount: size(a) }, false);
    if (r) await k.act("demo-operations", "instant.answer", { instant: r.instant, yes: d.next() < 0.9 }, false);
  }
  for (let i = 0, n = 1 + Math.floor(d.next() * 2); i < n; i++) {
    const a = d.pick(accts), reply = d.next() < 0.06 ? "none" : d.next() < 0.94 ? "yes" : "no";
    await k.act("demo-teller", "instant.send", { deposit: a.id, name: d.pick(PEOPLE), bank: "Practice Bank", routing: FAR, account: String(d.int(10_000_000, 99_999_999)), amount: size(a), fraudOk: true, reply }, false);
  }
  // Wires: one or two each week, on Monday.
  if (weekday(k.day) === 1) {
    const withPhone = accts.filter((a) => a.phone), a = d.pick(withPhone.length ? withPhone : accts), amount = Math.max(1000, Math.min(big ? d.int(500_000, 2_000_000) : d.next() < 0.5 ? d.int(310_000, 450_000) : d.int(5_000, 120_000), Math.floor(a.free / 3)));
    if (a.phone) {
      const r = await k.act("demo-teller", "wire.new", { deposit: a.id, sender: a.name, receiver: d.pick(PEOPLE), bank: "Practice Bank", routing: FAR, account: String(d.int(10_000_000, 99_999_999)), amount, reason: d.pick(REASONS), abroad: false, afterCutoff: false }, false);
      if (r) {
        const cb = await k.act("demo-lender", "wire.callback", { wire: r.wire, calledBy: a.name, number: a.phone }, false);
        if (cb) await k.act("demo-teller", "wire.send", { wire: r.wire }, false);
      }
    }
    const b = d.pick(accts), inAmt = Math.max(1000, Math.min(big ? d.int(100_000, 1_000_000) : d.int(5_000, 400_000), Math.floor(b.free / 5)));
    await k.act("demo-operations", "wire.receive", { account: d.next() < 0.7 ? b.number : "9999999999", receiver: b.name, sender: d.pick(PEOPLE), bank: "Practice Bank", routing: FAR, amount: inAmt, reason: "Payment for a bill" }, false);
  }
}

export async function end(k: PracticeKit): Promise<void> {
  const accts = await accounts(k, "pay-end"), d = k.dice;
  if (!accts.length) return;
  const a = d.pick(accts), amount = Math.max(1000, Math.min(d.int(310_000, 450_000), Math.floor(a.free / 2)));
  await k.act("demo-teller", "wire.new", { deposit: a.id, sender: a.name, receiver: d.pick(PEOPLE), bank: "Practice Bank", routing: FAR, account: String(d.int(10_000_000, 99_999_999)), amount, reason: "Waits for its call-back check", abroad: false, afterCutoff: false }, false);
  const b = d.pick(accts);
  await k.act("demo-operations", "wire.receive", { account: "9999999999", receiver: "Unknown person", sender: d.pick(PEOPLE), bank: "Practice Bank", routing: FAR, amount: d.int(10_000, 300_000), reason: "Wrong account number" }, false);
}
