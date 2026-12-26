// Spanish for customers (area lastc). Static checks over the server source, so that a letter
// added later in English only fails here: every customer letter is written with its language,
// every English and Spanish pair of words has the same numbers and the same code in both, and
// the online banking words are complete in both languages.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { one } from "../src/db.ts";
import { UNCHECKED } from "../src/areas/letters/core.ts";
import { ONLINE_WORDS } from "../../web/src/areas/onlineWords.ts";
import { bank, customer, loan, ok, open, until } from "./helpers.ts";
import { SAME, spanishLetters, wrong } from "./spanish.ts";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}
const rel = (p: string): string => relative(SRC, p).split("\\").join("/");

/** The text of a call `name(`...`)` with its top-level arguments. Skips strings, template text and comments. */
function callsOf(src: string, name: RegExp): { at: number; text: string; args: string[] }[] {
  const out: { at: number; text: string; args: string[] }[] = [];
  const re = new RegExp(`(?<![\\w.])(${name.source})\\(`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const start = m.index + m[0].length;
    let depth = 1, i = start, mode: "code" | "dq" | "sq" | "tpl" = "code", arg = "";
    const args: string[] = [];
    for (; i < src.length && depth > 0; i++) {
      const ch = src[i]!;
      if (mode === "code") {
        if (ch === "/" && src[i + 1] === "/") { const nl = src.indexOf("\n", i); i = nl < 0 ? src.length : nl - 1; continue; }
        if (ch === '"') mode = "dq";
        else if (ch === "'") mode = "sq";
        else if (ch === "`") mode = "tpl";
        else if (ch === "(" || ch === "[" || ch === "{") depth++;
        else if (ch === ")" || ch === "]" || ch === "}") { depth--; if (depth === 0) break; }
        else if (ch === "," && depth === 1) { args.push(arg.trim()); arg = ""; continue; }
      } else if (mode === "dq" || mode === "sq") {
        if (ch === "\\") { arg += ch + src[i + 1]!; i++; continue; }
        if ((mode === "dq" && ch === '"') || (mode === "sq" && ch === "'")) mode = "code";
      } else if (ch === "\\") { arg += ch + src[i + 1]!; i++; continue; } else if (ch === "`") mode = "code";
      arg += ch;
    }
    if (arg.trim()) args.push(arg.trim());
    out.push({ at: m.index, text: src.slice(m.index, i + 1), args });
    re.lastIndex = start;
  }
  return out;
}

/** The parts of a string or template literal: the code inside `${...}` (braces may nest) and the plain text. */
function parts(lit: string): { code: string[]; text: string } {
  if (!lit.startsWith("`")) return { code: [], text: lit.slice(1, -1) };
  const code: string[] = [];
  let text = "";
  for (let i = 1; i < lit.length - 1; i++) {
    if (lit[i] === "$" && lit[i + 1] === "{") {
      let depth = 1, j = i + 2;
      for (; j < lit.length - 1 && depth > 0; j++) { if (lit[j] === "{") depth++; else if (lit[j] === "}") depth--; }
      code.push(lit.slice(i + 2, j - 1).trim());
      text += " ";
      i = j - 1;
    } else text += lit[i];
  }
  return { code, text };
}
/** The code of an expression with the words taken out: quoted text and template text are removed, the code inside them stays. */
function codeOf(expr: string): string {
  let out = "", i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === '"' || ch === "'") { i++; while (i < expr.length && expr[i] !== ch) i += expr[i] === "\\" ? 2 : 1; i++; out += '""'; continue; }
    if (ch === "`") {
      i++;
      while (i < expr.length && expr[i] !== "`") {
        if (expr[i] === "$" && expr[i + 1] === "{") {
          let d = 1, j = i + 2;
          for (; j < expr.length && d > 0; j++) { if (expr[j] === "{") d++; else if (expr[j] === "}") d--; }
          out += "${" + codeOf(expr.slice(i + 2, j - 1)) + "}";
          i = j;
          continue;
        }
        i++;
      }
      i++; out += "``"; continue;
    }
    out += ch; i++;
  }
  return out.replace(/\s+/g, "");
}
const numbersOf = (s: string): string[] => (s.match(/\d+(?:[.,]\d+)*/g) ?? []).sort();

const EXEMPT_ENGLISH = new Set(["areas/letters.ts"]); // a staff person types the words of this letter, so there is no language to choose

test("every customer letter is written with the customer's language", () => {
  const inventory: string[] = [];
  const bad: string[] = [];
  for (const f of files(SRC)) {
    const r = rel(f);
    if (r === "shared.ts" || r === "areas/letters/core.ts" || r === "loans.ts") continue; // the helper itself, and letters to other banks (customer null)
    const src = readFileSync(f, "utf8");
    for (const c of callsOf(src, /write|writeBy/)) {
      if (!/^write(By)?\(c,/.test(c.text)) continue;
      // The letter is built from the language, so that its English words can be kept too.
      const good = /,\s*lang\)$/.test(c.text.replace(/\s+/g, " ")) && /^(async )?\(/.test(c.args[1] ?? "");
      inventory.push(`${r} ${c.text.slice(0, 40).replace(/\s+/g, " ")}`);
      if (!good && !EXEMPT_ENGLISH.has(r)) bad.push(`${r}: ${c.text.slice(0, 60).replace(/\s+/g, " ")}`);
    }
    for (const c of callsOf(src, /addLetter/)) if (!/addLetter\(c, \{ customer: null/.test(c.text)) bad.push(`${r}: addLetter without a language: ${c.text.slice(0, 60)}`);
  }
  assert.ok(inventory.length > 40, `expected many letter calls, found ${inventory.length}`);
  assert.deepEqual(bad, []);
});

test("each English and Spanish pair of words has the same numbers and the same code in both", () => {
  const bad: string[] = [];
  let pairs = 0;
  for (const f of files(SRC)) {
    const src = readFileSync(f, "utf8");
    for (const c of [...callsOf(src, /T|P/)]) {
      // P(lang, en, es) has the language first; T(en, es) does not.
      const isP = /^P\(/.test(c.text);
      const [en, es] = isP ? [c.args[1], c.args[2]] : [c.args[0], c.args[1]];
      if (!en || !es || !/^["'`]/.test(en) || !/^["'`]/.test(es)) continue;
      pairs++;
      const a = parts(en), b = parts(es);
      if (JSON.stringify(a.code.map(codeOf).sort()) !== JSON.stringify(b.code.map(codeOf).sort())) bad.push(`${rel(f)}: code differs: ${en.slice(0, 50)}`);
      if (JSON.stringify(numbersOf(a.text)) !== JSON.stringify(numbersOf(b.text))) bad.push(`${rel(f)}: numbers differ: ${en.slice(0, 50)}`);
    }
  }
  assert.ok(pairs > 100, `expected many word pairs, found ${pairs}`);
  assert.deepEqual(bad, []);
});

test("every online banking word is in both English and Spanish, and none is empty", () => {
  const missing: string[] = [];
  for (const [key, pair] of Object.entries(ONLINE_WORDS)) {
    if (!pair.en || !pair.es) missing.push(key);
    const letters = pair.en.replace(/\{[^}]*\}/g, "").replace(/[^A-Za-z]/g, "");
    if (pair.en === pair.es && key !== "spanish" && key !== "english" && letters !== "") missing.push(`${key} (same in both)`);
  }
  assert.ok(Object.keys(ONLINE_WORDS).length > 60, "the word file is too short");
  assert.deepEqual(missing, []);
});

test("each Spanish letter keeps its English words: they differ, no English is left, and the numbers are the same", async () => {
  const b = await bank("lastces", "bank", "2026-11-02");
  try {
    // Every customer of this bank chose Spanish.
    await b.pool.query("create function all_es() returns trigger language plpgsql as $$ begin insert into letter_pref (customer, language) values (new.id, 'es'); return null; end $$");
    await b.pool.query("create trigger all_es after insert on customer for each row execute function all_es()");
    const person = async (name: string, tax: string): Promise<string> => {
      const c = await customer(b, name, "person", { taxId: tax, born: "1980-02-03", address: "5 Elm Street", phone: "303-555-0111" });
      await ok(b, "teller", "id.check", { customer: c, kind: "license", number: "D1234567", place: "Colorado", method: "saw the paper", result: "passed", expires: "2031-01-01" });
      return c;
    };
    const ann = await person("Ann Applegate", "900111111"), acct = await open(b, ann, "checking", 5_000_000);
    await open(b, ann, "cd12", 100_000);
    const late = await loan(b, ann); await ok(b, "lender", "loan.fund", { loan: late, to: acct });
    const paper = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: ann, purpose: "Truck", amount: 2_000_000, rate: "7", count: 48, dueDay: 1 })).loan;
    await ok(b, "lender", "app.incomplete", { loan: paper, need: ["income", "debts"], days: 30 });
    const counter = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: ann, purpose: "Boat", amount: 2_000_000, rate: "7", count: 48, dueDay: 1 })).loan;
    await ok(b, "boss", "app.counter", { loan: counter, amount: 1_000_000, rate: "8", count: 36, reasons: ["income-low"] });
    const no = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: ann, purpose: "Barn", amount: 2_000_000, rate: "7", count: 48, dueDay: 1 })).loan;
    await ok(b, "boss", "loan.decide", { loan: no, yes: false, why: "Not enough income", reasons: ["income-low"] });
    await ok(b, "teller", "loan.payoffLetter", { loan: late, on: "2026-11-09" });
    await ok(b, "teller", "online.invite", { customer: ann });
    await ok(b, "teller", "stop.add", { deposit: acct, kind: "ach", company: "Water Works", amount: 5_000, reason: "Stopped", written: false });
    await ok(b, "teller", "checkbook.order", { deposit: acct, first: 1001, last: 1100 });
    await ok(b, "teller", "check.in", { deposit: acct, amount: 900_000 });
    await until(b, "2027-02-05");
    await ok(b, "lender", "collect.cure", { loan: late });
    const all = await spanishLetters(b.pool), kinds = [...new Set(all.map((l) => l.kind))].sort();
    assert.deepEqual(all.flatMap((p) => wrong(p, UNCHECKED, [...SAME, b.cfg.name])), []);
    for (const k of ["no-letter", "counteroffer", "incomplete", "note", "payoff", "online-code", "stop", "checkbook", "collect", "cure", "bill"]) assert.ok(kinds.includes(k), `no ${k} letter in ${kinds.join(", ")}`);
    // No Spanish letter is without its English words, and the English letters of denial are as before: no draft line.
    assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from letter_info where lang = 'es' and en_body is null and letter in (select id from letter where kind <> 'general')"))!.n, 0);
    assert.ok(!all.some((l) => (l.kind === "no-letter" || l.kind === "counteroffer") && /PRACTICE DRAFT/.test(l.en_body)));
    console.log(`Spanish letters compared: ${all.length}, kinds: ${kinds.join(", ")}`);
  } finally { await b.pool.end(); }
});

// The screens are React files that Node cannot run, so their markup is walked as text: a form field without a label,
// a table without a name, or a button with nothing to read, fails here.
interface Tag { name: string; attrs: string; closing: boolean; selfClosing: boolean; end: number; start: number }
function tags(src: string): Tag[] {
  const out: Tag[] = [];
  for (const m of src.matchAll(/<(\/?)(label|input|select|textarea|table|button|caption)(?=[\s>/])/g)) {
    let i = m.index + m[0].length, depth = 0, quote = "";
    for (; i < src.length; i++) {
      const c = src[i]!;
      if (quote) { if (c === quote && src[i - 1] !== "\\") quote = ""; continue; }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && !depth) break;
    }
    const attrs = src.slice(m.index + m[0].length, i);
    out.push({ name: m[2]!, attrs, closing: m[1] === "/", selfClosing: attrs.endsWith("/"), start: m.index, end: i + 1 });
  }
  return out;
}
test("every form field has a label, every table a name, and every button something to read", () => {
  const web = join(SRC, "../../web/src"), bad: string[] = [];
  let fields = 0;
  for (const f of readdirSync(web, { recursive: true }) as string[]) {
    if (!f.endsWith(".tsx")) continue;
    const src = readFileSync(join(web, f), "utf8"), all = tags(src);
    let inLabel = 0;
    all.forEach((t, i) => {
      const at = (): string => `${f}:${src.slice(0, t.start).split("\n").length} <${t.name}>`;
      if (t.name === "label") { if (!t.selfClosing) inLabel += t.closing ? -1 : 1; return; }
      if (t.closing) return;
      if (["input", "select", "textarea"].includes(t.name)) { fields++; const id = /(?:^|\s)id=(\{[^}]*\}|"[^"]*")/.exec(t.attrs)?.[1];
        if (!inLabel && !/aria-label=/.test(t.attrs) && !(id && src.includes(`htmlFor=${id}`))) bad.push(`${at()} has no label`); }
      if (t.name === "table" && !/aria-label=/.test(t.attrs) && all[i + 1]?.name !== "caption") bad.push(`${at()} has no name`);
      if (t.name === "button" && !/aria-label=/.test(t.attrs)) {
        const close = all.slice(i + 1).find((x) => x.name === "button" && x.closing);
        if (t.selfClosing || !close || !src.slice(t.end, close.start).trim()) bad.push(`${at()} has nothing to read`);
      }
    });
  }
  assert.ok(fields > 20, `only ${fields} fields seen`);
  assert.deepEqual(bad, []);
});

test("the screens say their language, have a way past the list of pages, and tell which of like buttons is which", () => {
  const web = join(SRC, "../../web/src"), online = readFileSync(join(web, "areas/online.tsx"), "utf8"), main = readFileSync(join(web, "main.tsx"), "utf8");
  for (const src of [online, main]) assert.match(src, /className="skip"/);
  assert.match(online, /documentElement\.lang = "en"/, "the page stays Spanish after the customer's side is left");
  assert.doesNotMatch(online, /className="paper" lang=\{lang\}/, "a letter is in its own language, not the screen's");
  assert.match(online, /a\.balance < 0 && <small/, "'below zero' only when the balance is below zero");
  // Each button that is repeated in a list says which one it is.
  for (const key of ["openStatement", "openLetter", "removeName", "lockCard", "unlockCard", "frontOf", "backOf", "sayYesTo", "sayNoTo"]) assert.ok(online.includes(`w("${key}"`), key);
});

test("the Spanish wording repairs of the review stay", () => {
  const src = (f: string): string => readFileSync(join(SRC, "areas", f), "utf8"), all = ["origination.ts", "origination/papers.ts", "loancare/collect.ts", "checks.ts", "customers/orders.ts"].map(src).join("\n");
  for (const gone of [/envíelo antes del/, /confírmela por escrito antes del/, /antes de la última fecha para pagar/, /Se le entregó el/, /un reclamo sobre su casa/, /Aviso del derecho a corregir/, /después de lo más tarde de/]) assert.doesNotMatch(all, gone);
  assert.doesNotMatch(src("loancare/collect.ts"), /^\s*"Questions\? Call /m);
});
