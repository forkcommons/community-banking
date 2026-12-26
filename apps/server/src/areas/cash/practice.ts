// Practice data for cash. Same seed, same numbers, every run.
import { NORMAL } from "../../shared.ts";
import { addDays, isBusinessDay, weekday } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { PracticeKit } from "../../registry.ts";
import { greedyCounts } from "./helpers.ts";

const OPEN_COUNTS = { "2000": 15, "1000": 10, "500": 10, "100": 40, "25": 40, "10": 20, "5": 20, "1": 50 } as const;
const branchOfCustomer = async (k: PracticeKit, customer: string): Promise<string> =>
  (await one<{ branch: string }>(k.b.pool, "select branch from customer_branch where customer = $1", [customer]))?.branch ?? "BR-01";
const drawerOf = async (k: PracticeKit, teller: string): Promise<string | null> =>
  (await one<{ id: string }>(k.b.pool, "select id from drawer where teller = $1", [teller]))?.id ?? null;
const acctBalance = async (k: PracticeKit, id: string): Promise<Cents> =>
  (await one<{ balance: Cents }>(k.b.pool, "select balance from acct where id = $1", [id]))?.balance ?? 0;

interface OpenAcct { id: string; customer: string; free: Cents }
async function pickAccount(k: PracticeKit, salt: string, minFree: Cents): Promise<OpenAcct | null> {
  const rows = await many<OpenAcct>(k.b.pool, `select d.id, d.customer, (-a.balance - p.min_balance)::bigint free
    from deposit d join acct a on a.id = d.id join product p on p.id = d.product
    where d.status = 'open' and p.type <> 'certificate'${NORMAL} and -a.balance - p.min_balance > 0
    order by md5(d.id || $1)`, [salt]);
  return rows.find((r) => r.free >= minFree) ?? null;
}
async function customerName(k: PracticeKit, customer: string): Promise<{ name: string; address: string | null }> {
  return (await one<{ name: string; address: string | null }>(k.b.pool, "select name, address from customer where id = $1", [customer])) ?? { name: "Practice Customer", address: null };
}

/** Steps that are sure to work on this account today, for a visit in one form. */
async function visitSteps(k: PracticeKit, acct: OpenAcct, salt: string): Promise<object[] | null> {
  const d = k.dice, free = acct.free, who = await customerName(k, acct.customer);
  const pattern = d.int(0, 3);
  if (pattern === 0) {
    const cin = d.int(1_000, 30_000), cout = Math.min(d.int(500, 10_000), Math.max(100, Math.floor(free / 3)));
    return [{ type: "cash.in", deposit: acct.id, amount: cin }, { type: "cash.out", deposit: acct.id, amount: cout }];
  }
  if (pattern === 1 && free > 250_000) {
    const camount = d.int(5_000, 80_000), back = Math.min(d.int(500, 8_000), camount);
    return [{ type: "cashback", deposit: acct.id, amount: camount, back }];
  }
  if (pattern === 2) {
    const l = await one<{ id: string; owe: Cents }>(k.b.pool, `select l.id, ((o->>'amount')::bigint - (o->>'paid')::bigint) owe from loan l,
      lateral (select o from jsonb_array_elements(l.owed) o where (o->>'paid')::bigint < (o->>'amount')::bigint limit 1) x
      where l.status = 'active' and l.customer = $1 order by md5(l.id || $2) limit 1`, [acct.customer, salt]);
    if (l && l.owe > 0 && l.owe <= free) return [{ type: "loan.pay", loan: l.id, amount: l.owe, from: acct.id }];
  }
  const amount = Math.min(d.int(2_000, 40_000), Math.max(1_000, Math.floor(free / 4)));
  return [{ type: "bankcheck.sell", kind: d.next() < 0.2 ? "money_order" : "bank_check", amount, from: acct.id, payee: who.name, buyer: acct.customer }];
}

async function openDrawers(k: PracticeKit): Promise<void> {
  const city = k.b.cfg.kind === "city";
  for (const teller of ["demo-teller", "demo-lender"]) {
    const drawer = await drawerOf(k, teller);
    if (!drawer) continue;
    if (await one(k.b.pool, "select 1 from drawer_session where drawer = $1 and status = 'open'", [drawer])) continue;
    await k.act(teller, "drawer.open", { drawer, counts: OPEN_COUNTS });
  }
}

async function closeDrawers(k: PracticeKit): Promise<void> {
  const city = k.b.cfg.kind === "city";
  for (const teller of ["demo-teller", "demo-lender"]) {
    const drawer = await drawerOf(k, teller);
    if (!drawer) continue;
    if (!(await one(k.b.pool, "select 1 from drawer_session where drawer = $1 and status = 'open'", [drawer]))) continue;
    const expected = await acctBalance(k, drawer);
    let diff = 0;
    if (k.dice.next() < 0.15 && expected > 200) diff = k.dice.pick([-100, -50, 50, 100]);
    const counts = greedyCounts(expected + diff);
    await k.act(teller, "drawer.close", { drawer, counts, ...(diff ? { reason: "Small counting difference" } : {}) });
  }
}

export default {
  start: async (k: PracticeKit): Promise<void> => {
    const city = k.b.cfg.kind === "city", q = k.b.pool;
    const branches: [string, string, string][] = city ? [["BR-01", "Main branch", "100 Main Street"]] : [["BR-01", "Main branch", "100 Main Street"], ["BR-02", "North branch", "400 North Avenue"]];
    for (const [id, name, address] of branches) await q.query("insert into branch (id, name, address) values ($1,$2,$3) on conflict (id) do nothing", [id, name, address]);
    for (const staff of ["demo-teller", "demo-lender", "demo-manager", "demo-manager2", "demo-operations", "demo-compliance", "demo-admin", "demo-board", "demo-auditor"]) {
      const branch = staff === "demo-lender" && !city ? "BR-02" : "BR-01";
      await q.query("insert into staff_branch (staff, branch) values ($1,$2) on conflict (staff) do update set branch = excluded.branch", [staff, branch]);
    }
    await q.query(`insert into customer_branch (customer, branch) select id, case when $1 and mod(abs(hashtext(id)), 2) = 1 then 'BR-02' else 'BR-01' end from customer on conflict (customer) do nothing`, [!city]);
    await q.query("insert into deposit_branch select d.id, b.branch from deposit d join customer_branch b on b.customer = d.customer on conflict (deposit) do nothing");
    await q.query("insert into loan_branch select l.id, b.branch from (select id, customer from loan union all select id, customer from credit_line) l join customer_branch b on b.customer = l.customer on conflict (acct) do nothing");
    for (const [name, cents] of [["vault_limit", 500_000_000], ["over_short_sign", 5000], ["drawer_limit", 10_000_000], ["box_late_fee", 2000]] as const)
      await k.act("demo-manager", "cash.setting", { name, cents });
    await k.act("demo-operations", "drawer.add", { teller: "demo-teller", branch: "BR-01", limit: 1_000_000_000 });
    await k.act("demo-operations", "drawer.add", { teller: "demo-lender", branch: city ? "BR-01" : "BR-02", limit: 1_000_000_000 });
    if (!city) {
      await k.act("demo-operations", "machine.add", { branch: "BR-01", name: "Front ATM", kind: "atm" });
      await k.act("demo-operations", "machine.add", { branch: "BR-01", name: "Lobby coin counter", kind: "coin" });
      const boxIds: string[] = [];
      for (const [size, rent] of [["small", 3500], ["small", 3500], ["medium", 5000], ["medium", 5000], ["large", 7500], ["large", 7500]] as const)
        boxIds.push((await k.act("demo-operations", "box.add", { branch: "BR-01", size, rent }))!["box"] as string);
      const holders = await many<{ customer: string; id: string; free: Cents }>(q, `select distinct on (d.customer) d.customer, d.id, (-a.balance - p.min_balance)::bigint free
        from deposit d join acct a on a.id = d.id join product p on p.id = d.product
        where d.status = 'open' and p.type <> 'certificate'${NORMAL} and -a.balance - p.min_balance > 100_000 order by d.customer, md5(d.id || 'box')`);
      const picks = holders.slice(0, 4);
      if (picks.length >= 1) await k.act("demo-teller", "box.rentout", { box: boxIds[0]!, renters: picks[0]!.customer === picks[1]?.customer ? [picks[0]!.customer] : [picks[0]!.customer, picks[1]!.customer] });
      if (picks.length >= 2) await k.act("demo-teller", "box.rentout", { box: boxIds[1]!, renters: [picks[1]!.customer] });
      if (picks.length >= 3) await k.act("demo-teller", "box.rentout", { box: boxIds[2]!, renters: [picks[2]!.customer] });
      if (picks.length >= 1) await k.act("demo-teller", "box.rent", { box: boxIds[0]!, from: picks[0]!.id });
      if (picks.length >= 2) await k.act("demo-teller", "box.rent", { box: boxIds[1]!, from: picks[1]!.id });
      if (picks.length >= 3) await q.query("update box set rent_through = $2 where id = $1", [boxIds[2]!, addDays(k.day, -5)]);
    }
    // The shared-loan setup opens accounts with cash before the first day starts.
    await openDrawers(k);
  },

  open: async (k: PracticeKit): Promise<void> => { await openDrawers(k); },

  day: async (k: PracticeKit): Promise<void> => {
    const day = k.day, d = k.dice, city = k.b.cfg.kind === "city", q = k.b.pool, open = isBusinessDay(day);
    if (open) {
      // Cash that sits too long in a drawer goes to the vault.
      for (const teller of ["demo-teller", "demo-lender"]) {
        const drawer = await drawerOf(k, teller);
        if (!drawer) continue;
        const bal = await acctBalance(k, drawer);
        if (bal > 100_000 && d.next() < 0.35) {
          const amount = Math.min(bal, d.int(50_000, 150_000));
          if (amount >= 10_000) await k.act(teller, "vault.move", { drawer, way: "to_vault", amount, reason: "Extra cash moved to the vault" });
        }
      }
      if (!city) {
        // One visit at the main branch, and some days at the north branch.
        const a = await pickAccount(k, `${day}-visit1`, 120_000);
        if (a) { const steps = await visitSteps(k, a, `${day}-visit1`); if (steps) await k.act("demo-teller", "visit.do", { customer: a.customer, steps }); }
        if (d.next() < 0.4) {
          const b = await pickAccount(k, `${day}-visit2`, 120_000);
          if (b) { const steps = await visitSteps(k, b, `${day}-visit2`); if (steps) await k.act("demo-lender", "visit.do", { customer: b.customer, steps }); }
        }
        // A bank check from an account, and now and then one bought with cash and logged.
        if (d.next() < 0.25) {
          const a2 = await pickAccount(k, `${day}-bc`, 150_000);
          const drawer = await drawerOf(k, "demo-teller");
          if (a2 && drawer && (await acctBalance(k, drawer)) + 350_000 < 10_000_000) {
            const who = await customerName(k, a2.customer);
            await k.act("demo-teller", "bankcheck.sell", { kind: d.pick(["bank_check", "money_order"]), amount: d.int(300_000, 500_000), from: "cash", payee: who.name, buyer: a2.customer, buyerName: who.name, buyerAddress: who.address ?? "10 Main Street", buyerBorn: "1985-04-12", idKind: "Colorado driver license", idNumber: `D${d.int(1000000, 9999999)}` });
          }
        } else {
          const a2 = await pickAccount(k, `${day}-bc`, 150_000);
          if (a2) {
            const amount = Math.min(d.int(3_000, 60_000), Math.floor(a2.free / 4));
            if (amount > 0) await k.act("demo-teller", "bankcheck.sell", { kind: "bank_check", amount, from: a2.id, payee: "Practice Payee", buyer: a2.customer });
          }
        }
        const older = async (): Promise<{ number: string; amount: Cents } | undefined> =>
          one<{ number: string; amount: Cents }>(q, "select number, amount from bank_check where status = 'issued' and day < $1 order by md5(number || $1) limit 1", [day]);
        if (d.next() < 0.12) { const x = await older(); if (x) await k.act("demo-teller", "bankcheck.lost", { number: x.number, why: "The buyer says it was lost" }); }
        if (d.next() < 0.08) { const x = await older(); if (x) await k.act("demo-teller", "bankcheck.void", { number: x.number, why: "Sold by mistake" }); }
        if (d.next() < 0.5) { const x = await older(); if (x) await k.act("demo-operations", "bankcheck.pay", { number: x.number, amount: x.amount }); }
        // Night drops: open yesterday's bags, then put one in for tomorrow.
        for (const n of await many<{ id: number; declared: Cents }>(q, "select id, declared from night_drop where status = 'waiting' and day < $1 order by id", [day]))
          await k.act("demo-teller", "nightdrop.open", { drop: n.id, amount: n.declared });
        if (d.next() < 0.7) {
          const a3 = await pickAccount(k, `${day}-drop`, 50_000);
          if (a3) {
            const amount = d.int(5_000, 40_000);
            await k.act("demo-teller", "nightdrop.drop", { branch: await branchOfCustomer(k, a3.customer), bag: `ND-${day}`, customer: a3.customer, deposit: a3.id, amount });
          }
        }
        // Machines: load on Monday, count now and then.
        if (weekday(day) === 1) {
          for (const [mid, amount] of [["M-001", 300_000], ["M-002", 100_000]] as const) {
            if (await one(q, "select 1 from machine where id = $1", [mid])) await k.act("demo-operations", "machine.load", { machine: mid, amount });
          }
        }
        if (d.next() < 0.25) {
          const m = await one<{ id: string }>(q, "select m.id from machine m join acct a on a.id = m.id where a.balance > 0 order by md5(m.id || $1) limit 1", [day]);
          const mid = m?.id ?? (await one<{ id: string }>(q, "select id from machine order by id limit 1"))?.id;
          if (mid) {
            const expected = await acctBalance(k, mid);
            if (expected > 0) {
              const diff = d.next() < 0.5 && expected > 200 ? -100 : 0;
              await k.act("demo-teller", "machine.count", { machine: mid, counts: greedyCounts(expected + diff), ...(diff ? { reason: "Small counting difference" } : {}) });
            }
          }
        }
        // Safe deposit box visits on Wednesday.
        if (weekday(day) === 3) {
          const box = await one<{ id: string }>(q, "select id from box where status = 'rented' order by md5(id || $1) limit 1", [day]);
          if (box) await k.act("demo-teller", "box.open", { box: box.id, visitor: "Practice renter", signature: true, keys: true, note: "Opened the box" });
        }
      }
      // Cash orders: Monday's order arrives on a later day. The city bank orders cash before its vault runs low.
      if (!city && weekday(day) === 1) await k.act("demo-operations", "cash.order", { branch: "BR-01", amount: 2_000_000, bags: [`BAG-${day}`], courier: "Practice Courier (pretend)", note: "Weekly cash order" });
      if (city && (await acctBalance(k, "1000")) < 100_000_000 && !(await one(q, "select 1 from cash_order where status = 'shipped'"))) {
        await k.act("demo-operations", "cash.order", { branch: "BR-01", amount: 200_000_000, bags: [`BAG-${day}`], courier: "Practice Courier (pretend)", note: "Cash for the city bank before the vault runs low" }, false);
      }
      for (const o of await many<{ id: string; amount: Cents }>(q, "select id, amount from cash_order where status = 'shipped' and day < $1 order by id", [day])) {
        const short = d.next() < 0.1 ? 5000 : 0;
        const amount = o.amount - short;
        if (amount > 0) await k.act("demo-teller", "cash.arrive", { order: o.id, amount, ...(short ? { note: "One strap was short" } : {}) });
      }
      for (const c of await many<{ id: number }>(q, "select id from cash_case where status = 'open' and day < $1 order by id", [day]))
        if (d.next() < 0.6) await k.act("demo-manager", "cash.case", { case: c.id, note: "Counted again and settled" });
      // Surprise vault count by two people.
      if (d.next() < 0.2) {
        const counts = greedyCounts(await acctBalance(k, "1000"));
        const r = await k.act("demo-teller", "vault.count", { counts, surprise: true, note: "Surprise count" });
        await k.act("demo-manager", "vault.confirm", { count: r!["count"], counts });
      }
    }
    await closeDrawers(k);
  },

  end: async (k: PracticeKit): Promise<void> => {
    const city = k.b.cfg.kind === "city", q = k.b.pool;
    // Later areas add a customer with a cash deposit at the end.
    if (!city) await openDrawers(k);
    await k.act("demo-teller", "vault.count", { counts: greedyCounts(await acctBalance(k, "1000")), surprise: true, note: "Count waits for a second person" });
    if (!city) await k.ask("demo-operations", "cash.order", { branch: "BR-01", amount: 1_500_000, bags: ["BAG-NEXT"], courier: "Practice Courier (pretend)", note: "Next week" });
    if (!city) {
      if (!(await one(q, "select 1 from night_drop where status = 'waiting'"))) {
        const a = await pickAccount(k, "end-drop", 20_000);
        if (a) await k.act("demo-teller", "nightdrop.drop", { branch: await branchOfCustomer(k, a.customer), bag: "ND-NEXT", customer: a.customer, deposit: a.id, amount: 15_000 });
      }
      const box = await one<{ id: string }>(q, "select b.id from box b where b.status = 'rented' and not exists (select 1 from box_drill d where d.box = b.id and d.status = 'open') order by md5(b.id || 'drill') limit 1");
      if (box) await k.act("demo-manager", "box.drill", { box: box.id, step: "notice", note: "The renter reported a lost key" });
    }
  },
};
