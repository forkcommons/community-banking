// Compares the two stored bodies of a Spanish letter (area lastc): Spanish differs from English, no run of more than three English
// words is left in it, and both have the same numbers. Names, addresses and free text are the same in both by right, so the test names them.
import { many } from "../src/db.ts";
import type { Q } from "../src/db.ts";

export const numbersOf = (s: string): string[] => (s.match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => n.replace(/[.,]$/, "")).sort();
/** Codes and numbers are not words: a sign-up code is the same in both languages. */
const wordsIn = (s: string): string[] => s.toLowerCase().replace(/\S*\d\S*/g, " ").match(/[a-záéíóúñü']+/g) ?? [];

/** The runs of four English words that are in the Spanish text too. */
export function englishLeft(en: string, es: string, same: string[]): string[] {
  const strip = (s: string): string => [...same].filter((x) => x.trim()).sort((a, b) => b.length - a.length).reduce((t, x) => t.split(x).join(" | "), s);
  const out: string[] = [], spanish = strip(es).split(/[|\n.;:!?()"“”]+/).map((x) => ` ${wordsIn(x).join(" ")} `);
  for (const part of strip(en).split(/[|\n.;:!?()"“”]+/)) {
    const w = wordsIn(part);
    for (let i = 0; i + 4 <= w.length; i++) {
      const run = ` ${w.slice(i, i + 4).join(" ")} `;
      if (spanish.some((s) => s.includes(run))) out.push(run.trim());
    }
  }
  return out;
}

export interface Pair { id: number; kind: string; title: string; body: string; en_title: string; en_body: string; names: string[] }
export const spanishLetters = (q: Q): Promise<Pair[]> => many<Pair>(q, `select l.id, l.kind, l.title, l.body, i.en_title, i.en_body,
  array_remove(array[c.name, c.address] || array(select name from customer where position(name in i.en_body) > 0) || array(select purpose from loan where customer = l.customer), null) names
  from letter l join letter_info i on i.letter = l.id join customer c on c.id = l.customer where i.lang = 'es' order by l.id`);

/** What is wrong with one pair, or nothing. `same` are texts that are the same in both languages by right. */
export function wrong(p: Pair, mark: string, same: string[]): string[] {
  const es = p.body.split("\n\n").filter((x) => x !== mark).join("\n\n"), out: string[] = [];
  if (es === p.en_body || p.title === p.en_title) out.push("the same in both");
  const left = englishLeft(`${p.en_title}\n\n${p.en_body}`, `${p.title}\n\n${es}`, [...p.names, ...same]);
  if (left.length) out.push(`English left: ${left.slice(0, 3).join(" / ")}`);
  const a = numbersOf(p.en_body), b = numbersOf(es);
  if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`numbers differ: ${a.filter((x) => !b.includes(x)).join(",")} | ${b.filter((x) => !a.includes(x)).join(",")}`);
  return out.map((x) => `${p.kind} ${p.id}: ${x}`);
}
/** Texts that are the same in any language: the addresses of the bank, the agencies and the credit bureau, and the pretend companies. */
export const SAME = ["Main Street, Vista Verde", "Pretend Check Printer Co", "National Credit Union Administration, Office of Consumer Financial Protection, 1775 Duke Street, Alexandria, VA 22314",
  "Federal Deposit Insurance Corporation, National Center for Consumer and Depositor Assistance, 1100 Walnut Street, Box #11, Kansas City, MO 64106", "Pretend Credit Bureau, 1 Example Road, Vista Verde, 800-555-0100",
  "Equal Credit Opportunity Act", "Consumer Credit Protection Act", "National Flood Insurance Program", "Colorado Consumer Credit Code", "Prairie Card Services", "Consumer Financial Protection Bureau"];
