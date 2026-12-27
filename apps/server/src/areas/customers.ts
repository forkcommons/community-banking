// Customers: identity, company owners, joint owners, people who act for others, deposit insurance,
// freezes and court orders, notes, links, papers and the history at other banks.
import type { Hide } from "../limits.ts";
import { addMonths, RuleError } from "@cb/engine";
import type { Cents } from "@cb/engine";
import type { Day } from "@cb/engine";
import { many, one } from "../db.ts";
import { area } from "../registry.ts";
import type { Look } from "../registry.ts";
import type { Ctx, DepositRow } from "../ledger.ts";
import { actTogether, customerOf, isDead, rule, SEE, TOGETHER } from "./customers/common.ts";
import { blockWait, identityCommands, identityOn, mustKnow } from "./customers/identity.ts";
import { peopleCommands, ROLE_WORDS } from "./customers/people.ts";
import { ASK, benefitsIn, LIFTERS, ORDER_WORDS, orderCommands } from "./customers/orders.ts";
import { allOver, insured } from "./customers/insurance.ts";
import { practice } from "./customers/practice.ts";

// Every kind of entry is sorted here into one of three lists; a test reads the source and fails on a new kind that is in none.
/** Money that leaves an account on an owner's word. An account whose owners act together needs the slip with all signatures. */
export const SLIP_KINDS = ["cash-out", "move", "transfer-out", "close", "loan-pay", "line-pay", "wire-out", "instant-out", "bill-transfer", "bill-check", "bank-check", "escrow-pay", "escrow-first", "escrow-collect", "trust-in", "trust-out", "ira-in"];
/** A nightly move and a card cannot carry the signatures of all owners, so they are refused, slip or not. */
export const ONE_PERSON_KINDS = ["sweep", "club-payout", "card-purchase", "card-atm"];
/** Payments that the night takes because the borrower asked for them before. A slip is not needed for those. */
const AUTOMATIC = ["loan-pay", "escrow-collect"];
/**
 * No slip is asked for these: money that comes in, the bank's own charges and corrections, the law, a check or a pull that carries its own permission,
 * accounts with one owner by law (retirement) and entries that never touch a customer's account.
 */
export const NO_SLIP_KINDS = [
  // Money comes in, or goes back to where it came from.
  "cash-in", "check-in", "loan-in", "line-back", "instant-in", "instant-back", "instant-back-unclear", "wire-in", "wire-in-unclear", "wire-back", "transfer-in", "transfer-back", "transfer-cancel", "transfer-settle",
  "refund", "fee-back", "dividend", "dividend-pay", "deposit-interest", "escrow-refund", "escrow-close", "repo-surplus", "repo-surplus-paid", "taken-surplus", "taken-surplus-paid", "bank-check-void", "error-credit",
  // The bank's charges and corrections, the law, and permissions of their own.
  "fee", "box-rent", "tax-held", "levy-pay", "charge-off", "check-paid", "check-return", "checks-collected", "transfer-debit", "card-settle", "card-forced", "card-return", "card-chargeback", "card-dispute-takeback",
  "error-takeback", "error-fix", "error-interest", "interest-fix", "fraud-recover", "undo", "ira-out",
  // The books of the bank and of loans, cash and bonds.
  "asset", "bank-check-claim", "bank-check-paid", "bill", "bill-pay", "bonds", "borrow", "borrow-interest", "borrow-pay", "card-chargeback-loss", "card-dispute-loss", "cash-arrive", "cash-case", "cash-confirm", "cash-order", "cash-ship",
  "drawer-close", "drawer-open", "escrow-bill", "fraud-loss", "interest", "journal", "line-out", "loan-cash", "loan-change", "loan-help", "loan-interest", "loan-out", "loan-out-cash", "loan-undo", "machine-count", "machine-load",
  "night-drop", "paid-ahead", "part", "partners", "payroll", "payroll-tax", "reserve", "start", "statement", "taken", "taken-cost", "taken-loss", "taken-rent", "taken-sale", "tax", "tax-paid", "tax-pay", "unclaimed-pay", "unclear", "unclear-out",
  "vault-move", "wear", "year-end",
];

/**
 * Money in an account that Federal benefit payments of the last two months protect (31 CFR 212).
 * Used by setoff in the loan care area. Throws if it cannot be worked out.
 */
export async function protectedAmount(c: Ctx, deposit: DepositRow | string): Promise<Cents> {
  const row = typeof deposit === "string"
    ? await one<{ number: string; balance: Cents }>(c.q, "select d.number, -a.balance balance from deposit d join acct a on a.id = d.id where d.id = $1", [deposit])
    : deposit;
  if (!row) throw new RuleError("There is no such account.");
  const b = await benefitsIn(c as Ctx & { command: string | null }, row.number);
  return Math.max(0, Math.min(b.total, row.balance));
}

async function look(c: Ctx, x: Look): Promise<void> {
  if (x.what === "open") {
    if (await isDead(c.q, x.customer)) throw new RuleError("This customer has died. No new account can open.");
    if (await one(c.q, "select 1 from cust_fraud where customer = $1 and refused is not null", [x.customer])) throw new RuleError("A manager refused this customer because of the account history.");
    if (await one(c.q, "select 1 from cust_fraud where customer = $1 and found and decided is null", [x.customer])) throw new RuleError("A manager must decide about this customer's bad account history first.");
    if (!(await identityOn(c))) return;
    const who = await customerOf(c.q, x.customer);
    await mustKnow(c, x.customer);
    if (who.kind !== "business" && who.kind !== "nonprofit") return;
    if (await one(c.q, "select 1 from cust_doubt where customer = $1", [x.customer])) throw new RuleError("The owners of this company may have changed. Write down again who owns it.");
    // Owners are asked for at the first account, and again when something is in doubt (FIN-2026-R001).
    if (!(await one(c.q, "select 1 from cust_cert where customer = $1 union all select 1 from deposit where customer = $1", [x.customer]))) throw new RuleError("First write down who owns this company.");
    return;
  }
  // Money coming in gives a new account of a waiting customer the same stop that the other accounts have.
  if (x.what === "in") {
    if (await one(c.q, "select 1 from cust_wait where customer = $1", [x.deposit.customer])) await blockWait(c, x.deposit.id);
    return;
  }
  if (x.what !== "out" || !(SLIP_KINDS.includes(x.kind) || ONE_PERSON_KINDS.includes(x.kind)) || !(await actTogether(c.q, x.deposit.id))) return;
  if (ONE_PERSON_KINDS.includes(x.kind)) throw new RuleError(TOGETHER);
  // The night work never uses a slip: a slip is for the withdrawal that the owners signed for.
  if (c.command && await one(c.q, "select 1 from command where key = $1 and type = 'day.close'", [c.command])) {
    if (AUTOMATIC.includes(x.kind)) return; // automatic payment, not a withdrawal by an owner
    throw new RuleError("The owners of this account must act together. A payment cannot leave it by itself.");
  }
  const used = await c.q.query("update cust_slip set used = true where id = (select id from cust_slip where deposit = $1 and day = $2 and amount >= $3 and not used order by amount, id limit 1)", [x.deposit.id, c.day, x.amount]);
  if (!used.rowCount) throw new RuleError("The owners of this account must act together. Write down first that all of them signed the slip.");
}

/** A teller sees only that there is something to ask about. */
const veil = <T extends { kind: string; why: string; reference: string | null }>(o: T, role: string): T & { word: string } =>
  o.kind === "crime" && !["manager", "compliance", "auditor"].includes(role) ? { ...o, kind: "other", why: ASK, reference: null, word: ORDER_WORDS["other"]! } : { ...o, word: ORDER_WORDS[o.kind]! };
const ORDERS = `select o.id, o.deposit, d.customer, c.name, o.kind, o.why, o.source, o.reference, o.day, o.status, o.amount, o.benefits, o.protected, o.held, o.pay_after, o.ended, o.ended_why, o.letter, l.sent letter_sent
  from cust_order o join deposit d on d.id = o.deposit join customer c on c.id = d.customer left join letter l on l.id = o.letter`;
type OrderRow = { kind: string; why: string; reference: string | null };
const PAPERS = "select id, customer, about, name, type, size, day, keep_until from document";

export default area({
  id: "customers",
  commands: { ...identityCommands, ...peopleCommands, ...orderCommands },
  tables: [["cust_id", "id"], ["cust_wait", "customer"], ["cust_cert", "id"], ["cust_owner", "cert, n"], ["cust_doubt", "customer"], ["cust_fraud", "id"], ["cust_account", "deposit"], ["cust_slip", "id"], ["cust_actor", "id"], ["cust_death", "customer"], ["cust_need", "id"], ["cust_payout", "deposit, customer"], ["cust_order", "id"], ["cust_note", "id"]],
  sequences: ["cust_id_id_seq", "cust_cert_id_seq", "cust_fraud_id_seq", "cust_slip_id_seq", "cust_actor_id_seq", "cust_need_id_seq", "cust_order_id_seq", "cust_note_id_seq"],
  secrets: { cust_id: { number_secret: "id_number" }, cust_owner: { tax_secret: "owner_tax_number" }, cust_death: { tax_secret: "estate_tax_number" } },
  look,
  proof: async (q) => [
    ...(await many<{ id: number }>(q, "select o.id from cust_order o where o.status = 'open' and o.held > 0 and not exists (select 1 from hold h where h.id = o.hold and h.deposit = o.deposit and h.amount = o.held)")).map((o) => `Court order ${o.id}: the money that it holds is not on hold.`),
    ...(await many<{ id: number }>(q, "select o.id from cust_order o join block b on b.id = o.block where o.status = 'open' and b.lifted is not null")).map((o) => `Freeze ${o.id}: it is open, but the block was lifted.`),
    ...(await many<{ id: number }>(q, "select o.id from cust_order o join block b on b.id = o.block where o.status = 'open' and b.lifted is null and b.until is not null and b.until < (select day from bank_day)")).map((o) => `Freeze ${o.id}: it is open, but its last day has passed.`),
  ],
  night: async (c, n) => {
    const rows = await many<{ id: number; block: number | null }>(c.q, "select o.id, o.block from cust_order o join block b on b.id = o.block where o.status = 'open' and b.lifted is null and b.until is not null and b.until < $1 order by o.id", [n.next]);
    for (const o of rows) {
      if (o.block) await c.q.query("update block set lifted = $1, lifted_by = $2 where id = $3 and lifted is null", [c.day, c.staff === "system" ? null : c.staff, o.block]);
      await c.q.query("update cust_order set status = 'lifted', ended = $1, ended_by = $2, ended_why = 'Reached its last day.' where id = $3", [c.day, c.staff === "system" ? null : c.staff, o.id]);
    }
  },
  reports: {
    "insurance": { title: "Money above the insurance limit", who: SEE, run: async (q, bank) => {
      const x = await allOver(q, bank);
      // The total of one colleague alone would be their amount, so the last row follows them all.
      const own = { of: [...x.rows.map((r) => [r.customer]), x.rows.map((r) => r.customer)], blank: "1 2 3 4" };
      return { own, title: "Money above the insurance limit", note: "For each customer and each kind of ownership. A government customer's money is also protected by safe bonds.", heads: ["Number", "Name", "$Money counted", "$Not insured", "Kinds above the limit"], rows: [...x.rows.map((r) => [r.customer, r.name, r.total, r.over, r.groups]), ["", "All together", null, x.over, ""]] };
    } },
  },
  reads: (t) => {
    t.read("cust/customer/:id", SEE, async (b, w, { params, query }) => {
      const id = params["id"]!, q = b.pool, who = t.need(await one<{ name: string; kind: string; linked_to: string | null }>(q, "select name, kind, linked_to from customer where id = $1", [id]), "customer");
      await t.staffGate(b, w, [id], query, `customer file ${id}`);
      await t.log(b, w.id, "looked at a customer's file", id);
      const day = await t.today(b), head = who.linked_to ?? id;
      // The record of identity is kept for some years after the last account closes.
      const last = (await one<{ open: boolean; closed: Day | null }>(q, "select coalesce(bool_or(status = 'open'), false) open, max(closed) closed from deposit where customer = $1", [id]))!;
      const years = await rule({ q: q as never, bank: b, day }, "id-keep");
      const [checks, wait, cert, doubt, fraud, actors, notes, letters, papers, tasks, links, orders, death, needs, deposits, complaints] = await Promise.all([
        many(q, "select kind, last4, place, expires, method, result, day, by_staff from cust_id where customer = $1 order by id desc", [id]),
        one(q, "select why, day, due, by_staff from cust_wait where customer = $1", [id]),
        one(q, "select c.reason, c.signed_by, c.day, c.by_staff, (select jsonb_agg(jsonb_build_object('name', o.name, 'born', o.born, 'address', o.address, 'last4', o.tax_last4, 'percent', o.percent, 'control', o.control) order by o.n) from cust_owner o where o.cert = c.id) owners from cust_cert c where c.customer = $1 order by c.id desc limit 1", [id]),
        one(q, "select why, day from cust_doubt where customer = $1", [id]),
        one(q, "select found, remarks, day, (select max(x.refused) from cust_fraud x where x.customer = $1) refused from cust_fraud where customer = $1 order by id desc limit 1", [id]),
        many<{ role: keyof typeof ROLE_WORDS }>(q, "select a.id, a.customer, c.name customer_name, a.agent, g.name agent_name, a.role, a.may, a.from_day, a.until, a.paper, a.ended, a.why_ended from cust_actor a join customer c on c.id = a.customer join customer g on g.id = a.agent where a.customer = $1 or a.agent = $1 order by a.id", [id]),
        many(q, "select kind, text, day, by_staff from cust_note where customer = $1 order by id desc limit 100", [id]),
        many(q, "select id, title, day, sent, way from letter where customer = $1 order by id desc limit 100", [id]),
        many(q, `${PAPERS} where customer = $1 order by id desc limit 100`, [id]),
        many(q, "select text, due, who from task where done is null and (about = $1 or about in ('id-' || $1, 'owners-' || $1, 'fraud-' || $1, 'death-' || $1) or about in (select id from deposit where customer = $1) or about in (select 'order-' || o.id from cust_order o join deposit d on d.id = o.deposit where d.customer = $1)) order by due nulls last", [id]),
        many(q, "select id, name from customer where (id = $1 or linked_to = $1) and id <> $2 order by id", [head, id]),
        many<OrderRow>(q, `${ORDERS} where d.customer = $1 order by o.id desc`, [id]),
        one(q, "select died, day, estate from cust_death where customer = $1", [id]),
        many(q, "select id, text, done from cust_need where customer = $1 order by id", [id]),
        many(q, "select d.id, p.name product from deposit d join product p on p.id = d.product where d.customer = $1 and d.status = 'open' order by d.id", [id]),
        // The same people who may open the complaint log may see a customer's complaints here.
        many(q, "select id, day, how, about, what, owner, due, longest, closed, outcome, answer, fair from complaint where customer = $1 order by id desc limit 100", [id]),
      ]);
      return { kind: who.kind, day, checks, keepUntil: !last.open && last.closed ? addMonths(last.closed, years * 12) : null, keepYears: years, wait: wait ?? null, cert: cert ?? null, doubt: doubt ?? null, fraud: fraud ?? null,
        actors: actors.map((a) => ({ ...a, word: ROLE_WORDS[a.role] })), notes, letters, papers, tasks, links, orders: orders.map((o) => veil(o, w.role)), death: death ?? null, needs, deposits, complaints, insurance: await insured(q, b, id) };
    });
    t.read("cust/account/:id", SEE, async (b, w, { params, query }) => {
      const id = params["id"]!, q = b.pool, d = t.need(await one<{ customer: string }>(q, "select customer from deposit where id = $1", [id]), "account");
      await t.staffGate(b, w, (await many<{ c: string }>(b.pool, "select customer c from deposit where id = $1 union select customer from deposit_owner where deposit = $1", [id])).map((x) => x.c), query, `who may act on ${id}`);
      await t.log(b, w.id, "looked at who may act on an account", id);
      const day = await t.today(b);
      return {
        customer: d.customer,
        settings: (await one(q, "select together, card, retirement from cust_account where deposit = $1", [id])) ?? { together: false, card: null, retirement: false },
        owners: await many(q, "select c.id, c.name, x.role, m.died from (select customer, 'main' role from deposit where id = $1 union all select customer, role from deposit_owner where deposit = $1) x join customer c on c.id = x.customer left join cust_death m on m.customer = c.id order by x.role <> 'main', x.role, c.id", [id]),
        helpers: (await many<{ role: keyof typeof ROLE_WORDS }>(q, "select a.agent, g.name, a.role, a.may, a.until, a.customer for_whom from cust_actor a join customer g on g.id = a.agent where a.customer in (select customer from deposit where id = $1 union select customer from deposit_owner where deposit = $1 and role = 'joint') and a.ended is null and a.from_day <= $2 and (a.until is null or a.until >= $2) order by a.id", [id, day])).map((a) => ({ ...a, word: ROLE_WORDS[a.role] })),
        orders: (await many<OrderRow>(q, `${ORDERS} where o.deposit = $1 and o.status = 'open' order by o.id`, [id])).map((o) => veil(o, w.role)),
      };
    });
    t.read("cust/identity", SEE, async (b, w) => {
      await t.log(b, w.id, "looked at customers to check");
      const [waiting, unchecked, decide, doubts] = await Promise.all([
        many(b.pool, "select w.customer, c.name, w.why, w.due from cust_wait w join customer c on c.id = w.customer order by w.due, w.customer limit 100"),
        many(b.pool, "select c.id, c.name, c.kind, c.since, (select result from cust_id i where i.customer = c.id order by i.id desc limit 1) result from customer c where c.kind <> 'government' and not exists (select 1 from cust_id i where i.customer = c.id and i.result = 'passed') and not exists (select 1 from cust_fraud f where f.customer = c.id and f.refused is not null) order by c.since desc, c.id desc limit 50"),
        many(b.pool, "select distinct on (f.customer) f.customer, c.name, f.remarks, f.day from cust_fraud f join customer c on c.id = f.customer where f.found and f.decided is null order by f.customer, f.id desc limit 100"),
        many(b.pool, "select x.customer, c.name, x.why from cust_doubt x join customer c on c.id = x.customer order by x.day, x.customer limit 100"),
      ]);
      const out = { on: await identityOn({ q: b.pool as never }), waiting, unchecked, decide, doubts };
      await t.hide(b, w, [out.waiting, (x) => [x.customer], "name why"], [out.unchecked, (x) => [x.id], "name"], [out.decide, (x) => [x.customer], "name remarks"], [out.doubts, (x) => [x.customer], "name why"]);
      return out;
    });
    t.read("cust/blocks", SEE, async (b, w) => {
      await t.log(b, w.id, "looked at frozen accounts and court orders");
      const open = await many<OrderRow>(b.pool, `${ORDERS} where o.status = 'open' order by o.id desc limit 200`), closed = await many<OrderRow>(b.pool, `${ORDERS} where o.status <> 'open' order by o.ended desc, o.id desc limit 30`);
      const deaths = await many(b.pool, "select x.customer, c.name, x.died, (select jsonb_agg(jsonb_build_object('id', n.id, 'text', n.text, 'done', n.done) order by n.id) from cust_need n where n.customer = x.customer) needs, (select jsonb_agg(d.id order by d.id) from deposit d where d.customer = x.customer and d.status = 'open') accounts from cust_death x join customer c on c.id = x.customer where x.settled is null order by x.day desc, x.customer limit 100");
      const out = { open: open.map((o) => veil(o, w.role)), closed: closed.map((o) => veil(o, w.role)), deaths, lifters: LIFTERS };
      await t.hide(b, w, [out.open, (x) => [x.customer, x.deposit], "name holder why source reference amount benefits protected held"], [out.closed, (x) => [x.customer, x.deposit], "name holder why source reference amount benefits protected held ended_why"], [out.deaths, (x) => [x.customer], "name"], ...out.deaths.map((d): Hide => [(d["needs"] as { text: string }[] | null) ?? [], () => [d["customer"]], "text"]));
      return out;
    });
    t.read("cust/insurance", SEE, async (b, w) => { await t.log(b, w.id, "looked at deposit insurance"); const out = await allOver(b.pool, b);
      await t.hide(b, w, [out.rows, (x) => [x.customer], "name total over groups"]);
      return out; });
    t.read("cust/papers", SEE, async (b, w, { query }) => {
      const about = query["about"] ?? "";
      await t.staffGate(b, w, (await many<{ c: string }>(b.pool, "select $1::text c union select customer from deposit where id = $1 union select customer from deposit_owner where deposit = $1 union select customer from loan where id = $1", [about])).map((x) => x.c), query, `papers of ${about}`);
      await t.log(b, w.id, "looked at a list of papers", about);
      return { rows: await many(b.pool, `${PAPERS} where ${/^[AL]-/.test(about) ? "about" : "customer"} = $1 order by id desc limit 100`, [about]) };
    });
    t.read("cust/paper/:id", SEE, async (b, w, { params, query }, reply) => {
      const n = /^\d{1,12}$/.test(params["id"]!) ? Number(params["id"]) : -1;
      const d = t.need(await one<{ name: string; type: string; data: Buffer; customer: string | null }>(b.pool, "select name, type, data, customer from document where id = $1", [n]), "paper");
      if (d.customer) await t.staffGate(b, w, [d.customer], query, `paper ${n}`);
      await t.log(b, w.id, `opened paper ${n}`, d.customer);
      // Always saved as a file, never shown inside this site, so a bad file cannot act as a page of the bank.
      return reply.type(d.type === "text/plain" ? "text/plain; charset=utf-8" : d.type).header("content-disposition", `attachment; filename="${d.name.replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 100)}"`).send(d.data);
    });
  },
  practice,
});
