// What happens with the special accounts at a practice institution.
import { practiceSector } from "../../naics.ts";
import { addDays, addMonths, isBusinessDay, routing, writeAch } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { Area, PracticeKit } from "../../registry.ts";

const TELLER = "demo-teller", BOSS = "demo-manager", OFFICE = "demo-operations";
const FAR = routing("99000099");
/** The customers that this area made, so that it never changes an account of another part of the practice data. */
const MARK = "Practice Lane";

async function person(k: PracticeKit, name: string, born: string | undefined, kind = "person"): Promise<string> {
  const r = await k.act(TELLER, "customer.add", { name, kind, ...(kind === "business" ? { naics: practiceSector(name) } : {}), ...(born ? { born } : {}), taxId: `9${String(k.dice.int(10_000_000, 99_999_999))}`, address: `${k.dice.int(1, 99)} ${MARK}` });
  const id = r!["customer"] as string;
  // A credit union account needs membership first.
  if (k.b.cfg.kind === "cu") await k.act(TELLER, "deposit.open", { customer: id, product: "share", amount: 2_500 });
  return id;
}
const checkingOf = (k: PracticeKit): string => (k.b.cfg.kind === "cu" ? "draft" : "checking");
const savingsOf = (k: PracticeKit): string => (k.b.cfg.kind === "cu" ? "share" : "savings");
const open = async (k: PracticeKit, customer: string, product: string, amount: number): Promise<string> => (await k.act(TELLER, "deposit.open", { customer, product, amount }))!["deposit"] as string;

async function start(k: PracticeKit): Promise<void> {
  const q = k.b.pool, chk = checkingOf(k);
  if (k.b.cfg.kind === "city") return;
  for (const [id, template] of [["money-market", "money-market"], ["holiday-club", "club"], ["youth", "youth"], ["hsa", "hsa"], ["ira", "ira-traditional"], ["roth-ira", "ira-roth"], ["business", "business"], ["lawyer-trust", "lawyer-trust"]] as const)
    await k.act(BOSS, "product.make", { id, template });
  // The fee list that came from the old system.
  const fee = "insert into fee (product, kind, from_day, amount, min_balance, avg_balance, direct_deposit, students, under_age, per_day) values ($1,$2,'2026-01-01',$3,$4,$5,$6,$7,$8,$9) on conflict do nothing";
  await q.query(fee, [chk, "monthly", 800, 150_000, 250_000, true, true, 24, null]);
  await q.query(fee, [chk, "returned", 3_000, null, null, false, false, null, null]);
  await q.query(fee, [chk, "overdraft", 3_200, null, null, false, false, null, 3]);
  await q.query(fee, [chk, "statement", 200, null, null, false, false, null, null]);
  await q.query(fee, [chk, "copy", 500, null, null, false, false, null, null]);
  await q.query(fee, ["money-market", "monthly", 1_000, 250_000, null, false, false, null, null]);

  const ann = await person(k, "Ann Rademaker", "1949-03-12"), annChecking = await open(k, ann, chk, 150_000);
  const ira = (await k.act(TELLER, "ira.open", { customer: ann, product: "ira", amount: 500_000, taxYear: 2026, payoutTo: annChecking }))!["deposit"] as string;
  await k.act(TELLER, "ira.setup", { deposit: ira, priorValue: 4_200_000 });

  const ben = await person(k, "Ben Silvanus", "1991-07-02"), benChecking = await open(k, ben, chk, 4_000), benSaving = await open(k, ben, savingsOf(k), 300_000);
  await k.act(TELLER, "overdraft.set", { deposit: benChecking, limit: 50_000 });
  await k.act(TELLER, "overdraft.consent", { deposit: benChecking, yes: true, way: "window" });
  await k.act(TELLER, "account.flag", { deposit: benChecking, paper: true, student: false });
  await k.act(TELLER, "ira.open", { customer: ben, product: "roth-ira", amount: 200_000, taxYear: 2026 });
  await open(k, ben, "money-market", 2_600_000);
  await open(k, ben, "hsa", 80_000);
  const club = await open(k, ben, "holiday-club", 40_000);
  await k.act(TELLER, "club.target", { deposit: club, to: benSaving });
  await open(k, await person(k, "Kira Silvanus", "2015-05-20"), "youth", 12_500);

  const carla = await person(k, "Carla Norcross", "1978-11-30"), carlaChecking = await open(k, carla, chk, 900_000), carlaSaving = await open(k, carla, savingsOf(k), 100_000);
  await k.act(TELLER, "sweep.set", { deposit: carlaChecking, other: carlaSaving, target: 250_000, refill: true });

  const firm = await person(k, "Foothill Print Shop", undefined, "business"), shop = await open(k, firm, "business", 1_800_000);
  await k.act(TELLER, "signer.add", { deposit: shop, name: "Dana Eastwick", limit: 1_000_000 });
  await k.act(TELLER, "signer.add", { deposit: shop, name: "Hugo Farrow", limit: 500_000 });
  await k.act(TELLER, "signer.two", { deposit: shop, above: 250_000 });

  const law = await person(k, "Elk Run Law Office", undefined, "business");
  const trust = (await k.act(TELLER, "trust.open", { customer: law, product: "lawyer-trust", amount: 750_000, client: "Uma Jessup" }))!["deposit"] as string;
  const second = (await k.act(TELLER, "trust.client", { deposit: trust, name: "Victor Wetherly" }))!["client"];
  await k.act(TELLER, "trust.in", { client: second, amount: 320_000 });

  // Old accounts whose owners did nothing for years. The old system wrote to two of them.
  for (const [name, last, told] of [["Grace Underhay", "2019-04-02", true], ["Jonas Tremblay", "2020-02-14", true], ["Pablo Quintero", "2020-08-30", false], ["Rosa Vasquell", "2025-03-03", false]] as const) {
    const who = await person(k, name, "1960-01-15"), acct = await open(k, who, savingsOf(k), k.dice.int(20_000, 300_000));
    for (const d of await many<{ id: string }>(q, "select id from deposit where customer = $1", [who])) await k.act(OFFICE, "sleeping.old", { deposit: d.id, last });
    if (told) await q.query("insert into unclaimed_notice (deposit, day) values ($1, $2)", [acct, addMonths(k.day, -2)]);
  }
}

async function day(k: PracticeKit): Promise<void> {
  if (k.b.cfg.kind === "city" || !isBusinessDay(k.day)) return;
  const q = k.b.pool;
  const mine = async (name: string, product: string): Promise<{ id: string; number: string } | undefined> => one(q, "select d.id, d.number from deposit d join customer c on c.id = d.customer where c.name = $1 and d.product = $2 and c.address like $3 and d.status = 'open' order by d.id limit 1", [name, product, `%${MARK}`]);
  // A bill comes for more than is in the account. The limit lets it through, and the overdraft fee is taken.
  const ben = await mine("Ben Silvanus", checkingOf(k));
  if (ben && !(await one(q, "select 1 from fee_taken where deposit = $1 and kind = 'overdraft'", [ben.id]))) {
    const eight = FAR.slice(0, 8);
    await k.act(BOSS, "ach.receive", { content: writeAch({ to: k.b.cfg.routing, from: FAR, toName: k.b.cfg.name, fromName: "Practice Bank", day: k.day, modifier: "C", batches: [{ company: "Alder Power", companyId: "990000002", kind: "PPD", what: "UTILITY", effective: k.day, odfi: eight, entries: [{ code: 27, routing: k.b.cfg.routing, account: ben.number, amount: 18_500, id: "U1", name: "BEN SILVANUS", trace: `${eight}${k.day.slice(5).replace("-", "")}001` }] }] }) });
  }
  const unclaimed = await one<{ id: number; paid: string | null }>(q, "select id, paid from unclaimed_report order by id desc limit 1");
  if (!unclaimed) await k.act(OFFICE, "unclaimed.report", {}, false);
  else if (!unclaimed.paid && (await one(q, "select 1 from unclaimed_report where id = $1 and day <= $2", [unclaimed.id, addDays(k.day, -2)]))) await k.act(OFFICE, "unclaimed.pay", { report: unclaimed.id }, false);
  // The print shop pays a large bill. Two people sign.
  const shop = await mine("Foothill Print Shop", "business");
  if (shop && k.dice.next() < 0.2) {
    const signers = await many<{ id: number }>(q, "select id from signer where deposit = $1 and active order by id", [shop.id]), amount = k.dice.int(10_000, 200_000);
    if (await k.act(TELLER, "slip.sign", { deposit: shop.id, amount, signer: signers[0]!.id }, false)) await k.act(TELLER, "cash.out", { deposit: shop.id, amount }, false);
  }
}
export const practice: NonNullable<Area["practice"]> = { start, day };
