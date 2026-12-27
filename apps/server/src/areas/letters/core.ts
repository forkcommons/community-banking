// What every part of the letters area uses: settings, language, the letter page and the rules.
import { ruleOn, usd } from "@cb/engine";
import type { Day } from "@cb/engine";
import { loadRules, many, one } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { addLetter, addTask } from "../../shared.ts";
import type { Letter } from "../../shared.ts";

export type Lang = "en" | "es";
export const by = (c: Ctx): string | null => (c.staff === "system" ? null : c.staff);
export const next = async (q: Q, seq: string): Promise<number> => (await one<{ n: number }>(q, "select nextval($1::regclass) n", [seq]))!.n;

/** The made-up address and telephone of the bank, and what it does with personal facts. A manager can change them. */
export const SETTINGS = { address: "1 Main Street, Vista Verde, CO 80000", phone: "303-555-0100", city: "Vista Verde", state: "CO", zip: "80000", street: "1 Main Street", tin: "90-0000000", joint: "no", marketing: "no" };
export type Settings = typeof SETTINGS;
export async function settings(q: Q): Promise<Settings> {
  return { ...SETTINGS, ...Object.fromEntries((await many<{ key: string; value: string }>(q, "select key, value from letter_setting")).map((r) => [r.key, r.value])) };
}
export async function num(c: Ctx, id: string): Promise<number> {
  const r = ruleOn(await loadRules(c.q, c.bank.cfg.kind), id, c.bank.cfg.kind, c.day);
  if (!r) throw new Error(`there is no rule ${id}`);
  return Number(r.value);
}
export const UNCHECKED = "Esta traducción no ha sido revisada por un traductor.";
export const langOf = async (q: Q, customer: string): Promise<Lang> => (await one<{ language: Lang }>(q, "select language from letter_pref where customer = $1", [customer]))?.language ?? "en";
/** The words of one language. A letter is built from these, once for each language that must be kept. */
export interface Words { lang: Lang; es: boolean; T: (en: string, es: string) => string }
export const wordsOf = (lang: Lang): Words => ({ lang, es: lang === "es", T: (en, es) => (lang === "es" ? es : en) });
/** A letter, or the way to build it in a language. */
export type Built = Letter | ((w: Words) => Letter | Promise<Letter>);
/**
 * A letter in a language other than English says which one, so that the page around it uses the same. A Spanish letter always carries the translator mark,
 * and keeps the English words of the same moment beside it (12 CFR 1026.27, 1030.3(b), 1005.4(a)(2): English on request).
 */
export async function write(c: Ctx, make: Built, lang: Lang = "en"): Promise<number> {
  const build = async (l: Lang): Promise<Letter> => (typeof make === "function" ? make(wordsOf(l)) : make);
  const l = await build(lang), english = lang !== "en" && typeof make === "function" ? await build("en") : null;
  const body = lang === "es" && !l.body.some((x) => x.includes(UNCHECKED)) ? [...l.body, UNCHECKED] : l.body;
  const id = await addLetter(c, { ...l, body });
  if (lang !== "en") await c.q.query("insert into letter_info values ($1, $2, $3, $4)", [id, lang, english?.title ?? null, english?.body.join("\n\n") ?? null]);
  return id;
}
/** A letter with a last day to send it. `finishTask` runs when it goes out. */
export async function writeBy(c: Ctx, l: Built, due: Day, task: string, lang: Lang = "en"): Promise<number> {
  const id = await write(c, l, lang);
  await addTask(c, { area: "letters", text: task, due, who: "operations", page: "letters", about: `letter:${id}`, whose: [(await one<{ customer: string | null }>(c.q, "select customer from letter where id = $1", [id]))?.customer] });
  return id;
}

export const DEFAULTS: Record<Lang, { opening: string; closing: string; sign: string; insured: string; insuredCu: string; large: string; unchecked: string }> = {
  en: { opening: "Dear {name},", closing: "If you have a question, call us at {phone}. Sincerely, {bank}", sign: "Signed for {bank}", insured: "Deposits are insured by the FDIC up to $250,000 (pretend: this bank is made up).", insuredCu: "Federally insured by NCUA up to $250,000 (pretend: this credit union is made up).", large: "", unchecked: "" },
  es: { opening: "Estimado/a {name}:", closing: "Si tiene alguna pregunta, llámenos al {phone}. Atentamente, {bank}", sign: "Firmado por {bank}", insured: "Depósitos asegurados por la FDIC hasta $250,000 (ficticio: este banco es inventado).", insuredCu: "Asegurado federalmente por la NCUA hasta $250,000 (ficticio: esta cooperativa es inventada).", large: "", unchecked: "Esta traducción no ha sido revisada por un traductor." },
};
export const fill = (s: string, f: Record<string, string>): string => s.replace(/\{(name|bank|date|phone)\}/g, (_, k: string) => f[k] ?? "");

export interface Page { id: number; kind: string; title: string; day: Day; sent: Day | null; way: string | null; customer: string | null; about: string | null; lang: Lang; large: boolean; bank: string; bankAddress: string; name: string; address: string; opening: string; body: string[]; closing: string; sign: string; insured: string; note: string; sha256: string | null; version: number | null; english: English | null }
/** The English words of a letter that went out in another language. */
export interface English { title: string; opening: string; body: string[]; closing: string }
interface ProofFacts { bank: string; bankAddress: string; name: string; address: string; opening: string; closing: string; sign: string; insured: string; note: string; lang: Lang; version: number | null }
/** The letter as it prints. After it went out, it shows the whole page that went out. */
export async function page(q: Q, bank: Bank, id: number): Promise<Page | undefined> {
  const l = await one<{ id: number; kind: string; title: string; body: string; day: Day; sent: Day | null; way: string | null; customer: string | null; about: string | null; lang: Lang; large: boolean; name: string | null; address: string | null; proof: boolean; facts: ProofFacts | null; sha256: string | null; en_title: string | null; en_body: string | null }>(q,
    `select l.id, l.kind, l.title, l.body, l.day, l.sent, l.way, l.customer, l.about, coalesce(i.lang, 'en') lang, coalesce(p.large, false) large, c.name, c.address, x.letter is not null proof, x.facts, x.sha256, i.en_title, i.en_body
     from letter l left join letter_info i on i.letter = l.id left join letter_pref p on p.customer = l.customer left join customer c on c.id = l.customer left join letter_proof x on x.letter = l.id where l.id = $1`, [id]);
  if (!l) return undefined;
  const s = await settings(q);
  const templateOf = (lang: Lang): Promise<{ opening: string; closing: string; version: number } | undefined> => one(q, "select opening, closing, version from letter_template where kind in ($1, '*') and lang = $2 order by (kind = $1) desc, version desc limit 1", [l.kind, lang]);
  const around = { name: l.name ?? "", bank: bank.cfg.name, phone: s.phone, date: l.day }, et = l.en_body === null ? undefined : await templateOf("en");
  const english: English | null = l.en_body === null ? null : { title: l.en_title ?? l.title, opening: fill(et?.opening ?? DEFAULTS.en.opening, around), body: l.en_body.split("\n\n"), closing: fill(et?.closing ?? DEFAULTS.en.closing, around) };
  if (l.proof && l.facts) {
    const f = l.facts;
    return { id: l.id, kind: l.kind, title: l.title, day: l.day, sent: l.sent, way: l.way, customer: l.customer, about: l.about, lang: f.lang, large: l.large, bank: f.bank, bankAddress: f.bankAddress, name: f.name, address: f.address,
      opening: f.opening, body: l.body.split("\n\n"), closing: f.closing, sign: f.sign, insured: f.insured, note: f.note, sha256: l.sha256, version: f.version, english };
  }
  const d = DEFAULTS[l.lang], t = await templateOf(l.lang), name = l.name ?? "", f = around;
  return { id: l.id, kind: l.kind, title: l.title, day: l.day, sent: l.sent, way: l.way, customer: l.customer, about: l.about, lang: l.lang, large: l.large, bank: bank.cfg.name, bankAddress: `${s.address}. ${s.phone}`, name, address: l.address ?? "",
    opening: fill(t?.opening ?? d.opening, f), body: l.body.split("\n\n"), closing: fill(t?.closing ?? d.closing, f), sign: fill(d.sign, f), insured: bank.cfg.kind === "cu" ? d.insuredCu : bank.cfg.kind === "city" ? "" : d.insured, note: d.unchecked, sha256: l.sha256, version: t?.version ?? null, english };
}
export { usd };
