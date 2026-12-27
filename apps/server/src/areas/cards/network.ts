// The pretend card network. No real network is called. One small interface stands in for it.
import { actTogether, TOGETHER } from "../customers/common.ts";
import { addBusinessDays, addDays, GL, RuleError, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { many, one } from "../../db.ts";
import { available, balance, getDeposit, post } from "../../ledger.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import { overdraftAllowed } from "./overdraft.ts";
import { takeFeeEntry, overdraftFee } from "../../fees.ts";
import { coverFromLine, lineRoom } from "../plans/lines.ts";

export type CardKind = "shop" | "online" | "atm";
export interface AuthRequest { card: string; amount: Cents; kind: CardKind; merchant: string; place?: "own" | "other"; machine?: string }
export interface AuthAnswer { yes: boolean; reason?: string; auth: number | null }
export interface FinalAnswer { auth: number; entry: number; final: Cents }
export interface ReturnAnswer { id: number; entry: number }
export interface NetworkFileRow { id: number; day: Day; ref: string; kind: string; amount: Cents; merchant: string }
/** Everything the bank asks of the network goes through this small set of calls. */
export interface CardNetwork {
  name: string;
  authorize(c: Ctx, r: AuthRequest): Promise<AuthAnswer>;
  final(c: Ctx, auth: number, final: Cents): Promise<FinalAnswer>;
  present(c: Ctx, r: AuthRequest): Promise<AuthAnswer>;
  returnGoods(c: Ctx, auth: number, amount: Cents, why: string): Promise<ReturnAnswer>;
  file(c: Ctx, day: Day): Promise<NetworkFileRow[]>;
}
/** A card hold ends by itself after this many days. */
export const HOLD_DAYS = 5;
/** Our fee when a customer uses a cash machine of another bank. Our own machines are free. */
export const FOREIGN_ATM_FEE: Cents = 250;
/** The pretend network pays 0.5% (5 parts in 1,000) of shop and online payments. A real small bank is exempt from the 12 CFR 235.3 cap. */
export const INTERCHANGE_PER_MILLE = 5;
export const NETWORK_NAME = "Prairie Debit Network (pretend)";

interface CardRow { id: string; last4: string; deposit: string; status: string; ends: Day; limit_atm: Cents; limit_shop: Cents; limit_online: Cents }
interface AuthRow { id: number; card: string; deposit: string; kind: CardKind; merchant: string; amount: Cents; final: Cents | null; status: string; fee: Cents; overdraws: boolean; on_line: boolean; fee_entry: number | null }
const LABEL: Record<CardKind, string> = { shop: "shopping", online: "online", atm: "cash machine" };

/** What is left of a posted payment: what it took with its fee, minus returns and cases that took or hold it. The caller locks the card_auth row. */
export async function leftOnAuth(c: Ctx, a: { id: number; final: Cents | null; fee: Cents }): Promise<Cents> {
  const ret = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from card_return where auth = $1", [a.id]))!.n;
  // A fee that was given back already is not left to give back again.
  const back = a.fee && (await one(c.q, "select 1 from card_auth x join fee_taken f on f.entry = x.fee_entry where x.id = $1 and f.back is not null", [a.id])) ? a.fee : 0;
  const used = (await one<{ n: Cents }>(c.q, "select coalesce(sum(i.amount), 0)::bigint n from card_dispute_item i join card_dispute d on d.id = i.dispute where i.auth = $1 and (d.state in ('open','provisional') or d.result = 'right')", [a.id]))!.n;
  return Math.max(0, (a.final ?? 0) + a.fee - back - ret - used);
}

async function decline(c: Ctx, card: CardRow, r: AuthRequest, reason: string): Promise<AuthAnswer> {
  await c.q.query("insert into card_auth (card, deposit, day, kind, place, merchant, amount, status, reason) values ($1,$2,$3,$4,$5,$6,$7,'declined',$8)", [card.id, card.deposit, c.day, r.kind, r.kind === "atm" ? r.place ?? "other" : null, r.merchant, r.amount, reason]);
  return { yes: false, reason, auth: null };
}
async function record(c: Ctx, auth: number, day: Day, kind: string, amount: Cents, merchant: string): Promise<void> {
  await c.q.query("insert into card_net_txn (day, ref, kind, amount, merchant) values ($1,$2,$3,$4,$5)", [day, `auth-${auth}`, kind, amount, merchant]);
}

/** Takes the fee of another bank's cash machine for one payment, and keeps the link to it. */
async function atmFee(c: Ctx, auth: number, deposit: string, merchant: string, fee: Cents): Promise<void> {
  if (fee <= 0) return;
  const f = await takeFeeEntry(c, deposit, "atm", `Cash machine at ${merchant} (payment ${auth})`, fee);
  await c.q.query("update card_auth set fee = $2, fee_entry = $3 where id = $1", [auth, f.amount, f.entry]);
}

/** Our own cash machine for a withdrawal: the one named, or the first cash machine (not a coin machine). */
async function ownMachine(c: Ctx, machine?: string): Promise<{ id: string; kind: string } | undefined> {
  // The row is taken for update, so that two withdrawals at one moment cannot both take the last cash.
  return one<{ id: string; kind: string }>(c.q, "select id, kind from machine where kind = 'atm' and ($1::text is null or id = $1) order by id limit 1 for update", [machine ?? null]);
}

async function authorize(c: Ctx, r: AuthRequest): Promise<AuthAnswer> {
  const card = await one<CardRow>(c.q, "select * from card where id = $1 for update", [r.card]);
  if (!card) return { yes: false, reason: `There is no card ${r.card}.`, auth: null };
  if (card.status === "ordered") return decline(c, card, r, "This card is not turned on yet.");
  if (card.status === "locked") return decline(c, card, r, "This card is locked.");
  if (card.status === "replaced") return decline(c, card, r, "This card was replaced.");
  if (card.status === "closed") return decline(c, card, r, "This card is closed.");
  if (card.status === "ended" || card.ends < c.day) return decline(c, card, r, "This card has ended.");
  let d: DepositRow;
  try { d = await getDeposit(c, card.deposit); } catch (e) { if (e instanceof RuleError) return decline(c, card, r, e.message); throw e; }
  if (await actTogether(c.q, card.deposit)) return decline(c, card, r, TOGETHER);
  const blocked = await one<{ why: string }>(c.q, "select case when kind = 'sanctions' then 'Ask the compliance officer.' else why end why from block where deposit = $1 and lifted is null and (until is null or until >= $2) and way in ('both','out') order by id limit 1", [d.id, c.day]);
  if (blocked) return decline(c, card, r, `This account is blocked. ${blocked.why}`);
  const top = await holderLimit(c, card.id);
  if (top !== null && r.amount > top) return decline(c, card, r, overHolder(top));
  // Simple fraud rules: too many tries in one day.
  const today = (await one<{ n: number; refused: number }>(c.q, "select count(*) filter (where status in ('held','posted'))::int n, count(*) filter (where status = 'declined')::int refused from card_auth where card = $1 and day = $2", [card.id, c.day]))!;
  if (today.refused >= 3) return decline(c, card, r, "Three payments were refused today. This card is paused for today.");
  if (today.n >= 6) return decline(c, card, r, "Too many card payments today. Try again tomorrow.");
  const fee = r.kind === "atm" && r.place === "other" ? FOREIGN_ATM_FEE : 0, need = r.amount + fee;
  const limit = r.kind === "atm" ? card.limit_atm : r.kind === "shop" ? card.limit_shop : card.limit_online;
  const spent = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount + fee), 0)::bigint n from card_auth where card = $1 and day = $2 and kind = $3 and status in ('held','posted')", [card.id, c.day, r.kind]))!.n;
  if (spent + need > limit) return decline(c, card, r, `That is more than the daily limit of ${usd(limit)} for ${LABEL[r.kind]}.`);
  // The customer's overdraft line comes before any overdraft decision. A cash machine pays at once, so it draws now.
  // A hold is not a payment yet: the line only has to have room, and it is drawn when the payment posts.
  if (r.kind === "atm" && need > available(d) && (await coverFromLine(c, d.id, need))) d = await getDeposit(c, d.id);
  const free = available(d), onLine = r.kind !== "atm" && need > free && (await lineRoom(c, d.id, need)), overdraws = need > free && !onLine;
  if (overdraws && !(await overdraftAllowed(c, d, need - free, r.kind))) return decline(c, card, r, `Not enough money in the account. ${usd(free)} can leave today.`);

  if (r.kind === "atm") {
    // Our own machine pays from its own cash, which must be there. Another bank's machine goes through the network.
    const own = r.place === "own" ? await ownMachine(c, r.machine) : null;
    if (r.place === "own" && !own) return decline(c, card, r, "We have no cash machine for this payment.");
    if (own && (await balance(c.q, own.id)) < r.amount) return decline(c, card, r, "That cash machine does not have enough cash.");
    const entry = await post(c, { kind: "card-atm", memo: `Cash machine: ${r.merchant}`, customer: d.customer }, [[d.id, r.amount], [own ? own.id : GL.cardsToSettle, -r.amount]]);
    const row = await one<{ id: number }>(c.q, "insert into card_auth (card, deposit, day, posted, kind, place, merchant, amount, final, status, entry, settle_on, machine, settled) values ($1,$2,$3,$3,'atm',$4,$5,$6,$6,'posted',$7,$8,$9,$10) returning id", [card.id, d.id, c.day, r.place ?? "other", r.merchant, r.amount, entry, addBusinessDays(c.day, 1), own?.id ?? null, own ? c.day : null]);
    await atmFee(c, row!.id, d.id, r.merchant, fee);
    await record(c, row!.id, c.day, "atm", r.amount, r.merchant);
    if (overdraws) await overdraftFee(c, d.id, `Cash machine: ${r.merchant}`, true);
    return { yes: true, auth: row!.id };
  }
  const until = addDays(c.day, HOLD_DAYS);
  const row = await one<{ id: number }>(c.q, "insert into card_auth (card, deposit, day, kind, merchant, amount, status, until, settle_on) values ($1,$2,$3,$4,$5,$6,'held',$7,null) returning id", [card.id, d.id, c.day, r.kind, r.merchant, r.amount, until]);
  const hold = await one<{ id: number }>(c.q, "insert into hold (deposit, amount, until, why, entry, auth) values ($1,$2,$3,$4,null,$5) returning id", [d.id, need, until, `Card ending ${card.last4} at ${r.merchant}`, row!.id]);
  await c.q.query("update card_auth set hold = $2, overdraws = $3, on_line = $4 where id = $1", [row!.id, hold!.id, overdraws, onLine]);
  return { yes: true, auth: row!.id };
}

/** The most that the holder of a card may pay at one time on a business account with signers, or null. A card with no named
 *  holder, or whose holder no longer signs, gets the smallest limit. Above the amount from which two must sign, one card cannot pay. */
const holderLimit = async (c: Ctx, card: string): Promise<Cents | null> => (await one<{ top: Cents | null }>(c.q, `select least(
    coalesce((select s.limit_amount from signer s where s.id = k.holder and s.active), (select min(s.limit_amount) from signer s where s.deposit = k.deposit and s.active)),
    (select r.two_above from sign_rule r where r.deposit = k.deposit and exists (select 1 from signer s where s.deposit = k.deposit and s.active)))::bigint top
  from card k join deposit d on d.id = k.deposit join customer x on x.id = d.customer where k.id = $1 and x.kind in ('business','nonprofit')`, [card]))?.top ?? null;
const overHolder = (top: Cents): string => `That is more than the holder of this card may pay on this business account (${usd(top)}).`;

async function final(c: Ctx, auth: number, amount: Cents): Promise<FinalAnswer> {
  const a = await one<AuthRow>(c.q, "select * from card_auth where id = $1 for update", [auth]);
  if (!a) throw new RuleError(`There is no card payment ${auth}.`);
  if (a.status === "posted") throw new RuleError("That payment was posted already.");
  if (a.status !== "held") throw new RuleError("That payment is not on hold.");
  const top = await holderLimit(c, a.card);
  // What the card was already told yes to is always booked.
  if (top !== null && amount > top && amount > a.amount) throw new RuleError(overHolder(top));
  await c.q.query("delete from hold where auth = $1", [auth]);
  let d = await getDeposit(c, a.deposit), free = available(d);
  if (amount > free && (await coverFromLine(c, d.id, amount))) { d = await getDeposit(c, a.deposit); free = available(d); }
  // A payment that we said yes to because of the line still posts when the line was used up since. It costs no fee.
  const promised = a.on_line && amount <= a.amount;
  if (amount > free && !promised && !(await overdraftAllowed(c, d, amount - free, a.kind))) throw new RuleError(`Not enough money. ${usd(free)} can leave this account, and the final amount is ${usd(amount)}.`);
  const entry = await post(c, { kind: "card-purchase", memo: `Card payment at ${a.merchant}`, customer: d.customer, ...(promised || (await actTogether(c.q, a.deposit)) ? { forced: true } : {}) }, [[d.id, amount], [GL.cardsToSettle, -amount]]);
  await c.q.query("update card_auth set final = $2, status = 'posted', posted = $3, hold = null, entry = $4, settle_on = $5 where id = $1", [auth, amount, c.day, entry, addBusinessDays(c.day, 1)]);
  await record(c, auth, c.day, a.kind, amount, a.merchant);
  // Only a payment that needed the overdraft when we said yes is charged. There is no fee when the money was there at the yes.
  if (a.overdraws) await overdraftFee(c, d.id, `Card payment at ${a.merchant}`, true);
  return { auth, entry, final: amount };
}

/** A payment arrives with no yes. The network makes the bank post it. */
async function present(c: Ctx, r: AuthRequest): Promise<AuthAnswer> {
  const card = await one<CardRow>(c.q, "select * from card where id = $1", [r.card]);
  if (!card) throw new RuleError(`There is no card ${r.card}.`);
  if (await actTogether(c.q, card.deposit)) throw new RuleError(TOGETHER);
  const top = await holderLimit(c, card.id);
  if (top !== null && r.amount > top) throw new RuleError(overHolder(top));
  const d = await getDeposit(c, card.deposit), fee = r.kind === "atm" && r.place === "other" ? FOREIGN_ATM_FEE : 0;
  // Our own machine pays from its own cash, which must be there. Another bank's machine goes through the network.
  const own = r.kind === "atm" && r.place === "own" ? await ownMachine(c, r.machine) : null;
  if (r.kind === "atm" && r.place === "own") {
    if (!own) throw new RuleError("We have no cash machine for this payment.");
    if ((await balance(c.q, own.id)) < r.amount) throw new RuleError(`Cash machine ${own.id} does not have that much cash.`);
  }
  // The line fills the account first. A payment without a yes costs an overdraft fee only when the line could not, and the customer said yes.
  if (r.amount + fee > available(d)) await coverFromLine(c, d.id, r.amount + fee);
  const entry = await post(c, { kind: "card-forced", memo: `Payment without a yes at ${r.merchant}`, customer: d.customer, forced: true }, [[d.id, r.amount], [own ? own.id : GL.cardsToSettle, -r.amount]]);
  const row = await one<{ id: number }>(c.q, "insert into card_auth (card, deposit, day, posted, kind, place, merchant, amount, final, status, forced, entry, settle_on, machine, settled) values ($1,$2,$3,$3,$4,$5,$6,$7,$7,'posted',true,$8,$9,$10,$11) returning id", [card.id, d.id, c.day, r.kind, r.kind === "atm" ? r.place ?? "other" : null, r.merchant, r.amount, entry, addBusinessDays(c.day, 1), own?.id ?? null, own ? c.day : null]);
  await atmFee(c, row!.id, d.id, r.merchant, fee);
  await record(c, row!.id, c.day, r.kind, r.amount, r.merchant);
  // The fee function itself checks the customer's yes. Without the yes a payment like this is free.
  await overdraftFee(c, d.id, `Payment without a yes at ${r.merchant}`, true);
  return { yes: true, auth: row!.id };
}

async function returnGoods(c: Ctx, auth: number, amount: Cents, why: string): Promise<ReturnAnswer> {
  const a = await one<AuthRow>(c.q, "select * from card_auth where id = $1 for update", [auth]);
  if (!a) throw new RuleError(`There is no card payment ${auth}.`);
  if (a.status !== "posted" || a.final === null) throw new RuleError("That payment is not finished yet.");
  if (a.kind === "atm") throw new RuleError("A cash machine withdrawal is not a return of goods. Open a case if the customer says the payment is wrong.");
  const left = await leftOnAuth(c, a);
  if (amount > left) throw new RuleError(`A return cannot be more than the payment still open (${usd(left)}).`);
  const d = await getDeposit(c, a.deposit);
  const entry = await post(c, { kind: "card-return", memo: `Return at ${a.merchant}: ${why}`, customer: d.customer }, [[d.id, -amount], [GL.cardsToSettle, amount]]);
  const row = await one<{ id: number }>(c.q, "insert into card_return (card, deposit, auth, day, amount, why, entry, settle_on) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id", [a.card, a.deposit, auth, c.day, amount, why, entry, addBusinessDays(c.day, 1)]);
  await c.q.query("insert into card_net_txn (day, ref, kind, amount, merchant) values ($1,$2,'return',$3,$4)", [c.day, `ret-${row!.id}`, -amount, a.merchant]);
  return { id: row!.id, entry };
}

export const NETWORK: CardNetwork = {
  name: NETWORK_NAME, authorize, final, present, returnGoods,
  file: (c, day) => many<NetworkFileRow>(c.q, "select id, day, ref, kind, amount, merchant from card_net_txn where day = $1 order by id", [day]),
};
