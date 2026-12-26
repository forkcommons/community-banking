// Moving from an old system: read its CSV files, check every row, load a new empty database, and run beside the old one for a month.
import { addDays, day as parseDay, daysBetween, dec, GL, interestDue, toCents } from "@cb/engine";
import type { Cents, Day, LoanState } from "@cb/engine";
import { one, tx } from "../../db.ts";
import type { Bank, Q } from "../../db.ts";
import { proof, closeDay } from "../../close.ts";
import { post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { hide } from "../../secrets.ts";
import { bringLoan } from "../../setup.ts";
import { openDeposit } from "../../work.ts";
import { giveHome } from "../cash/helpers.ts";

export const FILES = [
  { file: "customers", required: true, compare: false, columns: ["id", "name", "kind", "address", "tax_last4", "since", "tax_number"], optional: ["tax_number"] },
  { file: "accounts", required: true, compare: false, columns: ["account_id", "customer_id", "product", "opened", "matures", "rate", "interest"], optional: ["matures", "rate", "interest"] },
  { file: "balances", required: true, compare: false, columns: ["account_id", "balance", "accrued_interest", "as_of"], optional: [] },
  { file: "loans", required: false, compare: false, columns: ["loan_id", "customer_id", "purpose", "principal", "rate", "payments_left", "next_due", "due_day", "autopay_account", "accrued_interest", "days_late", "late_fees", "payment", "place"], optional: ["accrued_interest", "days_late", "late_fees", "payment", "place"] },
  { file: "holds", required: false, compare: false, columns: ["account_id", "amount", "until", "why"], optional: [] },
  { file: "history", required: false, compare: false, columns: ["account_id", "day", "amount", "memo"], optional: [] },
  { file: "daily", required: false, compare: true, columns: ["account_id", "day", "balance", "accrued_interest"], optional: [] }
] as const;
export type FileName = (typeof FILES)[number]["file"];
export type ColMap = Map<string, string>;
export const fileDef = (file: string) => FILES.find((f) => f.file === file);
export const columnsOf = (file: string): readonly string[] => fileDef(file)?.columns ?? [];
export const mapKey = (file: string, theirs: string): string => `${file}:${theirs}`;

export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); if (row.some((x) => x.trim() !== "")) rows.push(row); }
  return rows;
}
const money = (s: string): Cents | null => {
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(s.trim());
  if (!m) return null;
  const cents = Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0"));
  return m[1] ? -cents : cents;
};
const dayOf = (s: string): Day | null => { try { return parseDay(s.trim()); } catch { return null; } };
const rateOf = (s: string): string | null => (/^\d{1,2}(\.\d{1,4})?$/.test(s.trim()) ? s.trim() : null);
const intOf = (s: string): number | null => (/^-?\d+$/.test(s.trim()) ? Number(s.trim()) : null);

interface Failure { file: string; row: number; key: string; why: string }
export interface LoadReport {
  day: Day; ok: boolean; files: { file: string; rows: number; failed: number }[];
  totals: Record<string, { oldCount: number; loadedCount: number; oldCents: number | null; loadedCents: number | null }>;
  failures: Failure[]; proof: string[];
}
export interface CompareReport {
  day: Day; first: Day; last: Day; ok: boolean; days: number; rows: number; mismatches: number;
  failures: Failure[]; lines: { day: Day; account: string; ourAccount: string; oldBalance: Cents; ourBalance: Cents; oldInterest: Cents; ourInterest: Cents; match: boolean }[];
  proof: string[];
}

function sheet(file: string, files: Record<string, string>, map: ColMap | undefined, failures: Failure[]): { rows: string[][]; idx: Record<string, number>; data: number } | null {
  const text = files[file];
  if (text === undefined) return null;
  const rows = parseCsv(text);
  if (!rows.length) { failures.push({ file, row: 1, key: "", why: "The file is empty." }); return null; }
  const header = rows[0]!.map((x) => x.trim()), idx: Record<string, number> = {}, optional = (fileDef(file)?.optional ?? []) as readonly string[];
  let bad = false;
  for (const col of columnsOf(file)) {
    let theirs = col;
    if (map) for (const [k, v] of map) if (k.startsWith(`${file}:`) && v === col) theirs = k.slice(file.length + 1);
    const at = header.indexOf(theirs);
    if (at < 0) {
      if (!optional.includes(col)) { failures.push({ file, row: 1, key: theirs, why: `Column “${theirs}” (our name ${col}) is not in the file.` }); bad = true; }
    } else idx[col] = at;
  }
  return bad ? { rows: [], idx, data: rows.length - 1 } : { rows: rows.slice(1), idx, data: rows.length - 1 };
}
const cell = (row: string[], idx: Record<string, number>, col: string): string => (idx[col] === undefined ? "" : (row[idx[col]!] ?? "").trim());

export async function loadOld(bank: Bank, files: Record<string, string>, opts: { day: Day; map?: ColMap; by?: string }): Promise<LoadReport> {
  const D = opts.day, by = opts.by ?? "system", failures: Failure[] = [], totals: LoadReport["totals"] = {};
  let sp = 0;
  // Each row gets its own savepoint, so a row that fails leaves nothing in the books or lists.
  const row = async (q: Q, fn: () => Promise<void>): Promise<Error | null> => {
    const name = `row_${++sp}`;
    await q.query(`savepoint ${name}`);
    try { await fn(); await q.query(`release savepoint ${name}`); return null; }
    catch (e) {
      await q.query(`rollback to savepoint ${name}`);
      await q.query(`release savepoint ${name}`);
      return e as Error;
    }
  };
  const report = await tx(bank.pool, async (q) => {
    const c: Ctx = { q, bank, day: D, staff: by, command: null };
    const run = (await one<{ id: number }>(q, "insert into moving_run (day, what, ok, made_by, report) values ($1,'load',false,$2,'{}') returning id", [D, by]))!.id;
    // The files and their old totals are counted first, then each row is checked.
    const sheets = new Map<string, { rows: string[][]; idx: Record<string, number>; data: number } | null>();
    for (const f of FILES) {
      if (f.file === "daily") continue;
      const s = sheet(f.file, files, opts.map, failures);
      sheets.set(f.file, s);
      if (f.required && files[f.file] === undefined) failures.push({ file: f.file, row: 1, key: "", why: "The file is missing." });
    }
    totals["customers"] = { oldCount: sheets.get("customers")?.data ?? 0, loadedCount: 0, oldCents: null, loadedCents: null };
    totals["accounts"] = { oldCount: sheets.get("accounts")?.data ?? 0, loadedCount: 0, oldCents: null, loadedCents: 0 };
    totals["loans"] = { oldCount: sheets.get("loans")?.data ?? 0, loadedCount: 0, oldCents: 0, loadedCents: 0 };
    totals["holds"] = { oldCount: sheets.get("holds")?.data ?? 0, loadedCount: 0, oldCents: 0, loadedCents: 0 };
    totals["history"] = { oldCount: sheets.get("history")?.data ?? 0, loadedCount: 0, oldCents: 0, loadedCents: 0 };

    // customers
    const cust = new Set<string>();
    const sc = sheets.get("customers");
    for (let i = 0; i < (sc?.rows.length ?? 0); i++) {
      const r = sc!.rows[i]!, n = i + 2, get = (col: string): string => cell(r, sc!.idx, col);
      const id = get("id"), name = get("name"), kind = get("kind"), since = dayOf(get("since")), whole = get("tax_number"), last4 = get("tax_last4") || whole.slice(-4);
      if (!/^[A-Z]-\d{4,10}$/.test(id)) { failures.push({ file: "customers", row: n, key: id, why: "Customer number must look like C-90001." }); continue; }
      if (cust.has(id)) { failures.push({ file: "customers", row: n, key: id, why: `Customer ${id} appears twice.` }); continue; }
      if (!name) { failures.push({ file: "customers", row: n, key: id, why: "The name is empty." }); continue; }
      if (!["person", "business", "nonprofit", "government"].includes(kind)) { failures.push({ file: "customers", row: n, key: id, why: `Kind “${kind}” is not person, business, nonprofit or government.` }); continue; }
      if (!since) { failures.push({ file: "customers", row: n, key: id, why: `Since date “${get("since")}” is not a real date.` }); continue; }
      if (since > D) { failures.push({ file: "customers", row: n, key: id, why: "Since date is after the move day." }); continue; }
      if (last4 && !/^\d{4}$/.test(last4)) { failures.push({ file: "customers", row: n, key: id, why: "Tax number ending must be four digits." }); continue; }
      if (whole && (!/^\d{9}$/.test(whole) || !whole.endsWith(last4))) { failures.push({ file: "customers", row: n, key: id, why: "The tax number must be nine digits, with the same last four." }); continue; }
      const err = await row(q, async () => {
        await q.query("insert into customer (id, name, kind, tax_last4, address, since, tax_secret) values ($1,$2,$3,$4,$5,$6,$7)", [id, name, kind, last4 || null, get("address") || null, since, whole ? hide(whole) : null]);
        await q.query("insert into moving_id values ('customer', $1, $1)", [id]);
        await giveHome(q, id, by);
      });
      if (err) { failures.push({ file: "customers", row: n, key: id, why: err.message }); continue; }
      cust.add(id);
    }

    // accounts (opened only after a valid balance row)
    interface Pending { row: number; customer: string; product: string; opened: Day; matures: Day | null; rate: string | null; interest: Cents; old: string }
    const pending = new Map<string, Pending>();
    const sa = sheets.get("accounts");
    for (let i = 0; i < (sa?.rows.length ?? 0); i++) {
      const r = sa!.rows[i]!, n = i + 2, get = (col: string): string => cell(r, sa!.idx, col);
      const old = get("account_id"), customer = get("customer_id"), product = get("product"), opened = dayOf(get("opened")), matures = get("matures") ? dayOf(get("matures")) : null, rate = get("rate") ? rateOf(get("rate")) : null, interest = get("interest") ? money(get("interest")) : 0;
      if (!old) { failures.push({ file: "accounts", row: n, key: "", why: "The account number is empty." }); continue; }
      if (pending.has(old)) { failures.push({ file: "accounts", row: n, key: old, why: `Account ${old} appears twice.` }); continue; }
      if (!cust.has(customer)) { failures.push({ file: "accounts", row: n, key: old, why: `Customer ${customer || "(empty)"} is not in the customers file.` }); continue; }
      if (!["checking", "savings", "cd12"].includes(product)) { failures.push({ file: "accounts", row: n, key: old, why: `Product “${product}” is not checking, savings or cd12.` }); continue; }
      if (!opened) { failures.push({ file: "accounts", row: n, key: old, why: `Opened date “${get("opened")}” is not a real date.` }); continue; }
      if (opened > D) { failures.push({ file: "accounts", row: n, key: old, why: "Opened date is after the move day." }); continue; }
      if (get("matures") && !matures) { failures.push({ file: "accounts", row: n, key: old, why: `Maturity date “${get("matures")}” is not a real date.` }); continue; }
      if (matures && matures <= opened) { failures.push({ file: "accounts", row: n, key: old, why: "Maturity date must be after the opened date." }); continue; }
      if (get("rate") && !rate) { failures.push({ file: "accounts", row: n, key: old, why: `Rate “${get("rate")}” is not a percent number.` }); continue; }
      if (interest === null || interest < 0) { failures.push({ file: "accounts", row: n, key: old, why: `Interest “${get("interest")}” is not an amount of zero or more.` }); continue; }
      pending.set(old, { row: n, customer, product, opened, matures, rate, interest: interest ?? 0, old });
    }

    // balances
    const sb = sheets.get("balances");
    const accounts = new Map<string, { newId: string; balance: Cents; accrued: Cents }>();
    for (let i = 0; i < (sb?.rows.length ?? 0); i++) {
      const r = sb!.rows[i]!, n = i + 2, get = (col: string): string => cell(r, sb!.idx, col);
      const old = get("account_id"), bal = money(get("balance")), acc = money(get("accrued_interest")), asOf = dayOf(get("as_of"));
      if (bal !== null) totals["accounts"]!.oldCents = (totals["accounts"]!.oldCents ?? 0) + bal;
      if (!pending.has(old)) { failures.push({ file: "balances", row: n, key: old, why: `Account ${old || "(empty)"} did not load from the accounts file.` }); continue; }
      const p = pending.get(old)!;
      if (bal === null) { failures.push({ file: "balances", row: n, key: old, why: `Balance “${get("balance")}” is not an amount.` }); continue; }
      if (acc === null || acc < 0) { failures.push({ file: "balances", row: n, key: old, why: `Accrued interest “${get("accrued_interest")}” is not an amount of zero or more.` }); continue; }
      if (!asOf) { failures.push({ file: "balances", row: n, key: old, why: `As-of day “${get("as_of")}” is not a real date.` }); continue; }
      if (asOf !== D) { failures.push({ file: "balances", row: n, key: old, why: `As-of day ${asOf} is not the move day ${D}.` }); continue; }
      if (accounts.has(old)) { failures.push({ file: "balances", row: n, key: old, why: `Account ${old} has two balance rows.` }); continue; }
      let newId = "";
      const err = await row(q, async () => {
        const earned = acc > 0 ? acc : p.interest;
        newId = await openDeposit(c, { customer: p.customer, product: p.product, amount: bal, from: "fed", moved: true, opened: p.opened, ...(p.matures ? { matures: p.matures } : {}), ...(p.rate ? { rate: p.rate } : {}) });
        if (earned > 0) {
          await q.query("update deposit set accrued = $2 where id = $1", [newId, String(earned)]);
          await post(c, { kind: "deposit-interest", memo: "Interest earned before the move" }, [[GL.coDeposits, earned], [GL.depositInterest, -earned]]);
        }
        await q.query("insert into moving_id values ('account', $1, $2)", [old, newId]);
      });
      if (err) { failures.push({ file: "balances", row: n, key: old, why: err.message }); continue; }
      accounts.set(old, { newId, balance: bal, accrued: acc });
    }
    for (const [old, p] of pending) if (!accounts.has(old) && !failures.some((f) => f.file === "balances" && f.key === old)) failures.push({ file: "accounts", row: p.row, key: old, why: "There is no balance row for this account." });

    // loans
    const sl = sheets.get("loans"), loans = new Set<string>();
    for (let i = 0; i < (sl?.rows.length ?? 0); i++) {
      const r = sl!.rows[i]!, n = i + 2, get = (col: string): string => cell(r, sl!.idx, col);
      const old = get("loan_id"), customer = get("customer_id"), principal = money(get("principal")), rate = rateOf(get("rate")), left = intOf(get("payments_left")), nextDue = dayOf(get("next_due")), dueDay = intOf(get("due_day")), auto = get("autopay_account");
      const accrued = get("accrued_interest") ? money(get("accrued_interest")) : 0, daysRaw = get("days_late"), daysLate = daysRaw ? intOf(daysRaw) : null;
      const fees = get("late_fees") ? money(get("late_fees")) : 0, payment = get("payment") ? money(get("payment")) : null;
      if (principal !== null) totals["loans"]!.oldCents = (totals["loans"]!.oldCents ?? 0) + principal;
      if (!old) { failures.push({ file: "loans", row: n, key: "", why: "The loan number is empty." }); continue; }
      if (loans.has(old)) { failures.push({ file: "loans", row: n, key: old, why: `Loan ${old} appears twice.` }); continue; }
      if (!cust.has(customer)) { failures.push({ file: "loans", row: n, key: old, why: `Customer ${customer || "(empty)"} is not in the customers file.` }); continue; }
      if (principal === null || principal <= 0) { failures.push({ file: "loans", row: n, key: old, why: `Principal “${get("principal")}” is not an amount of more than zero.` }); continue; }
      if (!rate) { failures.push({ file: "loans", row: n, key: old, why: `Rate “${get("rate")}” is not a percent number.` }); continue; }
      if (left === null || left < 1) { failures.push({ file: "loans", row: n, key: old, why: "Payments left must be one or more." }); continue; }
      if (!nextDue) { failures.push({ file: "loans", row: n, key: old, why: `Next due day “${get("next_due")}” is not a real date.` }); continue; }
      if (dueDay === null || dueDay < 1 || dueDay > 28) { failures.push({ file: "loans", row: n, key: old, why: "Due day must be 1 to 28." }); continue; }
      if (accrued === null || accrued < 0) { failures.push({ file: "loans", row: n, key: old, why: `Accrued interest “${get("accrued_interest")}” is not an amount of zero or more.` }); continue; }
      if (daysRaw && (daysLate === null || daysLate < 0)) { failures.push({ file: "loans", row: n, key: old, why: "Days late must be a whole number of zero or more." }); continue; }
      if (fees === null || fees < 0) { failures.push({ file: "loans", row: n, key: old, why: `Late fees “${get("late_fees")}” is not an amount of zero or more.` }); continue; }
      if (get("payment") && (payment === null || payment <= 0)) { failures.push({ file: "loans", row: n, key: old, why: `Payment “${get("payment")}” is not an amount of more than zero.` }); continue; }
      const lateByDate = nextDue < D ? daysBetween(nextDue, D) : 0;
      if (daysRaw && daysLate !== null && daysLate !== lateByDate) { failures.push({ file: "loans", row: n, key: old, why: `Days late ${daysLate} does not match the next due day ${nextDue} and the move day ${D}.` }); continue; }
      let autopay: string | null = null;
      if (auto) { const a = accounts.get(auto); if (!a) { failures.push({ file: "loans", row: n, key: old, why: `Autopay account ${auto} did not load.` }); continue; } autopay = a.newId; }
      const purpose = get("purpose") || "Loan from the old system", place = get("place").toLowerCase();
      if (place && place !== "first" && place !== "junior") { failures.push({ file: "loans", row: n, key: old, why: `Place “${get("place")}” is not “first” or “junior”. Leave it empty if the old system does not say.` }); continue; }
      const err = await row(q, async () => {
        const newId = await bringLoan(c, { customer, purpose, principal, rate, count: left, firstDue: nextDue, dueDay, autopay, accrued: accrued ?? 0, fees: fees ?? 0, payment });
        await q.query("insert into moving_id values ('loan', $1, $2)", [old, newId]);
        if (place) await q.query("insert into home_place (id, place, day, made_by) values ($1,$2,$3,null)", [newId, place === "first" ? 1 : 2, D]);
      });
      if (err) { failures.push({ file: "loans", row: n, key: old, why: err.message }); continue; }
      loans.add(old);
    }

    // holds
    const sh = sheets.get("holds");
    for (let i = 0; i < (sh?.rows.length ?? 0); i++) {
      const r = sh!.rows[i]!, n = i + 2, get = (col: string): string => cell(r, sh!.idx, col);
      const old = get("account_id"), amount = money(get("amount")), until = dayOf(get("until")), why = get("why");
      if (amount !== null) totals["holds"]!.oldCents = (totals["holds"]!.oldCents ?? 0) + amount;
      const a = accounts.get(old);
      if (!a) { failures.push({ file: "holds", row: n, key: old, why: `Account ${old || "(empty)"} did not load.` }); continue; }
      if (amount === null || amount <= 0) { failures.push({ file: "holds", row: n, key: old, why: `Amount “${get("amount")}” is not an amount of more than zero.` }); continue; }
      if (!until) { failures.push({ file: "holds", row: n, key: old, why: `Until day “${get("until")}” is not a real date.` }); continue; }
      if (!why) { failures.push({ file: "holds", row: n, key: old, why: "The reason is empty." }); continue; }
      const err = await row(q, async () => { await q.query("insert into hold (deposit, amount, until, why) values ($1,$2,$3,$4)", [a.newId, amount, until, why]); });
      if (err) failures.push({ file: "holds", row: n, key: old, why: err.message });
    }

    // history (kept for the record, one year before the move day)
    const sy = sheets.get("history"), from = addDays(D, -365);
    for (let i = 0; i < (sy?.rows.length ?? 0); i++) {
      const r = sy!.rows[i]!, n = i + 2, get = (col: string): string => cell(r, sy!.idx, col);
      const old = get("account_id"), d = dayOf(get("day")), amount = money(get("amount")), memo = get("memo"), a = accounts.get(old);
      if (amount !== null) totals["history"]!.oldCents = (totals["history"]!.oldCents ?? 0) + amount;
      if (!a) { failures.push({ file: "history", row: n, key: old, why: `Account ${old || "(empty)"} did not load.` }); continue; }
      if (!d) { failures.push({ file: "history", row: n, key: old, why: `Day “${get("day")}” is not a real date.` }); continue; }
      if (d < from || d > D) { failures.push({ file: "history", row: n, key: old, why: `Day ${d} is outside the one year before the move day (${from} to ${D}).` }); continue; }
      if (amount === null || amount === 0) { failures.push({ file: "history", row: n, key: old, why: `Amount “${get("amount")}” is not an amount of one cent or more.` }); continue; }
      if (!memo) { failures.push({ file: "history", row: n, key: old, why: "The note is empty." }); continue; }
      const err = await row(q, async () => { await q.query("insert into moving_history values ($1,$2,$3,$4,$5)", [run, a.newId, d, amount, memo]); });
      if (err) failures.push({ file: "history", row: n, key: old, why: err.message });
    }

    // The loaded totals come back from the books and lists, not from the file again.
    const rbCust = (await one<{ n: number }>(q, "select count(*)::int n from moving_id where kind = 'customer'"))!;
    const rbAcc = (await one<{ n: number; total: Cents }>(q, "select count(*)::int n, coalesce(sum(-a.balance), 0)::bigint total from moving_id m join acct a on a.id = m.new where m.kind = 'account'"))!;
    const rbLoan = (await one<{ n: number; total: Cents }>(q, "select count(*)::int n, coalesce(sum(a.balance), 0)::bigint total from moving_id m join acct a on a.id = m.new where m.kind = 'loan'"))!;
    const rbHold = (await one<{ n: number; total: Cents }>(q, "select count(*)::int n, coalesce(sum(h.amount), 0)::bigint total from hold h join moving_id m on m.kind = 'account' and m.new = h.deposit"))!;
    const rbHist = (await one<{ n: number; total: Cents }>(q, "select count(*)::int n, coalesce(sum(amount), 0)::bigint total from moving_history where run = $1", [run]))!;
    totals["customers"]!.loadedCount = rbCust.n;
    totals["accounts"]!.loadedCount = rbAcc.n; totals["accounts"]!.loadedCents = rbAcc.total;
    totals["loans"]!.loadedCount = rbLoan.n; totals["loans"]!.loadedCents = rbLoan.total;
    totals["holds"]!.loadedCount = rbHold.n; totals["holds"]!.loadedCents = rbHold.total;
    totals["history"]!.loadedCount = rbHist.n; totals["history"]!.loadedCents = rbHist.total;

    const wrong = await proof(q, true), ok = failures.length === 0 && wrong.length === 0 && Object.values(totals).every((t) => t.oldCount === t.loadedCount && (t.oldCents === null || t.oldCents === t.loadedCents));
    const out: LoadReport = { day: D, ok, files: FILES.filter((f) => f.file !== "daily").map((f) => ({ file: f.file, rows: sheets.get(f.file)?.data ?? 0, failed: failures.filter((x) => x.file === f.file).length })), totals, failures, proof: wrong };
    await q.query("update moving_run set ok = $2, report = $3 where id = $1", [run, ok, JSON.stringify(out)]);
    return out;
  });
  return report;
}

export async function compareOld(bank: Bank, dailyText: string, opts: { map?: ColMap; by?: string } = {}): Promise<CompareReport> {
  const failures: Failure[] = [], by = opts.by ?? "system";
  const s = sheet("daily", { daily: dailyText }, opts.map, failures);
  interface OldRow { old: string; day: Day; balance: Cents; interest: Cents; row: number }
  const valid: OldRow[] = [], seen = new Set<string>();
  for (let i = 0; i < (s?.rows.length ?? 0); i++) {
    const r = s!.rows[i]!, n = i + 2, get = (col: string): string => cell(r, s!.idx, col);
    const old = get("account_id"), d = dayOf(get("day")), bal = money(get("balance")), acc = money(get("accrued_interest"));
    if (!old) { failures.push({ file: "daily", row: n, key: "", why: "The account number is empty." }); continue; }
    if (!d) { failures.push({ file: "daily", row: n, key: old, why: `Day “${get("day")}” is not a real date.` }); continue; }
    if (bal === null) { failures.push({ file: "daily", row: n, key: old, why: `Balance “${get("balance")}” is not an amount.` }); continue; }
    if (acc === null) { failures.push({ file: "daily", row: n, key: old, why: `Accrued interest “${get("accrued_interest")}” is not an amount.` }); continue; }
    const k = `${d}|${old}`;
    if (seen.has(k)) { failures.push({ file: "daily", row: n, key: old, why: `Account ${old} appears twice on ${d}.` }); continue; }
    seen.add(k); valid.push({ old, day: d, balance: bal, interest: acc, row: n });
  }
  const ids = await (async () => {
    const q = await bank.pool.connect();
    try { return (await q.query<{ old: string; new: string; kind: string }>("select old, new, kind from moving_id where kind in ('account', 'loan')")).rows; } finally { q.release(); }
  })();
  const acctMap = new Map(ids.filter((r) => r.kind === "account").map((r) => [r.old, r.new]));
  const loanMap = new Map(ids.filter((r) => r.kind === "loan").map((r) => [r.old, r.new]));
  const both = new Set([...acctMap.keys()].filter((k) => loanMap.has(k)));
  const days = [...new Set(valid.map((r) => r.day))].sort();
  const first = days[0] ?? "", last = days[days.length - 1] ?? "";
  const lines: CompareReport["lines"] = [];
  if (!valid.length) {
    const out: CompareReport = { day: "", first, last, ok: false, days: 0, rows: 0, mismatches: 0, failures: failures.length ? failures : [{ file: "daily", row: 1, key: "", why: "There are no rows to compare." }], lines, proof: [] };
    await saveCompare(bank, first as Day, out, by); return out;
  }
  const dayQ = async (): Promise<Day> => (await one<{ day: Day }>(bank.pool, "select day from bank_day"))!.day;
  const closeOne = async (d: Day): Promise<void> => { await tx(bank.pool, (q2) => closeDay({ q: q2, bank, day: d, staff: by, command: null })); };
  let bd = await dayQ(), missing = 0;
  if (bd > first) failures.push({ file: "daily", row: 1, key: first, why: `The bank day ${bd} is after the first day in the daily file ${first}.` });
  else {
    const allDays: Day[] = [];
    for (let d = first; d <= last; d = addDays(d, 1)) allDays.push(d);
    const loaded: { old: string; our: string; kind: "account" | "loan" }[] = [
      ...[...acctMap.entries()].map(([old, our]) => ({ old, our, kind: "account" as const })),
      ...[...loanMap.entries()].map(([old, our]) => ({ old, our, kind: "loan" as const }))
    ];
    while (bd < first) { await closeOne(bd); bd = await dayQ(); }
    for (const d of allDays) {
      bd = await dayQ();
      if (bd < d) { while (bd < d) { await closeOne(bd); bd = await dayQ(); } }
      if (bd > d) { failures.push({ file: "daily", row: 1, key: d, why: `Day ${d} is before the bank day ${bd}.` }); missing++; continue; }
      await closeOne(d);
      const onDay = valid.filter((x) => x.day === d);
      if (!onDay.length) { failures.push({ file: "daily", row: 1, key: d, why: `The daily file has no rows for day ${d}.` }); missing++; continue; }
      const present = new Set(onDay.map((x) => x.old));
      for (const a of loaded) if (!present.has(a.old)) { failures.push({ file: "daily", row: 1, key: a.old, why: `${a.kind === "account" ? "Account" : "Loan"} ${a.old} has no row for day ${d}.` }); missing++; }
      for (const row of onDay) {
        if (both.has(row.old)) { failures.push({ file: "daily", row: row.row, key: row.old, why: `Old number ${row.old} is both an account and a loan. The daily file does not say which one it is.` }); continue; }
        const isAccount = acctMap.has(row.old), our = acctMap.get(row.old) ?? loanMap.get(row.old);
        if (!our) { failures.push({ file: "daily", row: row.row, key: row.old, why: `Account ${row.old} is not in the loaded bank.` }); continue; }
        let ourBalance: Cents, ourInterest: Cents;
        if (isAccount) {
          const x = await one<{ balance: Cents; accrued: string }>(bank.pool, "select (-a.balance)::bigint balance, d.accrued from deposit d join acct a on a.id = d.id where d.id = $1", [our]);
          if (!x) { failures.push({ file: "daily", row: row.row, key: row.old, why: `Account ${our} is not in the loaded bank.` }); continue; }
          ourBalance = x.balance; ourInterest = toCents(dec(x.accrued));
        } else {
          const x = await one<{ state: LoanState | null }>(bank.pool, "select state from loan where id = $1", [our]);
          if (!x?.state) { failures.push({ file: "daily", row: row.row, key: row.old, why: `Loan ${our} has no active record.` }); continue; }
          ourBalance = x.state.principal; ourInterest = interestDue(x.state);
        }
        lines.push({ day: d, account: row.old, ourAccount: our, oldBalance: row.balance, ourBalance, oldInterest: row.interest, ourInterest, match: row.balance === ourBalance && row.interest === ourInterest });
      }
    }
  }
  const wrong = await proof(bank.pool, true), mismatches = lines.filter((l) => !l.match).length + missing;
  const out: CompareReport = { day: last, first, last, ok: failures.length === 0 && mismatches === 0 && wrong.length === 0, days: days.length, rows: lines.length, mismatches, failures, lines, proof: wrong };
  await saveCompare(bank, last, out, by);
  return out;
}
async function saveCompare(bank: Bank, day: Day, report: CompareReport, by: string): Promise<void> {
  await bank.pool.query("insert into moving_run (day, what, ok, made_by, report) values ($1,'compare',$2,$3,$4)", [day || "1970-01-01", report.ok, by, JSON.stringify(report)]);
}

export async function movingRead(q: Q, bankId: string, day: Day, countsOnly = false): Promise<object> {
  const saved = await manySaved(q);
  const mapping = FILES.map((f) => ({ file: f.file, required: f.required, columns: f.columns.map((ours) => ({ ours, theirs: saved.find((x) => x.file === f.file && x.ours === ours)?.theirs ?? ours })) }));
  const load = await one<{ id: number; at: string; day: Day; ok: boolean; made_by: string | null; report: LoadReport }>(q, "select id, at, day, ok, made_by, report from moving_run where what = 'load' order by id desc limit 1");
  const compare = await one<{ id: number; at: string; day: Day; ok: boolean; made_by: string | null; report: CompareReport }>(q, "select id, at, day, ok, made_by, report from moving_run where what = 'compare' order by id desc limit 1");
  const runs = await manySimple(q);
  const historyCount = Math.max((await one<{ n: number }>(q, "select count(*)::int n from moving_history"))!.n, load?.report?.totals?.["history"]?.loadedCount ?? 0);
  const view = {
    day, bankId, mapping, load, compare, runs, historyCount,
    sample: "node apps/server/src/bring.ts moving data/old-system --day 2026-10-01 --map-from " + bankId,
    files: FILES.map((f) => ({ file: `${f.file}.csv`, required: f.required, compare: f.compare, columns: [...f.columns] })),
    note: "Money in the old files is in dollars with two decimals. The load keeps one year of history rows for the record; it does not post them again, because the balances already include them. Use a new empty database name, not the name of a live institution."
  };
  if (!countsOnly) return view;
  // The admin sees counts only, not account numbers or balances.
  return {
    ...view, load: load && { ...load, report: { ...load.report, totals: Object.fromEntries(Object.entries(load.report.totals ?? {}).map(([k, t]) => [k, { oldCount: t.oldCount, loadedCount: t.loadedCount, oldCents: null, loadedCents: null }])), failures: [], proof: [] } },
    compare: compare && { ...compare, report: { ...compare.report, failures: [], lines: [], proof: [] } }
  };
}
const manySaved = (q: Q): Promise<{ file: string; theirs: string; ours: string }[]> => q.query<{ file: string; theirs: string; ours: string }>("select file, theirs, ours from moving_map order by file, ours").then((r) => r.rows);
const manySimple = (q: Q): Promise<{ id: number; at: string; day: Day; what: string; ok: boolean; made_by: string | null }[]> => q.query<{ id: number; at: string; day: Day; what: string; ok: boolean; made_by: string | null }>("select id, at, day, what, ok, made_by from moving_run order by id desc limit 12").then((r) => r.rows);

export function readMapJson(text: string): ColMap {
  const map: ColMap = new Map(), data = JSON.parse(text) as unknown;
  if (Array.isArray(data)) {
    for (const x of data as { file?: string; theirs?: string; ours?: string }[]) if (x.file && x.theirs && x.ours) map.set(mapKey(x.file, x.theirs), x.ours);
  } else if (data && typeof data === "object") {
    for (const [file, cols] of Object.entries(data as Record<string, Record<string, string>>)) for (const [theirs, ours] of Object.entries(cols)) map.set(mapKey(file, theirs), ours);
  }
  return map;
}
