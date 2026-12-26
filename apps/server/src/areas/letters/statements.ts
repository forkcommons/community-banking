// Account statements: 12 CFR 1005.9(b), 1030.6 and 1030.11. Stored as facts, so that a statement never changes.
import { apy, isMonthEnd, monthStart, RuleError } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { many } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { settings } from "./core.ts";
import type { Lang } from "./core.ts";

/** Kinds of entries that are electronic transfers. A month with one of these gets a monthly statement. */
export const ELECTRONIC = /^(transfer|card|atm|online|ach|wire|p2p|bill|phone|instant)(?!-settle)/;
const isQuarterEnd = (d: Day): boolean => isMonthEnd(d) && Number(d.slice(5, 7)) % 3 === 0;

export interface StatementLine { entry: number; day: Day; memo: string; kind: string; amount: Cents; balance: Cents }
export interface AccountFacts { id: string; number: string; product: string; opening: Cents; closing: Cents; lines: StatementLine[]; interest: Cents; average: Cents; apy: string; fees: { name: string; amount: Cents }[]; overdraft: { period: Cents; year: Cents }; returned: { period: Cents; year: Cents } }
export interface Facts { bank: string; address: string; phone: string; customer: { id: string; name: string; address: string }; from: Day; to: Day; days: number; lang: Lang; accounts: AccountFacts[] }

interface Acct { id: string; number: string; customer: string; product: string; start: Day; closing: Cents; combined: boolean; name: string; address: string | null; lang: Lang }
interface Line { acct: string; entry: number; day: Day; memo: string; kind: string; amount: Cents }
const OVERDRAFT = /overdraft/i, RETURNED = /returned item/i;
/** The name of a fee is the start of its memo: "Overdraft fee: ...", or "Returned item fee for check 12". */
const feeName = (memo: string): string => memo.split(":")[0]!.replace(/ for (check|loan|the) .*$/i, "").trim();
const num = (d: Day): number => Date.parse(`${d}T00:00:00Z`) / 86_400_000;

/**
 * Makes the statements that are due at the end of `to`, with a few reads of all accounts together.
 * Without `only`: accounts with an electronic transfer this month, and all accounts at the end of a quarter.
 */
export async function makeStatements(c: Ctx, to: Day, only?: string): Promise<number[]> {
  const accounts = await many<Acct>(c.q, `select d.id, d.number, d.customer, p.name product, greatest(coalesce(s.last + 1, d.opened), d.opened) start, -a.balance closing, coalesce(f.combined, false) combined, c.name, c.address, coalesce(f.language, 'en') lang
    from deposit d join acct a on a.id = d.id join product p on p.id = d.product join customer c on c.id = d.customer left join letter_pref f on f.customer = d.customer
    left join (select deposit, max(to_day) last from statement_account group by deposit) s on s.deposit = d.id
    where d.status = 'open' and ($1::text is null or d.id = $1) order by d.customer, d.id`, [only ?? null]);
  const due = accounts.filter((a) => a.start <= to);
  if (!due.length) return [];
  const ids = due.map((a) => a.id), starts = due.map((a) => a.start), year = `${to.slice(0, 4)}-01-01`;
  const lines = await many<Line>(c.q, `select l.acct, e.id entry, e.day, e.memo, e.kind, -l.amount amount from unnest($1::text[], $2::date[]) x(id, start)
    join line l on l.acct = x.id join entry e on e.id = l.entry and e.day between x.start and $3 order by l.acct, e.id`, [ids, starts, to]);
  const yearFees = new Map((await many<{ acct: string; od: Cents; back: Cents }>(c.q, `select l.acct, coalesce(sum(l.amount) filter (where e.memo ~* 'overdraft'), 0)::bigint od, coalesce(sum(l.amount) filter (where e.memo ~* 'returned item'), 0)::bigint back
    from line l join entry e on e.id = l.entry where l.acct = any($1) and e.kind ~ 'fee' and e.day between $2 and $3 group by l.acct`, [ids, year, to])).map((r) => [r.acct, r]));
  const byAcct = new Map<string, Line[]>();
  for (const l of lines) { let x = byAcct.get(l.acct); if (!x) byAcct.set(l.acct, (x = [])); x.push(l); }
  const month = monthStart(to), electronic = (a: Acct): boolean => (byAcct.get(a.id) ?? []).some((l) => l.day >= month && ELECTRONIC.test(l.kind));
  // One statement for each account, or one for each customer who asked for that.
  const groups = new Map<string, Acct[]>();
  for (const a of due) { const key = a.combined && !only ? a.customer : a.id; let g = groups.get(key); if (!g) groups.set(key, (g = [])); g.push(a); }
  const s = await settings(c.q), made: { customer: string; from: Day; facts: Facts }[] = [], deposits: { at: number; id: string }[] = [];
  for (const g of groups.values()) {
    if (!only && !isQuarterEnd(to) && !g.some(electronic)) continue;
    const from = g.reduce((m, a) => (a.start < m ? a.start : m), to), first = g[0]!;
    const facts: Facts = { bank: c.bank.cfg.name, address: s.address, phone: s.phone, customer: { id: first.customer, name: first.name, address: first.address ?? "" }, from, to, days: num(to) - num(from) + 1, lang: first.lang, accounts: g.map((a) => accountFacts(a, byAcct.get(a.id) ?? [], yearFees.get(a.id), to)) };
    for (const a of g) deposits.push({ at: made.length, id: a.id });
    made.push({ customer: first.customer, from, facts });
  }
  if (!made.length) return [];
  const numbers = (await many<{ n: number }>(c.q, "select nextval('statement_no') n from generate_series(1, $1)", [made.length])).map((r) => r.n);
  await c.q.query("insert into statement (id, customer, from_day, to_day, facts) select i, cu, f, $5, x from unnest($1::bigint[], $2::text[], $3::date[], $4::jsonb[]) t(i, cu, f, x)", [numbers, made.map((m) => m.customer), made.map((m) => m.from), made.map((m) => JSON.stringify(m.facts)), to]);
  await c.q.query("insert into statement_account select i, d, $3 from unnest($1::bigint[], $2::text[]) t(i, d)", [deposits.map((d) => numbers[d.at]), deposits.map((d) => d.id), to]);
  return numbers;
}

function accountFacts(a: Acct, lines: Line[], year: { od: Cents; back: Cents } | undefined, to: Day): AccountFacts {
  const moved = lines.reduce((t, l) => t + l.amount, 0), opening = a.closing - moved, days = num(to) - num(a.start) + 1;
  let balance = opening, sum = opening * days, interest = 0, overdraft = 0, returned = 0;
  const fees = new Map<string, Cents>();
  const out = lines.map((l) => {
    // A line counts for the average from its own day to the last day.
    sum += l.amount * (num(to) - num(l.day) + 1);
    if (l.kind === "interest") interest += l.amount;
    if (/fee/.test(l.kind)) {
      const name = feeName(l.memo);
      fees.set(name, (fees.get(name) ?? 0) - l.amount);
      if (OVERDRAFT.test(l.memo)) overdraft -= l.amount;
      if (RETURNED.test(l.memo)) returned -= l.amount;
    }
    return { entry: l.entry, day: l.day, memo: l.memo, kind: l.kind, amount: l.amount, balance: (balance += l.amount) };
  });
  const average = Math.round(sum / days);
  return { id: a.id, number: a.number, product: a.product, opening, closing: a.closing, lines: out, interest, average, apy: apy(interest, average, days), fees: [...fees].map(([name, amount]) => ({ name, amount })),
    overdraft: { period: overdraft, year: year?.od ?? 0 }, returned: { period: returned, year: year?.back ?? 0 } };
}

/** A statement of one account on any day, from the last one to today. */
export async function statementNow(c: Ctx, deposit: string): Promise<number> {
  const [n] = await makeStatements(c, c.day, deposit);
  if (!n) throw new RuleError("There is nothing to put on a new statement. The account is closed, or it has a statement up to today.");
  return n;
}
