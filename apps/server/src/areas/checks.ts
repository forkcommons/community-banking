// Checks: checks that customers put in and hold letters, checks that customers write, returned checks,
// stops, picture deposits, business check lists and checkbooks.
import { langOf, write } from "./letters/core.ts";
import { notOwn } from "../limits.ts";
import { add, addBusinessDays, addDays, addMonths, day as asDay, GL, isBusinessDay, routing as routingNumber, routingOk, RuleError, ruleOn, usd } from "@cb/engine";
import type { Cents, Day, Rule } from "@cb/engine";
import { z } from "zod";
import { BOSSES, def, id, money, OFFICE, TELLERS, text } from "../define.ts";
import type { Role } from "../define.ts";
import { available, DEPOSIT, getDeposit, post } from "../ledger.ts";
import type { Ctx, DepositRow } from "../ledger.ts";
import { loadRules, many, one } from "../db.ts";
import type { Q } from "../db.ts";
import { NORMAL, addDocument, addLetter, addTask, blockOn, finishTask, sendLetter } from "../shared.ts";
import { sha256 } from "../secrets.ts";
import { unclear } from "../unclear.ts";
import { windowReceipt } from "./cash/helpers.ts";
import { payBankCheck } from "./cash.ts";
import { coverFromLine, lineRoom } from "./plans/lines.ts";
import { takeFee, takeFeeEntry } from "../fees.ts";
import { into } from "../work.ts";
import { ADDRESS } from "./loancare/common.ts";
import { keepPaidCopies, keepWaitingPicture, onePage } from "./checks/picture.ts";
import { notify, watchers } from "./online/core.ts";
import { noteChange } from "../limits.ts";
import { area } from "../registry.ts";
import { needsLook, needsLookSql, SIGN_BAD, SIGN_BOTH, SIGN_LATE, SIGN_WAIT } from "./checks/signing.ts";

type CheckKind = "government" | "bank" | "own" | "other";
/** The hour of the day at the bank now. A bank day comes from the books, but the set hour of an answer needs a real clock. Tests set it. */
export const clock = { hour: (): number => Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "America/Denver" }).format(new Date())) };
/** The most letters of one stored picture (about 1 MB), and the most checks in one picture file, so that the file stays small enough to hold. */
export const PICTURE_LETTERS = 1_400_000, FILE_CHECKS = 50;
export const TOO_LARGE = "That picture is too large. Take it again at a smaller size, up to 1 MB.";
/** True while a waiting check still needs staff to look at its signatures. It comes first, before the question of money. */
const lookPending = async (c: Ctx, o: OnUsRow): Promise<boolean> =>
  !o.looked && !!o.deposit && (o.reason === SIGN_WAIT || o.reason === SIGN_BOTH || (await needsLook(c.q, o.deposit, o.amount)));
/** No money for it, also not from an overdraft line. Nothing is drawn. */
const shortOf = async (c: Ctx, d: DepositRow, amount: Cents): Promise<boolean> => available(d) < amount && !(await lineRoom(c, d.id, amount));
/** The picture to look at, and the task for staff. */
async function lookTask(c: Ctx, o: { id: number; check_no: string; amount: Cents; deposit: string }, due: Day): Promise<void> {
  await keepWaitingPicture(c, o.id);
  await addTask(c, { area: "checks", text: `Look at the signatures on check ${o.check_no} of ${usd(o.amount)} from account ${o.deposit}. Say if they are right. This comes before any question of money.`, due, who: "operations", page: "checks", about: `look-${o.id}` });
}
/** A check that staff must look at before it can be paid. */
async function waitForLook(c: Ctx, file: number | null, n: number, line: FileCheck, deposit: string, short: boolean, more: { warning?: string | null; check_item?: number; answer_day?: Day } = {}): Promise<void> {
  const onId = await addOnUs(c, file, n, line, "decision", { reason: short ? SIGN_BOTH : SIGN_WAIT, deposit, ...more });
  await lookTask(c, { id: onId, check_no: line.checkNo, amount: line.amount, deposit }, more.answer_day ?? c.day);
}
const OWN_WAIT = "Waits for a second person: it is the account of the person who loaded the file";
interface Setting { match_hour: number; stop_fee: Cents; return_fee: Cents; picture_limit_day: Cents; picture_limit_item: Cents; checkbook_fee: Cents; unseen: "pay" | "return" }
interface CheckRow {
  id: number; deposit: string; customer: string; routing: string; account: string; number: string; amount: Cents; kind: CheckKind; day: Day; state: string;
  entry: number | null; hold_until: Day | null; reason: string | null; sent_file: number | null; sent_day: Day | null; fed_day: Day | null;
  returned: Day | null; return_reason: string | null; return_entry: number | null; fee: Cents; picture: boolean; front_doc: number | null; back_doc: number | null;
  reviewed: Day | null; reviewed_by: string | null; redeposit_of: number | null; redeposited: boolean;
}
interface OnUsRow {
  id: number; file: number; n: number; check_no: string; account: string; amount: Cents; payee: string; written: Day | null; day: Day; state: string;
  reason: string | null; warning: string | null; deposit: string | null; entry: number | null; fee: Cents; match_id: number | null;
  bank_check: boolean; decided_by: string | null; decided: Day | null; check_item: number | null; answer_day: Day | null; looked: Day | null;
}
/** The end day of a stop that lasts until the customer takes it back. */
const NO_END = "9999-12-31";
interface StopRow {
  id: number; deposit: string; kind: "check" | "ach"; check_no: string | null; check_from: number | null; check_to: number | null; company: string | null;
  amount: Cents | null; reason: string; day: Day; end_day: Day; fee: Cents; entry: number | null; written: boolean; renewed_from: number | null;
  cancelled: Day | null; made_by: string | null;
}
interface MatchItem { number: string; amount: Cents; payee: string }
interface FileCheck { checkNo: string; account: string; amount: Cents; payee: string; written: Day; bankCheck: boolean }
interface Portion { amount: Cents; until: Day; why: string }

const WINDOW: Role[] = ["teller", "operations", "manager"];
export const ROUTE_DEFAULT = routingNumber("99000099");
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const hourText = (h: number): string => `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 ? "AM" : "PM"}`;
const settingOf = async (q: Q): Promise<Setting> => { await q.query("insert into check_setting default values on conflict (one) do nothing"); return (await one<Setting>(q, "select * from check_setting where one"))!; };
const setting = (c: Ctx): Promise<Setting> => settingOf(c.q);
const ruleNum = (rules: readonly Rule[], id2: string, c: Ctx): number => Number(ruleOn(rules, id2, c.bank.cfg.kind, c.day)?.value ?? 0);
const kindOf = (c: Ctx, routing: string, kind?: CheckKind): CheckKind => (kind === "own" || routing === c.bank.cfg.routing ? "own" : kind ?? "other");
const checkNumber = async (c: Ctx): Promise<string> => String(1_000_000 + (await one<{ n: number }>(c.q, "select nextval('check_no') n"))!.n);
// Check numbers compare as numbers when they are all digits, so 0555 is the same check as 555.
const normCheckNo = (s: string): string => { const t = s.trim(); return /^\d+$/.test(t) ? t.replace(/^0+(?=\d)/, "") : t; };
const NORM = (col: string): string => `(case when ${col} ~ '^[0-9]+$' then coalesce(nullif(ltrim(${col}, '0'), ''), '0') else btrim(${col}) end)`;
/** A routing or account number as it is compared: digits only, no leading zeros. The window, the file and online banking all use this. */
export const bare = (s: string): string => s.replace(/\D/g, "").replace(/^0+/, "");
const BARE = (col: string): string => `ltrim(regexp_replace(${col}, '\\D', '', 'g'), '0')`;
const intOrNull = (s: string): number | null => { const t = s.trim(); if (!/^\d+$/.test(t)) return null; const n = BigInt(t); return n <= 2_147_483_647n ? Number(n) : null; };

/** A new account is an account opened in the last 30 calendar days, unless each owner had another account in the bank for 30 days up to within 30 days before it opened (12 CFR 229.13(a)(2)). */
async function isNewAccount(c: Ctx, d: DepositRow, days: number): Promise<boolean> {
  if (c.day >= addDays(d.opened, days)) return false;
  const owners = [d.customer, ...(await many<{ customer: string }>(c.q, "select customer from deposit_owner where deposit = $1 and role = 'joint'", [d.id])).map((x) => x.customer)];
  const window = addDays(d.opened, -days);
  for (const o of owners) {
    const old = await one(c.q, "select 1 from deposit where customer = $1 and id <> $2 and opened <= $3 and (closed is null or closed >= $4) limit 1", [o, d.id, window, window]);
    if (!old) return true;
  }
  return false;
}

interface MatchList { id: number; items: MatchItem[] }
async function matchLists(c: Ctx, deposit: string): Promise<MatchList[]> {
  return many<MatchList>(c.q, "select id, items from check_match where deposit = $1 and day <= $2 order by id desc", [deposit, c.day]);
}
function onList(lists: MatchList[], number: string, amount: Cents, payee?: string): boolean {
  const n = normCheckNo(number);
  return lists.some((l) => l.items.some((m) => normCheckNo(m.number) === n && m.amount === amount && (payee === undefined || m.payee.trim().toLowerCase() === payee.trim().toLowerCase())));
}

/** True if the customer's account was below zero often or deep enough in the last six months, and the rule is still on. */
async function overdrawn(c: Ctx, d: DepositRow, rules: readonly Rule[]): Promise<{ active: boolean; last: Day | null }> {
  const needDays = ruleNum(rules, "check-repeat-days", c), big = ruleNum(rules, "check-repeat-large", c), months = ruleNum(rules, "check-repeat-months", c);
  const from = addMonths(c.day, -months);
  // The ledger stores a deposit as a credit (minus), so a customer balance below zero is a plus ledger balance.
  let bal = (await one<{ n: Cents }>(c.q, "select coalesce(sum(l.amount), 0)::bigint n from line l join entry e on e.id = l.entry where l.acct = $1 and e.day <= $2", [d.id, from]))!.n;
  const byDay = new Map((await many<{ day: Day; amt: Cents }>(c.q, "select e.day, sum(l.amount)::bigint amt from entry e join line l on l.entry = e.id where l.acct = $1 and e.day > $2 and e.day <= $3 group by e.day", [d.id, from, c.day])).map((r) => [r.day, r.amt]));
  let daysNeg = 0, daysBig = 0, last: Day | null = null;
  for (let x = addDays(from, 1); x <= c.day; x = addDays(x, 1)) {
    bal += byDay.get(x) ?? 0;
    if (!isBusinessDay(x)) continue;
    if (bal > 0) { daysNeg++; last = x; }
    if (bal >= big) daysBig++;
  }
  return { active: (daysNeg >= needDays || daysBig >= 2) && last !== null && c.day <= addMonths(last, months), last };
}

interface HoldPlan { holds: Portion[]; free: { on: Day; amount: Cents }[]; exception: { reasons: string[]; amount: Cents; until: Day } | null }

/** Works out the holds for one check deposit under 12 CFR 229.10, 229.12 and 229.13. */
async function planHolds(c: Ctx, d: DepositRow, amount: Cents, kind: CheckKind, rules: readonly Rule[], redepositOf: number | null, doubtful: string | null): Promise<HoldPlan> {
  const first = ruleNum(rules, "check-first", c), days = ruleNum(rules, "check-days", c), newFirst = ruleNum(rules, "check-new-first", c), newDays = ruleNum(rules, "check-new-days", c);
  const newHold = ruleNum(rules, "check-new-longest", c), large = ruleNum(rules, "check-large", c), longest = ruleNum(rules, "check-longest", c), ownLongest = ruleNum(rules, "check-own-extra", c);
  const next = addBusinessDays(c.day, 1), maxFor = (k: CheckKind, n: number): Day => addBusinessDays(c.day, k === "own" ? ownLongest : n);
  const live = "state not in ('returned', 'cancelled') and not (state = 'taken' and entry is not null and exists (select 1 from entry u where u.undoes = check_item.entry))";
  const priorOther = (await one<{ n: Cents }>(c.q, `select coalesce(sum(amount), 0)::bigint n from check_item where customer = $1 and day = $2 and kind = 'other' and ${live}`, [d.customer, c.day]))!.n;
  const priorAll = (await one<{ n: Cents }>(c.q, `select coalesce(sum(amount), 0)::bigint n from check_item where customer = $1 and day = $2 and ${live}`, [d.customer, c.day]))!.n;
  const priorSpecified = (await one<{ n: Cents }>(c.q, `select coalesce(sum(amount), 0)::bigint n from check_item where customer = $1 and day = $2 and kind in ('government', 'bank') and ${live}`, [d.customer, c.day]))!.n;
  const isNew = await isNewAccount(c, d, newDays), over = await overdrawn(c, d, rules);
  const parts: Portion[] = [], exceptions: { reason: string; amount: Cents; until: Day }[] = [];

  if (redepositOf !== null) {
    const until = maxFor(kind, longest);
    parts.push({ amount, until, why: "Returned check deposited again" });
    exceptions.push({ reason: "Returned check deposited again", amount, until });
  } else if (isNew) {
    // 12 CFR 229.13(a)(1)(ii): only government and bank checks get the first $6,725 next day; other checks wait 9 days.
    const specified = kind === "government" || kind === "bank";
    const free = specified ? Math.min(amount, Math.max(0, newFirst - priorSpecified)) : 0;
    const rest = amount - free;
    if (free > 0) parts.push({ amount: free, until: next, why: "Check deposit" });
    if (rest > 0) {
      const until = addBusinessDays(c.day, newHold);
      parts.push({ amount: rest, until, why: "New account hold" });
      exceptions.push({ reason: "New account", amount: rest, until });
    }
  } else if (kind !== "other") {
    parts.push({ amount, until: next, why: "Check deposit" });
  } else {
    const free = Math.min(amount, Math.max(0, first - priorOther));
    if (free > 0) parts.push({ amount: free, until: next, why: "Check deposit" });
    if (amount - free > 0) parts.push({ amount: amount - free, until: addBusinessDays(c.day, days), why: "Check deposit" });
  }

  // Large deposits: the part of all checks of a customer on this day above $6,725 can be held up to the longest period.
  // The delay comes from the latest-held part first, so the next-day part stays next day.
  const before = Math.max(0, priorAll - large), after = Math.max(0, priorAll + amount - large), excessHere = Math.min(amount, after - before);
  if (excessHere > 0 && redepositOf === null && !isNew) {
    const until = maxFor(kind, longest);
    let left = excessHere;
    for (const p of [...parts].sort((a, b) => (a.until < b.until ? 1 : a.until > b.until ? -1 : 0))) {
      if (left <= 0) break;
      if (p.until >= until) continue;
      const take = Math.min(p.amount, left);
      p.amount -= take; left -= take;
      parts.push({ amount: take, until, why: "Large deposit hold" });
      exceptions.push({ reason: "Large deposit", amount: take, until });
    }
  }

  if (over.active) {
    const until = maxFor(kind, longest);
    for (const p of parts) if (p.until < until) { p.until = until; p.why = "Repeated overdrafts hold"; }
    exceptions.push({ reason: "Repeated overdrafts", amount, until });
  }
  if (doubtful) {
    const until = maxFor(kind, longest);
    for (const p of parts) if (p.until < until) { p.until = until; p.why = "Doubtful collection hold"; }
    exceptions.push({ reason: `Doubtful collection (${doubtful})`, amount, until });
  }

  // Merge holds that end on the same day for the same reason.
  const merged = new Map<string, Portion>();
  for (const p of parts) {
    if (p.amount <= 0) continue;
    const k = `${p.until}|${p.why}`;
    const old = merged.get(k);
    if (old) old.amount += p.amount; else merged.set(k, { ...p });
  }
  const holds = [...merged.values()].sort((a, b) => (a.until < b.until ? -1 : a.until > b.until ? 1 : a.amount - b.amount));
  const freeMap = new Map<Day, Cents>();
  for (const p of holds) freeMap.set(p.until, (freeMap.get(p.until) ?? 0) + p.amount);
  const free = [...freeMap].map(([on, amt]) => ({ on, amount: amt })).sort((a, b) => (a.on < b.on ? -1 : 1));
  let exception: HoldPlan["exception"] = null;
  if (exceptions.length) {
    // The notice says how much of this check is delayed, with each reason once and the latest day.
    const reasons = [...new Set(exceptions.map((e) => e.reason))], until = exceptions.reduce((m, e) => (e.until > m ? e.until : m), exceptions[0]!.until);
    const amount2 = holds.filter((h) => h.why !== "Check deposit").reduce((t, h) => t + h.amount, 0);
    exception = { reasons, amount: amount2, until };
  }
  return { holds, free, exception };
}

async function holdLetter(c: Ctx, d: DepositRow, item: { id: number; amount: Cents; day: Day; number: string }, ex: { reasons: string[]; amount: Cents; until: Day }): Promise<void> {
  const code = d.number.slice(-4), lang = await langOf(c.q, d.customer);
  // The fixed reasons in Spanish. A word that staff typed stays as typed.
  const REASON_ES: Record<string, string> = { "Returned check deposited again": "Cheque devuelto y depositado de nuevo", "New account": "Cuenta nueva", "Large deposit": "Depósito grande", "Repeated overdrafts": "Sobregiros repetidos" };
  const reasonsEs = ex.reasons.map((r) => REASON_ES[r] ?? r.replace(/^Doubtful collection/, "Cobro dudoso")).join("; ");
  await write(c, ({ es }) => {
  const body = es ? [
    `El ${item.day} usted depositó un cheque de ${usd(item.amount)} en la cuenta ${d.id}, que termina en ${code}.`,
    `${usd(ex.amount)} de ese dinero todavía no está disponible para que lo use. La razón es: ${reasonsEs}.`,
    `Podrá usar ese dinero el ${ex.until}.`,
    "Si tiene una pregunta, pregúntenos. Este es el aviso por escrito que la ley nos pide darle (12 CFR 229.13(g)).",
  ] : [
    `On ${item.day} you put a check for ${usd(item.amount)} into account ${d.id}, ending in ${code}.`,
    `${usd(ex.amount)} of that money is not ready for you to use yet. The reason is: ${ex.reasons.join("; ")}.`,
    `You can use that money on ${ex.until}.`,
    "If you have a question, please ask us. This is the written notice that the law asks us to give you (12 CFR 229.13(g)).",
  ];
  if (ex.reasons.some((r) => r.startsWith("Doubtful"))) body.push(es ? "Si este cheque se paga y esta demora causó un cargo por sobregiro o por cheque devuelto, avísenos. La ley dice que debemos devolver ese cargo cuando usted lo pida (12 CFR 229.13(e)(2))." : "If this check is paid and this delay caused an overdraft fee or a returned check fee, please tell us. The law says we must refund that fee when you ask (12 CFR 229.13(e)(2)).");
  return { customer: d.customer, kind: "hold", title: es ? "Parte de su depósito de cheque todavía no está disponible" : "Some of your check deposit is not ready yet", about: `check-${item.id}`, body };
  }, lang);
}

export interface PictureImage { data: string; type: string; name?: string }
export interface PictureInput { deposit: string; amount: Cents; routing?: string; account?: string; number: string; kind?: CheckKind; doubtful?: string; front: PictureImage; back: PictureImage }

interface TakeInput { deposit: DepositRow; amount: Cents; routing: string; account: string; number: string; numberKey?: string | null; kind: CheckKind; doubtful?: string; picture?: { front: PictureImage; back: PictureImage } }

const ownLine = (c: Ctx, number: string, account: string, amount: Cents): FileCheck => ({ checkNo: number, account, amount, payee: "", written: c.day, bankCheck: false });

/** An own-bank check put in at the window waits on a business list or for money, like a check in the daily file. */
async function queueOwnCheck(c: Ctx, checkId: number, x: TakeInput): Promise<void> {
  const drawer = await one<DepositRow>(c.q, `${DEPOSIT} where ${BARE("d.number")} = $1`, [bare(x.account)]);
  if (!drawer || drawer.status !== "open" || drawer.type === "certificate") return;
  if (await stopped(c, drawer.id, { check: x.number })) return;
  if (await blockOn(c, drawer.id, "out")) return;
  const lists = await matchLists(c, drawer.id), warning = await checkbookWarning(c, drawer.id, x.number), short = available(drawer) < x.amount;
  const line = ownLine(c, x.number, drawer.number, x.amount);
  if (lists.length && !onList(lists, x.number, x.amount)) {
    const warn = [warning, short ? "There is not enough money in the account." : null].filter(Boolean).join(" ") || null;
    const onId = await addOnUs(c, null, 0, line, "match", { reason: "Not on the business's list", warning: warn, deposit: drawer.id, match_id: lists[0]!.id, check_item: checkId });
    await askBusiness(c, { id: onId, check_no: x.number, amount: x.amount, deposit: drawer.id }, drawer);
  } else if (await needsLook(c.q, drawer.id, x.amount)) await waitForLook(c, null, 0, line, drawer.id, short, { warning, check_item: checkId, answer_day: addBusinessDays(c.day, 1) });
  else if (short) {
    const onId = await addOnUs(c, null, 0, line, "decision", { reason: "Not enough money", warning, deposit: drawer.id, check_item: checkId });
    await addTask(c, { area: "checks", text: `Decide on check ${x.number} of ${usd(x.amount)} from account ${drawer.id} today: pay it or send it back. No answer sends it back.`, due: c.day, who: "operations", page: "checks", about: `on_us-${onId}` });
  }
}

/** Takes one check into an account: checks for a copy deposited before, posts the money, sets the holds and makes the notice. */
async function takeCheck(c: Ctx, x: TakeInput): Promise<{ entry: number; check: number; free: { on: Day; amount: Cents }[] }> {
  const d = x.deposit;
  if (d.type === "certificate") throw new RuleError("You cannot add money to a certificate.");
  const rows = await many<{ id: number; customer: string; state: string; redeposited: boolean; return_reason: string | null; routing: string; account: string; number_key: string | null; undone: boolean }>(c.q,
    "select id, customer, state, redeposited, return_reason, routing, account, number_key, (state = 'taken' and entry is not null and exists (select 1 from entry u where u.undoes = check_item.entry)) undone from check_item where amount = $1 order by id", [x.amount]);
  // A blank field is unknown, so it matches the same check even when only one deposit had it. Unknown fields only match for one customer.
  const knownR = (r: string | null): string | null => (!r || r === ROUTE_DEFAULT ? null : bare(r)), knownA = (a: string | null): string | null => (!a ? null : bare(a) || null);
  const wild = (a: string | null, b: string | null): boolean => a === null || b === null || a === b;
  const nr = knownR(x.routing), na = knownA(x.account), knownN = (k: string | null | undefined): string | null => (k ? bare(k) || k : null), nk = knownN(x.numberKey);
  const real = rows.filter((p) => {
    const pr = knownR(p.routing), pa = knownA(p.account), pk = knownN(p.number_key);
    if (!wild(pr, nr) || !wild(pa, na) || !wild(pk, nk)) return false;
    const allKnown = pr !== null && nr !== null && pa !== null && na !== null && pk !== null && nk !== null;
    if (p.customer !== d.customer && !allKnown) return false;
    return p.state !== "cancelled" && !(p.state === "taken" && p.undone);
  });
  if (real.some((p) => p.state !== "returned")) throw new RuleError("This check was deposited before.");
  if (real.length >= 2) throw new RuleError("A check can be deposited a second time only once.");
  if (x.kind === "own") {
    const on = await one(c.q, `select 1 from on_us where ${BARE("account")} = $1 and amount = $2 and ${NORM("check_no")} = $3 and state in ('paid', 'decision', 'match', 'unclear') limit 1`, [bare(x.account), x.amount, normCheckNo(x.number)]);
    if (on) throw new RuleError("This check was deposited before.");
  }
  const old = real[0] ?? null;
  const redepositOf = old ? old.id : null;
  // 12 CFR 229.13(c)(1): the redeposit exception does not apply to a check returned for a missing signature or indorsement.
  const redepositHold = old && !/signature|indorsement|post.?dat/i.test(old.return_reason ?? "") ? old.id : null;
  const rules = await loadRules(c.q, c.bank.cfg.kind);
  const plan = await planHolds(c, d, x.amount, x.kind, rules, redepositHold, x.doubtful ?? null);
  const entry = await into(c, d, x.amount, "check-in", plan.exception ? "Check deposit with a longer hold" : "Check deposit");
  const lastHold = plan.holds.reduce<Day | null>((m, h) => (!m || h.until > m ? h.until : m), null);
  const reason = plan.exception ? plan.exception.reasons.join("; ") : null;
  // An undone deposit of this day no longer holds the place of that check.
  await c.q.query("update check_item set state = 'cancelled', reason = 'The deposit was undone', hold_until = null where state = 'taken' and entry is not null and exists (select 1 from entry u where u.undoes = check_item.entry)");
  let checkId: number;
  try {
    const row = await one<{ id: number }>(c.q, "insert into check_item (deposit, customer, routing, account, number, number_key, amount, kind, day, state, entry, hold_until, reason, picture, redeposit_of) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'taken',$10,$11,$12,$13,$14) returning id",
      [d.id, d.customer, x.routing, x.account, x.number, x.numberKey ?? null, x.amount, x.kind, c.day, entry, lastHold, reason, !!x.picture, redepositOf]);
    checkId = row!.id;
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw new RuleError("This check was deposited before.");
    throw e;
  }
  for (const h of plan.holds) await c.q.query("insert into hold (deposit, amount, until, why, entry) values ($1,$2,$3,$4,$5)", [d.id, h.amount, h.until, h.why, entry]);
  if (old) await c.q.query("update check_item set redeposited = true where id = $1", [old.id]);
  if (x.picture) {
    const front = await addDocument(c, { customer: d.customer, about: `check-${checkId}`, name: x.picture.front.name ?? `front of check ${x.number}`, type: x.picture.front.type, data: x.picture.front.data });
    const back = await addDocument(c, { customer: d.customer, about: `check-${checkId}`, name: x.picture.back.name ?? `back of check ${x.number}`, type: x.picture.back.type, data: x.picture.back.data });
    await c.q.query("update check_item set front_doc = $2, back_doc = $3 where id = $1", [checkId, front, back]);
  }
  if (plan.exception) await holdLetter(c, d, { id: checkId, amount: x.amount, day: c.day, number: x.number }, plan.exception);
  if (x.kind === "own") await queueOwnCheck(c, checkId, x);
  return { entry, check: checkId, free: plan.free };
}

/** Deposit with a picture of the front and the back. The customer's own screen calls this same function later. */
export async function depositByPicture(c: Ctx, x: PictureInput): Promise<{ entry: number; check: number; free: { on: Day; amount: Cents }[] }> {
  const d = await getDeposit(c, x.deposit), s = await setting(c);
  if (d.type === "certificate") throw new RuleError("You cannot add money to a certificate.");
  if (x.amount > s.picture_limit_item) throw new RuleError(`One picture deposit can be at most ${usd(s.picture_limit_item)}.`);
  const today = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from check_item where customer = $1 and day = $2 and picture and state not in ('returned', 'cancelled') and not (state = 'taken' and entry is not null and exists (select 1 from entry u where u.undoes = check_item.entry))", [d.customer, c.day]))!.n;
  if (today + x.amount > s.picture_limit_day) throw new RuleError(`Picture deposits for one customer are limited to ${usd(s.picture_limit_day)} a day. ${usd(Math.max(0, s.picture_limit_day - today))} is left today.`);
  for (const [what, img] of [["front", x.front], ["back", x.back]] as const) {
    if (!["image/png", "image/jpeg"].includes(img.type)) throw new RuleError(`The picture of the ${what} must be a PNG or JPEG image.`);
    if (!img.data) throw new RuleError(`The picture of the ${what} is empty.`);
  }
  if (!x.number.trim()) throw new RuleError("Give the check number on the check.");
  const routing = x.kind === "own" ? c.bank.cfg.routing : x.routing && routingOk(x.routing) ? x.routing : ROUTE_DEFAULT;
  return takeCheck(c, { deposit: d, amount: x.amount, routing, account: x.account?.trim() || "00000000", number: x.number.trim(), numberKey: normCheckNo(x.number), kind: kindOf(c, routing, x.kind), ...(x.doubtful ? { doubtful: x.doubtful } : {}), picture: { front: x.front, back: x.back } });
}

/** A stop on one check or a range of checks of an account, or on a company that takes money by ACH. Other areas call this. */
export type StopAsk = { check: string } | { company: string; amount: Cents; companyId?: string; again?: boolean };
export async function stopped(c: Ctx, deposit: string, x: StopAsk): Promise<StopRow | null> {
  if ("check" in x) {
    const num = x.check.trim(), key = normCheckNo(num), n = /^\d+$/.test(num) ? intOrNull(num) : null;
    return (await one<StopRow>(c.q, "select * from check_stop where deposit = $1 and kind = 'check' and cancelled is null and end_day >= $2 and (check_no = $3 or ($4::int is not null and check_from <= $4 and check_to >= $4)) order by id desc limit 1", [deposit, c.day, key, n])) ?? null;
  }
  // The payment file keeps only the first 16 letters of a company name, so both names are cut the same way.
  // `again` is a payment that the company sends a second time: the used one-payment stop still holds (comment 10(c)-1 to 12 CFR 1005.10).
  return (await one<StopRow>(c.q, `select * from check_stop where deposit = $1 and kind = 'ach' and ((cancelled is null and end_day >= $2) or ($6 and used))
    and (lower(trim(left(trim(company), 16))) = lower(trim(left(trim($3), 16))) or company_id = $5) and (amount is null or amount = $4) order by id desc limit 1`, [deposit, c.day, x.company, x.amount, x.companyId?.trim() || null, x.again ?? false])) ?? null;
}

/** Marks a check that came back unpaid. The money leaves the account even if it goes below zero. */
async function returnCheck(c: Ctx, item: CheckRow, reason: string, fee: Cents): Promise<{ entry: number; feeEntry: number | null; fee: Cents }> {
  if (item.state === "returned" || item.state === "cancelled" || item.state === "paid") throw new RuleError("This check is not waiting to be collected or already came back.");
  const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [item.deposit]);
  if (!d) throw new RuleError(`There is no account ${item.deposit} for this check.`);
  if (item.entry) await c.q.query("delete from hold where entry = $1", [item.entry]);
  const gl = item.state === "cleared" ? GL.fed : GL.checksOut;
  const entry = await post(c, { kind: "check-return", memo: `Check ${item.number} came back: ${reason}`, customer: item.customer, forced: true }, [[item.deposit, item.amount], [gl, -item.amount]]);
  let feeEntry: number | null = null, charged = 0;
  if (fee > 0) {
    const f = await takeFeeEntry(c, item.deposit, "returned", `Check ${item.number} came back unpaid (deposit ${item.id})`, fee, true);
    charged = f.amount; feeEntry = f.entry;
  }
  await c.q.query("update check_item set state = 'returned', returned = $2, return_reason = $3, return_entry = $4, fee = $5, hold_until = null where id = $1", [item.id, c.day, reason, entry, charged]);
  const owed = Math.max(0, -(await one<{ balance: Cents }>(c.q, "select -balance balance from acct where id = $1", [item.deposit]))!.balance);
  const lang = await langOf(c.q, item.customer);
  await write(c, ({ es }) => {
  const body = es ? [
    `Un cheque de ${usd(item.amount)} (número ${item.number}) que se depositó en su cuenta ${item.deposit} volvió sin pagar el ${c.day}.`,
    `El banco que tiene la cuenta de la persona que lo escribió dio esta razón: ${reason}.`,
    `Volvimos a sacar ${usd(item.amount)} de su cuenta.${charged > 0 ? ` También cobramos un cargo por cheque devuelto de ${usd(charged)}.` : ""}`,
  ] : [
    `A check for ${usd(item.amount)} (number ${item.number}) that was put into your account ${item.deposit} came back unpaid on ${c.day}.`,
    `The bank that holds the account of the person who wrote it gave this reason: ${reason}.`,
    `We took ${usd(item.amount)} back out of your account.${charged > 0 ? ` We also charged a returned item fee of ${usd(charged)}.` : ""}`,
  ];
  if (owed > 0) body.push(es ? `Su cuenta está ahora ${usd(owed)} por debajo de cero. Por favor devuelva ese dinero. Le escribiremos otra vez sobre esto.` : `Your account is now below zero by ${usd(owed)}. Please pay that money back. We will write to you again about it.`);
  body.push(es ? "Si cree que esto es un error, avísenos." : "If you think this is wrong, please tell us.");
  return { customer: item.customer, kind: "return", title: es ? "Un cheque que usted depositó volvió sin pagar" : "A check you put in came back unpaid", about: `check-${item.id}`, body };
  }, lang);
  await addTask(c, { area: "checks", text: `Collect the money for returned check ${item.number} (${usd(item.amount + charged)}) from account ${item.deposit}`, due: addDays(c.day, 10), who: "operations", page: "checks-back", about: `return-${item.id}` });
  return { entry, feeEntry, fee: charged };
}

/** Returns the deposited check that was waiting inside our bank, when a person sends the drawer's check back or the close defaults it. */
async function returnDeposited(c: Ctx, checkId: number, why: string, fee: Cents): Promise<void> {
  const item = await one<CheckRow>(c.q, "select * from check_item where id = $1 for update", [checkId]);
  if (item && ["taken", "sent", "cleared"].includes(item.state)) await returnCheck(c, item, why, fee);
}

const REASON_ES: Record<string, string> = {
  "Account closed": "La cuenta está cerrada", "Stop payment": "Usted detuvo el pago", "Not enough money": "No había suficiente dinero",
  "No answer by the set hour, so it went back": "No hubo respuesta a tiempo, así que se devolvió", "Business said no (not on its list)": "El negocio dijo que no (no está en su lista)",
  [SIGN_LATE]: "Las firmas no se revisaron y aceptaron a tiempo", [SIGN_BAD]: "Las firmas del cheque no fueron aceptadas",
  "We could not pay it from this account": "No pudimos pagarlo desde esta cuenta", "The rules of this account do not allow this payment": "Las reglas de esta cuenta no permiten este pago",
};
async function returnOutLetter(c: Ctx, o: OnUsRow, d: DepositRow | undefined, reason: string, fee: Cents): Promise<void> {
  if (!d) return;
  const lang = await langOf(c.q, d.customer);
  await write(c, ({ es }) => ({ customer: d.customer, kind: "return-out", title: es ? "Un cheque que usted escribió volvió sin pagar" : "A check you wrote came back unpaid", about: `on_us-${o.id}`, body: es ? [
    `Un cheque de ${usd(o.amount)} (número ${o.check_no}) escrito contra su cuenta ${d.id} volvió sin pagar el ${c.day}.`,
    `La razón es: ${REASON_ES[reason] ?? reason}.${fee > 0 ? ` Cobramos a su cuenta un cargo por cheque devuelto de ${usd(fee)}.` : ""}`,
    "Si cree que esto es un error, avísenos.",
  ] : [
    `A check for ${usd(o.amount)} (number ${o.check_no}) that was written on your account ${d.id} came back unpaid on ${c.day}.`,
    `The reason is: ${reason}.${fee > 0 ? ` We charged your account a returned item fee of ${usd(fee)}.` : ""}`,
    "If you think this is wrong, please tell us.",
  ] }), lang);
}

function parseFile(content: string, today: Day): FileCheck[] {
  const lines = content.replaceAll("\r", "").split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (!lines.length) throw new RuleError("The check file is empty.");
  const head = lines[0]!.split(/\s+/);
  if (head[0] !== "CHECKFILE" || head[1] !== "1" || head[2] !== today) throw new RuleError(`The first line must be "CHECKFILE 1 ${today}". This file is not for today.`);
  const out: FileCheck[] = [];
  for (const [i, line] of lines.slice(1).entries()) {
    const p = line.split("|").map((s) => s.trim());
    const bad = (why: string): never => { throw new RuleError(`Line ${i + 2}: ${why}`); };
    if (p.length < 5) bad("a check needs check number, account, amount, payee and date, with | between them.");
    const [checkNo, account, amt, payee, written, flag] = p as [string, string, string, string, string, string | undefined];
    if (!checkNo || !/^[A-Za-z0-9-]+$/.test(checkNo)) bad("the check number is wrong.");
    if (!account) bad("the account number is empty.");
    if (!/^\d+$/.test(amt) || Number(amt) <= 0 || !Number.isSafeInteger(Number(amt))) bad("the amount must be whole cents of more than zero.");
    let day: Day;
    try { day = asDay(written); } catch { return bad("the date on the check is not a real date."); }
    out.push({ checkNo, account, amount: Number(amt), payee: payee ?? "", written: day, bankCheck: (flag ?? "").toLowerCase() === "bank" });
  }
  if (!out.length) throw new RuleError("The check file has no checks in it.");
  return out;
}

async function pictureFile(c: Ctx, day: Day, items: CheckRow[]): Promise<string> {
  // Simple documented text form. The real picture standard, X9.100-187, is not free and this is not it.
  // Each line carries the stored front and back pictures. A check taken at the window without a picture gets a drawn one that says it is made up.
  const docIds = items.flatMap((i) => [i.front_doc, i.back_doc].filter((x): x is number => x !== null));
  const docs = docIds.length ? new Map((await many<{ id: number; type: string; data: Buffer }>(c.q, "select id, type, data from document where id = any($1)", [docIds])).map((d) => [d.id, d])) : new Map<number, { id: number; type: string; data: Buffer }>();
  const img = (id: number | null): { type: string; data: string } | null => { const d = id === null ? undefined : docs.get(id); return d ? { type: d.type, data: d.data.toString("base64") } : null; };
  const lines = items.map((i) => {
    const front = img(i.front_doc) ?? { type: "application/pdf", data: onePage([
      [24, 182, 12, `${c.bank.cfg.name} (made up)`], [330, 182, 12, `No. ${i.number}`], [280, 160, 11, `Date: ${i.day}`],
      [24, 130, 11, `Pay to the order of: ${i.kind} check`], [320, 130, 13, usd(i.amount)],
      [24, 80, 11, `Routing ${i.routing}   Account ${i.account}   Check ${i.number}`],
      [24, 48, 11, "A made-up picture of a check taken at the window. No picture was stored."],
      [24, 24, 9, `Check deposit ${i.id}, taken on ${i.day}. This picture is made up.`],
    ]).toString("base64") };
    const back = img(i.back_doc);
    return `${i.id}|${i.number}|${i.routing}|${i.account}|${i.amount}|${i.kind}|${front.type}|${front.data}|${back?.type ?? ""}|${back?.data ?? ""}`;
  });
  return [`CHECKPICTURE 1 ${c.bank.cfg.routing} ${day}`, ...lines].join("\n") + "\n";
}

async function addOnUs(c: Ctx, file: number | null, n: number, line: FileCheck, state: string, more: { reason?: string | null; warning?: string | null; deposit?: string | null; entry?: number | null; fee?: Cents; match_id?: number | null; bank_check?: boolean; decided_by?: string | null; check_item?: number | null; answer_day?: Day } = {}): Promise<number> {
  const r = await one<{ id: number }>(c.q, "insert into on_us (file, n, check_no, account, amount, payee, written, day, state, reason, warning, deposit, entry, fee, match_id, bank_check, decided_by, decided, check_item, answer_day) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) returning id",
    [file, n, line.checkNo, line.account, line.amount, line.payee, line.written, c.day, state, more.reason ?? null, more.warning ?? null, more.deposit ?? null, more.entry ?? null, more.fee ?? 0, more.match_id ?? null, more.bank_check ?? line.bankCheck, more.decided_by ?? null, more.decided_by ? c.day : null, more.check_item ?? null, more.answer_day ?? null]);
  return r!.id;
}

/** Says why a customer check that came in the file should go back at once, or null when it can be paid. */
async function quickReturn(c: Ctx, d: DepositRow, line: FileCheck, rules: readonly Rule[]): Promise<{ why: string; warning?: string | null } | null> {
  const stoppedRow = await stopped(c, d.id, { check: line.checkNo });
  if (stoppedRow) return { why: "Stop payment" };
  const blocked = await one(c.q, "select 1 from block where deposit = $1 and lifted is null and (until is null or until >= $2) and way in ('both', 'out')", [d.id, c.day]);
  if (blocked) return { why: "Account blocked" };
  const stale = ruleNum(rules, "check-stale-months", c);
  if (c.day > addMonths(line.written, stale)) return { why: "Check is more than six months old" };
  return null;
}

async function checkbookWarning(c: Ctx, deposit: string, checkNo: string): Promise<string | null> {
  const ranges = await many<{ first_no: number; last_no: number }>(c.q, "select first_no, last_no from checkbook where deposit = $1 order by id", [deposit]);
  if (!/^\d+$/.test(checkNo)) return `Check number ${checkNo} is not a number in an ordered checkbook range.`;
  const n = Number(checkNo);
  if (ranges.some((r) => n >= r.first_no && n <= r.last_no)) return null;
  return ranges.length ? `Check number ${checkNo} is outside the checkbook ranges ordered for this account.` : `No checkbook was ordered for this account, so check number ${checkNo} is not in an ordered range.`;
}

/** What this account does when a check is not on the business's list and nobody answers before the close. */
async function standingChoice(c: Ctx, deposit: string): Promise<"pay" | "return"> {
  return (await one<{ choice: "pay" | "return" }>(c.q, "select choice from check_choice where deposit = $1", [deposit]))?.choice ?? "return";
}

/** Tells the business the same day: a letter in its language, and a message in online banking for each person who may see the account. */
async function askBusiness(c: Ctx, o: { id: number; check_no: string; amount: Cents; payee?: string | null; deposit: string }, d: DepositRow, until: Day = c.day): Promise<void> {
  const today = until === c.day, when = today ? "today" : `on ${until}`, cuando = today ? "de hoy" : `del ${until}`;
  const s = await setting(c), choice = await standingChoice(c, d.id);
  const look = await needsLook(c.q, d.id, o.amount);
  if (look) await lookTask(c, o, until);
  await addTask(c, { area: "checks", text: `Say yes or no to check ${o.check_no} of ${usd(o.amount)} from account ${d.id} by ${hourText(s.match_hour)} ${when}. The business can answer in online banking. No answer uses the account's standing choice (${choice === "pay" ? "pay" : "send it back"}).${look ? ` The signatures must be looked at too. If nobody looks in time, the bank's setting for that applies (${s.unseen === "pay" ? "pay" : "send it back"}).` : ""}`, due: until, who: "operations", page: "checks-match", about: `on_us-${o.id}` });
  const lang = await langOf(c.q, d.customer);
  const letter = await write(c, ({ T }) => ({
    customer: d.customer, kind: "match", title: T("A check is not on your list", "Un cheque no está en su lista"), about: `on_us-${o.id}`,
    body: [
      T(`A check for ${usd(o.amount)} (number ${o.check_no}) came to us on ${c.day} against account ${d.id}. It is not on the list of checks that your business gave us.`, `Un cheque de ${usd(o.amount)} (número ${o.check_no}) llegó el ${c.day} contra la cuenta ${d.id}. No está en la lista de cheques que su negocio nos dio.`),
      T(`Please answer in online banking before ${hourText(s.match_hour)} ${T(when, cuando)}: yes to pay it, or no to send it back. You can also call us or come to the bank.`, `Por favor responda en la banca en línea antes de las ${hourText(s.match_hour)} ${T(when, cuando)}: sí para pagarlo, o no para devolverlo. También puede llamarnos o venir al banco.`),
      T(`If we have no answer by then, we will follow the standing choice for this account: ${choice === "pay" ? "pay it" : "send it back"}.`, `Si no recibimos respuesta a tiempo, seguiremos la decisión fija de esta cuenta: ${choice === "pay" ? "pagarlo" : "devolverlo"}.`),
    ],
  }), lang);
  await sendLetter(c, letter, "mail");
  for (const u of await watchers(c.q, d.customer, d.id)) await notify(c.q, u.id, "A check is not on your list", `Check ${o.check_no} for ${usd(o.amount)} from account ending ${d.number.slice(-4)} is not on the list that your business gave us. Answer yes or no in online banking before ${hourText(s.match_hour)} ${when}. With no answer, your business's standing choice applies.`);
}

/** Only an owner of the business, or a member with the right to pay from this account, can answer for its check. */
async function mayAnswerOnline(q: Q, user: string | null, deposit: string): Promise<void> {
  const u = user ? await one<{ id: string; customer: string; role: string; status: string; locked: Day | null }>(q, "select id, customer, role, status, locked from online_user where id = $1", [user]) : undefined;
  if (!u || u.status !== "active" || u.locked) throw new RuleError("There is no such account.");
  const d = await one<{ customer: string; status: string; type: string }>(q, "select d.customer, d.status, p.type from deposit d join product p on p.id = d.product where d.id = $1", [deposit]);
  if (!d || d.customer !== u.customer) throw new RuleError("There is no such account.");
  if (d.status !== "open") throw new RuleError("This account is closed.");
  if (d.type === "certificate") throw new RuleError("Money in a certificate must stay until it ends.");
  if (u.role === "member") {
    const r = await one<{ may_see: boolean; may_pay: boolean }>(q, 'select may_see, may_pay from online_right where "user" = $1 and account = $2', [u.id, deposit]);
    if (!r?.may_see) throw new RuleError("There is no such account.");
    if (!r.may_pay) throw new RuleError("Your business did not give you this right.");
  }
}

/** Pays a check drawn on us, or sends it back if the customer has not enough money and no person says yes. */
async function payOnUs(c: Ctx, o: OnUsRow, d: DepositRow, memo: string): Promise<number> {
  if (o.check_item) {
    const entry = await post(c, { kind: "check-paid", memo, customer: d.customer }, [[d.id, o.amount], [GL.checksOut, -o.amount]]);
    await c.q.query("update check_item set state = 'paid', reason = 'Paid inside our bank' where id = $1 and state = 'taken'", [o.check_item]);
    return entry;
  }
  return post(c, { kind: "check-paid", memo, customer: d.customer }, [[d.id, o.amount], [GL.fed, -o.amount]]);
}

/** The returned item fee for the other side of an own-bank check. When both sides are the same account, one fee covers the one check. */
async function otherSideFee(c: Ctx, o: OnUsRow, charged: Cents, s: Setting, signature: boolean): Promise<Cents> {
  if (!o.check_item || !o.deposit || (charged === 0 && !signature)) return s.return_fee;
  const it = await one<{ deposit: string }>(c.q, "select deposit from check_item where id = $1", [o.check_item]);
  // One account on both sides: it already paid one fee, or it may not be charged at all for a signature.
  return it?.deposit === o.deposit ? 0 : s.return_fee;
}
interface WaitingResult { item: number; state: string; entry?: number; fee?: number; reason?: string }
/** Pays a check that waited for an answer. Used by a person, by the business in online banking, and by the account's standing choice. */
async function payWaiting(c: Ctx, o: OnUsRow, why: string | undefined, decidedBy: string | null, memo = `Check ${o.check_no} paid after a person said yes`, staff = true): Promise<WaitingResult> {
  let d = o.deposit ? await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [o.deposit]) : undefined;
  if (!d || d.status !== "open") throw new RuleError("The account is closed. Send the check back instead.");
  if (d.type === "certificate") throw new RuleError("A check cannot be paid from a certificate account. Send it back instead.");
  if (await stopped(c, d.id, { check: o.check_no })) throw new RuleError("The customer stopped this check. Send it back instead.");
  // A business or a standing choice does not replace the look at the signatures.
  if (!staff && (await lookPending(c, o))) {
    const reason = (await shortOf(c, d, o.amount)) ? SIGN_BOTH : SIGN_WAIT;
    await c.q.query("update on_us set state = 'decision', reason = $2 where id = $1", [o.id, reason]);
    await finishTask(c, "checks", `on_us-${o.id}`);
    await finishTask(c, "checks", `look-${o.id}`);
    await lookTask(c, { id: o.id, check_no: o.check_no, amount: o.amount, deposit: d.id }, o.answer_day ?? c.day);
    return { item: o.id, state: "decision", reason };
  }
  if (available(d) < o.amount && (await coverFromLine(c, d.id, o.amount))) d = (await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [d.id]))!;
  const short = available(d) < o.amount;
  // A business or a standing choice only says that the check is real. Without the money, staff decide, as for every other check.
  if (short && !staff) {
    await c.q.query("update on_us set state = 'decision', reason = 'Not enough money', warning = 'There is not enough money in the account.', answer_day = null where id = $1", [o.id]);
    await finishTask(c, "checks", `on_us-${o.id}`);
    await addTask(c, { area: "checks", text: `Decide on check ${o.check_no} of ${usd(o.amount)} from account ${d.id} today: pay it or send it back. No answer sends it back.`, due: c.day, who: "operations", page: "checks", about: `on_us-${o.id}` });
    return { item: o.id, state: "decision", reason: "Not enough money" };
  }
  const reason = why ?? (o.state === "match" ? (short ? "Business said yes; paid anyway, overdraft" : "Business said yes") : o.reason === OWN_WAIT ? "Paid after a second person looked" : o.looked && !short ? "Paid after the signatures were checked" : "Paid anyway, overdraft");
  const entry = await payOnUs(c, o, d, memo);
  await c.q.query("update on_us set state = 'paid', entry = $2, reason = $3, decided_by = $4, decided = $5 where id = $1", [o.id, entry, reason, decidedBy, c.day]);
  await finishTask(c, "checks", `on_us-${o.id}`);
  await finishTask(c, "checks", `look-${o.id}`);
  return { item: o.id, state: "paid", entry };
}
/** Sends a check that waited for an answer back to the depositor. `signature`: it goes back for a signature, so the account
 *  owner pays no fee (UCC 3-403). `ourDelay`: the bank did not look in time, so nobody is charged. */
async function returnWaiting(c: Ctx, o: OnUsRow, why: string | undefined, decidedBy: string | null, closed = false, more: { signature?: boolean; ourDelay?: boolean } = {}): Promise<WaitingResult> {
  const s = await setting(c), d = o.deposit ? await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [o.deposit]) : undefined;
  const free = !!more.signature || !!more.ourDelay, want = o.state === "decision" && !closed && !free ? s.return_fee : 0;
  const reason = why ?? (o.state === "match" ? "Business said no (not on its list)" : "Not enough money");
  const fee = want > 0 && o.deposit && d ? await takeFee(c, o.deposit, "returned", `Check ${o.check_no} came back unpaid (item ${o.id})`, want, true) : 0;
  await c.q.query("update on_us set state = 'returned', reason = $2, fee = $3, decided_by = $4, decided = $5 where id = $1", [o.id, reason, fee, decidedBy, c.day]);
  await returnOutLetter(c, o, d, reason, fee);
  await finishTask(c, "checks", `on_us-${o.id}`);
  await finishTask(c, "checks", `look-${o.id}`);
  if (o.check_item) await returnDeposited(c, o.check_item, reason, more.ourDelay ? 0 : await otherSideFee(c, o, fee, s, !!more.signature));
  return { item: o.id, state: "returned", fee };
}
/** Tries to pay a waiting check at the close. A refusal sends it back. */
async function payAtClose(c: Ctx, o: OnUsRow, why: string, memo: string): Promise<void> {
  await c.q.query("savepoint on_us_default");
  try {
    const r = await payWaiting(c, o, why, null, memo, false);
    await c.q.query("release savepoint on_us_default");
    if (r.state === "decision") await returnWaiting(c, { ...o, state: "decision" }, "Not enough money", null);
  } catch (e) {
    if (!(e instanceof RuleError)) throw e;
    await c.q.query("rollback to savepoint on_us_default");
    // The sentence of the refusal is for staff. The letter gets words for a customer.
    const d = await one<{ status: string }>(c.q, "select status from deposit where id = $1", [o.deposit]);
    await returnWaiting(c, o, d?.status !== "open" ? "Account closed" : (await stopped(c, o.deposit!, { check: o.check_no })) ? "Stop payment" : "We could not pay it from this account", null);
  }
}
/** The close of the day: a check that waits goes back, unless the account's standing choice is to pay (UCC 4-302, midnight deadline). */
async function closeOnUs(c: Ctx, o: OnUsRow, s: Setting, closed = false): Promise<void> {
  // Nobody looked at the signatures. A business that chose to send it back gets that; a check without money goes the normal way;
  // the rest follows the bank's setting, and nobody pays for the bank's own delay.
  if (!closed && (await lookPending(c, o))) {
    const d = (await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [o.deposit]))!;
    if (o.state === "match" && (await standingChoice(c, d.id)) === "return") await returnWaiting(c, o, "No answer by the set hour, so it went back", null);
    else if (await shortOf(c, d, o.amount)) await returnWaiting(c, { ...o, state: "decision" }, "Not enough money", null);
    else if (s.unseen === "pay") await payAtClose(c, { ...o, looked: c.day }, "Paid: nobody looked at the signatures in time, and the bank's setting is to pay", `Check ${o.check_no} paid at the close by the bank's setting`);
    else await returnWaiting(c, o, SIGN_LATE, null, false, { ourDelay: true });
    return;
  }
  // A check of the loader's own account is good when the money is there: nobody has to bounce it for that.
  const own = o.state === "decision" && o.reason === OWN_WAIT;
  if (!closed && o.deposit && (own || (o.state === "match" && (await standingChoice(c, o.deposit)) === "pay")))
    return payAtClose(c, o, own ? "Paid at the close: nobody else decided" : "No answer today: the account's standing choice is to pay", own ? `Check ${o.check_no} paid at the close` : `Check ${o.check_no} paid: the account's standing choice`);
  await returnWaiting(c, o, closed ? "Account closed" : o.state === "match" ? "No answer by the set hour, so it went back" : "Not enough money", null, closed);
}

async function isOwn(c: Ctx, deposit: string): Promise<boolean> {
  try { await notOwn(c.q, c.staff, { id: deposit }); return false; } catch (e) { if (e instanceof RuleError) return true; throw e; }
}

/** A line that broke a rule keeps its account, and the holder and staff are told, as for other returns. */
async function ruleReturn(c: Ctx, file: number, n: number, line: FileCheck, why: string): Promise<void> {
  const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.number = $1`, [line.account]);
  const onId = await addOnUs(c, file, n, line, "returned", { reason: why, ...(d ? { deposit: d.id } : {}) });
  if (!d) return;
  await returnOutLetter(c, { id: onId, amount: line.amount, check_no: line.checkNo } as OnUsRow, d, "The rules of this account do not allow this payment", 0);
  await addTask(c, { area: "checks", text: `Check ${line.checkNo} of ${usd(line.amount)} from account ${d.id} was sent back by a rule: ${why}`, due: c.day, who: "operations", page: "checks", about: `on_us-${onId}` });
}

/** Does the work for one check line of the daily file. A refusal gives back the file line, so one check never stops the rest. */
async function processFileLine(c: Ctx, file: number, n: number, line: FileCheck, s: Setting, rules: readonly Rule[]): Promise<"paid" | "returned" | "waiting" | "unclear"> {
  if (line.bankCheck) {
    const dupBank = await one(c.q, `select 1 from on_us where bank_check and amount = $1 and ${NORM("check_no")} = $2 and state in ('paid', 'decision', 'match', 'unclear') limit 1`, [line.amount, normCheckNo(line.checkNo)]);
    if (dupBank) { await addOnUs(c, file, n, line, "returned", { reason: "Same check twice", bank_check: true }); return "returned"; }
    let why: string | null = null;
    try { await payBankCheck(c, line.checkNo, line.amount); } catch (e) { if (e instanceof RuleError) why = e.message; else throw e; }
    await addOnUs(c, file, n, line, why ? "returned" : "paid", { reason: why ?? "Bank check paid", bank_check: true });
    return why ? "returned" : "paid";
  }
  const dup = await one(c.q, `select 1 from on_us where ${BARE("account")} = $1 and ${NORM("check_no")} = $2 and amount = $3 and state in ('paid', 'decision', 'match', 'unclear') limit 1`, [bare(line.account), normCheckNo(line.checkNo), line.amount]);
  const ownDup = await one(c.q, `select 1 from check_item where kind = 'own' and ${BARE("account")} = $1 and amount = $2 and (number_key = $3 or number_key is null) and state in ('taken', 'paid') and not (state = 'taken' and entry is not null and exists (select 1 from entry u where u.undoes = check_item.entry)) limit 1`, [bare(line.account), line.amount, normCheckNo(line.checkNo)]);
  if (dup || ownDup) { await addOnUs(c, file, n, line, "returned", { reason: "Same check twice" }); return "returned"; }
  const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.number = $1`, [line.account]);
  if (!d) {
    const onId = await addOnUs(c, file, n, line, "unclear", { reason: `No account with number ${line.account}` });
    const uid = await unclear(c, "out", line.amount, `Check ${line.checkNo} of ${usd(line.amount)} from account ${line.account}, payee ${line.payee}`, `on_us-${onId}`, [line.account]);
    const entry = await post(c, { kind: "unclear-out", memo: `Check ${line.checkNo}: no account with number ${line.account}` }, [[uid, line.amount], [GL.fed, -line.amount]]);
    await c.q.query("update on_us set entry = $2 where id = $1", [onId, entry]);
    await addTask(c, { area: "checks", text: `Find the account for check ${line.checkNo} of ${usd(line.amount)} (account number ${line.account} was wrong)`, due: addDays(c.day, 5), who: "operations", page: "checks", about: `on_us-${onId}`, whose: [line.account] });
    return "unclear";
  }
  if (d.status !== "open") { await addOnUs(c, file, n, line, "returned", { reason: "Account closed", deposit: d.id }); return "returned"; }
  if (d.type === "certificate") { await addOnUs(c, file, n, line, "returned", { reason: "A check cannot be paid from a certificate account.", deposit: d.id }); return "returned"; }
  const stop = await quickReturn(c, d, line, rules);
  if (stop) { await addOnUs(c, file, n, line, "returned", { reason: stop.why, deposit: d.id }); return "returned"; }
  // The line is only asked for room here. It is drawn when the check is paid.
  const warning = await checkbookWarning(c, d.id, line.checkNo), short = available(d) < line.amount && !(await lineRoom(c, d.id, line.amount));
  const lists = await matchLists(c, d.id);
  if (lists.length && !onList(lists, line.checkNo, line.amount, line.payee)) {
    const warn = [warning, short ? "There is not enough money in the account." : null].filter(Boolean).join(" ") || null;
    const onId = await addOnUs(c, file, n, line, "match", { reason: "Not on the business's list", warning: warn, deposit: d.id, match_id: lists[0]!.id });
    await askBusiness(c, { id: onId, check_no: line.checkNo, amount: line.amount, payee: line.payee, deposit: d.id }, d);
    return "waiting";
  }
  if (await needsLook(c.q, d.id, line.amount)) { await waitForLook(c, file, n, line, d.id, short, { warning }); return "waiting"; }
  if (short) {
    const onId = await addOnUs(c, file, n, line, "decision", { reason: "Not enough money", warning, deposit: d.id });
    await addTask(c, { area: "checks", text: `Decide on check ${line.checkNo} of ${usd(line.amount)} from account ${d.id} today: pay it or send it back. No answer sends it back.`, due: c.day, who: "operations", page: "checks", about: `on_us-${onId}` });
    return "waiting";
  }
  // The own-money rule stops a person from deciding, not a good check from being paid: a second person decides.
  if (await isOwn(c, d.id)) {
    const onId = await addOnUs(c, file, n, line, "decision", { reason: OWN_WAIT, warning, deposit: d.id });
    await addTask(c, { area: "checks", text: `Check ${line.checkNo} of ${usd(line.amount)} is on the account of the person who loaded the file. Another person must pay it or send it back today.`, due: c.day, who: "operations", page: "checks", about: `on_us-${onId}`, whose: [line.account] });
    return "waiting";
  }
  if (available(d) < line.amount) await coverFromLine(c, d.id, line.amount);
  const entry = await post(c, { kind: "check-paid", memo: `Check ${line.checkNo} paid from ${d.id}`, customer: d.customer }, [[d.id, line.amount], [GL.fed, -line.amount]]);
  await addOnUs(c, file, n, line, "paid", { warning, deposit: d.id, entry });
  return "paid";
}

const LOOK_SQL = `(o.looked is null and o.deposit is not null and (o.reason like 'Look at the signatures%' or ${needsLookSql("o.deposit", "o.amount")}))`;
const listInput = z.strictObject({ deposit: id, items: z.array(z.strictObject({ number: z.string().trim().min(1).max(30), amount: money, payee: text })).min(1).max(500) });
/** Writes down one list of checks. Staff type it at the bank (`sentBy` null), or a person of the business sends it online. */
async function addList(c: Ctx, x: z.infer<typeof listInput>, sentBy: string | null): Promise<{ match: number; items: number }> {
  const d = await getDeposit(c, x.deposit);
  const row = await one<{ id: number }>(c.q, "insert into check_match (deposit, customer, day, items, made_by, sent_by) values ($1, $2, $3, $4, $5, $6) returning id", [d.id, d.customer, c.day, JSON.stringify(x.items), c.staff, sentBy]);
  return { match: row!.id, items: x.items.length };
}
const checkInInput = z.strictObject({
  deposit: id, amount: money,
  routing: z.string().regex(/^\d{9}$/, "A routing number has nine digits.").refine(routingOk, "That is not a good routing number.").optional(),
  account: z.string().trim().max(40).optional(), number: z.string().trim().max(40).optional(),
  kind: z.enum(["government", "bank", "own", "other"]).optional(), doubtful: text.optional(),
});

export default area({
  id: "checks",
  tables: [["check_setting", "one"], ["check_file", "id"], ["check_match", "id"], ["check_item", "id"], ["on_us", "id"], ["check_stop", "id"], ["checkbook", "id"], ["check_choice", "deposit"]],
  sequences: ["check_no", "checkbook_no", "check_file_id_seq", "check_item_id_seq", "check_stop_id_seq", "check_match_id_seq", "checkbook_id_seq", "on_us_id_seq"],
  commands: {
    "check.in": def({
      title: "Check deposit", who: TELLERS, input: checkInInput,
      run: async (c, x) => {
        const d = await getDeposit(c, x.deposit), routing = x.kind === "own" ? c.bank.cfg.routing : x.routing ?? ROUTE_DEFAULT;
        const number = x.number ?? await checkNumber(c);
        const taken = await takeCheck(c, { deposit: d, amount: x.amount, routing, account: x.account?.trim() || "00000000", number, numberKey: x.number ? normCheckNo(x.number) : null, kind: kindOf(c, routing, x.kind), ...(x.doubtful ? { doubtful: x.doubtful } : {}) });
        return { ...taken, receipt: await windowReceipt(c, { what: "Check deposit", amount: x.amount, deposit: d.id }) };
      },
    }),
    "check.picture": def({
      title: "Deposit a check by picture", who: TELLERS,
      input: checkInInput.extend({
        number: z.string().trim().min(1).max(40),
        front: z.strictObject({ data: z.string().min(1).max(PICTURE_LETTERS, TOO_LARGE), type: z.enum(["image/png", "image/jpeg"]), name: text.optional() }),
        back: z.strictObject({ data: z.string().min(1).max(PICTURE_LETTERS, TOO_LARGE), type: z.enum(["image/png", "image/jpeg"]), name: text.optional() }),
      }),
      hide: (x) => ({ ...x, front: { ...x.front, data: `(${x.front.data.length} letters)` }, back: { ...x.back, data: `(${x.back.data.length} letters)` } }),
      run: (c, x) => depositByPicture(c, x),
    }),
    "check.review": def({
      title: "Say that a picture deposit was reviewed", who: WINDOW, input: z.strictObject({ check: z.number().int().positive() }),
      run: async (c, x) => {
        const at = await one<{ deposit: string }>(c.q, "select deposit from check_item where id = $1", [x.check]);
        if (at) await notOwn(c.q, c.staff, { deposit: at.deposit });
        const r = await c.q.query("update check_item set reviewed = $2, reviewed_by = $3 where id = $1 and picture and reviewed is null", [x.check, c.day, c.staff]);
        if (!r.rowCount) throw new RuleError("There is no picture deposit with that number waiting for review.");
        // An online deposit waits on a hold until this look at its pictures.
        // Then the normal holds of the check count again.
        await c.q.query(`with gone as (delete from hold where id in (select hold from online_deposit where check_item = $1) returning id)
          insert into hold (deposit, amount, until, why, entry) select h.deposit, h.amount, h.until, h.why, h.entry from online_deposit o, jsonb_to_recordset(o.later) h(deposit text, amount bigint, until date, why text, entry bigint) where o.check_item = $1 and exists (select 1 from gone)`, [x.check]);
        await finishTask(c, "online", `picture-${x.check}`);
        return { check: x.check };
      },
    }),
    "check.return": def({
      title: "A check came back", who: OFFICE, input: z.strictObject({ check: z.number().int().positive(), reason: text }),
      run: async (c, x) => {
        const item = await one<CheckRow>(c.q, "select * from check_item where id = $1 for update", [x.check]);
        if (!item) throw new RuleError(`There is no check deposit ${x.check}.`);
        if (!["sent", "cleared"].includes(item.state)) throw new RuleError("Only a check that is on its way to another bank or was collected can come back.");
        const r = await returnCheck(c, item, x.reason, (await setting(c)).return_fee);
        return { check: x.check, entry: r.entry, fee: r.fee };
      },
    }),
    "check.file": def({
      title: "Load the daily file of checks drawn on us", who: OFFICE, hide: (x) => ({ hash: sha256(x.content) }), input: z.strictObject({ content: z.string().min(1).max(5_000_000) }),
      run: async (c, x) => {
        const lines = parseFile(x.content, c.day), s = await setting(c), rules = await loadRules(c.q, c.bank.cfg.kind);
        const clean = x.content.replaceAll("\r", "");
        const file = await one<{ id: number }>(c.q, "insert into check_file (way, day, hash, content, items, amount) values ('in', $1, $2, $3, $4, $5) on conflict (hash) do nothing returning id", [c.day, sha256(clean), clean, lines.length, add(lines.map((l) => l.amount))]);
        if (!file) throw new RuleError("This check file was loaded before. Nothing was paid twice.");
        await c.q.query("select 1 from acct where id in (select id from deposit where number = any($1)) order by id for update", [[...new Set(lines.map((l) => l.account))]]);
        let paid = 0, returned = 0, waiting = 0, unclearCount = 0;
        for (const [i, line] of lines.entries()) {
          const n = i + 1;
          await c.q.query("savepoint check_line");
          let out: "paid" | "returned" | "waiting" | "unclear";
          try {
            out = await processFileLine(c, file.id, n, line, s, rules);
            await c.q.query("release savepoint check_line");
          } catch (e) {
            if (!(e instanceof RuleError)) throw e;
            await c.q.query("rollback to savepoint check_line");
            await ruleReturn(c, file.id, n, line, e.message);
            out = "returned";
          }
          if (out === "paid") paid++; else if (out === "returned") returned++; else if (out === "waiting") waiting++; else unclearCount++;
        }
        await keepPaidCopies(c);
        return { file: file.id, paid, returned, waiting, unclear: unclearCount };
      },
    }),
    "check.decide": def({
      title: "Pay or send back a check that waits", who: OFFICE, input: z.strictObject({ item: z.number().int().positive(), pay: z.boolean(), why: text.optional() }),
      second: async (c, x) => {
        if (!x.pay) return null;
        const it = await one<{ amount: Cents }>(c.q, "select amount from on_us where id = $1", [x.item]);
        return it && it.amount > c.bank.cfg.tellerLimit ? `Paying a check of ${usd(it.amount)} after not enough money needs a second person.` : null;
      },
      run: async (c, x) => {
        const o = await one<OnUsRow>(c.q, "select * from on_us where id = $1 for update", [x.item]);
        if (!o) throw new RuleError(`There is no check ${x.item} in the list.`);
        if (!["decision", "match"].includes(o.state)) throw new RuleError("This check does not wait for an answer.");
        if (o.deposit) await notOwn(c.q, c.staff, { id: o.deposit });
        const pending = await lookPending(c, o);
        if (x.pay && pending) throw new RuleError("Look at the signatures on the picture of this check first, and say if they are right.");
        if (x.pay) { const r = await payWaiting(c, o, x.why, c.staff); await keepPaidCopies(c); return r; }
        // Sent back before anyone accepted the signatures: with money in the account, that is a return for the signature.
        const d = pending ? await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [o.deposit]) : undefined;
        if (d && !(await shortOf(c, d, o.amount))) return returnWaiting(c, o, x.why ?? SIGN_BAD, c.staff, false, { signature: true });
        return returnWaiting(c, o, x.why, c.staff);
      },
    }),
    "check.signatures": def({
      title: "Say if the signatures on a waiting check are right", who: OFFICE, input: z.strictObject({ item: z.number().int().positive(), right: z.boolean() }),
      run: async (c, x) => {
        const o = await one<OnUsRow>(c.q, "select * from on_us where id = $1 for update", [x.item]);
        if (!o || !["decision", "match"].includes(o.state) || !(await lookPending(c, o))) throw new RuleError("This check does not wait for a look at its signatures.");
        await notOwn(c.q, c.staff, { id: o.deposit! });
        if (!x.right) return returnWaiting(c, o, SIGN_BAD, c.staff, false, { signature: true });
        await c.q.query("update on_us set looked = $2, looked_by = $3 where id = $1", [o.id, c.day, c.staff]);
        await finishTask(c, "checks", `look-${o.id}`);
        // The business has still to say if the check is its own.
        if (o.state === "match") return { item: o.id, state: "match" };
        const d = (await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [o.deposit]))!;
        // Now the money. A short check waits for the usual decision: pay it anyway, or send it back with the fee.
        if (await shortOf(c, d, o.amount)) {
          await c.q.query("update on_us set reason = 'Not enough money', warning = 'There is not enough money in the account.' where id = $1", [o.id]);
          await addTask(c, { area: "checks", text: `Decide on check ${o.check_no} of ${usd(o.amount)} from account ${d.id}: the signatures are right, but there is not enough money. Pay it or send it back. No answer sends it back.`, due: o.answer_day ?? c.day, who: "operations", page: "checks", about: `on_us-${o.id}` });
          return { item: o.id, state: "decision" };
        }
        const r = await payWaiting(c, { ...o, looked: c.day }, undefined, c.staff, `Check ${o.check_no} paid after the signatures were checked`);
        await keepPaidCopies(c);
        return r;
      },
    }),
    "match.choice": def({
      title: "Set the standing choice for a business check that is not on its list", who: WINDOW,
      input: z.strictObject({ deposit: id, choice: z.enum(["pay", "return"]) }),
      run: async (c, x) => {
        const d = await getDeposit(c, x.deposit);
        await c.q.query("insert into check_choice (deposit, choice, day, made_by) values ($1,$2,$3,$4) on conflict (deposit) do update set choice = excluded.choice, day = excluded.day, made_by = excluded.made_by", [d.id, x.choice, c.day, c.staff]);
        return { deposit: d.id, choice: x.choice };
      },
    }),
    "my.match": def({
      title: "Answer a check that is not on the business's list, from online banking", who: [],
      input: z.strictObject({ item: z.number().int().positive(), pay: z.boolean() }),
      run: async (c, x) => {
        const who = (await one<{ u: string | null }>(c.q, "select input->>'online' u from command where key = $1", [c.command]))?.u ?? null;
        const o = await one<OnUsRow>(c.q, "select * from on_us where id = $1 for update", [x.item]);
        if (!o || o.state !== "match" || !o.deposit) throw new RuleError("There is no such check waiting for an answer.");
        await mayAnswerOnline(c.q, who, o.deposit);
        const s = await setting(c), until = o.answer_day ?? o.day;
        if (c.day > until || (c.day === until && clock.hour() >= s.match_hour)) throw new RuleError(`The time to answer ended at ${hourText(s.match_hour)}. Please call us.`);
        if (x.pay) {
          const top = (await one<{ top: Cents | null }>(c.q, `select r.top from online_user u join online_right r on r."user" = u.id and r.account = $2 where u.id = $1 and u.role = 'member'`, [who, o.deposit]))?.top ?? null;
          if (top !== null && o.amount > top) throw new RuleError(`Your business lets you pay up to ${usd(top)} at one time.`);
          const r = await payWaiting(c, o, undefined, c.staff, undefined, false);
          await keepPaidCopies(c);
          return r;
        }
        return returnWaiting(c, o, undefined, c.staff);
      },
    }),
    "stop.add": def({
      title: "Stop a payment", who: WINDOW,
      input: z.strictObject({ deposit: id, kind: z.enum(["check", "ach"]), check: z.string().trim().max(20).optional(), from: z.string().trim().max(20).optional(), to: z.string().trim().max(20).optional(), company: text.optional(), companyId: z.string().trim().max(10).optional(), amount: money.optional(), reason: text, written: z.boolean(), askConfirm: z.boolean().default(true) }),
      run: async (c, x) => {
        const d = await getDeposit(c, x.deposit), s = await setting(c), rules = await loadRules(c.q, c.bank.cfg.kind);
        // A stop on a company that takes money by itself counts by voice too (12 CFR 1005.10(c)). A stop on a check still needs writing here.
        if (!x.written && x.kind === "check") throw new RuleError("A stop on a check needs the customer's written request. Ask the customer for it in writing first.");
        let checkNo: string | null = null, from: number | null = null, to: number | null = null, company: string | null = null, amount: Cents | null = null;
        if (x.kind === "check") {
          if (x.check) { if (!/^\d+$/.test(x.check)) throw new RuleError("A check number is only digits."); checkNo = normCheckNo(x.check); }
          else if (x.from && x.to) {
            if (!/^\d+$/.test(x.from) || !/^\d+$/.test(x.to)) throw new RuleError("A range of check numbers is only digits.");
            const f = intOrNull(x.from), t = intOrNull(x.to);
            if (f === null || t === null) throw new RuleError("That check number is too large.");
            from = f; to = t;
            if (from > to) throw new RuleError("The first check number must not be larger than the last one.");
          } else throw new RuleError("Give one check number, or the first and last numbers of a range.");
        } else {
          if (!x.company) throw new RuleError("Give the name of the company that takes the money.");
          company = x.company; amount = x.amount ?? null;
        }
        // Without the written confirmation that we ask for, a voice stop ends after 14 days (12 CFR 1005.10(c)(2)). A stop on all payments of a company has no end.
        const confirmBy = !x.written && x.askConfirm ? addDays(c.day, ruleNum(rules, "stop-oral-days", c)) : null;
        const end = confirmBy ?? (x.kind === "ach" && amount === null ? NO_END : addMonths(c.day, ruleNum(rules, "check-stop-months", c)));
        const about = `Stop payment: ${checkNo ? `check ${checkNo}` : from !== null ? `checks ${from} to ${to}` : company}`;
        const row = await one<{ id: number }>(c.q, "insert into check_stop (deposit, kind, check_no, check_from, check_to, company, amount, reason, day, end_day, written, made_by, company_id) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id",
          [d.id, x.kind, checkNo, from, to, company, amount, x.reason, c.day, end, x.written, c.staff, x.kind === "ach" ? x.companyId || null : null]);
        // The fee names this stop, so that two stops on one day are two items.
        const charged = s.stop_fee > 0 ? await takeFeeEntry(c, d.id, "stop", `${about} (stop ${row!.id})`, s.stop_fee) : { amount: 0, entry: null };
        await c.q.query("update check_stop set fee = $2, entry = $3 where id = $1", [row!.id, charged.amount, charged.entry]);
        if (confirmBy) {
          const lang = await langOf(c.q, d.customer);
          await write(c, ({ T }) => ({ customer: d.customer, kind: "stop", title: T("Please confirm your stop in writing", "Por favor, confirme su orden de no pagar por escrito"), about: `stop-${row!.id}`, body: [
            T(`On ${c.day} you told us by voice to stop payments of ${company} from account ${d.id}. The stop counts now.`, `El ${c.day} usted nos dijo de viva voz que no pagáramos los cargos de ${company} de la cuenta ${d.id}. La orden ya cuenta.`),
            T(`Please confirm it in writing by ${confirmBy}. Bring it or mail it to us at ${ADDRESS}. Without the writing the stop ends on that day.`, `Por favor, confírmela por escrito a más tardar el ${confirmBy}. Tráigala o envíela por correo a ${ADDRESS}. Sin el escrito, la orden termina ese día.`),
          ] }), lang);
        }
        // The customer can count on a stop given at least three business days before the payment (12 CFR 1005.10(c)(1)).
        return { stop: row!.id, end, fee: charged.amount, ...(x.kind === "ach" ? { sureFrom: addBusinessDays(c.day, ruleNum(rules, "stop-days", c)) } : {}) };
      },
    }),
    "stop.confirm": def({
      title: "Take the written confirmation of a stop", who: WINDOW, input: z.strictObject({ stop: z.number().int().positive() }),
      run: async (c, x) => {
        const old = await one<StopRow>(c.q, "select * from check_stop where id = $1 for update", [x.stop]);
        if (!old || old.cancelled) throw new RuleError("There is no open stop with that number.");
        if (old.written) throw new RuleError("This stop is in writing already.");
        if (c.day > old.end_day) throw new RuleError(`This stop ended on ${old.end_day}. Make a new stop instead.`);
        const rules = await loadRules(c.q, c.bank.cfg.kind), end = old.amount === null ? NO_END : addMonths(old.day, ruleNum(rules, "check-stop-months", c));
        await c.q.query("update check_stop set written = true, end_day = $2 where id = $1", [old.id, end]);
        return { stop: old.id, end };
      },
    }),
    "stop.renew": def({
      title: "Renew a stop", who: WINDOW, input: z.strictObject({ stop: z.number().int().positive(), written: z.boolean() }),
      run: async (c, x) => {
        if (!x.written) throw new RuleError("A renewed stop needs the customer's written request again.");
        const old = await one<StopRow>(c.q, "select * from check_stop where id = $1 for update", [x.stop]);
        if (!old) throw new RuleError(`There is no stop ${x.stop}.`);
        if (old.cancelled) throw new RuleError("This stop was cancelled.");
        if (old.end_day === NO_END) throw new RuleError("This stop has no end. There is nothing to renew.");
        if (c.day > old.end_day) throw new RuleError(`This stop ended on ${old.end_day}. Make a new stop instead.`);
        const s = await setting(c), rules = await loadRules(c.q, c.bank.cfg.kind), end = addMonths(old.end_day, ruleNum(rules, "check-stop-months", c));
        const d = await getDeposit(c, old.deposit);
        const charged = s.stop_fee > 0 ? await takeFeeEntry(c, d.id, "stop", `Renewed stop payment ${old.id}`, s.stop_fee) : { amount: 0, entry: null };
        const row = await one<{ id: number }>(c.q, "insert into check_stop (deposit, kind, check_no, check_from, check_to, company, amount, reason, day, end_day, fee, entry, written, renewed_from, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,$13,$14) returning id",
          [old.deposit, old.kind, old.check_no, old.check_from, old.check_to, old.company, old.amount, old.reason, c.day, end, charged.amount, charged.entry, old.id, c.staff]);
        await c.q.query("update check_stop set cancelled = $2 where id = $1", [old.id, c.day]);
        return { stop: row!.id, end, fee: charged.amount };
      },
    }),
    "stop.cancel": def({
      title: "Cancel a stop", who: WINDOW, input: z.strictObject({ stop: z.number().int().positive() }),
      run: async (c, x) => {
        const r = await c.q.query("update check_stop set cancelled = $2 where id = $1 and cancelled is null", [x.stop, c.day]);
        if (!r.rowCount) throw new RuleError("There is no open stop with that number.");
        return { stop: x.stop };
      },
    }),
    "my.checklist": def({
      title: "A business sends its list of checks, from online banking", who: [], input: listInput,
      run: async (c, x) => {
        const who = (await one<{ u: string | null }>(c.q, "select input->>'online' u from command where key = $1", [c.command]))?.u ?? null;
        await mayAnswerOnline(c.q, who, x.deposit);
        const u = (await one<{ name: string; role: string }>(c.q, "select name, role from online_user where id = $1", [who]))!;
        if (u.role === "person") throw new RuleError("A list of checks is for a business account.");
        return addList(c, x, u.name);
      },
    }),
    "match.file": def({
      title: "Give us the list of checks a business wrote", who: WINDOW, input: listInput,
      run: (c, x) => addList(c, x, null),
    }),
    "checkbook.order": def({
      title: "Order checkbooks", who: TELLERS,
      input: z.strictObject({ deposit: id, first: z.number().int().min(0).max(999_999), last: z.number().int().min(0).max(999_999) }),
      run: async (c, x) => {
        const d = await getDeposit(c, x.deposit), s = await setting(c);
        if (x.last < x.first) throw new RuleError("The last check number must not be smaller than the first one.");
        if (x.last - x.first + 1 > 1000) throw new RuleError("One checkbook can hold at most 1,000 checks.");
        if (await one(c.q, "select 1 from checkbook where deposit = $1 and first_no <= $3 and last_no >= $2", [d.id, x.first, x.last])) throw new RuleError("These numbers overlap a checkbook already ordered for this account.");
        const charged = s.checkbook_fee > 0 ? await takeFeeEntry(c, d.id, "checkbook", `Checkbooks ${x.first}-${x.last} for ${d.id}`, s.checkbook_fee) : { amount: 0, entry: null };
        // A pretend printer. No real printer is called.
        const printer = "Pretend Check Printer Co.", reference = `PRETEND-${String(x.first).padStart(6, "0")}-${String(x.last).padStart(6, "0")}`;
        const row = await one<{ id: number }>(c.q, "insert into checkbook (deposit, customer, first_no, last_no, fee, day, printer, reference, entry, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id", [d.id, d.customer, x.first, x.last, charged.amount, c.day, printer, reference, charged.entry, c.staff]);
        const lang = await langOf(c.q, d.customer);
        await write(c, ({ T }) => ({ customer: d.customer, kind: "checkbook", title: T("Your new checkbooks are ordered", "Sus nuevas chequeras están pedidas"), about: `checkbook-${row!.id}`, body: [
          T(`We ordered checkbooks for your account ${d.id} on ${c.day}. The checks run from number ${x.first} to number ${x.last}.`, `Pedimos chequeras para su cuenta ${d.id} el ${c.day}. Los cheques van del número ${x.first} al número ${x.last}.`),
          charged.amount > 0 ? T(`We charged ${usd(charged.amount)} to your account for them.`, `Les cargamos ${usd(charged.amount)} a su cuenta.`) : T("There is no fee for them.", "No hay cargo por ellas."),
          T(`The order went to a pretend printer (${printer}), reference ${reference}. No real printer was called.`, `El pedido fue a una imprenta ficticia (${printer}), referencia ${reference}. No se llamó a ninguna imprenta real.`),
        ] }), lang);
        return { checkbook: row!.id, first: x.first, last: x.last, fee: charged.amount };
      },
    }),
    "check.setting": def({
      title: "Set check limits and fees", who: BOSSES,
      input: z.strictObject({ matchHour: z.number().int().min(0).max(23).optional(), stopFee: z.number().int().min(0).max(10_000_000).optional(), returnFee: z.number().int().min(0).max(10_000_000).optional(), pictureLimitDay: money.optional(), pictureLimitItem: money.optional(), checkbookFee: z.number().int().min(0).max(10_000_000).optional(), unseen: z.enum(["pay", "return"]).optional() }),
      run: async (c, x) => {
        const old = await setting(c);
        for (const [field, was, next] of [["stop payment fee", old.stop_fee, x.stopFee], ["returned check fee", old.return_fee, x.returnFee], ["checkbook fee", old.checkbook_fee, x.checkbookFee]] as const)
          if (next !== undefined) await noteChange(c, "fee", "checks", field, usd(was), usd(next));
        await c.q.query("update check_setting set match_hour = coalesce($1, match_hour), stop_fee = coalesce($2, stop_fee), return_fee = coalesce($3, return_fee), picture_limit_day = coalesce($4, picture_limit_day), picture_limit_item = coalesce($5, picture_limit_item), checkbook_fee = coalesce($6, checkbook_fee), unseen = coalesce($7, unseen) where one",
          [x.matchHour ?? null, x.stopFee ?? null, x.returnFee ?? null, x.pictureLimitDay ?? null, x.pictureLimitItem ?? null, x.checkbookFee ?? null, x.unseen ?? null]);
        return { ...(await setting(c)) };
      },
    }),
  },
  reads: (t) => {
    const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
    t.read("checks", SEE, async (b, w, { query }) => {
      const day = await t.today(b), s = await settingOf(b.pool), find = t.like(query["find"]), skip = t.skip(query["skip"]);
      const out = {
        day, setting: s,
        deposits: await many(b.pool, `select i.id, i.day, i.deposit, c.name holder, i.number, i.amount, i.kind, i.state, i.entry, i.hold_until, i.reason, i.returned, i.return_reason, i.fee, i.picture, i.front_doc, i.back_doc, i.reviewed, i.redeposit_of, i.redeposited, d.number account_no
          from check_item i join customer c on c.id = i.customer join deposit d on d.id = i.deposit
          where (c.name ilike $1 or i.number ilike $1 or i.deposit ilike $1 or i.id::text = $2)
            and ($2 = '' or lower(i.deposit) = lower($2) or d.number = $2 or i.id::text = $2 or not (d.customer = any($4) or exists (select 1 from deposit_owner o where o.deposit = d.id and o.customer = any($4)))) order by i.id desc limit ${t.PAGE} offset $3`, [find, (query["find"] ?? "").trim(), skip, await t.hidden(b, w)]),
        total: (await one<{ n: number }>(b.pool, "select count(*) n from check_item"))!.n,
        onUs: await many(b.pool, "select * from on_us order by id desc limit 60"),
        waiting: await many(b.pool, `select o.*, ${LOOK_SQL} "look" from on_us o where state in ('decision', 'match') order by id`),
        unclear: await many(b.pool, "select u.*, a.balance from unclear u join acct a on a.id = u.id order by u.cleared nulls first, u.id desc limit 50"),
        checkbooks: await many(b.pool, "select cb.*, c.name holder from checkbook cb join customer c on c.id = cb.customer order by cb.id desc limit 50"),
        pictures: await many(b.pool, "select i.id, i.day, i.deposit, c.name holder, i.number, i.amount, i.state, i.front_doc, i.back_doc, i.reviewed, i.reviewed_by from check_item i join customer c on c.id = i.customer where i.picture order by i.reviewed nulls first, i.id desc limit 40"),
      };
      await t.hide(b, w, [out.deposits, (x) => [x.deposit, x.account_no], "holder number account_no amount fee reason return_reason"], [out.onUs, (x) => [x.deposit, x.account], "account payee amount reason warning check_no"], [out.waiting, (x) => [x.deposit, x.account], "account payee amount reason warning check_no"], [out.unclear, (x) => [x.about, x.id], "memo amount balance"], [out.checkbooks, (x) => [x.customer, x.deposit], "holder"], [out.pictures, (x) => [x.deposit], "holder number amount"]);
      for (const x of out.unclear) delete x["whose"];
      return out;
    });
    t.read("checks-back", SEE, async (b, w) => {
      const out = {
      returned: await many(b.pool, `select i.id, i.day, i.deposit, c.name holder, i.number, i.amount, i.kind, i.state, i.returned, i.return_reason, i.fee, i.sent_day, i.fed_day
        from check_item i join customer c on c.id = i.customer where i.state in ('sent', 'cleared', 'returned') order by (i.state = 'returned') desc, i.id desc limit 80`),
      stops: await many(b.pool, "select s.*, c.name holder from check_stop s join deposit d on d.id = s.deposit join customer c on c.id = d.customer order by (s.cancelled is null) desc, s.id desc limit 80"),
      tasks: await many(b.pool, "select id, text, due, done, about, whose from task where area = 'checks' order by (done is null) desc, due nulls last, id desc limit 40"),
    };
      await t.hide(b, w, [out.returned, (x) => [x.deposit], "holder number amount fee return_reason"], [out.stops, (x) => [x.deposit], "holder check_no check_from check_to company company_id amount reason"], [out.tasks, (x) => [x.about, x.whose], "text"]); for (const x of out.tasks) { delete x["about"]; delete x["whose"]; }
      return out;
    });
    t.read("checks-match", SEE, async (b, w) => {
      const out = {
      lists: await many(b.pool, "select m.id, m.day, m.deposit, c.name holder, jsonb_array_length(m.items) n, m.made_by, m.sent_by from check_match m join customer c on c.id = m.customer order by m.id desc limit 30"),
      waiting: await many(b.pool, `select o.*, c.name holder, ${LOOK_SQL} "look" from on_us o left join deposit d on d.id = o.deposit left join customer c on c.id = d.customer where o.state in ('decision', 'match') order by o.id`),
      choices: await many(b.pool, "select deposit, choice from check_choice order by deposit"),
      setting: await settingOf(b.pool),
      recent: await many(b.pool, "select o.*, c.name holder from on_us o left join deposit d on d.id = o.deposit left join customer c on c.id = d.customer where o.state in ('paid', 'returned') order by o.id desc limit 40"),
    };
      await t.hide(b, w, [out.lists, (x) => [x.deposit], "holder items n"], [out.waiting, (x) => [x.deposit, x.account], "holder account payee amount reason warning check_no"], [out.recent, (x) => [x.deposit, x.account], "holder account payee amount reason warning check_no"], [out.choices, (x) => [x.deposit], "choice"]);
      return out;
    });
    t.read("check-docs/:id", SEE, async (b, w, { params, query }, reply) => {
      const d = t.need(await one<{ type: string; data: Buffer; about: string; customers: string[] }>(b.pool, `select doc.type, doc.data, coalesce(doc.about, '') about, array(select doc.customer union select o.customer from deposit_owner o where o.deposit in (select deposit from check_item where front_doc = doc.id or back_doc = doc.id union select deposit from on_us where doc = doc.id)) customers from document doc
        where doc.id = $1 and doc.name <> 'deleted' and (exists (select 1 from check_item i where i.front_doc = doc.id or i.back_doc = doc.id) or exists (select 1 from on_us o where o.doc = doc.id))`, [t.skip(params["id"])]), "document");
      await t.staffGate(b, w, d.customers, query, d.about);
      await t.log(b, w.id, "looked at a check picture", d.about);
      return reply.type(d.type).header("content-disposition", `inline; filename="check-${params["id"]}.${d.type === "application/pdf" ? "pdf" : d.type === "image/png" ? "png" : "jpg"}"`).send(d.data);
    });
    // Every paid check with its copy: by account, or by day, as far back as they go.
    t.read("checks-paid", SEE, async (b, w, { query }) => {
      const deposit = query["deposit"] ?? "", day = /^\d{4}-\d\d-\d\d$/.test(query["day"] ?? "") ? query["day"]! : null;
      if (deposit) {
        const owners = await many<{ customer: string }>(b.pool, "select customer from deposit where id = $1 union select customer from deposit_owner where deposit = $1", [deposit]);
        await t.staffGate(b, w, owners.map((o) => o.customer), query, deposit);
      }
      await t.log(b, w.id, "looked at a list", deposit ? `paid checks of ${deposit}` : "paid checks");
      const where = "o.state = 'paid' and o.deposit is not null and ($1 = '' or o.deposit = $1)", show = day ?? (deposit ? null : (await one<{ day: Day | null }>(b.pool, `select max(o.day) "day" from on_us o where ${where}`, [deposit]))!.day);
      const out = {
        day: show, deposit,
        days: await many(b.pool, `select o.day, count(*)::int n, sum(o.amount)::bigint amount from on_us o where ${where} group by o.day order by o.day desc`, [deposit]),
        rows: await many(b.pool, `select o.id, o.day, o.check_no, o.amount, o.payee, o.deposit, c.name holder, o.doc, i.back_doc from on_us o join deposit d on d.id = o.deposit join customer c on c.id = d.customer left join check_item i on i.id = o.check_item
          where ${where} and ($2::date is null or o.day = $2) order by o.id desc limit ${t.PAGE} offset $3`, [deposit, show, t.skip(query["skip"])]),
        total: (await one<{ n: number }>(b.pool, `select count(*)::int n from on_us o where ${where} and ($2::date is null or o.day = $2)`, [deposit, show]))!.n,
      };
      await t.hide(b, w, [out.rows, (x) => [x.deposit], "holder amount payee check_no"]);
      return out;
    });
    // The picture files that we made for other banks.
    const FILES: Role[] = ["manager", "operations", "auditor"];
    // The list shows only the last four digits of each account. The download is the whole file, and it goes in the look log.
    const masked = (content: string): string => content.split("\n").map((line) => {
      const x = line.split("|");
      if (x.length > 3) x[3] = `...${x[3]!.slice(-4)}`;
      return x.join("|");
    }).join("\n");
    t.read("checks-files", FILES, async (b) => ({ files: (await many<{ content: string }>(b.pool, "select id, day, items, amount, regexp_replace(content, '[A-Za-z0-9+/]{100,}={0,2}', '(picture)', 'g') content from check_file where way = 'out' order by id desc limit 60")).map((f) => ({ ...f, content: masked(f.content) })) }));
    t.read("checks-files/:id", FILES, async (b, w, { params }, reply) => {
      const f = t.need(await one<{ content: string }>(b.pool, "select content from check_file where id = $1 and way = 'out'", [t.skip(params["id"])]), "file");
      await t.log(b, w.id, "took a check picture file", params["id"]!);
      return reply.type("text/plain").header("content-disposition", `attachment; filename="checks-${t.skip(params["id"])}.txt"`).send(f.content);
    });
  },
  proof: async (q) => {
    const bad: string[] = [];
    const sent = (await one<{ n: Cents }>(q, "select coalesce(sum(i.amount), 0)::bigint n from check_item i where i.state in ('taken', 'sent') and (i.entry is null or not exists (select 1 from entry u where u.undoes = i.entry))"))!.n;
    const book = (await one<{ n: Cents }>(q, "select coalesce(sum(balance), 0)::bigint n from acct where gl = $1", [GL.checksOut]))!.n;
    if (book !== sent) bad.push(`Checks on their way: the books say ${book}, but the checks say ${sent}.`);
    const un = await many<{ id: string; side: string; amount: Cents; balance: Cents; cleared: string | null }>(q, "select u.id, u.side, u.amount, a.balance, u.cleared from unclear u join acct a on a.id = u.id");
    for (const x of un) { const want = x.cleared ? 0 : x.side === "out" ? x.amount : -x.amount; if (x.balance !== want) bad.push(`Unclear item ${x.id}: the account holds ${x.balance}, but the item says ${want}.`); }
    return bad;
  },
  look: async (c, x) => {
    // Paying a returned check's debt back to zero or more finishes its collection task.
    if (x.what !== "in" || x.deposit.balance + x.amount < 0) return;
    const rows = await many<{ about: string }>(c.q, "select t.about from task t where t.area = 'checks' and t.done is null and t.about like 'return-%' and exists (select 1 from check_item i where 'return-' || i.id = t.about and i.deposit = $1)", [x.deposit.id]);
    for (const r of rows) await finishTask(c, "checks", r.about);
  },
  night: async (c, n) => {
    const s = await setting(c);
    // A check deposit that was undone before it went out is cancelled, and any wait it made is gone.
    const undone = await many<{ id: number }>(c.q, "update check_item set state = 'cancelled', reason = 'The deposit was undone', hold_until = null where state = 'taken' and entry is not null and exists (select 1 from entry u where u.undoes = check_item.entry) returning id");
    if (undone.length) {
      const ids = undone.map((x) => x.id);
      await c.q.query("update on_us set state = 'returned', reason = 'The deposit was undone' where state in ('decision', 'match') and check_item = any($1)", [ids]);
      await c.q.query("update task set done = $2, done_by = null where done is null and about in (select p || id from on_us, unnest(array['on_us-', 'look-']) p where check_item = any($1))", [ids, c.day]);
    }
    // Checks of our own bank are paid inside at the close, or come back to the depositor.
    let paidInside = 0, back = 0;
    for (const it of await many<CheckRow>(c.q, "select i.* from check_item i where i.state = 'taken' and i.kind = 'own' and i.entry is not null and not exists (select 1 from on_us o where o.check_item = i.id) order by i.id for update of i")) {
      let d = await one<DepositRow>(c.q, `${DEPOSIT} where d.number = $1`, [it.account]);
      let why = "";
      if (!d) why = "No account with that number at our bank";
      else if (d.status !== "open") why = "Account closed";
      else if (d.type === "certificate") why = "A check cannot be paid from a certificate account.";
      else if (await stopped(c, d.id, { check: it.number })) why = "Stop payment";
      else if (await blockOn(c, d.id, "out")) why = "Account blocked";
      if (why || !d) { await returnCheck(c, it, why, s.return_fee); back++; continue; }
      const lists = await matchLists(c, d.id), warning = await checkbookWarning(c, d.id, it.number), short = available(d) < it.amount && !(await lineRoom(c, d.id, it.amount)), line = ownLine(c, it.number, d.number, it.amount);
      if (lists.length && !onList(lists, it.number, it.amount)) {
        const warn = [warning, short ? "There is not enough money in the account." : null].filter(Boolean).join(" ") || null;
        // The day is closing, so the business can only answer on the next banking day. The law allows that until midnight of the
        // banking day after the check came (UCC 4-302). When it is later than that, staff decide.
        const next = addBusinessDays(c.day, 1);
        if (c.day < addBusinessDays(it.day, 1)) {
          const onId = await addOnUs(c, null, 0, line, "match", { reason: "Not on the business's list", warning: warn, deposit: d.id, match_id: lists[0]!.id, check_item: it.id, answer_day: next });
          await askBusiness(c, { id: onId, check_no: it.number, amount: it.amount, payee: line.payee, deposit: d.id }, d, next);
        } else {
          const onId = await addOnUs(c, null, 0, line, "decision", { reason: "Not on the business's list", warning: warn, deposit: d.id, check_item: it.id, answer_day: next });
          await addTask(c, { area: "checks", text: `Decide on check ${it.number} of ${usd(it.amount)} from account ${d.id}: it is not on the business's list, and it is too late to ask the business.`, due: next, who: "operations", page: "checks", about: `on_us-${onId}` });
          if (await needsLook(c.q, d.id, it.amount)) await lookTask(c, { id: onId, check_no: it.number, amount: it.amount, deposit: d.id }, next);
        }
        continue;
      }
      if (await needsLook(c.q, d.id, it.amount)) { await waitForLook(c, null, 0, line, d.id, short, { warning, check_item: it.id, answer_day: addBusinessDays(c.day, 1) }); continue; }
      if (short) {
        await addOnUs(c, null, 0, line, "decision", { reason: "Not enough money", warning, deposit: d.id, check_item: it.id });
        continue;
      }
      if (available(d) < it.amount) await coverFromLine(c, d.id, it.amount);
      await post(c, { kind: "check-paid", memo: `Check ${it.number} paid inside our bank from ${d.id}`, customer: d.customer, forced: true }, [[d.id, it.amount], [GL.checksOut, -it.amount]]);
      await c.q.query("update check_item set state = 'paid', reason = 'Paid inside our bank' where id = $1", [it.id]);
      paidInside++;
    }
    // Checks that wait for a person at the end of the day go back (midnight deadline, UCC 4-302).
    let defaulted = 0;
    for (const o of await many<OnUsRow>(c.q, "select * from on_us where state in ('decision', 'match') and coalesce(answer_day, day) <= $1 order by id for update", [c.day])) {
      const closed = o.state === "decision" && !!o.deposit && !(await one(c.q, "select 1 from acct a join deposit d on d.id = a.id where a.id = $1 and d.status = 'open'", [o.deposit]));
      await closeOnUs(c, o, s, closed);
      defaulted++;
    }
    // Checks paid inside our bank tonight, and any older paid check without a copy.
    await keepPaidCopies(c);
    let checksSent = 0, checksCollected = 0;
    if (n.businessDay) {
      // Earlier checks reach the Federal Reserve on the next business day.
      const settled = await many<{ amount: Cents }>(c.q, "update check_item set state = 'cleared', fed_day = $1 where state = 'sent' and sent_day < $1 returning amount", [c.day]);
      const total = add(settled.map((x) => x.amount));
      if (total > 0) await post(c, { kind: "checks-collected", memo: `${settled.length} checks reached the Federal Reserve` }, [[GL.fed, total], [GL.checksOut, -total]]);
      checksCollected = total;
      const take = await many<CheckRow>(c.q, "select * from check_item where state = 'taken' and kind <> 'own' order by id for update");
      for (let at = 0; at < take.length; at += FILE_CHECKS) {
        const batch = take.slice(at, at + FILE_CHECKS), content = await pictureFile(c, c.day, batch);
        const file = await one<{ id: number }>(c.q, "insert into check_file (way, day, hash, content, items, amount) values ('out', $1, $2, $3, $4, $5) returning id", [c.day, sha256(content), content, batch.length, add(batch.map((x) => x.amount))]);
        await c.q.query("update check_item set state = 'sent', sent_file = $2, sent_day = $1 where id = any($3)", [c.day, file!.id, batch.map((x) => x.id)]);
        checksSent += batch.length;
      }
    }
    return { checksSent, checksCollected, checksPaidInside: paidInside, checksReturned: back, checksDefaulted: defaulted };
  },
  todo: async (q, day) => {
    const out: { text: string; page: string; id?: string; bad?: boolean; who?: Role[]; of?: string }[] = [];
    for (const w of await many<{ id: number; check_no: string; account: string; amount: Cents; state: string }>(q, "select id, check_no, account, amount, state from on_us where state in ('decision', 'match') order by id"))
      out.push({ text: `${w.state === "match" ? "Say yes or no to matched check" : "Decide on check"} ${w.check_no} of ${usd(w.amount)} from account ${w.account}. No answer today sends it back.`, of: w.account, page: w.state === "match" ? "checks-match" : "checks", id: String(w.id), bad: true, who: ["operations", "manager", "auditor"] });
    const pic = await one<{ n: number }>(q, "select count(*) n from check_item where picture and reviewed is null");
    if (pic?.n) out.push({ text: `Review ${pic.n} picture ${pic.n === 1 ? "deposit" : "deposits"}.`, page: "checks", who: ["teller", "operations", "manager", "auditor"] });
    const un = await one<{ n: number }>(q, "select count(*) n from unclear where side = 'out' and cleared is null");
    if (un?.n) out.push({ text: `${un.n} unclear ${un.n === 1 ? "item waits" : "items wait"} for a person to find the account.`, page: "checks", who: ["operations", "manager", "auditor"] });
    const ret = await one<{ n: number }>(q, "select count(*) n from task where area = 'checks' and done is null and due < $1 and about like 'return-%'", [day]);
    if (ret?.n) out.push({ text: `${ret.n} returned check ${ret.n === 1 ? "needs" : "need"} collection.`, page: "checks-back", bad: true, who: ["operations", "manager", "auditor"] });
    return out;
  },
  practice: {
    start: async (k) => {
      const accts = await many<{ id: string }>(k.b.pool, "select d.id from deposit d join product p on p.id = d.product where d.status = 'open' and p.type in ('checking', 'savings')" + NORMAL + " order by md5(d.id) limit 2");
      for (const [i, a] of accts.entries()) {
        const first = 1001 + i * 200;
        await k.act("demo-teller", "checkbook.order", { deposit: a.id, first, last: first + 99 }, false);
      }
      if (k.b.cfg.kind !== "city") {
        const c = await k.act("demo-teller", "customer.add", { name: "Check Sample Business", kind: "business", naics: "81", address: "12 Main Street, Vista Verde" }, false);
        if (c) {
          const d = await k.act("demo-teller", "deposit.open", { customer: c["customer"], product: k.b.cfg.kind === "cu" ? "draft" : "checking", amount: 2_000_000, from: "cash" }, false);
          if (d) await k.act("demo-teller", "checkbook.order", { deposit: d["deposit"], first: 5001, last: 5100 }, false);
        }
      }
    },
    day: async (k) => {
      const d = k.dice, s = await settingOf(k.b.pool), bizDay = isBusinessDay(k.day);
      const accts = await many<{ id: string; number: string; customer: string; free: Cents }>(k.b.pool, "select d.id, d.number, d.customer, (-a.balance - p.min_balance)::bigint free from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type in ('checking', 'savings')" + NORMAL + " order by md5(d.id || $1) limit 16", [k.day]);
      const biz = await one<{ id: string; number: string; customer: string }>(k.b.pool, "select d.id, d.number, d.customer from deposit d join customer c on c.id = d.customer where c.name = 'Check Sample Business' and d.status = 'open' limit 1");
      const ranges = new Map<string, { first_no: number; last_no: number }[]>();
      for (const a of accts) ranges.set(a.id, await many<{ first_no: number; last_no: number }>(k.b.pool, "select first_no, last_no from checkbook where deposit = $1 order by id", [a.id]));
      const pickNo = (a: { id: string }): string => {
        const rs = ranges.get(a.id) ?? [], r = rs.length ? d.pick(rs) : null;
        return r ? String(d.int(r.first_no, r.last_no)) : String(d.int(1000, 9999));
      };
      const payees = ["Alder Bakery", "Dry Creek Hardware", "Vista Verde Utility", "City Treasurer", "Foothill Dental", "Elk Run Farm Supply"];
      if (bizDay) {
        const lines: string[] = [];
        if (accts.length) {
          // About 8 checks drawn on us each business day.
          for (let i = 0; i < 8; i++) {
            const a = d.pick(accts), free = Math.max(0, a.free), no = pickNo(a);
            const amount = d.next() < 0.08 && free < 10_000_000 ? free + d.int(5_000, 80_000) : d.int(1_000, Math.max(2_000, Math.min(150_000, Math.floor(free * 0.12) || 5_000)));
            const written = d.next() < 0.03 ? addMonths(k.day, -7) : k.day;
            lines.push(`${no}|${a.number}|${amount}|${d.pick(payees)}|${written}`);
          }
          // A wrong account number now and then, which goes to the unclear list.
          if (d.next() < 0.25) lines.push(`${String(d.int(6000, 6999))}|7999999999|${d.int(2_000, 40_000)}|${d.pick(payees)}|${k.day}`);
          // A stopped check now and then.
          const stop = await one<{ deposit: string; check_no: string | null; check_from: number | null; check_to: number | null }>(k.b.pool, "select deposit, check_no, check_from, check_to from check_stop where kind = 'check' and cancelled is null and end_day >= $1 and deposit = any($2) order by id desc limit 1", [k.day, accts.map((a) => a.id)]);
          const stopAcct = stop ? accts.find((a) => a.id === stop.deposit) : undefined;
          if (stop && stopAcct) {
            const no = stop.check_no ?? String(stop.check_from !== null && stop.check_to !== null ? d.int(stop.check_from, stop.check_to) : d.int(1000, 9999));
            if (!lines.some((l) => l.startsWith(`${no}|${stopAcct.number}|`))) lines.push(`${no}|${stopAcct.number}|${d.int(3_000, 60_000)}|Stopped Payment|${k.day}`);
          }
        }
        // One business gives us its list of checks. Some match and one does not.
        if (biz) {
          const br = (await many<{ first_no: number; last_no: number }>(k.b.pool, "select first_no, last_no from checkbook where deposit = $1 order by id", [biz.id]))[0];
          const base = br ? br.first_no + d.int(0, 60) : 5200, items: MatchItem[] = [];
          for (let i = 0; i < 3; i++) {
            const no = String(base + i), amount = d.int(5_000, 80_000), payee = d.pick(payees);
            items.push({ number: no, amount, payee });
            lines.push(`${no}|${biz.number}|${amount}|${payee}|${k.day}`);
          }
          const mismatchNo = String(base + 4);
          lines.push(`${mismatchNo}|${biz.number}|${d.int(5_000, 60_000)}|Not On The List|${k.day}`);
          await k.act("demo-operations", "match.file", { deposit: biz.id, items }, false);
        }
        // Same check twice now and then.
        if (lines.length && d.next() < 0.15) lines.push(d.pick(lines));
        const content = `CHECKFILE 1 ${k.day}\n${lines.join("\n")}\n`;
        if (lines.length) await k.act("demo-operations", "check.file", { content }, false);
        // A person answers some checks that wait; the others go back at the close by default.
        for (const o of await many<{ id: number }>(k.b.pool, "select id from on_us where day = $1 and state in ('decision', 'match') order by id", [k.day])) {
          if (d.next() < 0.5) await k.act("demo-operations", "check.decide", { item: o.id, pay: d.next() < 0.4 }, false);
        }
        // A stop now and then. One is for a check, another is for a company that takes money by ACH.
        if (accts.length && d.next() < 0.18) {
          const a = d.pick(accts), r = (ranges.get(a.id) ?? [])[0], no = r ? r.last_no + 1 : d.int(1000, 9999);
          await k.act("demo-teller", "stop.add", { deposit: a.id, kind: "check", check: String(no), reason: "The customer lost the check", written: true }, false);
        }
        if (accts.length && d.next() < 0.06) {
          const a = d.pick(accts);
          await k.act("demo-teller", "stop.add", { deposit: a.id, kind: "ach", company: "Vista Verde Utility", amount: d.int(5_000, 50_000), reason: "The customer stopped this company", written: true }, false);
        }
        // About one or two checks come back each week.
        if (d.next() < 0.28) {
          const pick = await one<{ id: number; number: string }>(k.b.pool, "select i.id, i.number from check_item i join deposit dep on dep.id = i.deposit where i.state in ('sent', 'cleared') and i.kind <> 'own' and dep.status = 'open' and i.returned is null order by i.id desc limit 1");
          if (pick) await k.act("demo-operations", "check.return", { check: pick.id, reason: d.pick(["Not enough money", "The account is closed", "The signature is missing"]) }, false);
        }
        // A picture deposit now and then, which waits on the review list.
        if (accts.length && d.next() < 0.18) {
          const a = d.pick(accts), no = `P${k.day.replaceAll("-", "")}${d.int(100, 999)}`;
          await k.act("demo-teller", "check.picture", { deposit: a.id, amount: d.int(2_000, Math.min(50_000, s.picture_limit_item)), number: no, front: { data: TINY_PNG, type: "image/png", name: `front ${no}.png` }, back: { data: TINY_PNG, type: "image/png", name: `back ${no}.png` } }, false);
        }
      }
      // Returned checks can be deposited a second time once.
      if (bizDay && d.next() < 0.12) {
        const old = await one<{ id: number; deposit: string; routing: string; account: string; number: string; amount: Cents }>(k.b.pool, "select i.id, i.deposit, i.routing, i.account, i.number, i.amount from check_item i join deposit dep on dep.id = i.deposit where i.state = 'returned' and not i.redeposited and dep.status = 'open' and not exists (select 1 from check_item n where n.redeposit_of = i.id) order by i.id desc limit 1");
        if (old) await k.act("demo-teller", "check.in", { deposit: old.deposit, amount: old.amount, routing: old.routing, account: old.account, number: old.number }, false);
      }
    },
    end: async (k) => {
      const d = k.dice, s = await settingOf(k.b.pool);
      const acct = await one<{ id: string; free: Cents }>(k.b.pool, "select d.id, (-a.balance - p.min_balance)::bigint free from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type in ('checking', 'savings')" + NORMAL + " order by md5(d.id || $1) limit 1", [`end${k.day}`]);
      if (!acct) return;
      // Leave one picture deposit for a visitor to review and one check that waits for a decision.
      const no = `E${k.day.replaceAll("-", "")}${d.int(100, 999)}`;
      await k.act("demo-teller", "check.picture", { deposit: acct.id, amount: Math.min(35_000, s.picture_limit_item), number: no, front: { data: TINY_PNG, type: "image/png", name: `front ${no}.png` }, back: { data: TINY_PNG, type: "image/png", name: `back ${no}.png` } }, false);
      const accts = await many<{ id: string; has: Cents }>(k.b.pool, "select d.id, greatest(-a.balance, 0)::bigint has from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and p.type in ('checking', 'savings')" + NORMAL + " order by d.id limit 1");
      if (accts.length) {
        const a = accts[0]!, large = a.has + 1_000_000; // more than is there, so it waits for a person
        await k.act("demo-operations", "check.file", { content: `CHECKFILE 1 ${k.day}\n9099|${(await one<{ number: string }>(k.b.pool, "select number from deposit where id = $1", [a.id]))!.number}|${large}|Leave For Visitor|${k.day}\n` }, false);
      }
    },
  },
});
