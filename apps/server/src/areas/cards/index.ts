// Debit cards, card payments, card error cases, and the link to a partner's credit cards.
import type { Hide } from "../../limits.ts";
import { langOf, write } from "../letters/core.ts";
import { add, addBusinessDays, addDays, addMonths, cardNumber, daysBetween, GL, isBusinessDay, monthStart, RuleError, ruleOn, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { BOSSES, date, def, id, money, OFFICE, TELLERS, text } from "../../define.ts";
import type { Role } from "../../define.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { getDeposit, post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { area } from "../../registry.ts";
import type { PracticeKit, Tools } from "../../registry.ts";
import { hide } from "../../secrets.ts";
import { NORMAL, addLetter, addTask, blockOn, finishTask } from "../../shared.ts";
import { INTERCHANGE_PER_MILLE, leftOnAuth, NETWORK, NETWORK_NAME } from "./network.ts";

const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
const CARD_WORK: Role[] = ["teller", "operations", "manager"];
const CARD_SELL: Role[] = ["teller", "lender", "manager", "operations"];
const MERCHANTS = ["Alder Bakery", "Main Street Grocery", "Blue Spruce Cafe", "Foothill Hardware", "Sagebrush Books", "River Auto Repair", "Cedar Dental", "Prairie Print Shop"];

/** The reason of a lock that the customer set online. Only such a lock can be undone online. A lock of the bank takes its place. */
export const CUSTOMER_LOCK = "Locked in online banking";
interface CardRow { id: string; number_secret: string; last4: string; deposit: string; status: "ordered" | "active" | "locked" | "replaced" | "closed" | "ended"; ordered: Day; activated: Day | null; ends: Day; replaces: string | null; replace_why: string | null; locked: Day | null; lock_why: string | null; closed: Day | null; limit_atm: Cents; limit_shop: Cents; limit_online: Cents }
interface AuthRow { id: number; card: string; deposit: string; day: Day; posted: Day | null; kind: "shop" | "online" | "atm"; place: "own" | "other" | null; merchant: string; amount: Cents; final: Cents | null; fee: Cents; status: string; forced: boolean; entry: number | null; settle_on: Day | null; settled: Day | null }
interface TopRow { atm: Cents; shop: Cents; online: Cents }
interface DisputeRow { id: string; card: string; deposit: string; customer: string; day: Day; why: string; amount: Cents; state: "open" | "provisional" | "closed"; result: "right" | "wrong" | null; due: Day; long_due: Day; credited: Cents; withheld: Cents; entry: number | null; closed: Day | null; chargeback: "none" | "sent" | "won" | "lost"; written_off: Cents; cb_entry: number | null; letters_case: string | null; max_liable: Cents | null; opened_by: string | null }
interface AppRow { id: string; customer: string; partner: string; status: "sent" | "approved" | "declined"; asked: Day; decided: Day | null; why: string | null; limit_amount: Cents | null; share_percent: string }

const getCard = async (c: Ctx, cardId: string): Promise<CardRow> => {
  const card = await one<CardRow>(c.q, "select * from card where id = $1 for update", [cardId]);
  if (!card) throw new RuleError(`There is no card ${cardId}.`);
  return card;
};
const DEFAULT_TOP: TopRow = { atm: 30_000, shop: 100_000, online: 50_000 };
/** The bank-wide top daily limits live in the core setting table, so a fresh copy needs no row of its own. */
const getTop = async (q: Q): Promise<TopRow> => (await one<TopRow>(q, "select (value->>'atm')::bigint atm, (value->>'shop')::bigint shop, (value->>'online')::bigint online from setting where key = 'card_top'")) ?? DEFAULT_TOP;
const getAuth = async (c: Ctx, auth: number): Promise<AuthRow> => {
  const a = await one<AuthRow>(c.q, "select * from card_auth where id = $1 for update", [auth]);
  if (!a) throw new RuleError(`There is no card payment ${auth}.`);
  return a;
};
const getDispute = async (c: Ctx, dispute: string): Promise<DisputeRow> => {
  const d = await one<DisputeRow>(c.q, "select * from card_dispute where id = $1 for update", [dispute]);
  if (!d) throw new RuleError(`There is no card case ${dispute}.`);
  return d;
};

/** Orders a card at the pretend maker and writes the letter to the customer. */
async function orderCard(c: Ctx, x: { deposit: { id: string; number: string; customer: string }; limits: TopRow; holder?: number | null; replaces?: string; replaceWhy?: "lost" | "damaged" | "endsSoon" }): Promise<{ id: string; letter: number }> {
  const n = (await one<{ n: number }>(c.q, "select nextval('card_no') n"))!.n, cardId = `K-${String(n).padStart(5, "0")}`;
  const number = cardNumber(n), last4 = number.slice(-4), ends = addMonths(c.day, 48);
  await c.q.query("insert into card (id, number_secret, last4, deposit, status, ordered, ends, replaces, replace_why, limit_atm, limit_shop, limit_online, holder) values ($1,$2,$3,$4,'ordered',$5,$6,$7,$8,$9,$10,$11,coalesce($12, (select holder from card where id = $7)))",
    [cardId, hide(number), last4, x.deposit.id, c.day, ends, x.replaces ?? null, x.replaceWhy ?? null, x.limits.atm, x.limits.shop, x.limits.online, x.holder ?? null]);
  const lang = await langOf(c.q, x.deposit.customer);
  const letter = await write(c, ({ es }) => ({
    customer: x.deposit.customer, about: cardId, kind: "card", title: es ? "Su nueva tarjeta de débito está en camino" : "Your new debit card is on the way",
    body: es ? [
    `${c.bank.cfg.name} pidió una nueva tarjeta de débito para la cuenta ${x.deposit.number}. La tarjeta termina en ${last4}.`,
    "La tarjeta llega de nuestro fabricante de tarjetas en 5 a 7 días hábiles. Es una tarjeta de práctica. Solo funciona en este programa.",
    "Active la tarjeta cuando llegue. Puede bloquearla en cualquier momento en la página de Tarjetas.",
    "Una tarjeta de débito real tiene un número personal (PIN) y un código de seguridad. El banco nunca guarda el código de seguridad. Mantenga ambos en secreto.",
  ] : [
      `${c.bank.cfg.name} ordered a new debit card for account ${x.deposit.number}. The card ends in ${last4}.`,
      "The card comes from our card maker in 5 to 7 business days. This is a practice card. It works only in this program.",
      "Turn the card on when it comes. You can lock it at any time on the Cards page.",
      "A real debit card has a personal number (PIN) and a security code. The bank never keeps the security code. Keep both secret.",
    ],
  }), lang);
  return { id: cardId, letter };
}

/*
 owedToUs through the life of a card case. A = case amount, C = money back for now, W = A - C.
 recovered = A when the network says yes (won), else 0. owed of a case = credited - recovered - written_off.
 | Step | Ledger entry | credited | recovered | written_off | owed of the case |
 | open | none | 0 | 0 | 0 | 0 |
 | money back for now C | deposit -C, owedToUs +C | C | 0 | 0 | C |
 | network says yes (won) | fed +A, owedToUs -A | C | A | 0 | C - A (= -W) |
 | network says no (lost) | coFraud +credited, owedToUs -credited | C | 0 | C | 0 |
 | decided right: pay A - credited | deposit -(A-credited), owedToUs +(A-credited) | A | ... | ... | A - recovered - written_off |
 | decided right: close | coFraud +loss, owedToUs -loss; loss = A - recovered - written_off | A | ... | A - recovered | 0 |
 | decided wrong: take back credited | deposit +credited, owedToUs / coFraud reverse | 0 | 0 | 0 | 0 |
 | no chargeback sent, decided right | the close step writes off all A to coFraud | A | 0 | A | 0 |
 So owedToUs of this area = sum over open cases of (credited - recovered - written_off), and 0 for each closed case.
*/

function businessDaysBetween(a: Day, b: Day): number {
  let n = 0;
  for (let d = addDays(a, 1); d <= b; d = addDays(d, 1)) if (isBusinessDay(d)) n++;
  return n;
}

/** The daily match between our posted card payments and the pretend network's file. */
async function dailyMatch(c: Ctx): Promise<number> {
  const ours = await many<{ ref: string; amount: Cents }>(c.q, "select 'auth-' || id ref, final amount from card_auth where posted = $1 and status = 'posted' and final is not null union all select 'ret-' || id ref, -amount from card_return where day = $1", [c.day]);
  const theirs = await NETWORK.file(c, c.day), map = new Map<string, Cents>(), net = new Map<string, Cents>();
  for (const x of ours) map.set(x.ref, (map.get(x.ref) ?? 0) + x.amount);
  for (const x of theirs) net.set(x.ref, (net.get(x.ref) ?? 0) + x.amount);
  const notes: string[] = [];
  for (const ref of [...new Set([...map.keys(), ...net.keys()])].sort()) {
    const a = map.get(ref), b = net.get(ref);
    if (a === undefined) notes.push(`${ref}: the network has ${usd(b!)}, but we do not`);
    else if (b === undefined) notes.push(`${ref}: we have ${usd(a)}, but the network does not`);
    else if (a !== b) notes.push(`${ref}: we have ${usd(a)}, but the network says ${usd(b)}`);
  }
  const oursTotal = add(ours.map((x) => x.amount)), netTotal = add(theirs.map((x) => x.amount));
  await c.q.query("insert into card_match (day, items, ours, net, diffs, note) values ($1,$2,$3,$4,$5,$6) on conflict (day) do update set items = excluded.items, ours = excluded.ours, net = excluded.net, diffs = excluded.diffs, note = excluded.note", [c.day, theirs.length, oursTotal, netTotal, notes.length, notes.join("; ")]);
  if (notes.length) await addTask(c, { area: "cards", text: `Card daily match for ${c.day} has ${notes.length} ${notes.length === 1 ? "difference" : "differences"}`, who: "operations", page: "cards", about: `match-${c.day}`, due: addBusinessDays(c.day, 1) });
  return notes.length;
}

export default area({
  id: "cards",
  tables: [["card", "id"], ["card_auth", "id"], ["card_return", "id"], ["card_net_txn", "id"], ["card_match", "day"], ["card_dispute", "id"], ["card_dispute_item", "dispute, auth"], ["card_credit_app", "id"], ["card_credit_month", "app, month"]],
  sequences: ["card_no", "card_auth_id_seq", "card_return_id_seq", "card_net_txn_id_seq", "card_dispute_no", "card_credit_no"],
  secrets: { card: { number_secret: "card_number" } },
  commands: {
    "card.issue": def({
      title: "Order a debit card", who: TELLERS, input: z.strictObject({ deposit: id, holder: z.number().int().positive().optional() }),
      run: async (c, x) => {
        if (c.bank.cfg.kind === "city") throw new RuleError("The city bank does not offer debit cards.");
        const d = await getDeposit(c, x.deposit);
        if (d.type === "certificate") throw new RuleError("A certificate cannot have a debit card. Choose a checking or savings account.");
        if (await one(c.q, "select 1 from cust_account where deposit = $1 and together", [d.id])) throw new RuleError("The owners of this account must act together. A debit card cannot be made for an account like this.");
        if (await one(c.q, "select 1 from card where deposit = $1 and status in ('ordered','active','locked')", [d.id])) throw new RuleError("This account has a card already. Replace it or close it first.");
        // On a business account the card is for one signer, and that signer's limit holds for the card too.
        const signers = (await many<{ id: number }>(c.q, "select id from signer where deposit = $1 and active order by id", [d.id])).map((s) => s.id);
        if (x.holder !== undefined && !signers.includes(x.holder)) throw new RuleError("That person does not sign for this account.");
        const top = await getTop(c.q), r = await orderCard(c, { deposit: d, holder: x.holder ?? (signers.length === 1 ? signers[0]! : null), limits: { atm: Math.min(30_000, top.atm), shop: Math.min(100_000, top.shop), online: Math.min(50_000, top.online) } });
        return { card: r.id, letter: r.letter };
      },
    }),
    "card.activate": def({
      title: "Turn a card on", who: TELLERS, input: z.strictObject({ card: id }),
      run: async (c, x) => {
        const k = await getCard(c, x.card);
        if (k.status === "active") throw new RuleError("This card is on already.");
        if (k.status !== "ordered") throw new RuleError(`This card is ${k.status}. You can turn on only a new card.`);
        if (k.ends < c.day) throw new RuleError("This card has ended. Order a new one.");
        await c.q.query("update card set status = 'active', activated = $2 where id = $1", [k.id, c.day]);
        if (k.replaces) await c.q.query("update card set status = 'replaced', replace_why = coalesce(replace_why, 'endsSoon') where id = $1 and status in ('ordered','active','locked')", [k.replaces]);
        return { card: k.id };
      },
    }),
    "card.lock": def({
      title: "Lock a card", who: TELLERS, input: z.strictObject({ card: id, why: text.optional() }),
      run: async (c, x) => {
        const k = await getCard(c, x.card);
        if (k.status === "locked") {
          if (k.lock_why !== CUSTOMER_LOCK || x.why === CUSTOMER_LOCK) throw new RuleError("This card is locked already.");
          await c.q.query("update card set lock_why = $2 where id = $1", [k.id, x.why ?? "Locked by the customer"]);
          return { card: k.id };
        }
        if (k.status !== "active") throw new RuleError("Only a card that is on can be locked.");
        await c.q.query("update card set status = 'locked', locked = $2, lock_why = $3 where id = $1", [k.id, c.day, x.why ?? "Locked by the customer"]);
        return { card: k.id };
      },
    }),
    "card.unlock": def({
      title: "Unlock a card", who: TELLERS, input: z.strictObject({ card: id }),
      run: async (c, x) => {
        const k = await getCard(c, x.card);
        if (k.status !== "locked") throw new RuleError("This card is not locked.");
        if (k.ends < c.day) throw new RuleError("This card has ended. Order a new one.");
        await c.q.query("update card set status = 'active', locked = null, lock_why = null where id = $1", [k.id]);
        return { card: k.id };
      },
    }),
    "card.replace": def({
      title: "Replace a card", who: TELLERS, input: z.strictObject({ card: id, why: z.enum(["lost", "damaged", "endsSoon"]) }),
      run: async (c, x) => {
        const k = await getCard(c, x.card);
        if (!["ordered", "active", "locked"].includes(k.status)) throw new RuleError("This card cannot be replaced. Order a new card for the account.");
        if (await one(c.q, "select 1 from cust_account where deposit = $1 and together", [k.deposit])) throw new RuleError("The owners of this account must act together. A debit card cannot be made for an account like this.");
        if (x.why === "endsSoon" && k.ends > addDays(c.day, 60)) throw new RuleError("This card does not end in the next 60 days. Choose lost or damaged.");
        const pending = await one<{ id: string; status: string }>(c.q, "select id, status from card where replaces = $1 and status <> 'closed' order by id desc limit 1", [k.id]);
        if (pending) {
          if (x.why === "endsSoon") throw new RuleError("A new card is on the way already.");
          if (pending.status === "ordered") {
            await c.q.query("update card set status = 'replaced', replace_why = $2 where id = $1", [k.id, x.why]);
            await c.q.query("update card set replace_why = $2 where id = $1", [pending.id, x.why]);
            const letter = await one<{ id: number }>(c.q, "select id from letter where about = $1 order by id limit 1", [pending.id]);
            return { card: pending.id, replaces: k.id, letter: letter?.id ?? null };
          }
          await c.q.query("update card set status = 'closed', closed = $2 where id = $1", [pending.id, c.day]);
        }
        const d = await getDeposit(c, k.deposit), r = await orderCard(c, { deposit: d, limits: { atm: k.limit_atm, shop: k.limit_shop, online: k.limit_online }, replaces: k.id, replaceWhy: x.why });
        if (x.why !== "endsSoon") await c.q.query("update card set status = 'replaced', replace_why = $2 where id = $1", [k.id, x.why]);
        return { card: r.id, replaces: k.id, letter: r.letter };
      },
    }),
    "card.close": def({
      title: "Close a card", who: TELLERS, input: z.strictObject({ card: id }),
      run: async (c, x) => {
        const k = await getCard(c, x.card);
        if (k.status === "closed") throw new RuleError("This card is closed already.");
        if (k.status === "replaced") throw new RuleError("This card was replaced already.");
        if (k.status === "ended") throw new RuleError("This card has ended already.");
        await c.q.query("update card set status = 'closed', closed = $2 where id = $1", [k.id, c.day]);
        return { card: k.id };
      },
    }),
    "card.limits": def({
      title: "Change daily card limits", who: TELLERS,
      input: z.strictObject({ card: id, atm: z.number().int().min(0).max(100_000_000).optional(), shop: z.number().int().min(0).max(100_000_000).optional(), online: z.number().int().min(0).max(100_000_000).optional() }),
      second: async (c, x) => {
        const top = await getTop(c.q), over: string[] = [];
        if (x.atm !== undefined && x.atm > top.atm) over.push(`cash machine ${usd(x.atm)}`);
        if (x.shop !== undefined && x.shop > top.shop) over.push(`shopping ${usd(x.shop)}`);
        if (x.online !== undefined && x.online > top.online) over.push(`online ${usd(x.online)}`);
        return over.length ? `A limit above the bank-wide top (${over.join(", ")}) needs a second person.` : null;
      },
      run: async (c, x) => {
        const k = await getCard(c, x.card);
        if (!["ordered", "active", "locked"].includes(k.status)) throw new RuleError("This card is not open for changes.");
        if (x.atm === undefined && x.shop === undefined && x.online === undefined) throw new RuleError("Give at least one new limit.");
        await c.q.query("update card set limit_atm = coalesce($2, limit_atm), limit_shop = coalesce($3, limit_shop), limit_online = coalesce($4, limit_online) where id = $1", [k.id, x.atm ?? null, x.shop ?? null, x.online ?? null]);
        return { card: k.id };
      },
    }),
    "card.top": def({
      title: "Change the bank-wide card limit top", who: BOSSES, input: z.strictObject({ atm: money, shop: money, online: money }), second: () => "A new bank-wide top needs a second person.",
      run: async (c, x) => { await c.q.query("insert into setting (key, value) values ('card_top', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify({ atm: x.atm, shop: x.shop, online: x.online })]); return { atm: x.atm, shop: x.shop, online: x.online }; },
    }),
    "card.pretend": def({
      title: "Pretend a purchase", who: CARD_SELL,
      input: z.strictObject({ card: id, kind: z.enum(["shop", "online", "atm"]), merchant: text, amount: money, final: money.optional(), place: z.enum(["own", "other"]).default("other"), hold: z.boolean().default(false), machine: z.string().regex(/^M-\d{3,6}$/, "A machine number looks like M-001.").optional() }),
      run: async (c, x) => {
        if (!c.bank.cfg.demo) throw new RuleError("This command works only in the demo.");
        const r = { card: x.card, kind: x.kind, merchant: x.merchant, amount: x.amount, ...(x.kind === "atm" ? { place: x.place, ...(x.machine ? { machine: x.machine } : {}) } : {}) };
        const a = await NETWORK.authorize(c, r);
        if (!a.yes) return { yes: false, reason: a.reason ?? "Refused.", auth: null };
        if (x.kind === "atm") return { yes: true, auth: a.auth, posted: true };
        if (x.hold) return { yes: true, auth: a.auth, posted: false, reason: "The money is on hold." };
        const f = await NETWORK.final(c, a.auth!, x.final ?? x.amount);
        return { yes: true, auth: a.auth, posted: true, final: f.final, entry: f.entry };
      },
    }),
    "card.final": def({
      title: "Post the final amount of a card payment", who: OFFICE, input: z.strictObject({ auth: z.number().int().positive(), final: money }),
      second: async (c, x) => {
        const a = await one<{ amount: Cents; status: string }>(c.q, "select amount, status from card_auth where id = $1", [x.auth]);
        return a && a.status === "held" && x.final > a.amount ? `The final amount is more than the hold of ${usd(a.amount)}. It needs a second person.` : null;
      },
      run: async (c, x) => { const r = await NETWORK.final(c, x.auth, x.final); return { auth: x.auth, entry: r.entry, final: r.final }; },
    }),
    "card.present": def({
      title: "Post a card payment that came without a yes", who: OFFICE,
      input: z.strictObject({ card: id, kind: z.enum(["shop", "online", "atm"]), merchant: text, amount: money, place: z.enum(["own", "other"]).optional(), machine: z.string().regex(/^M-\d{3,6}$/, "A machine number looks like M-001.").optional() }),
      second: () => "A card payment posted without a yes moves customer money. It needs a second person.",
      run: async (c, x) => { const a = await NETWORK.present(c, { card: x.card, kind: x.kind, merchant: x.merchant, amount: x.amount, ...(x.place ? { place: x.place } : {}), ...(x.kind === "atm" && x.machine ? { machine: x.machine } : {}) }); return { auth: a.auth }; },
    }),
    "card.return": def({
      title: "Take a return of goods", who: OFFICE, input: z.strictObject({ auth: z.number().int().positive(), amount: money, why: text }),
      second: () => "A return of goods moves customer money. It needs a second person.",
      run: async (c, x) => { const r = await NETWORK.returnGoods(c, x.auth, x.amount, x.why); return { return: r.id, entry: r.entry }; },
    }),
    "card.match.answer": def({
      title: "Answer a difference in the daily card match", who: OFFICE, input: z.strictObject({ day: date, why: text }),
      run: async (c, x) => {
        const m = await one<{ diffs: number; resolved: Day | null }>(c.q, "select diffs, resolved from card_match where day = $1 for update", [x.day]);
        if (!m) throw new RuleError(`There is no card daily match for ${x.day}.`);
        if (m.diffs === 0) throw new RuleError("There is no difference on that day.");
        if (m.resolved) throw new RuleError("This difference is answered already.");
        await c.q.query("update card_match set resolved = $2, resolution = $3 where day = $1", [x.day, c.day, x.why]);
        await finishTask(c, "cards", `match-${x.day}`);
        return { day: x.day, resolved: c.day };
      },
    }),
    "card.pretend.diff": def({
      title: "Make a pretend difference in the network file", who: CARD_SELL, input: z.strictObject({}),
      run: async (c) => {
        if (!c.bank.cfg.demo) throw new RuleError("This command works only in the demo.");
        const n = (await one<{ n: number }>(c.q, "select coalesce(max(id), 0) + 1 n from card_net_txn"))!.n, ref = `ghost-${n}`;
        await c.q.query("insert into card_net_txn (day, ref, kind, amount, merchant) values ($1,$2,'shop',$3,$4)", [c.day, ref, 1_234, "Pretend difference"]);
        return { day: c.day, ref };
      },
    }),
    "card.dispute.open": def({
      title: "Open a card error case", who: CARD_WORK, input: z.strictObject({ auths: z.array(z.number().int().positive()).min(1).max(20), why: text, learned: date.optional() }),
      run: async (c, x) => {
        const uniq = [...new Set(x.auths)];
        if (uniq.length !== x.auths.length) throw new RuleError("A payment is in the list twice.");
        const rows = await many<AuthRow>(c.q, "select * from card_auth where id = any($1) order by id for update", [uniq]);
        if (rows.length !== uniq.length) throw new RuleError("There is a payment in the list that we do not have.");
        const cardId = rows[0]!.card;
        if (rows.some((r) => r.card !== cardId)) throw new RuleError("Choose payments from one card.");
        const k = await getCard(c, cardId), claims: { id: number; amount: Cents }[] = [];
        for (const r of rows) {
          if (r.status !== "posted" || r.final === null) throw new RuleError(`Payment ${r.id} is not posted yet. Wait until it posts.`);
          if (await one(c.q, "select 1 from card_dispute_item i join card_dispute d on d.id = i.dispute where i.auth = $1 and d.state in ('open','provisional')", [r.id])) throw new RuleError(`Payment ${r.id} is in an open case already.`);
          const take = Math.min(r.final + r.fee, await leftOnAuth(c, r));
          if (take <= 0) throw new RuleError(`Payment ${r.id} already came back. There is nothing left to dispute.`);
          claims.push({ id: r.id, amount: take });
        }
        const d = await getDeposit(c, k.deposit), amount = add(claims.map((r) => r.amount)), newAccount = daysBetween(d.opened, c.day) <= 30, shop = rows.some((r) => r.kind === "shop");
        const due = addBusinessDays(c.day, newAccount ? 20 : 10), longDue = addDays(c.day, shop || newAccount ? 90 : 45);
        let maxLiable: Cents | null = null;
        if (x.learned) {
          if (x.learned > c.day) throw new RuleError("The day learned cannot be after today.");
          const rules = await loadRules(c.q, c.bank.cfg.kind), kd = c.bank.cfg.kind;
          const small = Number(ruleOn(rules, "card-lost-50", kd, c.day)?.value ?? 5000), late = Number(ruleOn(rules, "card-lost-500", kd, c.day)?.value ?? 50000), days = Number(ruleOn(rules, "card-lost-days", kd, c.day)?.value ?? 2);
          maxLiable = Math.min(amount, businessDaysBetween(x.learned, c.day) <= days ? small : late);
        }
        if (k.status === "active" || (k.status === "locked" && k.lock_why === CUSTOMER_LOCK)) await c.q.query("update card set status = 'locked', locked = $2, lock_why = $3 where id = $1", [k.id, c.day, "Reported by the customer: I did not buy this"]);
        let newCard: string | null = null;
        if (["active", "locked"].includes(k.status) && !(await one(c.q, "select 1 from card where replaces = $1 and status <> 'closed'", [k.id])) && !(await one(c.q, "select 1 from cust_account where deposit = $1 and together", [d.id]))) {
          newCard = (await orderCard(c, { deposit: d, limits: { atm: k.limit_atm, shop: k.limit_shop, online: k.limit_online }, replaces: k.id, replaceWhy: "lost" })).id;
        }
        const n = (await one<{ n: number }>(c.q, "select nextval('card_dispute_no') n"))!.n, caseId = `D-${String(n).padStart(4, "0")}`;
        await c.q.query("insert into card_dispute (id, card, deposit, customer, day, why, amount, due, long_due, max_liable, opened_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", [caseId, k.id, d.id, d.customer, c.day, x.why, amount, due, longDue, maxLiable, c.staff]);
        for (const r of claims) await c.q.query("insert into card_dispute_item (dispute, auth, amount) values ($1,$2,$3)", [caseId, r.id, r.amount]);
        await addTask(c, { area: "cards", text: `Card dispute ${caseId}: decide within ${newAccount ? 20 : 10} business days`, who: "operations", page: "card-disputes", about: caseId, due });
        const lang = await langOf(c.q, d.customer);
        await write(c, ({ es }) => ({ customer: d.customer, about: caseId, kind: "card-dispute", title: es ? "Recibimos su aviso sobre un pago con tarjeta" : "We received your card payment report", body: es ? [
          `${c.bank.cfg.name} recibió su aviso sobre ${usd(amount)} en pagos con tarjeta en la cuenta ${d.number}. Caso ${caseId}.`,
          `Bloqueamos la tarjeta de inmediato.${newCard ? ` Pedimos una tarjeta nueva para la cuenta ${d.number}.` : ""} Revisaremos los pagos en un plazo de ${newAccount ? 20 : 10} días hábiles.`,
          "Guarde esta carta. Puede pedirnos los documentos que usamos.",
        ] : [
          `${c.bank.cfg.name} received your report about ${usd(amount)} in card payments on account ${d.number}. Case ${caseId}.`,
          `We locked the card at once.${newCard ? ` We ordered a new card for account ${d.number}.` : ""} We will look into the payments within ${newAccount ? 20 : 10} business days.`,
          "Keep this letter. You can ask us for the papers we use.",
        ] }), lang);
        return { dispute: caseId, due, longDue, amount, card: k.id, ...(newCard ? { newCard } : {}) };
      },
    }),
    "card.dispute.credit": def({
      title: "Put the disputed money back for now", who: OFFICE, input: z.strictObject({ case: id, withhold: z.number().int().min(0).max(50_000).default(0) }),
      second: async (c, x) => {
        const d = await one<{ amount: Cents }>(c.q, "select amount from card_dispute where id = $1", [x.case]);
        if (!d) return null;
        const credit = d.amount - x.withhold;
        return credit > c.bank.cfg.tellerLimit ? `Putting back ${usd(credit)} is more than the teller limit of ${usd(c.bank.cfg.tellerLimit)}. It needs a second person.` : null;
      },
      run: async (c, x) => {
        const d = await getDispute(c, x.case);
        if (d.state === "closed") throw new RuleError("This case is closed.");
        if (d.state === "provisional") throw new RuleError("This case got money back for now already.");
        const rules = await loadRules(c.q, c.bank.cfg.kind), most = Number(ruleOn(rules, "card-error-withhold", c.bank.cfg.kind, c.day)?.value ?? 5000);
        if (x.withhold > most) throw new RuleError(`We may hold back at most ${usd(most)} from the money we put back.`);
        const credit = d.amount - x.withhold;
        if (credit <= 0) throw new RuleError("The money we put back must be more than zero.");
        const dep = await getDeposit(c, d.deposit);
        const entry = await post(c, { kind: "error-credit", memo: `Card dispute ${d.id}: money back for now`, customer: d.customer }, [[dep.id, -credit], [GL.owedToUs, credit]]);
        await c.q.query("update card_dispute set state = 'provisional', credited = credited + $2, withheld = $3, entry = coalesce(entry, $4) where id = $1", [d.id, credit, x.withhold, entry]);
        await finishTask(c, "cards", d.id);
        await addTask(c, { area: "cards", text: `Card dispute ${d.id}: finish by ${d.long_due}`, who: "operations", page: "card-disputes", about: d.id, due: d.long_due });
        const lang = await langOf(c.q, d.customer);
        await write(c, ({ es }) => ({ customer: d.customer, about: d.id, kind: "card-dispute", title: es ? "Devolvimos dinero a su cuenta por ahora" : "We put money back in your account for now", body: es ? [
          `Pusimos ${usd(credit)} de vuelta en la cuenta ${dep.number} mientras revisamos el caso ${d.id}. Esto es el ${c.day}.`,
          `Debemos terminar antes del ${d.long_due}. Si no encontramos ningún error, le avisaremos antes de volver a sacar el dinero.`,
          "Puede usar el dinero mientras revisamos el caso.",
        ] : [
          `We put ${usd(credit)} back in account ${dep.number} while we look into case ${d.id}. This is on ${c.day}.`,
          `We must finish by ${d.long_due}. If we find no error, we will tell you before we take the money back.`,
          "You can use the money while we look into the case.",
        ] }), lang);
        return { credit, entry, due: d.long_due };
      },
    }),
    "card.dispute.decide": def({
      title: "Decide a card error case", who: OFFICE, input: z.strictObject({ case: id, right: z.boolean(), why: text }),
      second: async (c, x) => {
        const d = await one<{ amount: Cents; credited: Cents }>(c.q, "select amount, credited from card_dispute where id = $1", [x.case]);
        if (!d || !x.right) return null;
        const more = d.amount - d.credited;
        return more > c.bank.cfg.tellerLimit ? `Paying the customer ${usd(more)} is more than the teller limit of ${usd(c.bank.cfg.tellerLimit)}. It needs a second person.` : null;
      },
      run: async (c, x) => {
        const d = await getDispute(c, x.case);
        if (d.state === "closed") throw new RuleError("This case is closed already.");
        if (d.opened_by === c.staff) throw new RuleError("The person who opened this case cannot decide it. Ask another person.");
        if (x.right) {
          const more = d.amount - d.credited;
          let entry = d.entry;
          if (more > 0) {
            const dep = await getDeposit(c, d.deposit);
            const e = await post(c, { kind: "error-credit", memo: `Card dispute ${d.id}: the customer was right`, customer: d.customer }, [[dep.id, -more], [GL.owedToUs, more]]);
            entry = entry ?? e;
          }
          // What the network did not pay is a loss of the bank, so owedToUs ends at zero.
          const loss = d.amount - (d.chargeback === "won" ? d.amount : 0) - d.written_off;
          let lossEntry: number | null = null;
          if (loss > 0) lossEntry = await post(c, { kind: "card-dispute-loss", memo: `Card dispute ${d.id}: the bank bears the unpaid part`, customer: d.customer }, [[GL.coFraud, loss], [GL.owedToUs, -loss]]);
          // A fee that the case gave back is marked given back, so that "Give a fee back" cannot give it a second time.
          await c.q.query("update fee_taken set back = $2 where back is null and entry in (select a.fee_entry from card_dispute_item i join card_auth a on a.id = i.auth where i.dispute = $1 and i.amount > a.final)", [d.id, c.day]);
          await c.q.query("update card_dispute set state = 'closed', result = 'right', closed = $2, credited = $3, entry = $4, written_off = written_off + $5, cb_entry = coalesce(cb_entry, $6) where id = $1", [d.id, c.day, d.amount, entry, loss, lossEntry]);
          const lang = await langOf(c.q, d.customer);
          await write(c, ({ es }) => ({ customer: d.customer, about: d.id, kind: "card-dispute", title: es ? "Corregimos el problema con su pago con tarjeta" : "We fixed the problem with your card payment", body: es ? [
            `Revisamos el caso ${d.id} y encontramos que usted tenía razón. La cantidad es ${usd(d.amount)}.`,
            `El dinero está en su cuenta. Si pusimos dinero de vuelta por ahora, ese dinero ahora se queda.`,
            "Puede pedirnos los documentos que usamos.",
          ] : [
            `We looked into case ${d.id} and found that you were right. The amount is ${usd(d.amount)}.`,
            `The money is in your account. If we put money back for now, that money now stays.`,
            "You can ask us for the papers we used.",
          ] }), lang);
        } else {
          if (d.chargeback === "won") throw new RuleError("The network already said the customer was right. Close this case as right.");
          if (d.chargeback === "sent") throw new RuleError("The chargeback waits for the network's answer. Record the answer first.");
          if (d.credited > 0) {
            const blocked = await blockOn(c, d.deposit, "out");
            if (blocked) {
              await addTask(c, { area: "cards", text: `Card dispute ${d.id}: take back ${usd(d.credited)} when account ${d.deposit} is no longer blocked`, who: "operations", page: "card-disputes", about: d.id, due: addBusinessDays(c.day, 1) });
              const lang = await langOf(c.q, d.customer);
              await write(c, ({ es }) => ({ customer: d.customer, about: d.id, kind: "card-dispute", title: es ? "No encontramos error. El dinero devuelto por ahora se queda un tiempo" : "We found no error. The money back for now stays for a time", body: es ? [
                `Revisamos el caso ${d.id} y no encontramos ningún error.`,
                `Pusimos ${usd(d.credited)} en la cuenta ${d.deposit} por ahora. La cuenta está bloqueada, así que todavía no podemos sacarlo. Le escribiremos otra vez cuando lo saquemos.`,
                "Puede pedirnos los documentos que usamos.",
              ] : [
                `We looked into case ${d.id} and found no error.`,
                `We put ${usd(d.credited)} in account ${d.deposit} for now. The account is blocked, so we cannot take it back yet. We will write again when we take it back.`,
                "You can ask us for the papers we used.",
              ] }), lang);
              return { case: d.id, result: "waiting", credited: d.credited };
            }
            // 12 CFR 1005.11(d)(2)(i): the notice of the date and amount of the debit is written before the debit.
            const lang = await langOf(c.q, d.customer);
            await write(c, ({ es }) => ({ customer: d.customer, about: d.id, kind: "card-dispute", title: es ? "No encontramos error en su pago con tarjeta" : "We found no error on your card payment", body: es ? [
              `Revisamos el caso ${d.id} y no encontramos ningún error.`,
              `Sacamos ${usd(d.credited)} de la cuenta ${d.deposit} el ${c.day}.`,
              "Puede pedirnos los documentos que usamos.",
            ] : [
              `We looked into case ${d.id} and found no error.`,
              `We took back ${usd(d.credited)} from account ${d.deposit} on ${c.day}.`,
              "You can ask us for the papers we used.",
            ] }), lang);
            const dep = await getDeposit(c, d.deposit), back = d.credited;
            const lines: [string, Cents][] = d.written_off > 0 ? [[dep.id, back], [GL.coFraud, -d.written_off], [GL.owedToUs, -(back - d.written_off)]] : [[dep.id, back], [GL.owedToUs, -back]];
            await post(c, { kind: "card-dispute-takeback", memo: `Card dispute ${d.id}: money taken back`, customer: d.customer }, lines);
            await c.q.query("update card_dispute set state = 'closed', result = 'wrong', closed = $2, credited = 0, written_off = 0 where id = $1", [d.id, c.day]);
          } else {
            const lang = await langOf(c.q, d.customer);
            await write(c, ({ es }) => ({ customer: d.customer, about: d.id, kind: "card-dispute", title: es ? "No encontramos error en su pago con tarjeta" : "We found no error on your card payment", body: es ? [
              `Revisamos el caso ${d.id} y no encontramos ningún error.`,
              "No se puso dinero en su cuenta por este caso.",
              "Puede pedirnos los documentos que usamos.",
            ] : [
              `We looked into case ${d.id} and found no error.`,
              "No money was put in your account for this case.",
              "You can ask us for the papers we used.",
            ] }), lang);
            await c.q.query("update card_dispute set state = 'closed', result = 'wrong', closed = $2, credited = 0, written_off = 0 where id = $1", [d.id, c.day]);
          }
        }
        await finishTask(c, "cards", d.id);
        return { case: d.id, result: x.right ? "right" : "wrong" };
      },
    }),
    "card.chargeback.send": def({
      title: "Send a chargeback to the network", who: OFFICE, input: z.strictObject({ case: id }),
      run: async (c, x) => {
        const d = await getDispute(c, x.case);
        if (d.chargeback !== "none") throw new RuleError("This chargeback went to the network already.");
        if (d.state === "closed" && d.result === "wrong") throw new RuleError("The case is closed as no error. A chargeback is not needed.");
        if (await one(c.q, "select 1 from card_dispute_item i join card_auth a on a.id = i.auth where i.dispute = $1 and a.machine is not null", [d.id])) throw new RuleError("This money came out of our own cash machine. The card network did not pay it, so it cannot pay it back.");
        await c.q.query("update card_dispute set chargeback = 'sent' where id = $1", [d.id]);
        return { case: d.id, chargeback: "sent" };
      },
    }),
    "card.chargeback.answer": def({
      title: "Record the network's answer to a chargeback", who: OFFICE, input: z.strictObject({ case: id, won: z.boolean() }),
      run: async (c, x) => {
        const d = await getDispute(c, x.case);
        if (d.chargeback !== "sent") throw new RuleError("This chargeback is not waiting for an answer.");
        let entry: number | null = null;
        if (x.won) {
          // The network pays the disputed case amount A. If the case closed already, this takes back the loss the bank booked.
          if (d.state === "closed") entry = await post(c, { kind: "card-chargeback", memo: `Card dispute ${d.id}: chargeback won after the case closed`, customer: d.customer }, [[GL.fed, d.amount], [GL.coFraud, -d.amount]]);
          else entry = await post(c, { kind: "card-chargeback", memo: `Card dispute ${d.id}: chargeback won`, customer: d.customer }, [[GL.fed, d.amount], [GL.owedToUs, -d.amount]]);
          await c.q.query("update card_dispute set chargeback = 'won', cb_entry = $2, written_off = 0 where id = $1", [d.id, entry]);
        } else {
          if (d.state !== "closed" && d.credited > 0) entry = await post(c, { kind: "card-chargeback-loss", memo: `Card dispute ${d.id}: chargeback lost`, customer: d.customer }, [[GL.coFraud, d.credited], [GL.owedToUs, -d.credited]]);
          await c.q.query("update card_dispute set chargeback = 'lost', cb_entry = $2, written_off = $3 where id = $1", [d.id, entry, d.state === "closed" ? d.written_off : d.credited]);
        }
        return { case: d.id, chargeback: x.won ? "won" : "lost" };
      },
    }),
    "card.credit.apply": def({
      title: "Send a credit card application to the partner", who: TELLERS, input: z.strictObject({ customer: id }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from customer where id = $1", [x.customer]))) throw new RuleError(`There is no customer ${x.customer}.`);
        if (await one(c.q, "select 1 from card_credit_app where customer = $1 and status in ('sent','approved')", [x.customer])) throw new RuleError("This customer has a credit card application or card with the partner already.");
        const n = (await one<{ n: number }>(c.q, "select nextval('card_credit_no') n"))!.n, appId = `P-${String(n).padStart(4, "0")}`;
        await c.q.query("insert into card_credit_app (id, customer, partner, status, asked) values ($1,$2,$3,'sent',$4)", [appId, x.customer, "Prairie Card Services (pretend)", c.day]);
        const lang = await langOf(c.q, x.customer);
        await write(c, ({ es }) => ({ customer: x.customer, about: appId, kind: "card-credit", title: es ? "Enviamos su solicitud de tarjeta de crédito a nuestro socio" : "We sent your credit card application to our partner", body: es ? [
          `${c.bank.cfg.name} envió su solicitud de tarjeta de crédito ${appId} a Prairie Card Services. Esta empresa es un socio ficticio en este programa.`,
          "El socio emite la tarjeta de crédito. No está en nuestros libros. Le diremos lo que diga el socio.",
        ] : [
          `${c.bank.cfg.name} sent your credit card application ${appId} to Prairie Card Services. This company is a pretend partner in this program.`,
          "The partner makes the credit card. It is not on our books. We will tell you what the partner says.",
        ] }), lang);
        return { app: appId };
      },
    }),
    "card.credit.answer": def({
      title: "Record the partner's answer", who: OFFICE, input: z.strictObject({ app: id, yes: z.boolean(), limit: money.optional(), why: text.optional() }),
      run: async (c, x) => {
        const a = await one<AppRow>(c.q, "select * from card_credit_app where id = $1 for update", [x.app]);
        if (!a) throw new RuleError(`There is no credit card application ${x.app}.`);
        if (a.status !== "sent") throw new RuleError("The partner answered this application already.");
        if (x.yes && !x.limit) throw new RuleError("Give the credit limit that the partner said.");
        if (!x.yes && !x.why) throw new RuleError("Write down why the partner said no.");
        await c.q.query("update card_credit_app set status = $2, decided = $3, limit_amount = $4, why = $5 where id = $1", [a.id, x.yes ? "approved" : "declined", c.day, x.yes ? x.limit! : null, x.why ?? null]);
        return { app: a.id, status: x.yes ? "approved" : "declined" };
      },
    }),
    "card.credit.report": def({
      title: "Record the partner's monthly credit card report", who: OFFICE,
      input: z.strictObject({ app: id, month: date, balance: z.number().int().min(0).max(100_000_000_000), income: z.number().int().min(0).max(100_000_000_000) }),
      run: async (c, x) => {
        const a = await one<AppRow>(c.q, "select * from card_credit_app where id = $1", [x.app]);
        if (!a) throw new RuleError(`There is no credit card application ${x.app}.`);
        if (a.status !== "approved") throw new RuleError("The partner has not approved this credit card.");
        if (x.month > c.day) throw new RuleError("The month cannot be after today.");
        const month = monthStart(x.month), share = Math.floor((x.income * Number(a.share_percent)) / 100);
        await c.q.query("insert into card_credit_month (app, month, balance, income, share, day) values ($1,$2,$3,$4,$5,$6) on conflict (app, month) do update set balance = excluded.balance, income = excluded.income, share = excluded.share, day = excluded.day", [a.id, month, x.balance, x.income, share, c.day]);
        return { app: a.id, month, share };
      },
    }),
  },
  night: async (c, n) => {
    // A card gets a new card ordered 30 days before its end date. When it ends, it stops working.
    const ending = await many<{ id: string; deposit: string; number: string; customer: string; atm: Cents; shop: Cents; online: Cents }>(c.q, `select k.id, k.deposit, d.number, d.customer, k.limit_atm atm, k.limit_shop shop, k.limit_online online from card k join deposit d on d.id = k.deposit
      where k.status in ('active','locked') and d.status = 'open' and k.ends >= $1 and k.ends <= $2 and not exists (select 1 from cust_account t where t.deposit = k.deposit and t.together) and not exists (select 1 from card x where x.replaces = k.id and x.status <> 'closed') order by k.id`, [c.day, addDays(n.next, 30)]);
    for (const k of ending) await orderCard(c, { deposit: { id: k.deposit, number: k.number, customer: k.customer }, limits: { atm: k.atm, shop: k.shop, online: k.online }, replaces: k.id, replaceWhy: "endsSoon" });
    await c.q.query("update card set status = 'ended' where status in ('ordered','active','locked') and ends <= $1", [c.day]);
    // A hold ends by itself after its days.
    const exp = await many<{ id: number }>(c.q, "select id from card_auth where status = 'held' and until <= $1 for update", [n.next]);
    if (exp.length) {
      const ids = exp.map((x) => x.id);
      await c.q.query("delete from hold where auth = any($1)", [ids]);
      await c.q.query("update card_auth set status = 'expired', hold = null where id = any($1)", [ids]);
    }
    // The network takes the settled money from our Fed account on the next business day.
    const auths = await many<{ id: number; final: Cents; kind: string }>(c.q, "select id, final, kind from card_auth where status = 'posted' and settled is null and settle_on <= $1 for update", [c.day]);
    const rets = await many<{ id: number; auth: number; amount: Cents }>(c.q, "select id, auth, amount from card_return where settled is null and settle_on <= $1 for update", [c.day]);
    let totalOut: Cents = 0, interchange: Cents = 0;
    if (auths.length || rets.length) {
      const byAuth = new Map<number, Cents>();
      for (const r of rets) byAuth.set(r.auth, (byAuth.get(r.auth) ?? 0) + r.amount);
      totalOut = add(auths.map((a) => a.final!)) - add(rets.map((r) => r.amount));
      if (totalOut > 0) for (const a of auths) if (a.kind === "shop" || a.kind === "online") interchange += Math.floor((Math.max(0, a.final! - (byAuth.get(a.id) ?? 0)) * INTERCHANGE_PER_MILLE) / 1000);
      if (totalOut <= 0) interchange = 0;
      const entry = totalOut !== 0 || interchange !== 0 ? await post(c, { kind: "card-settle", memo: `Card network settlement: ${auths.length + rets.length} items` }, [[GL.cardsToSettle, totalOut], [GL.fed, -(totalOut - interchange)], [GL.inCards, -interchange]]) : null;
      if (auths.length) await c.q.query("update card_auth set settled = $1, settle_entry = $2 where id = any($3)", [c.day, entry, auths.map((a) => a.id)]);
      if (rets.length) await c.q.query("update card_return set settled = $1 where id = any($2)", [c.day, rets.map((r) => r.id)]);
    }
    const diffs = await dailyMatch(c);
    return { cardSettled: totalOut, cardInterchange: interchange, cardMatchDiffs: diffs };
  },
  proof: async (q) => {
    const bad: string[] = [], cs = await one<{ balance: Cents }>(q, "select balance from acct where id = $1", [GL.cardsToSettle]);
    const out = (await one<{ n: Cents }>(q, `select coalesce((select sum(final) from card_auth where status = 'posted' and settled is null), 0)::bigint - coalesce((select sum(amount) from card_return where settled is null), 0)::bigint n`))!.n;
    if ((cs?.balance ?? 0) + out !== 0) bad.push(`Card payments not settled yet: the books say ${cs?.balance ?? 0}, but the card payments say ${-out}.`);
    const wrong = await many<{ auth: number }>(q, "select a.id auth from card_auth a left join hold h on h.auth = a.id where a.status = 'held' and (h.id is null or h.amount <> a.amount) union all select h.auth from hold h join card_auth a on a.id = h.auth where a.status <> 'held'");
    if (wrong.length) bad.push(`Card holds: ${wrong.length} rows do not agree with card payments.`);
    // owedToUs is the sum over open cases of credited - recovered - written_off, and every closed case ends at zero.
    const cases = await many<{ id: string; amount: Cents; credited: Cents; written_off: Cents; chargeback: string; state: string }>(q, "select id, amount, credited, written_off, chargeback, state from card_dispute");
    // Letters cases also use owedToUs. Count only the card entries here.
    const owed = (await one<{ balance: Cents }>(q, `select coalesce(sum(l.amount), 0)::bigint balance from line l join entry e on e.id = l.entry where l.acct = $1 and (e.kind in ('card-dispute-loss','card-dispute-takeback','card-chargeback','card-chargeback-loss') or (e.kind = 'error-credit' and e.memo like 'Card dispute %'))`, [GL.owedToUs]))?.balance ?? 0;
    const openSum = add(cases.filter((x) => x.state !== "closed").map((x) => x.credited - (x.chargeback === "won" ? x.amount : 0) - x.written_off));
    if (owed !== openSum) bad.push(`Card cases: owed to us is ${owed}, but the open cases say ${openSum}.`);
    const closedBad = cases.filter((x) => x.state === "closed" && x.credited - (x.chargeback === "won" ? x.amount : 0) - x.written_off !== 0);
    if (closedBad.length) bad.push(`Card cases: ${closedBad.length} closed cases still carry money in owed to us.`);
    return bad;
  },
  reads: (t: Tools) => {
    t.read("cards", SEE, async (b, w, r) => {
      const deposit = r.query["deposit"] ?? "", customer = r.query["customer"] ?? "";
      if (deposit || customer) {
        const whose = await many<{ c: string }>(b.pool, "select $2::text c union select customer from deposit where id = $1 union select customer from deposit_owner where deposit = $1", [deposit, customer]);
        await t.staffGate(b, w, whose.map((x) => x.c), r.query, `cards of ${deposit || customer}`);
        await t.log(b, w.id, "looked at cards", deposit || customer);
      }
      const cards = await many(b.pool, `select k.id, k.last4, k.deposit, d.number account_no, d.customer, c.name holder, k.status, k.ordered, k.activated, k.ends, k.replaces, k.replace_why, k.locked, k.lock_why, k.closed,
          k.limit_atm "limitAtm", k.limit_shop "limitShop", k.limit_online "limitOnline" from card k join deposit d on d.id = k.deposit join customer c on c.id = d.customer
          where ($1 = '' or k.deposit = $1) and ($2 = '' or d.customer = $2) order by k.id desc`, [deposit, customer]);
      const auths = await many(b.pool, `select a.id, a.card, k.last4, a.deposit, a.day, a.posted, a.kind, a.place, a.merchant, a.amount, a.final, a.fee, a.status, a.reason, a.forced, a.until, a.entry, a.settled,
          greatest(0, coalesce(a.final, a.amount) + a.fee
            - coalesce((select sum(r.amount) from card_return r where r.auth = a.id), 0)
            - coalesce((select sum(i.amount) from card_dispute_item i join card_dispute x on x.id = i.dispute where i.auth = a.id and (x.state in ('open','provisional') or x.result = 'right')), 0))::bigint "left",
          exists (select 1 from card_dispute_item i join card_dispute x on x.id = i.dispute where i.auth = a.id and x.state in ('open','provisional')) disputed
          from card_auth a join card k on k.id = a.card where ($1 = '' or a.deposit = $1) and ($2 = '' or exists (select 1 from deposit d where d.id = a.deposit and d.customer = $2)) order by a.id desc limit 150`, [deposit, customer]);
      const returns = await many(b.pool, "select r.id, r.card, r.auth, r.deposit, r.day, r.amount, r.why, r.entry, r.settled from card_return r where ($1 = '' or r.deposit = $1) and ($2 = '' or exists (select 1 from deposit d where d.id = r.deposit and d.customer = $2)) order by r.id desc limit 60", [deposit, customer]);
      const top = await getTop(b.pool);
      const matches = await many(b.pool, "select day, items, ours, net, diffs, note, resolved, resolution from card_match order by day desc limit 30");
      const net = await many(b.pool, "select n.id, n.day, n.ref, n.kind, n.amount, n.merchant, coalesce((select a.deposit from card_auth a where 'auth-' || a.id = n.ref), (select r.deposit from card_return r where 'ret-' || r.id = n.ref)) deposit from card_net_txn n order by n.id desc limit 60");
      const credit = await many(b.pool, `select a.id, a.customer, c.name, a.partner, a.status, a.asked, a.decided, a.why, a.limit_amount "limit", a.share_percent "sharePercent", m.month, m.balance, m.income, m.share
          from card_credit_app a join customer c on c.id = a.customer left join lateral (select * from card_credit_month m where m.app = a.id order by m.month desc limit 1) m on true
          where ($1 = '' or exists (select 1 from deposit d where d.customer = a.customer and d.id = $1)) and ($2 = '' or a.customer = $2) order by a.id desc`, [deposit, customer]);
      const out = { cards, auths, returns, top, matches, net, credit, pretend: b.cfg.demo, network: NETWORK_NAME };
      await t.hide(b, w, [out.cards, (x) => [x.id, x.deposit, x.customer], "holder account_no last4 limitAtm limitShop limitOnline lock_why replace_why"], [out.auths, (x) => [x.deposit, x.card], "last4 place merchant amount final fee left reason"], [out.returns, (x) => [x.deposit, x.card], "amount why"], [out.net, (x) => [x.deposit], "amount merchant"], [out.credit, (x) => [x.customer, x.id], "name limit sharePercent why balance income share asked"]);
      return out;
    });
    t.read("card-disputes", SEE, async (b, w) => {
      const day = await t.today(b);
      const rows = await many<DisputeRow & { last4: string; holder: string }>(b.pool, `select d.*, k.last4, c.name holder from card_dispute d join card k on k.id = d.card join customer c on c.id = d.customer order by d.id desc limit 200`, []);
      const items = await many<{ dispute: string; auth: number; day: Day; merchant: string; kind: string; amount: Cents; final: Cents | null; fee: Cents; claim: Cents }>(b.pool, "select i.dispute, i.auth, a.day, a.merchant, a.kind, a.amount, a.final, a.fee, i.amount claim from card_dispute_item i join card_auth a on a.id = i.auth order by i.dispute desc, i.auth", []);
      const out = { day, rows: rows.map((x) => ({ ...x, items: items.filter((i) => i.dispute === x.id), overdue: x.state !== "closed" && (x.state === "provisional" ? x.long_due < day : x.due < day) })) };
      await t.hide(b, w, [out.rows, (x) => [x.customer, x.id], "holder last4 why amount credited withheld"], ...out.rows.map((x): Hide => [x.items, () => [x.customer], "merchant amount final fee claim"]));
      return out;
    });
  },
  practice: {
    start: async (k: PracticeKit) => {
      if (k.b.cfg.kind === "city") return;
      const accts = await many<{ id: string }>(k.b.pool, `select d.id from deposit d join product p on p.id = d.product join customer c on c.id = d.customer
        where d.status = 'open' and p.type <> 'certificate'${NORMAL} and c.kind <> 'government' and not exists (select 1 from card x where x.deposit = d.id) order by md5(d.id || 'card') limit 40`);
      for (const a of accts) {
        const made = await k.act("demo-teller", "card.issue", { deposit: a.id }, false);
        if (made && typeof made["card"] === "string") await k.act("demo-teller", "card.activate", { card: made["card"] }, false);
      }
      // The link to the credit card partner: two approved cards with a monthly report, one application waiting.
      const people = await many<{ id: string }>(k.b.pool, "select id from customer where kind = 'person' order by md5(id || 'cardcredit') limit 3");
      for (const [i, p] of people.entries()) {
        const made = await k.act("demo-teller", "card.credit.apply", { customer: p.id }, false), app = made?.["app"];
        if (typeof app !== "string" || i === 2) continue;
        await k.act("demo-operations", "card.credit.answer", { app, yes: true, limit: 500_000 + i * 250_000 }, false);
        await k.act("demo-operations", "card.credit.report", { app, month: `${k.day.slice(0, 8)}01`, balance: 12_000 + i * 5_000, income: 3_000 + i * 1_000 }, false);
      }
    },
    day: async (k: PracticeKit) => {
      if (k.b.cfg.kind === "city") return;
      const active = await many<{ id: string }>(k.b.pool, `select x.id from card x join deposit d on d.id = x.deposit join acct a on a.id = d.id join product p on p.id = d.product
        where x.status = 'active' and d.status = 'open' order by md5(x.id || $1) limit 60`, [k.day]);
      if (active.length) {
        for (let i = 0; i < 6; i++) {
          const card = k.dice.pick(active), kind = k.dice.pick(["shop", "shop", "online", "atm"] as const);
          const own = kind === "atm" && k.dice.next() < 0.5, merchant = kind === "atm" ? (own ? "Our cash machine" : "Other bank cash machine") : k.dice.pick(MERCHANTS);
          const amount = kind === "atm" ? k.dice.int(2_000, 12_000) : i === 0 && k.dice.next() < 0.35 ? k.dice.int(110_000, 250_000) : k.dice.int(500, 9_000);
          await k.act("demo-teller", "card.pretend", { card: card.id, kind, merchant, amount, ...(kind === "atm" ? { place: own ? "own" : "other" } : {}) }, false);
        }
      }
      // One difference in the pretend network file, so that a visitor can answer the daily match task.
      if (k.day === "2026-09-29") await k.b.pool.query("insert into card_net_txn (day, ref, kind, amount, merchant) select $1, 'ghost-practice', 'shop', 1234, 'Pretend difference' where not exists (select 1 from card_net_txn where day = $1 and ref = 'ghost-practice')", [k.day]);
      // One lost card and one open case, so that a visitor has something to do.
      if (k.day === "2026-09-28") {
        const pay = await one<{ id: number }>(k.b.pool, `select a.id from card_auth a join card x on x.id = a.card where a.status = 'posted' and a.kind in ('shop','online') and a.amount >= 500 and x.status = 'active'
          and not exists (select 1 from card_dispute_item i join card_dispute d on d.id = i.dispute where i.auth = a.id and d.state in ('open','provisional')) order by a.id limit 1`);
        if (pay) await k.act("demo-teller", "card.dispute.open", { auths: [pay.id], why: "I did not buy this payment." }, false);
        const other = await one<{ id: string }>(k.b.pool, "select x.id from card x where x.status = 'active' and not exists (select 1 from card_dispute d where d.card = x.id and d.state <> 'closed') order by md5(x.id) limit 1");
        if (other) await k.act("demo-teller", "card.replace", { card: other.id, why: "lost" }, false);
      }
    },
  },
});
