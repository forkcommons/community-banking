// Reads and writes ACH files, the files that banks use to send transfers to each other.
// Each line has 94 letters. Lines come in groups of 10. Totals at the end prove that nothing is missing.
import { add } from "./money.ts";
import type { Cents } from "./money.ts";
import type { Day } from "./dates.ts";

export interface AchEntry { code: number; routing: string; account: string; amount: Cents; id: string; name: string; trace: string; returns?: { reason: string; trace: string } }
export interface AchBatch { company: string; companyId: string; kind: string; what: string; effective: Day; odfi: string; entries: AchEntry[] }
export interface AchFile { to: string; from: string; toName: string; fromName: string; day: Day; modifier: string; batches: AchBatch[] }
export class AchError extends Error { override name = "AchError"; }

/** Codes for money in and money out of checking (2x) and savings (3x). The codes that end in 1 and 6 are returns. */
export const isCredit = (code: number): boolean => [21, 22, 31, 32].includes(code);
export const isDebit = (code: number): boolean => [26, 27, 36, 37].includes(code);
export const RETURN_REASON: Record<string, string> = { R01: "Not enough money", R02: "Account closed", R03: "No such account", R16: "Account frozen" };

/** The amount has ten places in the file. */
export const ACH_MAX: Cents = 9_999_999_999;
export const isReturn = (code: number): boolean => [21, 26, 31, 36].includes(code);

export function routingOk(x: string): boolean {
  return /^\d{9}$/.test(x) && add([...x].map((d, i) => Number(d) * [3, 7, 1][i % 3]!)) % 10 === 0;
}
/** Adds the last digit that makes eight digits a good routing number. */
export const routing = (eight: string): string => eight + String((10 - (add([...eight].map((d, i) => Number(d) * [3, 7, 1][i % 3]!)) % 10)) % 10);

const left = (s: string, n: number): string => s.toUpperCase().replace(/[^ -~]/g, " ").slice(0, n).padEnd(n);
const zero = (x: number | string, n: number): string => { const s = String(x); if (s.length > n) throw new AchError(`"${s}" does not fit in ${n} places`); return s.padStart(n, "0"); };
const short = (d: Day): string => d.slice(2).replaceAll("-", "");
const hash = (es: readonly AchEntry[]): string => zero(String(add(es.map((e) => Number(e.routing.slice(0, 8))))).slice(-10), 10);
const sums = (es: readonly AchEntry[]): [Cents, Cents] => [add(es.filter((e) => isDebit(e.code)).map((e) => e.amount)), add(es.filter((e) => isCredit(e.code)).map((e) => e.amount))];
const count = (es: readonly AchEntry[]): number => es.length + es.filter((e) => e.returns).length;

export function writeAch(f: AchFile): string {
  const out = [`101 ${zero(f.to, 9)} ${zero(f.from, 9)}${short(f.day)}0000${f.modifier}094101${left(f.toName, 23)}${left(f.fromName, 23)}${" ".repeat(8)}`];
  f.batches.forEach((b, i) => {
    const n = zero(i + 1, 7), [debit, credit] = sums(b.entries), service = debit && credit ? 200 : debit ? 225 : 220;
    out.push(`5${service}${left(b.company, 16)}${" ".repeat(20)}${left(b.companyId, 10)}${left(b.kind, 3)}${left(b.what, 10)}${short(b.effective)}${short(b.effective)}   1${zero(b.odfi, 8)}${n}`);
    for (const e of b.entries) {
      if (!routingOk(e.routing)) throw new AchError(`"${e.routing}" is not a good routing number`);
      if (!isCredit(e.code) && !isDebit(e.code)) throw new AchError(`code ${e.code} is not supported`);
      if (!Number.isSafeInteger(e.amount) || e.amount <= 0) throw new AchError("an amount must be more than zero");
      if (e.account.length > 17) throw new AchError("an account number has at most 17 places");
      out.push(`6${e.code}${e.routing}${left(e.account, 17)}${zero(e.amount, 10)}${left(e.id, 15)}${left(e.name, 22)}  ${e.returns ? 1 : 0}${zero(e.trace, 15)}`);
      if (e.returns) out.push(`799${left(e.returns.reason, 3)}${zero(e.returns.trace, 15)}${" ".repeat(6)}${zero(e.returns.trace.slice(0, 8), 8)}${" ".repeat(44)}${zero(e.trace, 15)}`);
    }
    out.push(`8${service}${zero(count(b.entries), 6)}${hash(b.entries)}${zero(debit, 12)}${zero(credit, 12)}${left(b.companyId, 10)}${" ".repeat(25)}${zero(b.odfi, 8)}${n}`);
  });
  const all = f.batches.flatMap((b) => b.entries), [debit, credit] = sums(all), blocks = Math.ceil((out.length + 1) / 10);
  out.push(`9${zero(f.batches.length, 6)}${zero(blocks, 6)}${zero(count(all), 8)}${hash(all)}${zero(debit, 12)}${zero(credit, 12)}${" ".repeat(39)}`);
  while (out.length % 10) out.push("9".repeat(94));
  const wrong = out.find((l) => l.length !== 94);
  if (wrong) throw new AchError(`a line has ${wrong.length} letters, not 94`);
  return out.join("\n") + "\n";
}

export function readAch(text: string): AchFile {
  const lines = text.replaceAll("\r", "").split("\n").filter((l) => l !== "").map((l) => l.padEnd(94));
  const bad = (n: number, why: string): never => { throw new AchError(`Line ${n + 1}: ${why}`); };
  const whole = (s: string, n: number): number => (/^\d+$/.test(s) ? Number(s) : bad(n, `"${s}" is not a number`));
  const date = (s: string, n: number): Day => { whole(s, n); const d = `20${s.slice(0, 2)}-${s.slice(2, 4)}-${s.slice(4)}`; if (Number.isNaN(Date.parse(d))) bad(n, "bad date"); return d; };
  const head = lines[0];
  if (!head?.startsWith("101")) throw new AchError("Line 1: this is not an ACH file");
  if (lines.length % 10) throw new AchError("The file is cut off. The lines do not come in groups of 10.");
  const file: AchFile = { to: head.slice(4, 13).trim(), from: head.slice(14, 23).trim(), toName: head.slice(40, 63).trim(), fromName: head.slice(63, 86).trim(), day: date(head.slice(23, 29), 0), modifier: head[33]!, batches: [] };
  let batch: AchBatch | null = null, closed = false;
  lines.forEach((l, n) => {
    if (l.length !== 94) bad(n, `it has ${l.length} letters, not 94`);
    if (n === 0) return;
    if (closed) { if (l !== "9".repeat(94)) bad(n, "there is something after the end"); return; }
    switch (l[0]) {
      case "5":
        if (batch) bad(n, "the batch before this one has no end");
        batch = { company: l.slice(4, 20).trim(), companyId: l.slice(40, 50).trim(), kind: l.slice(50, 53), what: l.slice(53, 63).trim(), effective: date(l.slice(69, 75), n), odfi: l.slice(79, 87), entries: [] };
        break;
      case "6": {
        if (!batch) return bad(n, "this transfer is not in a batch");
        const e: AchEntry = { code: whole(l.slice(1, 3), n), routing: l.slice(3, 12), account: l.slice(12, 29).trim(), amount: whole(l.slice(29, 39), n), id: l.slice(39, 54).trim(), name: l.slice(54, 76).trim(), trace: l.slice(79, 94) };
        if (!routingOk(e.routing)) bad(n, "the routing number is wrong");
        if (!isCredit(e.code) && !isDebit(e.code)) bad(n, `code ${e.code} is not supported`);
        if (e.amount === 0) bad(n, "the amount is zero");
        if (!/^\d{15}$/.test(e.trace)) bad(n, "the trace number is wrong");
        batch.entries.push(e);
        break;
      }
      case "7": {
        const e = batch?.entries.at(-1);
        if (!e) return bad(n, "this note does not follow a transfer");
        if (l.slice(1, 3) !== "99") bad(n, "only return notes are supported");
        e.returns = { reason: l.slice(3, 6), trace: l.slice(6, 21) };
        break;
      }
      case "8": {
        if (!batch) return bad(n, "this end has no batch");
        const [d, c] = sums(batch.entries);
        if (whole(l.slice(4, 10), n) !== count(batch.entries) || l.slice(10, 20) !== hash(batch.entries) || whole(l.slice(20, 32), n) !== d || whole(l.slice(32, 44), n) !== c) bad(n, "the batch totals do not match the transfers");
        file.batches.push(batch); batch = null;
        break;
      }
      case "9": {
        if (batch) bad(n, "the last batch has no end");
        const all = file.batches.flatMap((b) => b.entries), [d, c] = sums(all);
        if (whole(l.slice(1, 7), n) !== file.batches.length || whole(l.slice(13, 21), n) !== count(all) || l.slice(21, 31) !== hash(all) || whole(l.slice(31, 43), n) !== d || whole(l.slice(43, 55), n) !== c) bad(n, "the file totals do not match");
        closed = true;
        break;
      }
      default: bad(n, "unknown kind of line");
    }
  });
  if (!closed) throw new AchError("The file has no end line.");
  for (const e of file.batches.flatMap((b) => b.entries)) if (isReturn(e.code) !== (e.returns !== undefined)) throw new AchError(`Transfer ${e.trace}: a return needs a return code and a note with the reason`);
  return file;
}
