// Kinds of account: making and changing them, rates by balance, and the fee list.
import { noteChange } from "../../limits.ts";
import { addDays, RuleError, tierYields, usd } from "@cb/engine";
import type { Cents, Day, Tier, TierWay } from "@cb/engine";
import { z } from "zod";
import { BOSSES, date, def, money, rate, text } from "../../define.ts";
import type { Ctx } from "../../ledger.ts";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { langOf, write } from "../letters/core.ts";
import { feeNow, FEE_NAMES } from "../../fees.ts";
import { infoOf, ruleNumber } from "./common.ts";

const slug = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, "Use small letters, numbers and dashes, such as money-market.");
const cents = z.number().int().min(0).max(100_000_000_000);
const WHO = z.enum(["person", "business", "nonprofit", "government"]);
interface Template { name: string; type: "checking" | "savings" | "certificate"; rate: string; minOpen: Cents; who: z.infer<typeof WHO>[]; ageUnder?: number; payout?: string; ira?: "traditional" | "roth"; trust?: true; analysis?: true; tiers?: [floor: Cents, rate: string][] }
export const TEMPLATES: Record<string, Template> = {
  "money-market": { name: "Money market", type: "savings", rate: "1.5", minOpen: 250_000, who: ["person", "business", "nonprofit"], tiers: [[0, "1.5"], [1_000_000, "2.25"], [5_000_000, "3"]] },
  "club": { name: "Holiday club", type: "savings", rate: "0.5", minOpen: 500, who: ["person"], payout: "11-01" },
  "youth": { name: "Youth savings", type: "savings", rate: "1", minOpen: 500, who: ["person"], ageUnder: 18 },
  "hsa": { name: "Health savings (HSA)", type: "savings", rate: "1.5", minOpen: 100, who: ["person"] },
  "ira-traditional": { name: "Traditional retirement account (IRA)", type: "savings", rate: "2.5", minOpen: 100, who: ["person"], ira: "traditional" },
  "ira-roth": { name: "Roth retirement account (IRA)", type: "savings", rate: "2.5", minOpen: 100, who: ["person"], ira: "roth" },
  "business": { name: "Business checking", type: "checking", rate: "0", minOpen: 10_000, who: ["business", "nonprofit"], analysis: true },
  "lawyer-trust": { name: "Lawyer trust account (COLTAF)", type: "checking", rate: "1", minOpen: 100, who: ["business"], trust: true },
};

async function setTiers(c: Ctx, product: string, from: Day, way: "whole" | "each", tiers: { floor: Cents; rate: string }[]): Promise<void> {
  await c.q.query("delete from rate_tier where product = $1 and from_day = $2", [product, from]);
  for (const t of tiers) await c.q.query("insert into rate_tier values ($1,$2,$3,$4,$5)", [product, from, t.floor, t.rate, way]);
}
export interface Tiers { way: TierWay | null; tiers: { floor: Cents; rate: string; low: string; high: string }[] }
/** The rates by balance that count on a day, for each kind that has them. */
export async function tiersOn(q: Q, day: Day): Promise<Map<string, Tiers>> {
  const steps = await many<{ product: string; from_day: Day; floor: Cents; rate: string; way: TierWay }>(q, "select * from rate_tier order by from_day desc, floor");
  const flat = await many<{ product: string; from_day: Day }>(q, "select product, max(from_day) from_day from product_rate where from_day <= $1 group by 1", [day]);
  const out = new Map<string, Tiers>();
  for (const product of new Set(steps.map((s) => s.product))) {
    const mine = steps.filter((s) => s.product === product && s.from_day <= day), since = mine[0]?.from_day;
    const use = since && since >= (flat.find((f) => f.product === product)?.from_day ?? "") ? mine.filter((s) => s.from_day === since) : [];
    const list: Tier[] = use.map((s) => ({ floor: s.floor, rate: s.rate }));
    out.set(product, { way: use[0]?.way ?? null, tiers: use.length ? tierYields(use[0]!.way, list) : [] });
  }
  return out;
}
interface ProductRow { id: string; name: string; type: string; months: number | null; penalty_days: number; min_balance: Cents; min_open: Cents | null; active: boolean }
const product = async (c: Ctx, id: string): Promise<ProductRow> => { const p = await one<ProductRow>(c.q, "select * from product where id = $1", [id]); if (!p) throw new RuleError("There is no such kind of account."); return p; };

/** Customers who are people and have an open account of this kind. Regulation DD is about consumers. */
const holders = (c: Ctx, id: string): Promise<{ deposit: string; customer: string; name: string }[]> =>
  many(c.q, "select d.id deposit, d.customer, x.name from deposit d join customer x on x.id = d.customer where d.product = $1 and d.status = 'open' and x.kind = 'person' order by d.id", [id]);
/** A change that hurts the customer starts 30 days after the letters, or later (12 CFR 1030.5(a)). Gives the number of letters. */
const FEE_ES: Record<string, string> = { monthly: "cargo mensual", returned: "cargo por cheque o pago devuelto", overdraft: "cargo por sobregiro", statement: "cargo por estado en papel", copy: "cargo por copias", analysis: "cargo de cuenta de negocio", stop: "cargo por orden de no pagar", checkbook: "cargo por chequeras", wire: "cargo por transferencia por cable", atm: "cargo por cajero automático", box: "cargo por atraso de la caja de seguridad" };
async function noticeFirst(c: Ctx, id: string, from: Day, what: { en: string; es: string }): Promise<number> {
  const all = await holders(c, id);
  if (!all.length) return 0;
  const days = await ruleNumber(c.q, c.bank.cfg.kind, "change-notice", c.day), first = addDays(c.day, days);
  if (from < first) throw new RuleError(`This change costs customers more or gives them less. They must get a letter ${days} days before. It can start on ${first} or later.`);
  for (const h of all) {
    const lang = await langOf(c.q, h.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
    await write(c, { customer: h.customer, about: h.deposit, kind: "change-in-terms", title: T("A change to your account", "Un cambio en su cuenta"),
      body: [T(`Dear ${h.name},`, `Estimado/a ${h.name}:`), T(`On ${from} a term of your account ${h.deposit} changes.`, `El ${from} cambia una condición de su cuenta ${h.deposit}.`), lang === "es" ? what.es : what.en, T("If you do not want the new term, you can close the account before that day.", "Si no quiere la nueva condición, puede cerrar la cuenta antes de ese día.")] }, lang);
  }
  return all.length;
}

const CHANGE = { name: text.optional(), minOpen: cents.optional(), minKeep: cents.optional(), penaltyDays: z.number().int().min(0).max(1000).optional(), months: z.number().int().min(1).max(120).optional(), active: z.boolean().optional(), who: z.array(WHO).min(1).optional(), ageUnder: z.number().int().min(1).max(100).optional() };
export type Change = z.infer<z.ZodObject<typeof CHANGE>>;
export async function applyChange(c: Ctx, id: string, x: Change): Promise<void> {
  await c.q.query("update product set name = coalesce($2, name), min_balance = coalesce($4, min_balance), min_open = greatest(coalesce($3, min_open, min_balance), coalesce($4, min_balance)), penalty_days = coalesce($5, penalty_days), months = coalesce($6, months), active = coalesce($7, active) where id = $1",
    [id, x.name ?? null, x.minOpen ?? null, x.minKeep ?? null, x.penaltyDays ?? null, x.months ?? null, x.active ?? null]);
  if (x.who || x.ageUnder !== undefined) await c.q.query("insert into product_info (product, who, age_under) values ($1, coalesce($2::text[], '{person,business,nonprofit,government}'), $3) on conflict (product) do update set who = coalesce($2::text[], product_info.who), age_under = coalesce($3, product_info.age_under)", [id, x.who ?? null, x.ageUnder ?? null]);
}

export const commands = {
  "product.make": def({
    title: "Make a kind of account", who: BOSSES, second: () => "A new kind of account needs a second person.",
    input: z.strictObject({ id: slug, template: z.enum(["", ...Object.keys(TEMPLATES)]).default(""), name: text.optional(), type: z.enum(["checking", "savings", "certificate"]).optional(), months: z.number().int().min(1).max(120).optional(), minOpen: cents.optional(), minKeep: cents.default(0), penaltyDays: z.number().int().min(0).max(1000).default(0), rate: rate.optional(), who: z.array(WHO).min(1).optional(), ageUnder: z.number().int().min(1).max(100).optional() }),
    run: async (c, x) => {
      const t = TEMPLATES[x.template], name = x.name ?? t?.name, type = x.type ?? t?.type, pays = x.rate ?? t?.rate;
      if (!name || !type || pays === undefined) throw new RuleError("Give a name, a type and a rate, or choose a ready-made kind.");
      if (type === "certificate" && !x.months) throw new RuleError("A certificate needs a number of months.");
      if (t && x.type && x.type !== t.type) throw new RuleError(`This ready-made kind is a ${t.type} account.`);
      if (await one(c.q, "select 1 from product where id = $1", [x.id])) throw new RuleError("There is a kind with that short name already.");
      const minOpen = x.minOpen ?? t?.minOpen ?? 0;
      await c.q.query("insert into product (id, name, type, months, penalty_days, min_balance, min_open) values ($1,$2,$3,$4,$5,$6,$7)", [x.id, name, type, type === "certificate" ? x.months : null, x.penaltyDays, x.minKeep, Math.max(minOpen, x.minKeep)]);
      await c.q.query("insert into product_rate values ($1,$2,$3)", [x.id, c.day, pays]);
      await c.q.query("insert into product_info (product, template, who, age_under, payout, ira, trust, analysis) values ($1,$2,$3,$4,$5,$6,$7,$8)", [x.id, x.template, x.who ?? t?.who ?? ["person", "business", "nonprofit", "government"], x.ageUnder ?? t?.ageUnder ?? null, t?.payout ?? null, t?.ira ?? null, t?.trust ?? false, t?.analysis ?? false]);
      if (t?.tiers) await setTiers(c, x.id, c.day, "whole", t.tiers.map(([floor, r]) => ({ floor, rate: r })));
      if (t?.analysis) await c.q.query("insert into analysis_price values ($1, 1500, 25, 1.5)", [x.id]);
      return { product: x.id };
    },
  }),
  "product.change": def({
    title: "Change the terms of a kind of account", who: BOSSES, second: () => "A change of terms needs a second person.",
    input: z.strictObject({ product: slug, from: date, ...CHANGE }),
    run: async (c, { product: id, from, ...x }) => {
      const p = await product(c, id);
      if (!Object.values(x).some((v) => v !== undefined)) throw new RuleError("Choose at least one term to change.");
      if (from < c.day) throw new RuleError("A change cannot start in the past.");
      const worseEn: string[] = [], worseEs: string[] = [];
      if (x.minKeep !== undefined && x.minKeep > p.min_balance) { worseEn.push(`The smallest balance that must stay in the account goes from ${usd(p.min_balance)} to ${usd(x.minKeep)}.`); worseEs.push(`El saldo mínimo que debe quedarse en la cuenta pasa de ${usd(p.min_balance)} a ${usd(x.minKeep)}.`); }
      if (x.penaltyDays !== undefined && x.penaltyDays > p.penalty_days) { worseEn.push(`The penalty for taking money out early goes from ${p.penalty_days} to ${x.penaltyDays} days of interest.`); worseEs.push(`La multa por sacar dinero antes de tiempo pasa de ${p.penalty_days} a ${x.penaltyDays} días de interés.`); }
      const letters = worseEn.length ? await noticeFirst(c, id, from, { en: worseEn.join(" "), es: worseEs.join(" ") }) : 0;
      if (from === c.day) await applyChange(c, id, x);
      else await c.q.query("insert into product_change (product, from_day, data) values ($1,$2,$3)", [id, from, x]);
      return { product: id, letters };
    },
  }),
  "product.tiers": def({
    title: "Set rates by balance", who: BOSSES, second: () => "New rates need a second person.",
    input: z.strictObject({ product: slug, from: date, way: z.enum(["whole", "each"]), tiers: z.array(z.strictObject({ floor: cents, rate })).min(1).max(8) }),
    run: async (c, x) => {
      const p = await product(c, x.product);
      if (p.type === "certificate") throw new RuleError("A certificate keeps one rate for its whole time.");
      if (x.from <= c.day) throw new RuleError("New rates must start after today.");
      if (x.tiers[0]!.floor !== 0 || x.tiers.some((t, i) => i && t.floor <= x.tiers[i - 1]!.floor)) throw new RuleError("The first balance step must be zero, and each next step must be higher.");
      await setTiers(c, x.product, x.from, x.way, x.tiers);
      return { product: x.product };
    },
  }),
  "fee.set": def({
    title: "Set a fee", who: BOSSES, second: () => "A change of fees needs a second person.",
    input: z.strictObject({ product: slug, kind: z.enum(["monthly", "returned", "overdraft", "statement", "copy"]), from: date, amount: cents.max(100_000), minBalance: money.optional(), avgBalance: money.optional(), directDeposit: z.boolean().default(false), underAge: z.number().int().min(1).max(100).optional(), students: z.boolean().default(false), perDay: z.number().int().min(1).max(20).optional() }),
    run: async (c, x) => {
      const p = await product(c, x.product), i = await infoOf(c.q, x.product);
      if (p.type === "certificate" || i.trust) throw new RuleError("This kind of account has no fees.");
      if (x.from < c.day) throw new RuleError("A fee cannot start in the past.");
      const old = await feeNow(c.q, x.product, x.kind, x.from);
      const stricter = (now: number | null, next: number | undefined): boolean => now !== null && (next === undefined || next > now);
      const worse = x.amount > (old?.amount ?? 0) || (!!old && x.amount > 0 && (stricter(old.min_balance, x.minBalance) || stricter(old.avg_balance, x.avgBalance) || (old.direct_deposit && !x.directDeposit) || (old.students && !x.students) || (old.under_age !== null && (x.underAge ?? 0) < old.under_age) || (old.per_day !== null && (x.perDay === undefined || x.perDay > old.per_day))));
      const letters = worse ? await noticeFirst(c, x.product, x.from, { en: `The ${FEE_NAMES[x.kind]!.toLowerCase()} will be ${usd(x.amount)}${old ? ` in place of ${usd(old.amount)}, or the ways to avoid it change` : ". This fee is new"}.`, es: `El ${FEE_ES[x.kind] ?? "cargo"} será ${usd(x.amount)}${old ? ` en lugar de ${usd(old.amount)}, o cambian las formas de evitarlo` : ". Este cargo es nuevo"}.` }) : 0;
      const shown = (f: { amount: number; min: number | null | undefined; avg: number | null | undefined; direct: boolean; age: number | null | undefined; students: boolean; perDay: number | null | undefined } | null): string | null => f === null ? null
        : [usd(f.amount), f.min != null && `free above ${usd(f.min)} lowest balance`, f.avg != null && `free above ${usd(f.avg)} average balance`, f.direct && "free with pay sent in", f.age != null && `free under age ${f.age}`, f.students && "free for students", f.perDay != null && `at most ${f.perDay} a day`].filter(Boolean).join(", ");
      await noteChange(c, "fee", `${x.product} ${x.kind}`, `from ${x.from}`, shown(old ? { amount: old.amount, min: old.min_balance, avg: old.avg_balance, direct: old.direct_deposit, age: old.under_age, students: old.students, perDay: old.per_day } : null),
        shown({ amount: x.amount, min: x.minBalance, avg: x.avgBalance, direct: x.directDeposit, age: x.underAge, students: x.students, perDay: x.perDay }));
      await c.q.query("insert into fee values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict (product, kind, from_day) do update set amount = excluded.amount, min_balance = excluded.min_balance, avg_balance = excluded.avg_balance, direct_deposit = excluded.direct_deposit, under_age = excluded.under_age, students = excluded.students, per_day = excluded.per_day",
        [x.product, x.kind, x.from, x.amount, x.minBalance ?? null, x.avgBalance ?? null, x.directDeposit, x.underAge ?? null, x.students, x.perDay ?? null]);
      return { product: x.product, letters };
    },
  }),
};
