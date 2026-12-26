// Name checks against a sanctions list. No database here, so the rules are easy to test.
// A name is put in a normal form first: no case, no accents, words sorted, small words left out.
// Then each word is compared to the words of a list name with Jaro-Winkler. The score is the mean of the best word scores.
const SMALL = new Set(["the", "of", "and", "de", "del", "la", "el", "al", "bin", "bint", "abu", "van", "von", "der", "den", "da", "di", "le", "ben", "jr", "sr", "ii", "iii", "iv"]);

export function normalizeName(s: string): string {
  const words = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  const kept = words.filter((w) => !SMALL.has(w)), use = kept.length ? kept : words;
  return [...use].sort().join(" ");
}

/** Jaro-Winkler between two strings, from 0 to 1. A common start gets a small boost. */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const la = a.length, lb = b.length, md = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const ma = new Array<boolean>(la).fill(false), mb = new Array<boolean>(lb).fill(false);
  let m = 0;
  for (let i = 0; i < la; i++) {
    const lo = Math.max(0, i - md), hi = Math.min(i + md + 1, lb);
    for (let j = lo; j < hi; j++) if (!mb[j] && a[i] === b[j]) { ma[i] = true; mb[j] = true; m++; break; }
  }
  if (!m) return 0;
  let t = 0, k = 0;
  for (let i = 0; i < la; i++) if (ma[i]) { while (!mb[k]) k++; if (a[i] !== b[k]) t++; k++; }
  const jaro = (m / la + m / lb + (m - t / 2) / m) / 3;
  let p = 0;
  while (p < 4 && p < la && p < lb && a[p] === b[p]) p++;
  return jaro + p * 0.1 * (1 - jaro);
}

/** Compares the shorter name with the longer one word by word, so that extra middle names do not lower the score.
 *  Each word of the shorter name must match a different word of the longer name. */
const tokenScore = (wa: readonly string[], wb: readonly string[], min = 0, jw: (a: string, b: string) => number = jaroWinkler): number => {
  if (!wa.length || !wb.length) return 0;
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  // One short word against a longer name is not enough: it is too easy to find one similar word in three.
  const coverage = short.length === 1 && long.length > 1 ? 1 / long.length : 1;
  let upper = 0, distinct = true;
  const used = new Set<number>();
  for (let i = 0; i < short.length; i++) {
    let best = 0, at = -1;
    for (let j = 0; j < long.length; j++) { const s = jw(short[i]!, long[j]!); if (s > best) { best = s; at = j; } }
    upper += best;
    if (used.has(at)) distinct = false; else used.add(at);
    if (min > 0 && ((upper + (short.length - 1 - i)) / short.length) * coverage < min) return 0;
  }
  if ((upper / short.length) * coverage < min) return 0;
  if (short.length === 1 || distinct) return (upper / short.length) * coverage;
  // Two words of one name found the same best word in the other: match each word to a different one.
  const pairs: { i: number; j: number; s: number }[] = [];
  for (let i = 0; i < short.length; i++) for (let j = 0; j < long.length; j++) pairs.push({ i, j, s: jw(short[i]!, long[j]!) });
  pairs.sort((a, b) => b.s - a.s);
  const usedI = new Set<number>(), usedJ = new Set<number>();
  let total = 0;
  for (const p of pairs) {
    if (usedI.has(p.i) || usedJ.has(p.j)) continue;
    usedI.add(p.i); usedJ.add(p.j); total += p.s;
    if (usedI.size === short.length) break;
  }
  return (total / short.length) * coverage;
};

/** Score of two names, from 0 to 1. Equal normal forms give 1. */
export function scoreName(a: string, b: string): number {
  const na = normalizeName(a), nb = normalizeName(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  return tokenScore(na.split(" "), nb.split(" "));
}

export interface SdnEntry { entNum: string; name: string; type: string; program: string; title: string; callSign: string; vesselType: string; tonnage: string; grt: string; vesselFlag: string; vesselOwner: string; remarks: string }

function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === "\"") { if (text[i + 1] === "\"") { cell += "\""; i++; } else quoted = false; }
      else cell += ch;
    } else if (ch === "\"") quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = []; cell = "";
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}

/** Reads a file in the form of OFAC's sdn.csv (12 columns, no header, quotes, -0- means none). */
export function parseSdnCsv(csv: string): SdnEntry[] {
  const rows = csvRows(csv.replace(/^\uFEFF/, ""));
  const out: SdnEntry[] = [];
  for (const r of rows) {
    const f = (i: number): string => { const v = (r[i] ?? "").trim(); return v === "-0-" ? "" : v; };
    if (!f(0) || !f(1)) continue;
    out.push({ entNum: f(0), name: f(1), type: f(2), program: f(3), title: f(4), callSign: f(5), vesselType: f(6), tonnage: f(7), grt: f(8), vesselFlag: f(9), vesselOwner: f(10), remarks: f(11) });
  }
  return out;
}
/** The CSV form of an entry, for a new list that adds or changes a name. */
export function sdnCsvLine(e: SdnEntry): string {
  const cell = (s: string): string => (s === "" ? "-0-" : `"${s.replaceAll("\"", "\"\"")}"`);
  return [cell(e.entNum), cell(e.name), cell(e.type), cell(e.program), cell(e.title), cell(e.callSign), cell(e.vesselType), cell(e.tonnage), cell(e.grt), cell(e.vesselFlag), cell(e.vesselOwner), cell(e.remarks)].join(",");
}

interface Indexed { e: SdnEntry; norm: string; tokens: string[] }
/** Fast name matcher. Words are indexed by 2-letter pieces, so a typo in one letter still finds the name. */
export class NameMatcher {
  private readonly list: Indexed[];
  private readonly exact = new Map<string, number[]>();
  private readonly index = new Map<string, Set<number>>();
  constructor(entries: readonly SdnEntry[]) {
    this.list = entries.map((e) => { const norm = normalizeName(e.name), tokens = norm.split(" "); return { e, norm, tokens }; });
    this.list.forEach((x, i) => {
      if (!x.norm) return;
      const at = this.exact.get(x.norm); if (at) at.push(i); else this.exact.set(x.norm, [i]);
      const keys = new Set<string>();
      for (const t of x.tokens) { if (t.length <= 2) keys.add(t); else for (let k = 0; k + 1 < t.length; k++) keys.add(t.slice(k, k + 2)); }
      for (const k of keys) { const s = this.index.get(k); if (s) s.add(i); else this.index.set(k, new Set([i])); }
    });
  }
  best(name: string, threshold: number): { entry: SdnEntry; score: number } | null {
    const norm = normalizeName(name);
    if (!norm) return null;
    const same = this.exact.get(norm);
    if (same?.length) return { entry: this.list[same[0]!]!.e, score: 1 };
    const tokens = norm.split(" "), keys = new Set<string>();
    for (const t of tokens) { if (t.length <= 2) keys.add(t); else for (let k = 0; k + 1 < t.length; k++) keys.add(t.slice(k, k + 2)); }
    const cand = new Set<number>();
    for (const k of keys) for (const i of this.index.get(k) ?? []) cand.add(i);
    let best: { entry: SdnEntry; score: number } | null = null;
    // Many list names share the same words. Score each pair of words once for this check.
    const memo = new Map<string, number>();
    const jw = (a: string, b: string): number => { const k = `${a}\u0000${b}`, old = memo.get(k); if (old !== undefined) return old; const s = jaroWinkler(a, b); memo.set(k, s); return s; };
    for (const i of cand) {
      const x = this.list[i]!;
      const score = tokenScore(tokens, x.tokens, threshold, jw);
      if (score >= threshold && (!best || score > best.score)) best = { entry: x.e, score };
    }
    return best;
  }
}
