// Rates that move: a public rate, how each loan follows it, and the letters before a payment changes.
import { langOf, write } from "../letters/core.ts";
import { addDays, addMonths, advance, changeRate, movedRate, pay, RuleError, ruleOn, usd as money } from "@cb/engine";
import type { Day, Follow, LoanState, LoanTerms } from "@cb/engine";
import { z } from "zod";
import { date, def, id, LENDERS, OFFICE, rate, text } from "../../define.ts";
import type { Commands } from "../../define.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { addEvent, getLoan, LOAN, saveLoan } from "../../loans.ts";
import type { LoanRow } from "../../loans.ts";
import { addLetter, addTask, finishTask } from "../../shared.ts";
import { borrower, capRate, fileOf } from "../origination/core.ts";
import { writeNote } from "../origination/papers.ts";

export interface FloatRow { loan: string; idx: string; margin: string; cap_each: string | null; cap_life: string | null; floor: string; round: string; start_rate: string; next_change: Day; every: number; home: boolean; told_first: boolean; pending: { rate: string; value: string; day: Day } | null }

export const latestValue = async (q: Q, idx: string, on: Day): Promise<string | null> => (await one<{ value: string }>(q, "select value from index_value where idx = $1 and day <= $2 order by day desc limit 1", [idx, on]))?.value ?? null;
const follow = (f: FloatRow): Follow => ({ margin: f.margin, capEach: f.cap_each ?? undefined, capLife: f.cap_life ?? undefined, floor: f.floor, round: f.round, start: f.start_rate });

/** The rate that the loan would get from the public rate on this day. A credit union's highest rate holds too. */
async function rateFor(c: Ctx, f: FloatRow, current: string, on: Day): Promise<{ rate: string; value: string; day: Day } | null> {
  const value = await latestValue(c.q, f.idx, on);
  if (value === null) return null;
  const top = ruleOn(await loadRules(c.q, c.bank.cfg.kind), "top-rate", c.bank.cfg.kind, on);
  const moved = movedRate(value, follow(f), current);
  return { rate: await capRate(c, f.loan, top && Number(moved) > Number(top.value) ? top.value : moved), value, day: on };
}
/** The first payment that is due after a day, also when it pays only interest. */
const firstAfter = (s: LoanState, day: Day): Day | undefined => s.owed.find((o) => o.due > day)?.due;
/** How many days before the first new payment we write. 12 CFR 1026.20(c): 60 to 120, or 25 to 120 when the rate changes every 2 months or more often. */
export const lead = (every: number): number => (every <= 2 ? 40 : 90);

/** The loan on `day` if each payment from today up to then comes on time. Bills already late today stay late. */
function onTime(t: LoanTerms, s: LoanState, day: Day): LoanState {
  if (day <= s.day) return s;
  const terms = { ...t, lateFee: 0 };
  let at = s;
  for (const o of s.owed) {
    if (o.due < s.day || o.due >= day || o.paid >= o.amount) continue;
    if (at.status !== "active") break;
    at = advance(terms, at, o.due);
    const b = at.owed.find((x) => x.n === o.n);
    if (!b || b.paid >= b.amount) continue;
    const due = b.amount - b.paid;
    // Older late bills stay late. They count only once, later, as bills behind the loan.
    const late = at.owed.map((x) => x.due < s.day && x.paid < x.amount);
    const marked = late.some(Boolean) ? { ...at, owed: at.owed.map((x, i) => (late[i] ? { ...x, paid: x.amount } : x)) } : at;
    const paid = pay(marked, terms, due);
    at = late.some(Boolean) ? { ...paid, owed: paid.owed.map((x, i) => (late[i] ? { ...x, paid: at.owed[i]!.paid } : x)) } : paid;
  }
  return at.day < day ? advance(terms, at, day) : at;
}

async function rateLetter(c: Ctx, l: LoanRow, s: LoanState, f: FloatRow, next: { rate: string; value: string; day: Day }, due: Day, first: boolean): Promise<void> {
  // What the loan will look like on the change day, if every payment comes on time, and then with the new rate.
  const at = onTime({ ...l.terms, lateFee: 0 }, s, f.next_change > s.day ? f.next_change : s.day);
  const oldAt = due > at.day ? advance({ ...l.terms, lateFee: 0 }, at, due) : at;
  const old = oldAt.owed.find((o) => o.due === due)?.amount ?? 0;
  const movedAt = changeRate(at, l.terms, next.rate);
  const movedDue = due > movedAt.day ? advance({ ...l.terms, lateFee: 0 }, movedAt, due) : movedAt;
  const moved = movedDue.owed.find((o) => o.due === due)?.amount ?? old;
  const name = (await one<{ name: string; source: string }>(c.q, "select name, source from rate_index where id = $1", [f.idx]))!;
  const caps = [f.cap_each ? `One change can move the rate at most ${f.cap_each} points.` : "", f.cap_life ? `The rate can never be more than ${f.cap_life} points above the first rate, ${f.start_rate}%.` : "", `The rate can never be less than ${f.floor}%.`].filter(Boolean).join(" ");
  const lang = await langOf(c.q, l.customer);
  const capsEs = [f.cap_each ? `Un solo cambio puede mover la tasa como máximo ${f.cap_each} puntos.` : "", f.cap_life ? `La tasa nunca puede estar más de ${f.cap_life} puntos por encima de la primera tasa, ${f.start_rate}%.` : "", `La tasa nunca puede ser menor que ${f.floor}%.`].filter(Boolean).join(" ");
  await write(c, ({ es }) => {
  const title = first ? (es ? `Se acerca el primer cambio de tasa del préstamo ${l.id}` : `The first rate change of loan ${l.id} is coming`) : es ? `Nueva tasa y nuevo pago del préstamo ${l.id}` : `New rate and payment for loan ${l.id}`;
  return ({ customer: l.customer, kind: first ? "rate-first" : "rate", about: l.id, title, body: es ? [
    `Su tasa cambia el ${f.next_change}. Su primer pago al nuevo nivel vence el ${due}.`,
    `Tasa ahora: ${s.rate}%. ${first ? "Tasa nueva estimada" : "Tasa nueva"}: ${next.rate}%. Pago ahora: ${money(old)}. ${first ? "Pago nuevo estimado" : "Pago nuevo"}: ${money(moved)}.`,
    `La tasa nueva es la tasa pública "${name.name}" (${name.source}), que era ${next.value}% el ${next.day}, más un margen de ${f.margin} puntos${Number(f.round) > 0 ? `, redondeada al ${f.round} más cercano` : ""}. ${capsEs}`,
    `Usted todavía deberá ${money(at.principal)} el ${f.next_change}, si cada pago llega a tiempo.`,
    ...(f.home ? ["Si este pago va a ser difícil para usted, hable con nosotros pronto. Puede preguntar por otras condiciones, puede vender, o puede refinanciar con otro prestamista. Un consejero de vivienda aprobado y gratuito puede ayudar. La Oficina para la Protección Financiera del Consumidor (CFPB) tiene una lista en su sitio web."] : []),
  ] : [
    `Your rate changes on ${f.next_change}. Your first payment at the new level is due on ${due}.`,
    `Rate now: ${s.rate}%. ${first ? "Estimated new rate" : "New rate"}: ${next.rate}%. Payment now: ${money(old)}. ${first ? "Estimated new payment" : "New payment"}: ${money(moved)}.`,
    `The new rate is the public rate "${name.name}" (${name.source}), which was ${next.value}% on ${next.day}, plus a margin of ${f.margin} points${Number(f.round) > 0 ? `, rounded to the nearest ${f.round}` : ""}. ${caps}`,
    `You will still owe ${money(at.principal)} on ${f.next_change}, if each payment comes on time.`,
    ...(f.home ? ["If this payment will be hard for you, talk to us early. You can ask about other terms, you can sell, or you can refinance with another lender. A free, approved housing counselor can help. The Consumer Financial Protection Bureau keeps a list on its website."] : []),
  ] });
  }, lang);
}

/** Runs each night for each loan that follows a public rate. `today` is the loan's day after the close. */
export async function nightOnRates(c: Ctx): Promise<number> {
  const floats = await many<FloatRow>(c.q, "select f.* from loan_float f join loan l on l.id = f.loan where l.status = 'active' order by f.loan for update of f");
  let changed = 0;
  for (const f of floats) {
    const l = await getLoan(c, f.loan), s = l.state!, due = firstAfter(s, f.next_change);
    if (f.home && !f.told_first && due && s.day >= addDays(due, -Number(ruleOn(await loadRules(c.q, c.bank.cfg.kind), "arm-first-days", c.bank.cfg.kind, s.day)!.value) - 15)) {
      const estimate = await rateFor(c, f, s.rate, s.day);
      if (estimate) { await rateLetter(c, l, s, f, estimate, due, true); await c.q.query("update loan_float set told_first = true where loan = $1", [f.loan]); }
    }
    let pending = f.pending;
    if (!pending && due && s.day >= addDays(due, -lead(f.every))) {
      pending = await rateFor(c, f, s.rate, s.day);
      if (pending) {
        await c.q.query("update loan_float set pending = $2 where loan = $1", [f.loan, JSON.stringify(pending)]);
        if (pending.rate !== s.rate) await rateLetter(c, l, s, f, pending, due, false);
      }
    }
    if (s.day < f.next_change) continue;
    const next = pending ?? await rateFor(c, f, s.rate, s.day);
    if (!next) { await addTask(c, { area: "plans", text: "A rate change waits for a value of the public rate", who: "lender", page: "rates", about: f.loan }); continue; }
    await finishTask(c, "plans", f.loan);
    // The protection may have started after the new rate was worked out.
    const rate = await capRate(c, f.loan, next.rate);
    if (rate !== s.rate) {
      const e = { type: "rate" as const, day: s.day, rate };
      await saveLoan(c, l, changeRate(s, l.terms, rate));
      await addEvent(c, l.id, e, null, null);
      changed++;
    }
    await c.q.query("update loan_float set next_change = $2, pending = null, told_first = true where loan = $1", [f.loan, addMonths(f.next_change, f.every)]);
  }
  return changed;
}

export const rateCommands: Commands = {
  "index.add": def({
    title: "Add a public rate to follow", who: [...LENDERS, ...OFFICE.filter((r) => !LENDERS.includes(r))], input: z.strictObject({ name: text, source: text }),
    run: async (c, x) => {
      const n = (await one<{ n: number }>(c.q, "select nextval('index_no') n"))!.n, iid = `X-${String(n).padStart(4, "0")}`;
      await c.q.query("insert into rate_index values ($1,$2,$3)", [iid, x.name, x.source]);
      return { index: iid };
    },
  }),
  "index.value": def({
    title: "Type in a value of a public rate", who: [...LENDERS, "operations"], input: z.strictObject({ index: id, day: date, value: rate }), second: () => "A second person must check the number against the source.",
    run: async (c, x) => {
      if (!(await one(c.q, "select 1 from rate_index where id = $1", [x.index]))) throw new RuleError("There is no such public rate.");
      if (x.day > c.day) throw new RuleError("A value for a day that has not come yet cannot be typed in.");
      await c.q.query("insert into index_value values ($1,$2,$3,$4) on conflict (idx, day) do update set value = excluded.value, entered_by = excluded.entered_by", [x.index, x.day, x.value, c.staff]);
      return { index: x.index };
    },
  }),
  "loan.float": def({
    title: "Let a loan's rate follow a public rate", who: LENDERS, second: () => "This needs a second person.",
    input: z.strictObject({ loan: id, index: id, margin: rate, firstChange: date, every: z.number().int().min(1).max(60), capEach: rate.optional(), capLife: rate.optional(), floor: rate.default("0"), round: z.enum(["0", "0.125", "0.25"]).default("0.125"), home: z.boolean().default(false) }),
    run: async (c, x) => {
      const l = await getLoan(c, x.loan);
      if (!["asked", "approved"].includes(l.status)) throw new RuleError("Set this before the loan is paid out.");
      if (l.weights.length > 1) throw new RuleError("A shared loan keeps its rate unless every owner says yes.");
      if ((await latestValue(c.q, x.index, c.day)) === null) throw new RuleError("That public rate has no value yet.");
      if (x.home && x.capLife === undefined) throw new RuleError("A home loan with a rate that moves must name the highest rate (12 CFR 1026.30). Fill in the most it can rise.");
      if (x.firstChange < addDays(c.day, lead(x.every) + 40)) throw new RuleError(`The first change must leave time for the letter. Choose ${addDays(c.day, lead(x.every) + 40)} or later.`);
      await c.q.query(`insert into loan_float (loan, idx, margin, cap_each, cap_life, floor, round, start_rate, next_change, every, home) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        on conflict (loan) do update set idx = excluded.idx, margin = excluded.margin, cap_each = excluded.cap_each, cap_life = excluded.cap_life, floor = excluded.floor, round = excluded.round, start_rate = excluded.start_rate, next_change = excluded.next_change, every = excluded.every, home = excluded.home`,
        [x.loan, x.index, x.margin, x.capEach ?? null, x.capLife ?? null, x.floor, x.round, l.terms.rate, x.firstChange, x.every, x.home]);
      // A note that is written already says another thing. It is written again, and a signature on the old one no longer counts.
      if (await one(c.q, "select 1 from letter where about = $1 and kind = 'note' limit 1", [x.loan])) {
        await c.q.query("update app_file set signed = null, signed_by = null where loan = $1", [x.loan]);
        await writeNote(c, l, await borrower(c, l.customer), (await fileOf(c.q, x.loan))?.add_ons ?? 0);
        await addTask(c, { area: "origination", text: "The rate moves now: get the new note signed and record it", who: "lender", page: "loans", about: `note-${x.loan}` });
      }
      return { loan: x.loan };
    },
  }),
};
export const floatOf = (q: Q, loan: string): Promise<FloatRow | undefined> => one<FloatRow>(q, "select * from loan_float where loan = $1", [loan]);
export const openFloats = (q: Q): Promise<(FloatRow & LoanRow)[]> => many(q, `select f.*, x.* from loan_float f join (${LOAN}) x on x.id = f.loan where x.status in ('asked','approved','active') order by f.next_change, f.loan`);
