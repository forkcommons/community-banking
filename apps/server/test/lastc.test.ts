// Spanish for customers (area lastc). Static checks over the server source, so that a letter
// added later in English only fails here: every customer letter is written with its language,
// every English and Spanish pair of words has the same numbers and the same code in both, and
// the online banking words are complete in both languages.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ONLINE_WORDS } from "../../web/src/areas/onlineWords.ts";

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
      const ok = /,\s*(lang|es \? "es" : "en")\)$/.test(c.text.replace(/\s+/g, " "));
      inventory.push(`${r} ${c.text.slice(0, 40).replace(/\s+/g, " ")}`);
      if (!ok && !EXEMPT_ENGLISH.has(r)) bad.push(`${r}: ${c.text.slice(0, 60).replace(/\s+/g, " ")}`);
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
