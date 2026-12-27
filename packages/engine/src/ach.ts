// Reads and writes ACH files, the files that banks use to send transfers to each other.
// Each line has 94 letters. Lines come in groups of 10. Totals at the end prove that nothing is missing.
import { add } from "./money.ts";
import type { Cents } from "./money.ts";
import type { Day } from "./dates.ts";

/** `notes` are payment notes (addenda 05). `returns` is a return (99). `change` is a notice of change (98). `bad` says why this one entry cannot be used. */
export interface AchEntry { code: number; routing: string; account: string; amount: Cents; id: string; name: string; trace: string; notes?: string[]; returns?: { reason: string; trace: string }; change?: { code: string; trace: string; data: string }; bad?: string; badAddenda?: number }
export interface AchBatch { company: string; companyId: string; kind: string; what: string; effective: Day; odfi: string; entries: AchEntry[] }
export interface AchFile { to: string; from: string; toName: string; fromName: string; day: Day; modifier: string; batches: AchBatch[] }
export class AchError extends Error { override name = "AchError"; }

/** The second digit of a code says the way: 1 to 4 is money in, 6 to 9 is money out. 2x is checking, 3x is savings. */
export const isCredit = (code: number): boolean => code % 10 >= 1 && code % 10 <= 4;
export const isDebit = (code: number): boolean => code % 10 >= 6;
/** A prenote is a test entry with no money. */
export const isPrenote = (code: number): boolean => [23, 28, 33, 38].includes(code);
/** No money, only a payment note. */
export const isNoteOnly = (code: number): boolean => [24, 29, 34, 39].includes(code);
const KNOWN = [21, 22, 23, 24, 26, 27, 28, 29, 31, 32, 33, 34, 36, 37, 38, 39];
/** The return code that answers a code. */
export const returnCode = (code: number): number => Math.floor(code / 10) * 10 + (isCredit(code) ? 1 : 6);
/** The code of a prenote for checking or savings. */
export const prenoteCode = (code: number): number => Math.floor(code / 10) * 10 + (isCredit(code) ? 3 : 8);

/** `days` is how long the bank that received has. "bank" days are days that banks work. 0 means that no time limit applies here. "file" goes back with the next file; the Fed or the bank that received uses these for faults in the file. */
export interface ReturnReason { code: string; name: string; days: number; count: "bank" | "calendar" | "file" }
const two = (code: string, name: string): ReturnReason => ({ code, name, days: 2, count: "bank" }), sixty = (code: string, name: string): ReturnReason => ({ code, name, days: 60, count: "calendar" }), next = (code: string, name: string): ReturnReason => ({ code, name, days: 0, count: "file" });
export const RETURN_REASONS: readonly ReturnReason[] = [
  two("R01", "Not enough money"), two("R02", "Account closed"), two("R03", "No such account"), two("R04", "The account number is not possible"),
  sixty("R05", "A business debit to a person's account that was not allowed"), { code: "R06", name: "The sending bank asked for it back", days: 0, count: "bank" },
  sixty("R07", "The customer took back the permission"), two("R08", "The customer stopped this payment"), two("R09", "The money is not collected yet"),
  sixty("R10", "The customer says: I did not allow this"), sixty("R11", "Allowed, but not in this way (wrong amount or day)"), two("R12", "The account moved to another bank"),
  two("R13", "Wrong routing number"), two("R14", "The person who managed the money for another has died"), two("R15", "The account owner has died"),
  two("R16", "Account frozen"), two("R17", "The entry has an error"), two("R20", "This kind of account cannot take transfers"),
  two("R21", "The company ID is not valid"), two("R22", "The person's ID is not valid"),
  { code: "R23", name: "The receiver refuses the money", days: 0, count: "bank" }, two("R24", "The same entry came twice"), two("R29", "A business says: we did not allow this"), { code: "R31", name: "The sending bank agrees to take it back", days: 0, count: "bank" },
  sixty("R33", "A check that was turned into an entry is sent back"), sixty("R37", "The paper check was already paid another way"),
  sixty("R38", "A stop payment was placed on the paper check"), two("R39", "The paper check used for this entry is not valid"),
  next("R18", "The settlement day in the file is not possible"), next("R19", "The amount field has an error"), next("R25", "The payment note has an error"), next("R26", "A field that must be there is empty or wrong"),
  next("R27", "The trace number has an error"), next("R28", "The check digit of the routing number is wrong"), next("R30", "The bank that received does not take part in check truncation"), next("R32", "The bank that received cannot settle the entry"),
  next("R34", "A regulator limits what the bank that received may do"), next("R35", "Debits are not allowed for this kind of entry"), next("R36", "Credits are not allowed for this kind of entry"),
];
// Codes and time limits of the two steps after a return: https://www.moderntreasury.com/learn/ach-return-code-reference
/** The sending bank says that a return was wrong. */
export const DISHONOR_REASONS: readonly (readonly [string, string])[] = [
  ["R61", "The return went to the wrong bank"], ["R62", "It returns a reversal or a debit made in error"], ["R67", "The same return came twice"],
  ["R68", "The return came too late"], ["R69", "A field in the return is wrong"], ["R70", "This return was not allowed, or we did not ask for it"],
];
/** The bank that sent the return says that it was right after all. */
export const CONTEST_REASONS: readonly (readonly [string, string])[] = [
  ["R71", "The refusal of the return went to the wrong bank"], ["R72", "The refusal of the return came too late"], ["R73", "The return was on time"],
  ["R74", "The return is now corrected"], ["R75", "The return was not a second copy"], ["R76", "The return had no errors"], ["R77", "We do not accept the refusal of code R62"],
];
export const RETURN_REASON: Record<string, string> = Object.fromEntries([...RETURN_REASONS.map((r) => [r.code, r.name]), ...DISHONOR_REASONS, ...CONTEST_REASONS]);
export const CHANGE_CODES: Record<string, string> = {
  C01: "Wrong account number", C02: "Wrong routing number", C03: "Wrong routing number and account number", C04: "Wrong name", C05: "Wrong kind of account (checking or savings)",
  C06: "Wrong account number and kind", C07: "Wrong routing number, account number and kind", C08: "Wrong routing number of a foreign payment", C09: "Wrong ID number",
};
export interface Fix { routing?: string; account?: string; code?: number }
/** The corrected facts, in the places that the notice of change uses (29 letters). */
export function changeData(change: string, f: Required<Fix>): string {
  const acct = f.account.padEnd(17), code = String(f.code);
  const by: Record<string, string> = { C01: acct, C02: f.routing, C03: f.routing + "   " + acct, C05: code, C06: acct + "   " + code, C07: f.routing + acct + code };
  return (by[change] ?? "").padEnd(29).slice(0, 29);
}
export function readChange(change: string, data: string): Fix {
  const d = data.padEnd(29), t = (a: number, b: number): string => d.slice(a, b).trim();
  const x: Record<string, Fix> = { C01: { account: t(0, 17) }, C02: { routing: t(0, 9) }, C03: { routing: t(0, 9), account: t(12, 29) }, C05: { code: Number(t(0, 2)) }, C06: { account: t(0, 17), code: Number(t(20, 22)) }, C07: { routing: t(0, 9), account: t(9, 26), code: Number(t(26, 28)) } };
  const f = x[change] ?? {};
  if (f.routing !== undefined && !routingOk(f.routing)) delete f.routing;
  if (f.code !== undefined && ![22, 27, 32, 37].includes(f.code)) delete f.code;
  if (f.account === "") delete f.account;
  return f;
}

export interface CsvLine { name: string; routing: string; account: string; type: "checking" | "savings"; amount: Cents }
/** A company's list: name,routing,account,checking or savings,amount. A first line with these headings is skipped. */
export function readCsv(text: string): CsvLine[] {
  const rows = text.replaceAll("\r", "").split("\n").map((l, i) => ({ l: l.trim(), n: i + 1 })).filter((x) => x.l !== "");
  if (/^name\s*,/i.test(rows[0]?.l ?? "")) rows.shift();
  if (!rows.length) throw new AchError("The list is empty.");
  if (rows.length > 2000) throw new AchError("A list can have at most 2,000 lines.");
  return rows.map(({ l, n }) => {
    const bad = (why: string): never => { throw new AchError(`Line ${n}: ${why}`); };
    const f = l.split(",").map((x) => x.trim());
    if (f.length !== 5) bad("write five things with commas between: name, routing number, account number, checking or savings, amount. Write amounts without commas.");
    const [name, r, account, type, amount] = f as [string, string, string, string, string];
    if (!name || name.length > 22) bad("the name must have 1 to 22 letters.");
    if (!routingOk(r)) bad("that is not a good routing number.");
    if (!/^[0-9A-Za-z-]{1,17}$/.test(account)) bad("the account number is not good.");
    const kind = type.toLowerCase();
    if (kind !== "checking" && kind !== "savings") bad("write checking or savings.");
    const m = /^(\d{1,8})(\.(\d\d))?$/.exec(amount);
    const cents = m ? Number(m[1]) * 100 + Number(m[3] ?? 0) : 0;
    if (!cents) bad("the amount must be like 1250.00 and more than zero.");
    return { name, routing: r, account, type: kind as CsvLine["type"], amount: cents };
  });
}

/** The amount has ten places in the file. */
export const ACH_MAX: Cents = 9_999_999_999;
export const isReturn = (code: number): boolean => [21, 26, 31, 36].includes(code);
const addenda = (e: AchEntry): number => (e.notes?.length ?? 0) + (e.returns ? 1 : 0) + (e.change ? 1 : 0);
const readAddenda = (es: readonly AchEntry[]): number => es.length + es.reduce((n, e) => n + addenda(e) + (e.badAddenda ?? 0), 0);

export function routingOk(x: string): boolean {
  return /^\d{9}$/.test(x) && add([...x].map((d, i) => Number(d) * [3, 7, 1][i % 3]!)) % 10 === 0;
}
/** Adds the last digit that makes eight digits a good routing number. */
export const routing = (eight: string): string => eight + String((10 - (add([...eight].map((d, i) => Number(d) * [3, 7, 1][i % 3]!)) % 10)) % 10);

const left = (s: string, n: number): string => s.toUpperCase().replace(/[^ -~]/g, " ").slice(0, n).padEnd(n);
const zero = (x: number | string, n: number): string => { const s = String(x); if (s.length > n) throw new AchError(`"${s}" does not fit in ${n} places`); return s.padStart(n, "0"); };
const short = (d: Day): string => d.slice(2).replaceAll("-", "");
const hash = (es: readonly AchEntry[]): string => zero(String(add(es.map((e) => Number(e.routing.slice(0, 8)) || 0))).slice(-10), 10);
const sums = (es: readonly AchEntry[]): [Cents, Cents] => [add(es.filter((e) => isDebit(e.code)).map((e) => e.amount)), add(es.filter((e) => isCredit(e.code)).map((e) => e.amount))];
const count = (es: readonly AchEntry[]): number => es.length + add(es.map(addenda));

export function writeAch(f: AchFile): string {
  const out = [`101 ${zero(f.to, 9)} ${zero(f.from, 9)}${short(f.day)}0000${f.modifier}094101${left(f.toName, 23)}${left(f.fromName, 23)}${" ".repeat(8)}`];
  f.batches.forEach((b, i) => {
    const n = zero(i + 1, 7), [debit, credit] = sums(b.entries), service = debit && credit ? 200 : debit ? 225 : 220;
    out.push(`5${service}${left(b.company, 16)}${" ".repeat(20)}${left(b.companyId, 10)}${left(b.kind, 3)}${left(b.what, 10)}${short(b.effective)}${short(b.effective)}   1${zero(b.odfi, 8)}${n}`);
    for (const e of b.entries) {
      if (!routingOk(e.routing)) throw new AchError(`"${e.routing}" is not a good routing number`);
      if (!KNOWN.includes(e.code)) throw new AchError(`code ${e.code} is not supported`);
      const none = isPrenote(e.code) || isNoteOnly(e.code) || e.returns !== undefined || e.change !== undefined;
      if (!Number.isSafeInteger(e.amount) || e.amount < 0 || (e.amount === 0 && !none)) throw new AchError("an amount must be more than zero");
      if (e.account.length > 17) throw new AchError("an account number has at most 17 places");
      out.push(`6${e.code}${e.routing}${left(e.account, 17)}${zero(e.amount, 10)}${left(e.id, 15)}${left(e.name, 22)}  ${addenda(e) ? 1 : 0}${zero(e.trace, 15)}`);
      e.notes?.forEach((x, k) => out.push(`705${left(x, 80)}${zero(k + 1, 4)}${zero(e.trace.slice(-7), 7)}`));
      if (e.returns) out.push(`799${left(e.returns.reason, 3)}${zero(e.returns.trace, 15)}${" ".repeat(6)}${zero(e.returns.trace.slice(0, 8), 8)}${" ".repeat(44)}${zero(e.trace, 15)}`);
      if (e.change) out.push(`798${left(e.change.code, 3)}${zero(e.change.trace, 15)}${" ".repeat(6)}${zero(e.change.trace.slice(0, 8), 8)}${left(e.change.data, 29)}${" ".repeat(15)}${zero(e.trace, 15)}`);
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
        if (!/^\d{15}$/.test(e.trace)) bad(n, "the trace number is wrong");
        // One strange entry gets its own result. It does not stop the others.
        if (!routingOk(e.routing)) e.bad = "The routing number is wrong";
        else if (!KNOWN.includes(e.code)) e.bad = `We do not handle code ${e.code}`;
        batch.entries.push(e);
        break;
      }
      case "7": {
        const e = batch?.entries.at(-1);
        if (!e) return bad(n, "this note does not follow a transfer");
        const type = l.slice(1, 3);
        if (type === "99") e.returns = { reason: l.slice(3, 6), trace: l.slice(6, 21) };
        else if (type === "98") e.change = { code: l.slice(3, 6), trace: l.slice(6, 21), data: l.slice(35, 64).trimEnd() };
        else if (type === "05") (e.notes ??= []).push(l.slice(3, 83).trimEnd());
        else { e.bad ??= `We do not handle addenda of kind ${type}`; e.badAddenda = (e.badAddenda ?? 0) + 1; }
        break;
      }
      case "8": {
        if (!batch) return bad(n, "this end has no batch");
        const [d, c] = sums(batch.entries);
        if (whole(l.slice(4, 10), n) !== readAddenda(batch.entries) || l.slice(10, 20) !== hash(batch.entries) || whole(l.slice(20, 32), n) !== d || whole(l.slice(32, 44), n) !== c) bad(n, "the batch totals do not match the transfers");
        file.batches.push(batch); batch = null;
        break;
      }
      case "9": {
        if (batch) bad(n, "the last batch has no end");
        const all = file.batches.flatMap((b) => b.entries), [d, c] = sums(all);
        if (whole(l.slice(1, 7), n) !== file.batches.length || whole(l.slice(13, 21), n) !== readAddenda(all) || l.slice(21, 31) !== hash(all) || whole(l.slice(31, 43), n) !== d || whole(l.slice(43, 55), n) !== c) bad(n, "the file totals do not match");
        closed = true;
        break;
      }
      default: bad(n, "unknown kind of line");
    }
  });
  if (!closed) throw new AchError("The file has no end line.");
  for (const e of file.batches.flatMap((b) => b.entries)) {
    // A strange entry gets its own result. Only a broken file stops the whole load.
    if (isReturn(e.code) !== (e.returns !== undefined || e.change !== undefined)) e.bad ??= "A return needs a return code and a note with the reason";
    if (e.amount === 0 && !e.bad && !isPrenote(e.code) && !isNoteOnly(e.code) && !isReturn(e.code)) e.bad = "The amount is zero";
  }
  return file;
}
