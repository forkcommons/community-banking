// The official edit checks of both call reports, kept as data: data/call-report-051-edits.json (from the public FFIEC taxonomy)
// and data/ncua-5300-edits.json (NCUA's own list). One small reader works out their formulas. What it cannot know is "not checked", never a pass.
import { readFileSync } from "node:fs";
import type { Day } from "@cb/engine";
import type { CheckResult, FormId, LineResult } from "./form.ts";

export interface EditDef { source: string; note: string; total?: number; notHeld?: Record<string, number>; edits: [code: string, kind: "error" | "warning", formula: string, message: string, types: string][] }
const cache = new Map<FormId, EditDef>();
export function loadEdits(form: FormId): EditDef {
  let d = cache.get(form);
  if (!d) cache.set(form, d = JSON.parse(readFileSync(new URL(`../../../../../data/${form === "051" ? "call-report-051" : "ncua-5300"}-edits.json`, import.meta.url), "utf8")) as EditDef);
  return d;
}

/** undefined: a fact the program does not have. null: a number line of this report that nobody typed. "": a text or date line left blank. */
export type Value = number | string | boolean | null | undefined;
type Node = (at: Scope, back: string) => Value;
/** `get` gives the value of an item now (back "") or in an earlier quarter ("P1Q", "P2Q", "PYE", "P1Y/-06-end"). */
export interface Scope { period: Day; get: (code: string, back: string) => Value }

const TOKEN = /\s*(?:(\d+\.?\d*|\.\d+)|"([^"]*)"|cc:([A-Z0-9]+)\[(-?)([^\]]+)\]|(Context\.Period\.EndDate)|([A-Za-z_]\w*)|(<=|>=|<>|[=<>+\-*/(),]))/y;
type Tok = { k: "n" | "s" | "ref" | "end" | "w" | "o"; v: string; back?: string };
function tokens(src: string): Tok[] {
  const out: Tok[] = [], end = src.trimEnd().length;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < end) {
    const m = TOKEN.exec(src);
    if (!m) throw new Error("The formula cannot be read.");
    if (m[1] !== undefined) out.push({ k: "n", v: m[1] });
    else if (m[2] !== undefined) out.push({ k: "s", v: m[2] });
    else if (m[3] !== undefined) out.push({ k: "ref", v: m[3], back: m[5] === "P0" ? "" : m[5]!.replace("/-12-end", "E") === "P1YE" ? "PYE" : m[5]! });
    else if (m[6] !== undefined) out.push({ k: "end", v: "" });
    else if (m[7] !== undefined) out.push({ k: "w", v: m[7].toUpperCase() });
    else out.push({ k: "o", v: m[8]! });
  }
  return out;
}
const tidy = (n: number): number | undefined => (Number.isFinite(n) ? Math.round(n * 1e8) / 1e8 : undefined);
const truth = (v: Value): boolean | undefined => (v === undefined || v === null || typeof v === "string" ? undefined : !!v);
/** One false settles an "and" and one true settles an "or", even when something else is not known. */
const join = (all: boolean) => (xs: Node[]): Node => (s, b) => {
  let unknown = false;
  for (const x of xs) { const v = truth(x(s, b)); if (v === undefined) unknown = true; else if (v !== all) return !all; }
  return unknown ? undefined : all;
};
const and = join(true), or = join(false);
const num = (v: Value): number | undefined => (typeof v === "number" ? v : typeof v === "boolean" ? Number(v) : undefined);
const math = (xs: Node[], f: (...n: number[]) => number): Node => (s, b) => { const n = xs.map((x) => num(x(s, b))); return n.some((x) => x === undefined) ? undefined : tidy(f(...(n as number[]))); };
function compare(op: string, l: Node, r: Node): Node {
  return (s, back) => {
    const a = l(s, back), b = r(s, back);
    if (a === undefined || b === undefined || a === null || b === null) return undefined;
    // Against "" a line only is or is not blank. A blank date has no order against a date.
    if ((a === "" && typeof b !== "string") || (b === "" && typeof a !== "string")) return op === "=" ? false : op === "<>" ? true : undefined;
    const x = typeof a === "string" || typeof b === "string" ? String(a).toUpperCase() : Number(a), y = typeof a === "string" || typeof b === "string" ? String(b).toUpperCase() : Number(b);
    return op === "=" ? x === y : op === "<>" ? x !== y : op === "<" ? x < y : op === ">" ? x > y : op === "<=" ? x <= y : x >= y;
  };
}
const month = (d: Day): number => Number(d.slice(5, 7));

const parsed = new Map<string, Node>();
const reader = (src: string): Node => { let n = parsed.get(src); if (!n) parsed.set(src, n = parse(src)); return n; };
/** Reads one formula into a function. Throws on anything it does not know. */
export function parse(src: string): Node {
  const t = tokens(src);
  let i = 0;
  const is = (v: string): boolean => (t[i]?.k === "o" || t[i]?.k === "w") && t[i]!.v === v;
  const eat = (v: string): void => { if (!is(v)) throw new Error(`The formula needs ${v}.`); i++; };
  const level = (ops: string[], next: () => Node, make: (op: string, l: Node, r: Node) => Node): Node => {
    let l = next();
    while (ops.some(is)) { const op = t[i++]!.v; l = make(op, l, next()); }
    return l;
  };
  const expr = (): Node => level(["OR"], conj, (_, l, r) => or([l, r]));
  const conj = (): Node => level(["AND"], cmp, (_, l, r) => and([l, r]));
  const cmp = (): Node => level(["=", "<>", "<", ">", "<=", ">="], sum, compare);
  const sum = (): Node => level(["+", "-"], term, (op, l, r) => math([l, r], (a, b) => (op === "+" ? a! + b! : a! - b!)));
  const term = (): Node => level(["*", "/"], unary, (op, l, r) => math([l, r], (a, b) => (op === "*" ? a! * b! : a! / b!)));
  const unary = (): Node => (is("-") ? (i++, math([unary()], (a) => -a!)) : primary());
  const primary = (): Node => {
    const x = t[i++];
    if (!x) throw new Error("The formula stops too soon.");
    if (x.k === "n") { const n = Number(x.v); return () => n; }
    if (x.k === "s") return () => x.v;
    if (x.k === "ref") return (s, b) => s.get(x.v, x.back || b);
    if (x.k === "o" && x.v === "(") { const e = expr(); eat(")"); return e; }
    if (x.k !== "w") throw new Error("The formula cannot be read.");
    if (x.v === "TRUE" || x.v === "FALSE") { const v = x.v === "TRUE"; return () => v; }
    eat("(");
    // A("396") is an account now; A("396", 1) is the same account one quarter earlier.
    if (x.v === "A") {
      const code = t[i++]!.v, n = is(",") ? (i++, t[i++]!.v) : "";
      eat(")");
      return (s, b) => s.get(code, n ? `P${n}Q` : b);
    }
    // NCUA names the account in words inside these two: PYE("340") and ANN("340").
    if ((x.v === "PYE" || x.v === "ANN") && t[i]?.k === "s") {
      // PYE("396", 2) is the year end two years back.
      const code = t[i++]!.v, years = is(",") ? (i++, t[i++]!.v) : "";
      eat(")");
      if (x.v === "PYE") return (s) => s.get(code, `PYE${years}`);
      // Annualized: a year-to-date amount times 12 over the month of the cycle.
      return (s, b) => { const v = num(s.get(code, b)); return v === undefined ? undefined : tidy((v * 12) / month(s.period)); };
    }
    const args: Node[] = [];
    while (!is(")")) { args.push(expr()); if (is(",")) i++; }
    eat(")");
    const [a, b2, c] = args as [Node, Node, Node];
    switch (x.v) {
      case "AND": return and(args);
      case "OR": return or(args);
      case "NOT": return (s, b) => { const v = truth(a(s, b)); return v === undefined ? undefined : !v; };
      case "IF": return (s, b) => { const v = truth(a(s, b)); if (v !== undefined) return (v ? b2 : c)(s, b); const y = b2(s, b); return y === c(s, b) ? y : undefined; };
      // The second value is used when the line is left blank, as the FFIEC writes it.
      case "EXISTINGOF": return (s, b) => { const v = a(s, b); return (v === null || v === "") && b2 ? b2(s, b) : v; };
      case "EXISTSNONEMPTY": return (s, b) => { const v = a(s, b); return v === undefined || v === null ? undefined : v !== ""; };
      case "ABS": return math(args, Math.abs);
      case "TODATE": return (s, b) => { const v = a(s, b), m = /^(\d+)\/(\d+)\/(\d{4})$/.exec(String(v)); return m ? Number(m[3]) * 10000 + Number(m[1]) * 100 + Number(m[2]) : num(v); };
      case "MIN": return math(args, Math.min);
      case "MAX": return math(args, Math.max);
      case "TRUNCATE": return math(args, Math.trunc);
      case "LEN": return (s, b) => { const v = a(s, b); return v === undefined || v === null ? undefined : String(v).length; };
      case "UPPER": return (s, b) => { const v = a(s, b); return v === undefined || v === null ? v : String(v).toUpperCase(); };
      case "MONTH": case "MONTHOF": return (s) => month(s.period);
      case "YEAROF": return (s) => Number(s.period.slice(0, 4));
      case "DAYOF": return (s) => Number(s.period.slice(8));
      // A date is the number yyyymmdd, as the date lines are.
      case "CYCLEDATE": return (s) => Number(s.period.replaceAll("-", ""));
      default: throw new Error(`The formula uses ${x.v}, which this program does not know.`);
    }
  };
  // Context.Period.EndDate and CycleDate() stand only inside the date functions above.
  t.forEach((x, n) => { if (x.k === "end") t[n] = { k: "n", v: "0" }; });
  const out = expr();
  if (i !== t.length) throw new Error("The formula has more after its end.");
  return out;
}

/** A line's value as it stands on the report: the 051 in whole thousands (given in dollars), the 5300 in whole dollars, rates as fractions. */
export function sentValue(form: FormId, l: LineResult | undefined): Value {
  if (!l) return undefined;
  const words = l.unit === "text" || l.unit === "date";
  if (l.state === "unknown" || (words ? l.text == null : l.value === null)) return l.how === "typed" ? (words ? "" : null) : undefined;
  if (words) return l.unit === "date" ? Number(l.text!.replaceAll("-", "")) : l.text!;
  if (l.unit === "cents") return form === "051" ? Math.round(l.value! / 100_000) * 1000 : Math.round(l.value! / 100);
  if (l.unit === "percent") return tidy(l.value! / 100);
  return l.unit === "yesno" && form === "5300" ? (l.value ? "YES" : "NO") : l.value;
}
const quarterBack = (period: Day, back: string): Day => {
  const y = Number(period.slice(0, 4));
  const ye = /^PYE(\d*)$/.exec(back);
  if (ye) return `${y - Number(ye[1] || 1)}-12-31`;
  if (back === "P1Y/-06-end") return `${y - 1}-06-30`;
  const q = y * 4 + Number(period.slice(5, 7)) / 3 - 1 - Number(/^P(\d+)Q$/.exec(back)![1]);
  return `${Math.floor(q / 4)}-${["03-31", "06-30", "09-30", "12-31"][q % 4]!}`;
};

/** The items a formula names, each with the quarter it asks about. */
function named(formula: string): [code: string, back: string][] {
  const out = new Map<string, [string, string]>(), put = (c: string, back: string): void => { out.set(`${c} ${back}`, [c, back]); };
  for (const t of tokens(formula)) if (t.k === "ref") put(t.v, t.back!);
  for (const m of formula.matchAll(/\b(A|PYE|ANN)\(\s*"([A-Z0-9]+)"\s*(?:,\s*(\d+))?/g)) put(m[2]!, m[1] === "PYE" ? `PYE${m[3] ?? ""}` : m[3] ? `P${m[3]}Q` : "");
  return [...out.values()];
}

/**
 * Runs every check of the list. A failed check and a warning to explain each get their own row, then one row counts them all.
 * `earlier` holds the lines of the signed reports of earlier quarters.
 */
export function officialChecks(form: FormId, period: Day, map: Record<string, LineResult>, earlier: Map<Day, Record<string, LineResult>>, charter: string | null = null): CheckResult[] {
  const get = (code: string, back: string): Value => {
    const v = sentValue(form, (back ? earlier.get(quarterBack(period, back)) : map)?.[form === "051" ? `${code.slice(0, 4)} ${code.slice(4)}` : code]);
    // RCFD, RCFN and the like are consolidated items of the FFIEC 031. A 051 has none, so ExistingOf takes its second value.
    if (form === "051" && code.startsWith("RCF")) return null;
    // RIAD 9106 is the date of push-down accounting. A bank that had none leaves it blank, and the checks read that as 0.
    return form === "051" && code === "RIAD9106" && (v === null || v === "") ? 0 : v;
  };
  const out: CheckResult[] = [];
  let passed = 0, failed = 0, warned = 0, unknown = 0;
  for (const [code, kind, formula, message, types] of loadEdits(form).edits) {
    let v: boolean | undefined;
    // Some NCUA checks are for one kind of charter. One for another kind does not apply; with no kind recorded it cannot be run.
    if (types && charter && !types.split("_").includes(charter)) continue;
    try { v = types && !charter ? undefined : truth(reader(formula)({ period, get }, "")); } catch { v = undefined; }
    if (v === undefined) { unknown++; continue; }
    // NCUA writes what is wrong; the FFIEC writes what must be right.
    if (v === (form === "051")) { passed++; continue; }
    if (kind === "error") failed++; else warned++;
    // The figures the check names. An explanation or a pass by hand counts for these figures only.
    const basis = JSON.stringify([message, ...named(formula).map(([c, back]) => [c, back, get(c, back) ?? null])]);
    out.push({ id: code, name: `Official check ${code}${kind === "warning" ? " (warning)" : ""}`, pass: false, text: message, basis, ...(kind === "warning" ? { kind } : {}) });
  }
  out.push({ id: "official-edits", name: `The official ${form === "051" ? "FFIEC 051" : "NCUA 5300"} checks on lines of this report`, pass: failed + warned ? false : unknown ? null : true, result: failed + warned || unknown ? `${failed + warned} failed, ${unknown} not checked` : "OK", kind: "summary", text: `${passed} passed, ${failed} not passed, ${warned} warnings to explain, ${unknown} not checked (a value, a signed earlier quarter or the kind of charter is not known).` });
  return out;
}

interface Explanations { labels: Record<string, string>; codes: Record<string, string> }
let explanations: Explanations | null = null;
export const loadExplanations = (): Explanations => (explanations ??= JSON.parse(readFileSync(new URL("../../../../../data/call-report-051-explanations.json", import.meta.url), "utf8")) as Explanations);

interface Taxonomy { periods: Record<Day, { schema: string; namespace: string }>; concepts: Record<string, [type: string, period: "instant" | "duration"]> }
let taxonomy: Taxonomy | null = null;
const xbrlFacts = (): Taxonomy => (taxonomy ??= JSON.parse(readFileSync(new URL("../../../../../data/call-report-051-xbrl.json", import.meta.url), "utf8")) as Taxonomy);
/** The program holds the public FFIEC 051 taxonomy for some quarters only. */
export const hasTaxonomy = (form: FormId, period: Day): boolean => form === "051" && period in xbrlFacts().periods;

const xml = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
/**
 * An XBRL instance of a 051 draft by the CDR Interchange Specification: money in dollars (rounded to thousands), rates as fractions,
 * one context for a day and one for the year so far. A line that is not known is left out. The bank is made up, so it has no RSSD number.
 */
export function draftXbrl(period: Day, lines: LineResult[], checks: CheckResult[] = []): string | null {
  const t = xbrlFacts(), tax = t.periods[period];
  if (!tax) return null;
  const rssd = "STAND-IN-000000", ci = `CI_${rssd}_${period}`, cd = `CD_${rssd}_${period}`;
  const facts = lines.flatMap((l) => {
    const name = l.code.replace(" ", ""), c = t.concepts[name], v = sentValue("051", l);
    if (!c || v === undefined || v === null || v === "") return [];
    const [type, when] = c, context = `contextRef="${when === "duration" ? cd : ci}"`;
    const [attrs, value] = type === "boolean" ? ["", v ? "true" : "false"] : type === "string" ? ["", xml(String(v))]
      : /monetary/i.test(type) ? [' unitRef="USD" decimals="0"', String(v)] : type === "pure" ? [' unitRef="PURE" decimals="8"', String(v)] : [' unitRef="NON-MONETARY" decimals="0"', String(v)];
    return [`  <cc:${name} ${context}${attrs}>${value}</cc:${name}>`];
  });
  // CDR Interchange Specification 2.14: every failed quality check carries an explanation code and its text in the file.
  const { codes } = loadExplanations();
  const told = checks.flatMap((k) => {
    if (k.kind !== "warning" || k.hand?.how !== "explained" || !codes[k.id]) return [];
    const code = k.hand.code ?? Number(codes[k.id]!.at(-1));
    return [`  <ffiec051:${k.id}_ExplanationCode contextRef="${ci}" unitRef="NON-MONETARY" decimals="0">${code}</ffiec051:${k.id}_ExplanationCode>`, `  <ffiec051:${k.id}_ExplanationText contextRef="${ci}">${xml(k.hand.note)}</ffiec051:${k.id}_ExplanationText>`];
  });
  const context = (id: string, when: string): string => `  <context id="${id}"><entity><identifier scheme="https://www.cdr.ffiec.gov/cdr">${rssd}</identifier></entity><period>${when}</period></context>`;
  return ['<?xml version="1.0" encoding="utf-8"?>',
    "<!-- A draft of a made-up bank. It is not a filing, and no XBRL checker or the CDR has read it. -->",
    "<!-- The identifier STAND-IN-000000 is a stand-in, not a real RSSD number. -->",
    "<!-- The FDIC certificate number (RSSD9050) is made up too, not a real one. -->",
    `<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:link="http://www.xbrl.org/2003/linkbase" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:iso4217="http://www.xbrl.org/2003/iso4217" xmlns:ffieci="https://www.cdr.ffiec.gov/cdr" xmlns:cc="https://www.cdr.ffiec.gov/xbrl/call/concepts" xmlns:ffiec051="${tax.namespace}">`,
    `  <link:schemaRef xlink:type="simple" xlink:href="${tax.schema}"/>`,
    '  <link:schemaRef xlink:type="simple" xlink:href="concepts.xsd"/>',
    context(ci, `<instant>${period}</instant>`),
    context(cd, `<startDate>${period.slice(0, 4)}-01-01</startDate><endDate>${period}</endDate>`),
    '  <unit id="USD"><measure>iso4217:USD</measure></unit>',
    '  <unit id="PURE"><measure>pure</measure></unit>',
    '  <unit id="NON-MONETARY"><measure>ffieci:nonMonetary</measure></unit>',
    ...facts,
    ...told,
    "</xbrl>", ""].join("\n");
}
