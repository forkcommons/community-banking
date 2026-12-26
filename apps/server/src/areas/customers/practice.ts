// Made-up days of this area. Old customers count as checked. A few cases stay open, so that a visitor has something to do.
import { addDays, routing, writeAch } from "@cb/engine";
import { many, one } from "../../db.ts";
import type { PracticeKit } from "../../registry.ts";

const TREASURY = routing("99000098");
const paper = (text: string): { type: string; data: string } => ({ type: "text/plain", data: Buffer.from(`${text}\nThis paper is made up.\n`).toString("base64") });
/** One statement for all customers that came from the old system. Those without an account are still to be checked. */
const BROUGHT = `insert into cust_id (customer, kind, place, method, result, day) select c.id, 'old-records', 'Old system', 'Brought from the old system', 'passed', $1 from customer c
  where exists (select 1 from deposit d where d.customer = c.id union all select 1 from loan l where l.customer = c.id) and not exists (select 1 from cust_id i where i.customer = c.id)`;

const person = async (k: PracticeKit, name: string, taxId: string, born = "1961-04-12"): Promise<string> => {
  const c = (await k.act("demo-teller", "customer.add", { name, kind: "person", taxId, born, address: "12 Made Up Street, Vista Verde" }))!["customer"] as string;
  await k.act("demo-teller", "id.check", { customer: c, kind: "license", number: `D${taxId.slice(-7)}`, place: "Colorado", expires: addDays(k.day, 900), method: "saw the paper", result: "passed" });
  return c;
};
const account = async (k: PracticeKit, customer: string, amount: number): Promise<string> =>
  (await k.act("demo-teller", "deposit.open", { customer, product: k.b.cfg.kind === "cu" ? "share" : "checking", amount }))!["deposit"] as string;

/** A file from the government with a benefit payment: "XX" in the batch head, and the sender code 2. */
async function benefit(k: PracticeKit, deposit: string, amount: number, n: number): Promise<void> {
  const d = (await one<{ number: string }>(k.b.pool, "select number from deposit where id = $1", [deposit]))!;
  const file = writeAch({ to: k.b.cfg.routing, from: TREASURY, toName: k.b.cfg.name, fromName: "Practice Treasury", day: k.day, modifier: "B", batches: [{ company: "SSA Practice", companyId: "990000002", kind: "PPD", what: "XXSOC SEC", effective: k.day, odfi: TREASURY.slice(0, 8), entries: [{ code: 22, routing: k.b.cfg.routing, account: d.number, amount, id: `B${n}`, name: "Practice person", trace: `${TREASURY.slice(0, 8)}${String(n).padStart(7, "0")}` }] }] });
  await k.act("demo-manager", "ach.receive", { content: file.split("\n").map((l) => (l.startsWith("5") ? `${l.slice(0, 78)}2${l.slice(79)}` : l)).join("\n") });
}

export const practice = {
  async start(k: PracticeKit): Promise<void> {
    await k.b.pool.query(BROUGHT, [k.day]);
    if (k.b.cfg.kind === "city") return;
    for (const c of await many<{ id: string; name: string }>(k.b.pool, "select id, name from customer where kind = 'business' order by id limit 6"))
      await k.act("demo-teller", "company.owners", { customer: c.id, reason: "first account", signedBy: "Rosa Quintero", signed: true, owners: [{ name: "Rosa Quintero", born: "1975-02-03", address: "4 Made Up Road", idNumber: "900555001", percent: 60, control: true }, { name: "Sam Tremblay", born: "1980-07-19", address: "9 Made Up Road", idNumber: "900555002", percent: 40, control: false }] });

    // A customer with a benefit payment. A court levy comes on the last day.
    const pat = await person(k, "Wren Dunmore", "900600001"), pa = await account(k, pat, 120_000);
    await benefit(k, pa, 165_000, 1);
    // A tax levy. It can be paid after 21 days, so it stays open during the practice days.
    const tax = await person(k, "Hugo Vasquell", "900600002"), ta = await account(k, tax, 900_000);
    await k.act("demo-operations", "order.levy", { deposit: ta, kind: "tax-levy", amount: 350_000, source: "IRS (pretend)", reference: "TL-7781" });
    // A customer's own wish, and one freeze that the teller must not explain.
    const own = await person(k, "Imani Zelinka", "900600003"), oa = await account(k, own, 300_000);
    await k.act("demo-teller", "order.hold", { deposit: oa, why: "Lost the checkbook. Wants nothing to go out for now." });
    const odd = await person(k, "Jonas Norcross", "900600004"), da = await account(k, odd, 450_000);
    await k.act("demo-compliance", "order.crime", { deposit: da, why: "Money came in from strangers and was asked for in cash at once." });
    // Joint owners who must sign together, and a helper with a power of attorney.
    const elena = await person(k, "Elena Farrow", "900600005", "1942-09-01"), son = await person(k, "Ben Farrow", "900600006"), ea = await account(k, elena, 40_000_000);
    await k.act("demo-teller", "deposit.owner", { deposit: ea, customer: son, role: "joint" });
    await k.act("demo-teller", "account.rights", { deposit: ea, rights: "together" });
    const card = (await k.act("demo-teller", "paper.add", { about: ea, name: "signature-card.txt", ...paper(`Signature card of account ${ea}: Elena Farrow and Ben Farrow, together.`) }))!["paper"] as number;
    await k.act("demo-teller", "account.card", { deposit: ea, paper: card });
    const poa = (await k.act("demo-teller", "paper.add", { customer: elena, name: "power-of-attorney.txt", ...paper("Power of attorney: Elena Farrow lets Ben Farrow handle money.") }))!["paper"] as number;
    await k.act("demo-teller", "actor.add", { customer: elena, agent: son, role: "attorney", may: "money", paper: poa });
    await k.act("demo-teller", "note.add", { customer: elena, kind: "visit", text: "Came in with her son. Wants him to help with bills." });
  },

  async day(k: PracticeKit): Promise<void> {
    if (k.b.cfg.kind === "city") return;
    if (k.dice.next() < 0.5) {
      const c = await one<{ id: string }>(k.b.pool, "select id from customer where kind = 'person' order by md5(id || $1) limit 1", [k.day]);
      if (c) await k.act("demo-teller", "note.add", { customer: c.id, kind: "call", text: k.dice.pick(["Asked about a new card.", "Asked when the certificate ends.", "New phone number is on the way."]) }, false);
    }
    // A levy whose waiting time is over, and whose letter needs no sending, is paid.
    const due = await one<{ id: number }>(k.b.pool, "select id from cust_order where status = 'open' and held > 0 and pay_after < $1 order by id limit 1", [k.day]);
    if (due) await k.act("demo-operations", "order.pay", { order: due.id, how: "check" }, false);
  },

  async end(k: PracticeKit): Promise<void> {
    await k.b.pool.query(BROUGHT, [k.day]);
    // From now on a new account needs the identity check. Practice banks have this rule on.
    await k.b.pool.query("insert into setting values ('identity-check', 'true') on conflict (key) do update set value = excluded.value");
    if (k.b.cfg.kind === "city") return;
    // The notice letter about the protected benefit money waits to be sent. Names repeat, so the tax number is asked too.
    const pa = await one<{ id: string }>(k.b.pool, "select d.id from deposit d join customer c on c.id = d.customer where c.name = 'Wren Dunmore' and c.tax_last4 = '0001' and d.status = 'open' order by d.id limit 1");
    if (pa) await k.act("demo-operations", "order.levy", { deposit: pa.id, kind: "court-levy", amount: 500_000, source: "Alder County Court", reference: "CV-0142" });
    await k.act("demo-teller", "customer.add", { name: "Quinn Eastwick", kind: "person", taxId: "900700001", born: "1998-03-08", address: "7 Made Up Street" });
    const bad = (await k.act("demo-teller", "customer.add", { name: "Victor Underhay", kind: "person", taxId: "900700007", born: "1987-11-30", address: "8 Made Up Street" }))!["customer"] as string;
    await k.act("demo-teller", "fraud.ask", { customer: bad });
    const late = (await k.act("demo-teller", "customer.add", { name: "Grace Wetherly", kind: "person", taxId: "900700002", born: "1955-06-21", address: "3 Made Up Street" }))!["customer"] as string;
    await k.act("demo-manager", "id.wait", { customer: late, why: "The new passport is in the mail. We have known her for years.", days: 10 });
    await account(k, late, 25_000);
    // A death with a beneficiary. The papers are still missing.
    const gone = await person(k, "Leo Abernethy", "900700003", "1938-01-15"), heir = await person(k, "Mina Abernethy", "900700004"), ga = await account(k, gone, 2_600_000);
    await k.act("demo-teller", "deposit.owner", { deposit: ga, customer: heir, role: "beneficiary" });
    await k.act("demo-teller", "death.report", { customer: gone, died: addDays(k.day, -6) });
  },
};
