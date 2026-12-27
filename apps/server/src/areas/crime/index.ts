// Crime checks: sanctions, large cash reports, night alerts, secret cases, risk levels, name requests and fraud.
import { readFile } from "node:fs/promises";
import { addBusinessDays, addDays, addMonths, daysBetween, GL, NameMatcher, normalizeName, parseSdnCsv, riskOf, RuleError, ruleOn } from "@cb/engine";
import type { Cents, Day, Kind, SdnEntry } from "@cb/engine";
import { z } from "zod";
import { BadRequest, date, def, Hold, id, longText, money, OFFICE, TELLERS, text, WATCH } from "../../define.ts";
import type { Role } from "../../define.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { available, cashOf, getDeposit, mustHave, post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { area } from "../../registry.ts";
import type { Tools } from "../../registry.ts";
import { addBlock, addTask, finishTask } from "../../shared.ts";
import { hide, sha256, show } from "../../secrets.ts";
import { usd } from "../../work.ts";
import { ctrDraft, sarDraft } from "./xml.ts";

const DEFAULT_THRESHOLD = 0.88;
const THRESHOLD_KEY = "sanctions_threshold";
const EXEMPT_REASONS = ["Government", "Bank", "Listed company", "Business for at least 2 months", "Payroll customer"];

const ALERT_DEFS: Record<string, { name: string; plain: string; settings: Record<string, number | boolean> }> = {
  "cash-below": { name: "Cash just below the limit", plain: "Cash deposits on several days, each just below the report limit.", settings: { percent: 80, days: 3, window: 30 } },
  "fast-in-out": { name: "Fast in and out", plain: "A large deposit leaves the account again in a few days.", settings: { amount: 500000, days: 3, percent: 80 } },
  "small-then-transfer": { name: "Small deposits, then a transfer out", plain: "Several small deposits, then one large transfer out.", settings: { small: 100000, count: 5, days: 10, percent: 80 } },
  "sleeping": { name: "Sleeping account wakes up", plain: "An account with no activity for a long time has a new transaction.", settings: { quietDays: 180, amount: 100000 } },
  "new-high": { name: "New account, high activity", plain: "An account opened in the last month has a lot of money moving.", settings: { ageDays: 30, amount: 1000000 } },
  "round": { name: "Round amounts", plain: "Several transactions today are round thousands of dollars.", settings: { min: 100000, count: 3 } },
  "above-normal": { name: "Much more than usual", plain: "This month is much busier than the months before.", settings: { times: 3, min: 200000, months: 3 } },
};

const ruleValue = async (q: Q, kind: Kind, day: Day, id: string, fallback: number): Promise<number> => {
  const x = ruleOn(await loadRules(q, kind), id, kind, day);
  return x ? Number(x.value) : fallback;
};
const thresholdOf = async (q: Q): Promise<number> => {
  const r = await one<{ value: number }>(q, "select value from crime_setting where key = $1", [THRESHOLD_KEY]);
  return typeof r?.value === "number" ? r.value : DEFAULT_THRESHOLD;
};
const currentList = (q: Q) => one<{ version: number; loaded: Day; source: string; count: number; hash: string }>(q, "select version, loaded, source, count, hash from sanctions_list order by version desc limit 1");
const SDN_COLS = `select ent_num "entNum", name, sdn_type type, program, title, call_sign "callSign", vessel_type "vesselType", tonnage, grt, vessel_flag "vesselFlag", vessel_owner "vesselOwner", remarks`;
const entriesOf = (q: Q, version: number): Promise<SdnEntry[]> => many<SdnEntry>(q, `${SDN_COLS} from sanctions_entry where version = $1 order by ent_num`, [version]);
/** Prepared lists stay in memory for each list hash, so a name check does not build the index again. */
const matchers = new Map<string, NameMatcher>();
function rememberMatcher(hash: string, m: NameMatcher): void {
  matchers.delete(hash); matchers.set(hash, m);
  while (matchers.size > 4) matchers.delete(matchers.keys().next().value!);
}
async function matcherFor(q: Q, list: { version: number; hash: string }): Promise<NameMatcher> {
  const old = matchers.get(list.hash);
  if (old) return old;
  const m = new NameMatcher(await entriesOf(q, list.version));
  rememberMatcher(list.hash, m);
  return m;
}

async function recordCheck(c: Ctx, x: { day: Day; version: number; what: string; subject: string | null; name: string; score?: number | null; entry?: SdnEntry | null; result: "clear" | "match" | "cleared"; caseId?: number | null }): Promise<void> {
  await c.q.query("insert into sanctions_check (day, version, what, subject, name, score, entry_ent_num, entry_name, result, case_id) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    [x.day, x.version, x.what, x.subject, x.name, x.score ?? null, x.entry?.entNum ?? null, x.entry?.name ?? null, x.result, x.caseId ?? null]);
}

interface SanctionsHold { kind: "sanctions"; what: "customer" | "payee"; customer: string | null; name: string; norm: string; entry: SdnEntry; score: number; version: number; amount: Cents | null; payeeKind: string | null; scopeKind: string; scopeValue: string }

/** Every account where this person is the main owner or a joint owner. */
const personAccounts = (q: Q, person: string): Promise<{ id: string; balance: Cents }[]> => many<{ id: string; balance: Cents }>(q, `select d.id, -a.balance::bigint balance from deposit d join acct a on a.id = d.id
  where d.status = 'open' and (d.customer = $1 or exists (select 1 from deposit_owner o where o.deposit = d.id and o.customer = $1 and o.role = 'joint')) order by d.id`, [person]);
/** A person with an open or blocked sanctions match cannot open accounts or take loans. */
async function personBlocked(q: Q, person: string): Promise<boolean> {
  return !!(await one(q, `select 1 from case_file where kind = 'sanctions' and status in ('open','blocked') and customer = $1 and amount is null
    union all
    select 1 from block b join deposit d on d.id = b.deposit where b.kind = 'sanctions' and b.lifted is null and (b.until is null or b.until >= (select day from bank_day))
      and (d.customer = $1 or exists (select 1 from deposit_owner o where o.deposit = d.id and o.customer = $1 and o.role = 'joint'))
    limit 1`, [person]));
}
async function blockPersonAccounts(c: Ctx, person: string, caseId: number): Promise<{ id: string; balance: Cents }[]> {
  const accts = await personAccounts(c.q, person), why = `Sanctions case ${caseId}`;
  for (const d of accts) {
    if (!(await one(c.q, "select 1 from block where deposit = $1 and kind = 'sanctions' and lifted is null and why = $2", [d.id, why]))) await addBlock(c, { deposit: d.id, way: "both", kind: "sanctions", why, until: null });
  }
  return accts;
}
async function liftCaseBlocks(c: Ctx, caseId: number): Promise<void> {
  await c.q.query("update block set lifted = $1, lifted_by = $2 where kind = 'sanctions' and why = $3 and lifted is null", [c.day, c.staff, `Sanctions case ${caseId}`]);
}

/** All cash lines of one day, counted for each person: the person the entry names, the account owner and each joint owner. */
const CASH_LINES = `with cash as (
    select e.id, e.kind, e.customer, sum(l.amount)::bigint amount
    from entry e join line l on l.entry = e.id join acct a on a.id = l.acct and a.gl = '1000'
    where e.day = $1 and e.undoes is null and e.kind <> 'start'
      and not exists (select 1 from entry u where u.undoes = e.id)
      and not exists (select 1 from loan_event v join loan_event u on u.loan = v.loan and u.undoes = v.n where v.entry = e.id)
    group by 1,2,3 having sum(l.amount) <> 0
  ), people as (
    select c.id entry, c.customer person from cash c where c.customer is not null
    union
    select c.id entry, d.customer person from cash c join line l2 on l2.entry = c.id join deposit d on d.id = l2.acct
    union
    select c.id entry, o.customer person from cash c join line l2 on l2.entry = c.id join deposit_owner o on o.deposit = l2.acct and o.role = 'joint'
  )`;
async function cashByPerson(q: Q, day: Day): Promise<{ customer: string; cin: Cents; cout: Cents }[]> {
  return many<{ customer: string; cin: Cents; cout: Cents }>(q, `${CASH_LINES}
    select p.person customer, coalesce(sum(case when c.amount > 0 then c.amount else 0 end),0)::bigint cin, coalesce(sum(case when c.amount < 0 then -c.amount else 0 end),0)::bigint cout
    from people p join cash c on c.id = p.entry join customer cu on cu.id = p.person group by p.person order by p.person`, [day]);
}
async function cashTotals(q: Q, day: Day, customer: string): Promise<{ cin: Cents; cout: Cents }> {
  const r = (await cashByPerson(q, day)).find((x) => x.customer === customer);
  return { cin: r?.cin ?? 0, cout: r?.cout ?? 0 };
}
async function ensureCtr(c: Ctx, day: Day, customer: string, due: Day): Promise<number> {
  const open = await one<{ id: number; status: string }>(c.q, "select id, status from ctr where day = $1 and customer = $2 and status in ('open','dismissed') order by id desc limit 1", [day, customer]);
  let id = open?.id;
  if (open) {
    if (open.status === "dismissed") await c.q.query("update ctr set status = 'open', due_day = $2, dismissed_day = null, dismissed_by = null, dismiss_reason = null where id = $1", [open.id, due]);
  } else id = (await one<{ id: number }>(c.q, "insert into ctr (day, customer, due_day) values ($1,$2,$3) returning id", [day, customer, due]))!.id;
  await addTask(c, { area: "crime", text: "Large cash report", due, who: "compliance", page: "large-cash", about: `ctr-${id}` });
  return id!;
}

async function maybeLargeCash(c: Ctx, x: { what: "in" | "out"; deposit: { id: string; customer: string }; amount: Cents; kind: string; customer?: string | null }): Promise<void> {
  if (x.kind === "undo") return;
  const limit = await ruleValue(c.q, c.bank.cfg.kind, c.day, "cash-report", 1_000_000), days = await ruleValue(c.q, c.bank.cfg.kind, c.day, "ctr-days", 15);
  const people = new Set<string>([x.deposit.customer, ...(x.customer ? [x.customer] : [])]);
  for (const o of await many<{ customer: string }>(c.q, "select customer from deposit_owner where deposit = $1 and role = 'joint'", [x.deposit.id])) people.add(o.customer);
  const totals = new Map((await cashByPerson(c.q, c.day)).map((r) => [r.customer, r]));
  for (const customer of people) {
    if (await one(c.q, "select 1 from exempt where customer = $1 and active", [customer])) continue;
    const t = totals.get(customer) ?? { customer, cin: 0, cout: 0 }, total = x.what === "in" ? t.cin + x.amount : t.cout + x.amount;
    if (total > limit) await ensureCtr(c, c.day, customer, addDays(c.day, days));
  }
}

const ALERT_COLS = "id, name, plain, on_off, settings";
interface AlertRuleRow { id: string; name: string; plain: string; on_off: boolean; settings: Record<string, number | boolean> }
async function ensureAlertRules(q: Q): Promise<void> {
  for (const [id, d] of Object.entries(ALERT_DEFS)) {
    await q.query("insert into alert_rule (id, name, plain, on_off, settings) values ($1,$2,$3,true,$4::jsonb) on conflict (id) do nothing", [id, d.name, d.plain, JSON.stringify(d.settings)]);
  }
}
const alertRulesOf = async (q: Q): Promise<AlertRuleRow[]> => {
  const rows = await many<AlertRuleRow>(q, `select ${ALERT_COLS} from alert_rule order by id`);
  if (rows.length) return rows;
  return Object.entries(ALERT_DEFS).map(([id, d]) => ({ id, name: d.name, plain: d.plain, on_off: true, settings: { ...d.settings } }));
};
/** Days and counts are whole numbers. Amounts and shares are whole numbers too. A bound keeps old bad data from breaking the night. */
const settingMax = (k: string): number => (k === "months" ? 1_200 : ["days", "window", "count", "ageDays", "quietDays"].includes(k) ? 36_500 : 1_000_000_000_000);
const settingsNum = (s: Record<string, number | boolean>, k: string, fallback: number): number => {
  const v = s[k];
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(settingMax(k), Math.trunc(v))) : fallback;
};

async function raiseAlert(c: Ctx, rule: string, customer: string | null, deposit: string | null, facts: string, amount: Cents): Promise<number> {
  const had = await one(c.q, "select 1 from alert where rule = $1 and customer is not distinct from $2 and status <> 'closed'", [rule, customer]);
  if (had) return 0;
  await c.q.query("insert into alert (rule, customer, deposit, day, facts, amount, opened_by, made) values ($1,$2,$3,$4,$5,$6,$7,$4)", [rule, customer, deposit, c.day, facts, amount, c.staff]);
  return 1;
}

async function runAlerts(c: Ctx): Promise<number> {
  await ensureAlertRules(c.q);
  const rules = (await alertRulesOf(c.q)).filter((r) => r.on_off), by = new Map(rules.map((r) => [r.id, r.settings]));
  if (!rules.length) return 0;
  const limit = await ruleValue(c.q, c.bank.cfg.kind, c.day, "cash-report", 1_000_000);
  let made = 0;
  if (by.has("cash-below")) {
    const s = by.get("cash-below")!, pct = settingsNum(s, "percent", 80), days = settingsNum(s, "days", 3), win = settingsNum(s, "window", 30);
    const low = Math.floor((limit * pct) / 100);
    const rows = await many<{ customer: string; days: number; amount: Cents }>(c.q, `with daily as (
        select d.customer, e.day, sum(-l.amount)::bigint total
        from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct
        where e.kind = 'cash-in' and e.day between $1 and $2 and l.amount < 0 and not exists (select 1 from entry u where u.undoes = e.id)
        group by 1,2)
      select customer, count(*)::int days, max(total)::bigint amount from daily where total >= $3 and total < $4
      group by customer having count(*) >= $5 and bool_or(day = $2)`, [addDays(c.day, -(win - 1)), c.day, low, limit, days]);
    for (const r of rows) made += await raiseAlert(c, "cash-below", r.customer, null, `Cash deposits just below the limit on ${r.days} days in the last ${win} days (up to ${usd(r.amount)}).`, r.amount);
  }
  if (by.has("fast-in-out")) {
    const s = by.get("fast-in-out")!, min = settingsNum(s, "amount", 500000), days = settingsNum(s, "days", 3), pct = settingsNum(s, "percent", 80);
    const rows = await many<{ customer: string; deposit: string; cin: Cents; cout: Cents; day: Day }>(c.q, `with flow as (
        select d.customer, l.acct, e.day,
          sum(case when l.amount < 0 then -l.amount else 0 end)::bigint cin,
          sum(case when l.amount > 0 then l.amount else 0 end)::bigint cout
        from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct
        where e.day between $1 and $2 and e.kind not in ('interest','deposit-interest','start','undo') and not exists (select 1 from entry u where u.undoes = e.id)
        group by 1,2,3)
      select a.customer, a.acct deposit, a.day, a.cin, sum(b.cout)::bigint cout
      from flow a join flow b on b.acct = a.acct and b.day between a.day and least(a.day + $3::int, $2::date)
      where a.cin >= $4 and a.day >= $1
      group by 1,2,3,4 having sum(b.cout) >= a.cin * $5 / 100`, [addDays(c.day, -days), c.day, days, min, pct]);
    for (const r of rows) made += await raiseAlert(c, "fast-in-out", r.customer, r.deposit, `${usd(r.cin)} came in on ${r.day} and ${usd(r.cout)} went out within ${days} days.`, r.cin);
  }
  if (by.has("small-then-transfer")) {
    const s = by.get("small-then-transfer")!, small = settingsNum(s, "small", 100000), count = settingsNum(s, "count", 5), win = settingsNum(s, "days", 10), pct = settingsNum(s, "percent", 80);
    const rows = await many<{ customer: string; small_total: Cents; out_total: Cents }>(c.q, `with small as (
        select d.customer, sum(-l.amount)::bigint total, count(distinct e.id)::int n, min(e.day) first_day
        from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct
        where e.day between $1 and $2 and l.amount < 0 and -l.amount < $3 and e.kind in ('cash-in','check-in','transfer-in','move') and not exists (select 1 from entry u where u.undoes = e.id)
        group by 1),
      out as (
        select d.customer, sum(l.amount)::bigint total, max(e.day) last_day
        from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct
        where e.day between $1 and $2 and l.amount > 0 and e.kind in ('transfer-out','transfer-debit') and not exists (select 1 from entry u where u.undoes = e.id)
        group by 1)
      select s.customer, s.total small_total, o.total out_total from small s join out o on o.customer = s.customer
      where s.n >= $4 and o.last_day = $2 and o.total >= s.total * $5 / 100 and o.last_day >= s.first_day`, [addDays(c.day, -(win - 1)), c.day, small, count, pct]);
    for (const r of rows) made += await raiseAlert(c, "small-then-transfer", r.customer, null, `${r.small_total ? usd(r.small_total) : "$0"} in small deposits, then ${usd(r.out_total)} sent out today.`, r.out_total);
  }
  if (by.has("sleeping")) {
    const s = by.get("sleeping")!, quiet = settingsNum(s, "quietDays", 180), min = settingsNum(s, "amount", 100000);
    const rows = await many<{ customer: string; deposit: string; amount: Cents }>(c.q, `select d.customer, d.id deposit, sum(abs(l.amount))::bigint amount
      from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct
      where e.day = $1 and e.kind not in ('interest','deposit-interest','start','undo') and not exists (select 1 from entry u where u.undoes = e.id) and d.opened <= $2
        and not exists (select 1 from entry pe join line pl on pl.entry = pe.id where pl.acct = d.id and pe.day between $2 and $3 and pe.kind not in ('interest','deposit-interest','start','undo'))
      group by 1,2 having sum(abs(l.amount)) >= $4`, [c.day, addDays(c.day, -quiet), addDays(c.day, -1), min]);
    for (const r of rows) made += await raiseAlert(c, "sleeping", r.customer, r.deposit, `Account ${r.deposit} had no activity for ${quiet} days, then ${usd(r.amount)} moved today.`, r.amount);
  }
  if (by.has("new-high")) {
    const s = by.get("new-high")!, age = settingsNum(s, "ageDays", 30), min = settingsNum(s, "amount", 1000000);
    const rows = await many<{ customer: string; deposit: string; amount: Cents }>(c.q, `select d.customer, d.id deposit, sum(abs(l.amount))::bigint amount
      from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct
      where e.day = $1 and d.opened >= $2 and d.opened < $1 and e.kind not in ('interest','deposit-interest','start','undo') and not exists (select 1 from entry u where u.undoes = e.id)
      group by 1,2 having sum(abs(l.amount)) >= $3`, [c.day, addDays(c.day, -age), min]);
    for (const r of rows) made += await raiseAlert(c, "new-high", r.customer, r.deposit, `New account ${r.deposit} moved ${usd(r.amount)} today.`, r.amount);
  }
  if (by.has("round")) {
    const s = by.get("round")!, min = settingsNum(s, "min", 100000), count = settingsNum(s, "count", 3);
    const rows = await many<{ customer: string; n: number; amount: Cents }>(c.q, `select d.customer, count(distinct e.id)::int n, sum(abs(l.amount))::bigint amount
      from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct
      where e.day = $1 and e.kind not in ('interest','deposit-interest','start','undo') and not exists (select 1 from entry u where u.undoes = e.id)
        and abs(l.amount) >= $2 and abs(l.amount) % 100000 = 0
      group by 1 having count(distinct e.id) >= $3`, [c.day, min, count]);
    for (const r of rows) made += await raiseAlert(c, "round", r.customer, null, `${r.n} round-dollar moves today, ${usd(r.amount)} in all.`, r.amount);
  }
  if (by.has("above-normal")) {
    const s = by.get("above-normal")!, times = settingsNum(s, "times", 3), min = settingsNum(s, "min", 200000), months = settingsNum(s, "months", 3);
    const start = `${c.day.slice(0, 8)}01`, prevStart = `${addMonths(c.day, -months).slice(0, 8)}01`;
    const rows = await many<{ customer: string; total: Cents; avg: Cents }>(c.q, `with cur as (
        select d.customer, sum(abs(l.amount))::bigint total
        from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct
        where e.day between $1 and $2 and e.kind not in ('interest','deposit-interest','start','undo') and not exists (select 1 from entry u where u.undoes = e.id)
        group by 1),
      prev as (
        select d.customer, to_char(e.day,'YYYY-MM') m, sum(abs(l.amount))::bigint total
        from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct
        where e.day >= $3 and e.day < $1 and e.kind not in ('interest','deposit-interest','start','undo') and not exists (select 1 from entry u where u.undoes = e.id)
        group by 1,2),
      av as (select customer, sum(total)::numeric / greatest(count(*),1) avg from prev group by 1)
      select c.customer, c.total, coalesce(av.avg,0)::bigint avg from cur c left join av on av.customer = c.customer
      where c.total >= $4 and av.avg >= 1 and c.total >= av.avg * $5
        and exists (select 1 from entry e2 join line l2 on l2.entry = e2.id join deposit d2 on d2.id = l2.acct where e2.day = $2 and d2.customer = c.customer)`, [start, c.day, prevStart, min, times]);
    for (const r of rows) made += await raiseAlert(c, "above-normal", r.customer, null, `${usd(r.total)} this month, against a usual month of about ${usd(r.avg)}.`, r.total);
  }
  return made;
}

async function scanLargeCash(c: Ctx): Promise<number> {
  const limit = await ruleValue(c.q, c.bank.cfg.kind, c.day, "cash-report", 1_000_000), days = await ruleValue(c.q, c.bank.cfg.kind, c.day, "ctr-days", 15);
  let made = 0;
  for (const r of await cashByPerson(c.q, c.day)) {
    if (r.cin <= limit && r.cout <= limit) continue;
    if (await one(c.q, "select 1 from exempt where customer = $1 and active", [r.customer])) continue;
    made += (await ensureCtr(c, c.day, r.customer, addDays(c.day, days))) > 0 ? 1 : 0;
  }
  return made;
}

async function scanExempt(c: Ctx): Promise<void> {
  const rows = await many<{ customer: string; next_review: Day }>(c.q, "select customer, next_review from exempt where active and next_review <= $1", [c.day]);
  for (const r of rows) await addTask(c, { area: "crime", text: "Review excused customer", due: r.next_review, who: "compliance", page: "large-cash", about: `exempt-${r.customer}` });
}

async function scanRisks(c: Ctx): Promise<number> {
  const missing = await many<{ id: string; kind: string; since: Day }>(c.q, "select c.id, c.kind, c.since from customer c left join risk r on r.customer = c.id where r.customer is null order by c.id");
  if (!missing.length) return 0;
  const totals = new Map((await many<{ customer: string; total: Cents }>(c.q, `select e.customer, sum(abs(l.amount))::bigint total
    from entry e join line l on l.entry = e.id join acct a on a.id = l.acct and a.gl = '1000'
    where e.day between $1 and $2 and e.customer is not null and e.kind not in ('start','undo','interest','deposit-interest') group by 1`,
    [addDays(c.day, -90), c.day])).map((r) => [r.customer, r.total]));
  const ids: string[] = [], countries: string[] = [], cash: string[] = [], biz: string[] = [], points: number[] = [], levels: string[] = [], reasons: string[] = [], days: Day[] = [], reviews: Day[] = [], extras: (Day | null)[] = [], high: string[] = [];
  for (const m of missing) {
    const total = totals.get(m.id) ?? 0, cashUse = total > 5_000_000 ? "high" : total > 1_000_000 ? "medium" : "low";
    const r = riskOf({ kind: m.kind, country: "United States", cashUse, businessType: "none", ageYears: Math.max(0, daysBetween(m.since, c.day) / 365) });
    ids.push(m.id); countries.push("United States"); cash.push(cashUse); biz.push("none"); points.push(r.points); levels.push(r.level); reasons.push(JSON.stringify(r.reasons)); days.push(c.day); reviews.push(addMonths(c.day, r.reviewMonths)); extras.push(r.extraDays === null ? null : addDays(c.day, r.extraDays));
    if (r.level === "high") high.push(m.id);
  }
  await c.q.query("insert into risk (customer, country, cash_use, business_type, points, level, reasons, assessed_day, next_review, extra_due, assessed_by) select * from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::int[], $6::text[], $7::jsonb[], $8::date[], $9::date[], $10::date[], $11::text[])",
    [ids, countries, cash, biz, points, levels, reasons, days, reviews, extras, ids.map(() => c.staff)]);
  for (const customer of high) await addTask(c, { area: "crime", text: "Extra check for high-risk customer", due: addDays(c.day, 30), who: "compliance", page: "crime", about: `riskx-${customer}` });
  return ids.length;
}

async function dueRiskTasks(c: Ctx): Promise<void> {
  for (const r of await many<{ customer: string; next_review: Day }>(c.q, "select customer, next_review from risk where next_review <= $1", [c.day])) {
    await addTask(c, { area: "crime", text: "Review customer risk", due: r.next_review, who: "compliance", page: "crime", about: `risk-${r.customer}` });
  }
  for (const r of await many<{ customer: string; extra_due: Day }>(c.q, "select customer, extra_due from risk where level = 'high' and extra_due is not null and extra_done is null and extra_due <= $1", [c.day])) {
    await addTask(c, { area: "crime", text: "Extra check for high-risk customer", due: r.extra_due, who: "compliance", page: "crime", about: `riskx-${r.customer}` });
  }
}

async function fraudFromLedger(c: Ctx): Promise<number> {
  const rows = await many<{ customer: string; deposit: string; amount: Cents }>(c.q, `select e.customer, d.id deposit, sum(-l.amount)::bigint amount
    from entry e join line l on l.entry = e.id join deposit d on d.id = l.acct
    where e.day = $1 and e.kind = 'transfer-back' and l.amount < 0 and e.customer is not null group by 1,2`, [c.day]);
  let made = 0;
  for (const r of rows) {
    if (await one(c.q, "select 1 from fraud where customer = $1 and kind = 'transfer returned' and status <> 'closed'", [r.customer])) continue;
    await c.q.query("insert into fraud (day, customer, deposit, source, kind, summary, amount, opened_by) values ($1,$2,$3,'rule','transfer returned','A transfer came back after it was paid in.',$4,$5)", [c.day, r.customer, r.deposit, r.amount, c.staff]);
    made++;
  }
  return made;
}

async function annualBlockedTask(c: Ctx): Promise<void> {
  if (!c.day.endsWith("-06-30")) return;
  const has = await one(c.q, "select 1 from blocked_property where blocked_day <= $1 limit 1", [c.day]);
  if (!has) return;
  const year = c.day.slice(0, 4);
  await addTask(c, { area: "crime", text: "OFAC yearly blocked property report", due: `${year}-09-30`, who: "compliance", page: "sanctions", about: `ofac-year-${year}` });
}

async function ctrTransactions(q: Q, day: Day, customer: string): Promise<{ way: "in" | "out"; amount: Cents; kind: string }[]> {
  return many<{ way: "in" | "out"; amount: Cents; kind: string }>(q, `${CASH_LINES}
    select case when c.amount > 0 then 'in' else 'out' end way, abs(c.amount)::bigint amount, c.kind
    from people p join cash c on c.id = p.entry where p.person = $2 order by p.entry`, [day, customer]);
}

interface CtrRow { id: number; day: Day; due_day: Day; customer: string; customer_name: string | null; conductor: string | null; id_type: string | null; id_last4: string | null; on_behalf: string | null; status: string; filed_day: Day | null; keep_until: Day | null; dismissed_day: Day | null; dismiss_reason: string | null }

async function ctrDraftFor(q: Q, bank: { name: string; routing: string }, row: CtrRow, filingDay: Day): Promise<string> {
  const c = await one<{ name: string; address: string | null }>(q, "select name, address from customer where id = $1", [row.customer]);
  const acct = await one<{ number: string }>(q, "select number from deposit where customer = $1 or id in (select deposit from deposit_owner where customer = $1 and role = 'joint') order by (status = 'open') desc, id limit 1", [row.customer]);
  const t = await ctrTransactions(q, row.day, row.customer);
  const cashIn = t.filter((x) => x.way === "in").reduce((s, x) => s + x.amount, 0), cashOut = t.filter((x) => x.way === "out").reduce((s, x) => s + x.amount, 0);
  const secret = await one<{ id_secret: string | null }>(q, "select id_secret from ctr where id = $1", [row.id]);
  return ctrDraft({ bank, filingDay, day: row.day, ownerName: c?.name ?? row.customer, ownerAddress: c?.address ?? null, conductorName: row.conductor || c?.name || row.customer, conductorIdType: row.id_type, conductorIdNumber: secret?.id_secret ? show(secret.id_secret) : null, onBehalfName: row.on_behalf || c?.name || row.customer, accountNumber: acct?.number ?? null, cashIn, cashOut, transactions: t });
}

async function sarDraftFor(q: Q, bank: { name: string; routing: string }, id: number, filingDay: Day): Promise<string> {
  const s = await one<{ customer: string | null; detected_day: Day; category: "structuring" | "money-laundering" | "fraud" | "other"; narrative: string; amount: Cents; people: string; bsa_id: string | null; filed_day: Day | null }>(q, "select customer, detected_day, category, narrative, amount, people, bsa_id, filed_day from sar where id = $1", [id]);
  if (!s) throw new RuleError("There is no such report.");
  const c = s.customer ? await one<{ name: string; address: string | null }>(q, "select name, address from customer where id = $1", [s.customer]) : undefined;
  const narrative = [s.narrative, s.people ? `People involved: ${s.people}` : ""].filter(Boolean).join("\n\n");
  return sarDraft({ bank, filingDay: s.filed_day ?? filingDay, detectedDay: s.detected_day, fromDay: s.detected_day, toDay: s.filed_day ?? filingDay, category: s.category, subjectName: c?.name ?? s.customer ?? "Unknown", subjectAddress: c?.address ?? null, amount: s.amount, narrative });
}

export default area({
  id: "crime",
  tables: [
    ["case_file", "id"], ["sar", "id"], ["sanctions_list", "version"], ["sanctions_entry", "version, ent_num"], ["sanctions_check", "id"],
    ["blocked_property", "id"], ["blocked_annual", "year"], ["crime_setting", "key"], ["alert_rule", "id"], ["alert", "id"], ["alert_note", "id"],
    ["ctr", "id"], ["exempt", "customer"], ["risk", "customer"], ["gov_request", "id"], ["gov_request_name", "request, n"],
    ["gov_match", "id"], ["fraud", "id"], ["fraud_note", "id"], ["fraud_posting", "id"],
  ],
  sequences: ["case_file_id_seq", "sar_id_seq", "sanctions_check_id_seq", "blocked_property_id_seq", "alert_id_seq", "alert_note_id_seq", "ctr_id_seq", "gov_request_id_seq", "gov_match_id_seq", "fraud_id_seq", "fraud_note_id_seq", "fraud_posting_id_seq"],
  secrets: { ctr: { id_secret: "id_number" } },
  commands: {
    "sanctions.load": def({
      title: "Load a sanctions list", who: WATCH, hide: (x) => ({ source: x.source ?? "sdn.csv", csv: `(a list of ${x.csv.length} letters)` }),
      second: () => "Loading a new sanctions list needs a second person.",
      input: z.strictObject({ csv: z.string().min(1).max(5_000_000), source: text.optional() }),
      run: async (c, x) => {
        const entries = parseSdnCsv(x.csv);
        if (!entries.length) throw new RuleError("There are no names in that file.");
        const version = ((await one<{ n: number }>(c.q, "select coalesce(max(version), 0)::int n from sanctions_list"))!.n) + 1;
        const hash = sha256(x.csv);
        await c.q.query("insert into sanctions_list (version, loaded, source, count, hash) values ($1,$2,$3,$4,$5)", [version, c.day, x.source ?? "sdn.csv", entries.length, hash]);
        await c.q.query(`insert into sanctions_entry (version, ent_num, name, sdn_type, program, title, call_sign, vessel_type, tonnage, grt, vessel_flag, vessel_owner, remarks, norm)
          select $1, * from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[])`,
          [version, entries.map((e) => e.entNum), entries.map((e) => e.name), entries.map((e) => e.type), entries.map((e) => e.program), entries.map((e) => e.title), entries.map((e) => e.callSign), entries.map((e) => e.vesselType), entries.map((e) => e.tonnage), entries.map((e) => e.grt), entries.map((e) => e.vesselFlag), entries.map((e) => e.vesselOwner), entries.map((e) => e.remarks), entries.map((e) => normalizeName(e.name))]);
        const threshold = await thresholdOf(c.q), matcher = new NameMatcher(entries);
        rememberMatcher(hash, matcher);
        const subjects = await many<{ id: string; name: string; what: "customer" | "joint" }>(c.q, `select id, name, 'customer'::text what from customer union all select c.id, c.name, 'joint'::text what from deposit_owner o join customer c on c.id = o.customer order by 1, 3`);
        const checks: { subject: string; name: string; what: string; score: number | null; entNum: string | null; entName: string | null; result: string; caseId: number | null }[] = [];
        const cases = new Map<string, number>();
        let matches = 0;
        for (const s of subjects) {
          const m = matcher.best(s.name, threshold);
          if (!m) { checks.push({ subject: s.id, name: s.name, what: s.what, score: null, entNum: null, entName: null, result: "clear", caseId: null }); continue; }
          const key = `${s.id}|${m.entry.entNum}`;
          let caseId = cases.get(key);
          if (caseId === undefined) {
            caseId = (await one<{ id: number }>(c.q, "insert into case_file (kind, subject, customer, name, summary, status, opened, opened_by, list_version, entry_ent_num, entry_name, score, command_key, scope_kind, scope_value) values ('sanctions',$1,$2,$3,$4,'open',$5,$6,$7,$8,$9,$10,$11,'customer',$2) returning id",
              [normalizeName(s.name), s.id, s.name, `New sanctions list (version ${version}): ${s.what === "joint" ? "joint owner" : "customer"} name matched.`, c.day, c.staff, version, m.entry.entNum, m.entry.name, m.score, c.command]))!.id;
            cases.set(key, caseId); matches++;
          }
          // A strong match is held at once, until the rules officer decides.
          await blockPersonAccounts(c, s.id, caseId);
          checks.push({ subject: s.id, name: s.name, what: s.what, score: m.score, entNum: m.entry.entNum, entName: m.entry.name, result: "match", caseId });
        }
        if (checks.length) {
          await c.q.query("insert into sanctions_check (day, version, what, subject, name, score, entry_ent_num, entry_name, result, case_id) select $1,$2,* from unnest($3::text[], $4::text[], $5::text[], $6::double precision[], $7::text[], $8::text[], $9::text[], $10::bigint[])",
            [c.day, version, checks.map((k) => k.what), checks.map((k) => k.subject), checks.map((k) => k.name), checks.map((k) => k.score), checks.map((k) => k.entNum), checks.map((k) => k.entName), checks.map((k) => k.result), checks.map((k) => k.caseId)]);
        }
        return { version, count: entries.length, matches };
      },
    }),
    "sanctions.threshold": def({
      title: "Set the name match score", who: WATCH, second: () => "Changing the name match score needs a second person.",
      input: z.strictObject({ value: z.number().min(0.5).max(1) }),
      run: async (c, x) => { await c.q.query("insert into crime_setting (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value", [THRESHOLD_KEY, JSON.stringify(x.value)]); return { threshold: x.value }; },
    }),
    "case.decide": def({
      title: "Decide a case", who: WATCH, hide: () => ({ work: "secret case work" }),
      second: (_c, x) => (x.decision === "clear" ? "This decision needs a second person." : null),
      input: z.strictObject({ case: z.number().int().positive(), decision: z.enum(["clear", "block", "close"]), reason: text }),
      run: async (c, x) => {
        const cf = await one<{ id: number; kind: string; subject: string | null; customer: string | null; name: string | null; status: string; list_version: number | null; entry_ent_num: string | null; entry_name: string | null; score: number | null; amount: Cents | null; scope_kind: string | null }>(c.q, "select * from case_file where id = $1 for update", [x.case]);
        if (!cf) throw new RuleError("There is no such case.");
        if (cf.status !== "open") throw new RuleError("This case was decided before.");
        if (cf.kind === "sanctions" && x.decision === "close") throw new RuleError("Choose clear or block for a sanctions case.");
        if (cf.kind !== "sanctions" && x.decision !== "close") throw new RuleError("This kind of case can only be closed.");
        if (cf.kind === "sanctions" && x.decision === "clear") {
          await c.q.query("update case_file set status = 'cleared', decision = 'clear', reason = $2, decided_day = $3, decided_by = $4 where id = $1", [cf.id, x.reason, c.day, c.staff]);
          await liftCaseBlocks(c, cf.id);
          if (cf.list_version) await recordCheck(c, { day: c.day, version: cf.list_version, what: "case", subject: cf.customer, name: cf.name ?? cf.subject ?? "", score: cf.score, entry: cf.entry_ent_num ? { entNum: cf.entry_ent_num, name: cf.entry_name ?? "", type: "", program: "", title: "", callSign: "", vesselType: "", tonnage: "", grt: "", vesselFlag: "", vesselOwner: "", remarks: "" } : null, result: "cleared", caseId: cf.id });
          return { case: cf.id, status: "cleared" };
        }
        if (cf.kind === "sanctions" && x.decision === "block") {
          const payee = cf.scope_kind === "payee" || cf.amount !== null;
          let amount = cf.amount ?? 0;
          if (!payee && cf.customer) {
            const deposits = await blockPersonAccounts(c, cf.customer, cf.id);
            amount = deposits.reduce((t, d) => t + Math.max(0, d.balance), 0);
          }
          const due = addBusinessDays(c.day, await ruleValue(c.q, c.bank.cfg.kind, c.day, "ofac-block-days", 10));
          const bp = await one<{ id: number }>(c.q, "insert into blocked_property (case_id, customer, name, amount, blocked_day, report_due) values ($1,$2,$3,$4,$5,$6) returning id", [cf.id, payee ? null : cf.customer, cf.name ?? cf.subject ?? "Unknown", amount, c.day, due]);
          await c.q.query("update case_file set status = 'blocked', decision = 'block', reason = $2, decided_day = $3, decided_by = $4 where id = $1", [cf.id, x.reason, c.day, c.staff]);
          await addTask(c, { area: "crime", text: "OFAC blocked property report", due, who: "compliance", page: "sanctions", about: `ofac-${bp!.id}` });
          return { case: cf.id, status: "blocked", blocked: bp!.id, due };
        }
        await c.q.query("update case_file set status = 'closed', decision = 'close', reason = $2, decided_day = $3, decided_by = $4 where id = $1", [cf.id, x.reason, c.day, c.staff]);
        return { case: cf.id, status: "closed" };
      },
    }),
    "blocked.report": def({
      title: "Mark a blocked property report as sent", who: WATCH, secret: true, hide: () => ({ work: "secret case work" }), input: z.strictObject({ blocked: z.number().int().positive(), note: text }),
      run: async (c, x) => {
        const r = await c.q.query("update blocked_property set reported_day = $2, reported_by = $3, note = $4 where id = $1 and reported_day is null", [x.blocked, c.day, c.staff, x.note]);
        if (!r.rowCount) throw new RuleError("There is no such blocked property, or it was reported before.");
        await finishTask(c, "crime", `ofac-${x.blocked}`);
        return { blocked: x.blocked };
      },
    }),
    "blocked.annual": def({
      title: "Record the yearly blocked property report", who: WATCH, input: z.strictObject({ year: z.number().int().min(2000).max(2100), note: text }),
      run: async (c, x) => {
        const heldOn = `${x.year}-06-30`, n = await one<{ n: number }>(c.q, "select count(*)::int n from blocked_property where blocked_day <= $1", [heldOn]);
        if (!n!.n) throw new RuleError(`No blocked property was held on ${heldOn}.`);
        const due = `${x.year}-09-30`;
        await c.q.query("insert into blocked_annual (year, due_day, sent_day, sent_by, note) values ($1,$2,$3,$4,$5) on conflict (year) do update set due_day = excluded.due_day, sent_day = excluded.sent_day, sent_by = excluded.sent_by, note = excluded.note", [x.year, due, c.day, c.staff, x.note]);
        await finishTask(c, "crime", `ofac-year-${x.year}`);
        return { year: x.year, due };
      },
    }),
    "block.release": def({
      title: "Release a block on an account", who: WATCH, hide: (x) => ({ block: x.block, reason: "(secret)", ...(x.licence ? { licence: "(secret)" } : {}) }),
      second: () => "Releasing a block needs a second person.",
      input: z.strictObject({ block: z.number().int().positive(), reason: text, licence: text.optional() }),
      run: async (c, x) => {
        const bl = await one<{ id: number; kind: string; lifted: Day | null }>(c.q, "select id, kind, lifted from block where id = $1 for update", [x.block]);
        if (!bl || bl.lifted) throw new RuleError("There is no such block, or it was released before.");
        if (bl.kind === "sanctions" && !x.licence) throw new RuleError("A sanctions block needs an OFAC licence or compliance release reference first (31 CFR 501.801, 501.806).");
        await c.q.query("update block set lifted = $2, lifted_by = $3 where id = $1", [bl.id, c.day, c.staff]);
        await c.q.query("update fraud set hold_kind = null, block_ref = null, hold_until = null where block_ref = $1", [bl.id]);
        return { block: bl.id, released: c.day, licence: x.licence ?? null };
      },
    }),
    "hold.release": def({
      title: "Release a hold on an account", who: WATCH, hide: (x) => ({ hold: x.hold, reason: "(secret)" }),
      second: () => "Releasing a hold needs a second person.",
      input: z.strictObject({ hold: z.number().int().positive(), reason: text }),
      run: async (c, x) => {
        const h = await one<{ id: number }>(c.q, "select id from hold where id = $1 for update", [x.hold]);
        if (!h) throw new RuleError("There is no such hold.");
        await c.q.query("delete from hold where id = $1", [h.id]);
        await c.q.query("update fraud set hold_kind = null, hold_ref = null, hold_amount = null, hold_until = null where hold_ref = $1", [h.id]);
        return { hold: h.id, released: c.day };
      },
    }),
    "ctr.dismiss": def({
      title: "Dismiss a large cash report that is no longer needed", who: WATCH, input: z.strictObject({ ctr: z.number().int().positive(), reason: text }),
      run: async (c, x) => {
        const k = await one<{ id: number; day: Day; customer: string; status: string }>(c.q, "select id, day, customer, status from ctr where id = $1 for update", [x.ctr]);
        if (!k) throw new RuleError("There is no such large cash report.");
        if (k.status !== "open") throw new RuleError("Only an open report can be dismissed.");
        const limit = await ruleValue(c.q, c.bank.cfg.kind, c.day, "cash-report", 1_000_000), t = await cashTotals(c.q, k.day, k.customer);
        if (t.cin > limit || t.cout > limit) throw new RuleError("The cash on that day is still over the limit.");
        await c.q.query("update ctr set status = 'dismissed', dismissed_day = $2, dismissed_by = $3, dismiss_reason = $4 where id = $1", [k.id, c.day, c.staff, x.reason]);
        await finishTask(c, "crime", `ctr-${k.id}`);
        return { ctr: k.id, status: "dismissed" };
      },
    }),
    "ctr.fill": def({
      title: "Fill in a large cash report", who: WATCH, hide: (x) => ({ ...x, idNumber: `(ends in ${x.idNumber.slice(-4)})` }),
      input: z.strictObject({ ctr: z.number().int().positive(), conductor: text, idType: z.enum(["driver's license", "state id", "passport", "alien registration", "other"]), idNumber: z.string().regex(/^[A-Za-z0-9-]{4,25}$/, "An ID number has 4 to 25 letters or numbers."), onBehalf: text }),
      run: async (c, x) => {
        const k = await one<{ status: string }>(c.q, "select status from ctr where id = $1 for update", [x.ctr]);
        if (!k) throw new RuleError("There is no such large cash report.");
        if (k.status === "filed") throw new RuleError("That report was filed already.");
        if (k.status === "dismissed") throw new RuleError("That report was dismissed.");
        await c.q.query("update ctr set conductor = $2, id_type = $3, id_secret = $4, id_last4 = $5, on_behalf = $6 where id = $1", [x.ctr, x.conductor, x.idType, hide(x.idNumber), x.idNumber.slice(-4), x.onBehalf]);
        return { ctr: x.ctr };
      },
    }),
    "ctr.file": def({
      title: "Mark a large cash report as filed", who: WATCH, input: z.strictObject({ ctr: z.number().int().positive() }),
      run: async (c, x) => {
        const k = await one<{ status: string; conductor: string | null; id_secret: string | null }>(c.q, "select status, conductor, id_secret from ctr where id = $1 for update", [x.ctr]);
        if (!k) throw new RuleError("There is no such large cash report.");
        if (k.status === "filed") throw new RuleError("That report was filed already.");
        if (k.status === "dismissed") throw new RuleError("That report was dismissed.");
        if (!k.conductor || !k.id_secret) throw new RuleError("Fill in who brought the cash and the ID first.");
        const years = await ruleValue(c.q, c.bank.cfg.kind, c.day, "ctr-keep", 5);
        const keep = addMonths(c.day, years * 12);
        await c.q.query("update ctr set status = 'filed', filed_day = $2, filed_by = $3, keep_until = $4 where id = $1", [x.ctr, c.day, c.staff, keep]);
        await finishTask(c, "crime", `ctr-${x.ctr}`);
        return { ctr: x.ctr, keepUntil: keep };
      },
    }),
    "exempt.add": def({
      title: "Excuse a customer from large cash reports", who: WATCH, second: () => "Excusing a customer from large cash reports needs a second person.",
      input: z.strictObject({ customer: id, reason: text }),
      run: async (c, x) => {
        const cu = await one<{ id: string; kind: string }>(c.q, "select id, kind from customer where id = $1", [x.customer]);
        if (!cu) throw new RuleError(`There is no customer ${x.customer}.`);
        if (!EXEMPT_REASONS.includes(x.reason)) throw new RuleError("Choose one of the reasons on the form.");
        if (cu.kind === "person") throw new RuleError("A natural person cannot be an excused person. 31 CFR 1020.315 lists banks, governments and businesses.");
        if (x.reason === "Government" && cu.kind !== "government") throw new RuleError("Only a government department, agency or entity can be excused for this reason (31 CFR 1020.315(b)(2)).");
        if (["Bank", "Listed company"].includes(x.reason) && cu.kind !== "business") throw new RuleError("That reason is for a bank or a listed company (31 CFR 1020.315(b)(1), (b)(4)).");
        if (["Business for at least 2 months", "Payroll customer"].includes(x.reason)) {
          const old = await one(c.q, "select 1 from deposit d join product p on p.id = d.product where d.customer = $1 and d.status = 'open' and p.type in ('checking','savings') and d.opened <= $2 limit 1", [x.customer, addMonths(c.day, -2)]);
          if (!old) throw new RuleError("The law needs a transaction account at the bank for at least 2 months (31 CFR 1020.315(b)(6)).");
        }
        const years = await ruleValue(c.q, c.bank.cfg.kind, c.day, "exempt-review", 1);
        await c.q.query("insert into exempt (customer, reason, since, reviewed, next_review, active, added_by) values ($1,$2,$3,$3,$4,true,$5) on conflict (customer) do update set reason = excluded.reason, since = excluded.since, reviewed = excluded.reviewed, next_review = excluded.next_review, active = true, added_by = excluded.added_by",
          [x.customer, x.reason, c.day, addMonths(c.day, years * 12), c.staff]);
        return { customer: x.customer };
      },
    }),
    "exempt.review": def({
      title: "Review an excused customer", who: WATCH, input: z.strictObject({ customer: id, keep: z.boolean(), reason: text.optional() }),
      run: async (c, x) => {
        const e = await one<{ customer: string }>(c.q, "select customer from exempt where customer = $1 for update", [x.customer]);
        if (!e) throw new RuleError("That customer is not on the excused list.");
        const years = await ruleValue(c.q, c.bank.cfg.kind, c.day, "exempt-review", 1);
        if (x.keep) await c.q.query("update exempt set reviewed = $2, next_review = $3, active = true where customer = $1", [x.customer, c.day, addMonths(c.day, years * 12)]);
        else await c.q.query("update exempt set reviewed = $2, active = false where customer = $1", [x.customer, c.day]);
        await finishTask(c, "crime", `exempt-${x.customer}`);
        return { customer: x.customer, active: x.keep };
      },
    }),
    "alert.settings": def({
      title: "Change an alert rule", who: WATCH, second: () => "Changing an alert rule needs a second person.",
      input: z.strictObject({ rule: text, on: z.boolean().optional(), settings: z.record(z.string(), z.union([z.number(), z.boolean()])).optional() }),
      run: async (c, x) => {
        const d = ALERT_DEFS[x.rule];
        if (!d) throw new RuleError("There is no such alert rule.");
        await ensureAlertRules(c.q);
        const row = (await one<AlertRuleRow>(c.q, `select ${ALERT_COLS} from alert_rule where id = $1 for update`, [x.rule]))!;
        const next = { ...row.settings };
        for (const [k, v] of Object.entries(x.settings ?? {})) {
          if (!(k in d.settings)) throw new RuleError(`There is no setting called ${k}.`);
          if (typeof d.settings[k] === "boolean" && typeof v !== "boolean") throw new RuleError(`${k} must be yes or no.`);
          if (typeof d.settings[k] === "number" && (typeof v !== "number" || !Number.isInteger(v) || v < 0)) throw new RuleError(`${k} must be a whole number of zero or more.`);
          if (typeof d.settings[k] === "number" && typeof v === "number" && v > settingMax(k)) throw new RuleError(`${k} is too large.`);
          next[k] = v;
        }
        await c.q.query("update alert_rule set on_off = $2, settings = $3::jsonb where id = $1", [x.rule, x.on ?? row.on_off, JSON.stringify(next)]);
        return { rule: x.rule };
      },
    }),
    "alert.take": def({
      title: "Take an alert", who: WATCH, input: z.strictObject({ alert: z.number().int().positive() }),
      run: async (c, x) => {
        const r = await c.q.query("update alert set owner = $2, status = case when status = 'new' then 'working' else status end where id = $1 and status <> 'closed'", [x.alert, c.staff]);
        if (!r.rowCount) throw new RuleError("There is no such open alert.");
        return { alert: x.alert };
      },
    }),
    "alert.note": def({
      title: "Add a note to an alert", who: WATCH, input: z.strictObject({ alert: z.number().int().positive(), note: text }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from alert where id = $1", [x.alert]))) throw new RuleError("There is no such alert.");
        await c.q.query("insert into alert_note (alert, day, staff, note) values ($1,$2,$3,$4)", [x.alert, c.day, c.staff, x.note]);
        return { alert: x.alert };
      },
    }),
    "alert.finish": def({
      title: "Finish an alert", who: WATCH, input: z.strictObject({ alert: z.number().int().positive(), result: z.enum(["nothing", "case"]), note: text }),
      run: async (c, x) => {
        const a = await one<{ id: number; customer: string | null; facts: string; amount: Cents; status: string }>(c.q, "select * from alert where id = $1 for update", [x.alert]);
        if (!a) throw new RuleError("There is no such alert.");
        if (a.status === "closed") throw new RuleError("That alert is closed already.");
        await c.q.query("insert into alert_note (alert, day, staff, note) values ($1,$2,$3,$4)", [a.id, c.day, c.staff, x.note]);
        let caseId: number | null = null;
        if (x.result === "case") {
          const name = a.customer ? (await one<{ name: string }>(c.q, "select name from customer where id = $1", [a.customer]))?.name ?? a.customer : "Unknown";
          caseId = (await one<{ id: number }>(c.q, "insert into case_file (kind, subject, customer, name, summary, status, opened, opened_by, amount, command_key) values ('alert',$1,$2,$3,$4,'open',$5,$6,$7,$8) returning id",
            [a.customer, a.customer, name, `${a.facts} ${x.note}`.slice(0, 2000), c.day, c.staff, a.amount, c.command]))!.id;
        }
        await c.q.query("update alert set status = 'closed', result = $2, case_id = $3, closed_day = $4, closed_by = $5 where id = $1", [a.id, x.result, caseId, c.day, c.staff]);
        return { alert: a.id, case: caseId };
      },
    }),
    "sar.open": def({
      title: "Open a suspicious activity report case", who: WATCH, secret: true, hide: () => ({ work: "secret case work" }),
      input: z.strictObject({ customer: id, detected: date, hasSuspect: z.boolean().default(true), category: z.enum(["structuring", "money-laundering", "fraud", "other"]).default("other"), narrative: longText, amount: money, people: text }),
      run: async (c, x) => {
        if (x.detected > c.day) throw new RuleError("The first day that the bank saw the facts cannot be after today.");
        const cust = await one<{ name: string }>(c.q, "select name from customer where id = $1", [x.customer]);
        if (!cust) throw new RuleError(`There is no customer ${x.customer}.`);
        const base = await ruleValue(c.q, c.bank.cfg.kind, c.day, "sar-days", 30);
        const extra = x.hasSuspect ? 0 : await ruleValue(c.q, c.bank.cfg.kind, c.day, "sar-days-no-suspect", 30);
        const due = addDays(x.detected, base + extra);
        const cf = await one<{ id: number }>(c.q, "insert into case_file (kind, subject, customer, name, summary, status, opened, opened_by, amount, command_key) values ('sar',$1,$2,$3,'Suspicious activity report case','open',$4,$5,$6,$7) returning id",
          [x.customer, x.customer, cust.name, c.day, c.staff, x.amount, c.command]);
        const s = await one<{ id: number }>(c.q, "insert into sar (case_id, customer, opened_day, detected_day, due_day, has_suspect, category, narrative, amount, people) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id",
          [cf!.id, x.customer, c.day, x.detected, due, x.hasSuspect, x.category, x.narrative, x.amount, x.people]);
        await addTask(c, { area: "crime", text: "Suspicious activity report", due, who: "compliance", page: "cases", about: `sar-${s!.id}` });
        return { sar: s!.id, due };
      },
    }),
    "sar.update": def({
      title: "Change a suspicious activity report case", who: WATCH, secret: true, hide: () => ({ work: "secret case work" }),
      input: z.strictObject({ sar: z.number().int().positive(), narrative: longText.optional(), amount: money.optional(), people: text.optional(), hasSuspect: z.boolean().optional() }),
      run: async (c, x) => {
        const s = await one<{ id: number; status: string; detected_day: Day; due_day: Day; has_suspect: boolean }>(c.q, "select id, status, detected_day, due_day, has_suspect from sar where id = $1 for update", [x.sar]);
        if (!s) throw new RuleError("There is no such report.");
        if (s.status !== "open") throw new RuleError("This report was decided already.");
        // The clock starts on the first day that the bank saw the facts. A later change to the suspect does not move it (31 CFR 1020.320(b)(3)).
        const hasSuspect = x.hasSuspect ?? s.has_suspect;
        await c.q.query("update sar set narrative = coalesce($2, narrative), amount = coalesce($3, amount), people = coalesce($4, people), has_suspect = $5 where id = $1", [s.id, x.narrative ?? null, x.amount ?? null, x.people ?? null, hasSuspect]);
        return { sar: s.id, due: s.due_day };
      },
    }),
    "sar.decide": def({
      title: "Decide a suspicious activity report case", who: WATCH, secret: true, hide: () => ({ work: "secret case work" }),
      input: z.strictObject({ sar: z.number().int().positive(), file: z.boolean(), reason: text, bsaId: text.optional() }),
      run: async (c, x) => {
        const s = await one<{ id: number; status: string }>(c.q, "select id, status from sar where id = $1 for update", [x.sar]);
        if (!s) throw new RuleError("There is no such report.");
        if (s.status !== "open") throw new RuleError("This report was decided before.");
        await c.q.query("update sar set decision = $2, reason = $3, decided_day = $4, decided_by = $5 where id = $1", [s.id, x.file ? "file" : "no-file", x.reason, c.day, c.staff]);
        await c.q.query("update case_file set status = $2, decision = $3, reason = $4, decided_day = $5, decided_by = $6 where id = (select case_id from sar where id = $1)", [s.id, x.file ? "closed" : "cleared", x.file ? "file" : "no-file", x.reason, c.day, c.staff]);
        await finishTask(c, "crime", `sar-${s.id}`);
        if (!x.file) { await c.q.query("update sar set status = 'closed-no-file' where id = $1", [s.id]); return { sar: s.id, status: "closed-no-file" }; }
        const years = await ruleValue(c.q, c.bank.cfg.kind, c.day, "sar-keep", 5), reviewDays = await ruleValue(c.q, c.bank.cfg.kind, c.day, "sar-review-days", 90);
        const keep = addMonths(c.day, years * 12), review = addDays(c.day, reviewDays);
        await c.q.query("update sar set status = 'filed', filed_day = $2, filed_by = $3, bsa_id = $4, keep_until = $5, review_due = $6 where id = $1", [s.id, c.day, c.staff, x.bsaId ?? null, keep, review]);
        await addTask(c, { area: "crime", text: "SAR repeat review", due: review, who: "compliance", page: "cases", about: `sar-${s.id}` });
        return { sar: s.id, status: "filed", keepUntil: keep, reviewDue: review };
      },
    }),
    "sar.review": def({
      title: "Record the 90-day review of a report", who: WATCH, secret: true, hide: () => ({ work: "secret case work" }),
      input: z.strictObject({ sar: z.number().int().positive(), continued: z.boolean(), note: longText }),
      run: async (c, x) => {
        const s = await one<{ id: number; status: string }>(c.q, "select id, status from sar where id = $1 for update", [x.sar]);
        if (!s) throw new RuleError("There is no such report.");
        if (s.status !== "filed") throw new RuleError("Only a filed report has a repeat review.");
        const reviewDays = await ruleValue(c.q, c.bank.cfg.kind, c.day, "sar-review-days", 90), review = x.continued ? addDays(c.day, reviewDays) : null;
        await c.q.query("update sar set reviewed_day = $2, review_note = $3, review_due = $4 where id = $1", [s.id, c.day, x.note, review]);
        await finishTask(c, "crime", `sar-${s.id}`);
        if (review) await addTask(c, { area: "crime", text: "SAR repeat review", due: review, who: "compliance", page: "cases", about: `sar-${s.id}` });
        return { sar: s.id, reviewDue: review };
      },
    }),
    "request.load": def({
      title: "Load a government name request", who: WATCH, secret: true, hide: () => ({ work: "secret case work" }),
      input: z.strictObject({ agency: text, posted: date, note: text.optional(), names: z.array(z.string().trim().min(2).max(200)).min(1).max(100) }),
      run: async (c, x) => {
        const days = await ruleValue(c.q, c.bank.cfg.kind, c.day, "req314-days", 14), due = addDays(x.posted, days);
        const monthsAcc = await ruleValue(c.q, c.bank.cfg.kind, c.day, "req314-accounts", 12), monthsTxn = await ruleValue(c.q, c.bank.cfg.kind, c.day, "req314-transactions", 6);
        const g = await one<{ id: number }>(c.q, "insert into gov_request (agency, posted_day, due_day, note, made_by) values ($1,$2,$3,$4,$5) returning id", [x.agency, x.posted, due, x.note ?? null, c.staff]);
        const rid = g!.id;
        for (const [i, name] of x.names.entries()) await c.q.query("insert into gov_request_name (request, n, name) values ($1,$2,$3)", [rid, i + 1, name]);
        const list = new NameMatcher(x.names.map((name, i) => ({ entNum: String(i + 1), name, type: "", program: "", title: "", callSign: "", vesselType: "", tonnage: "", grt: "", vesselFlag: "", vesselOwner: "", remarks: "" })));
        const customers = await many<{ id: string; name: string }>(c.q, "select id, name from customer order by id"), hits: { customer: string; customerName: string; name: string }[] = [], matchedNames = new Set<number>();
        for (const cu of customers) {
          const m = list.best(cu.name, 0.92);
          if (!m) continue;
          const idx = Number(m.entry.entNum) - 1;
          hits.push({ customer: cu.id, customerName: cu.name, name: x.names[idx]! }); matchedNames.add(idx);
        }
        const accStart = addMonths(x.posted, -monthsAcc), txnStart = addMonths(x.posted, -monthsTxn);
        let matchRows = 0;
        for (const h of hits) {
          const accounts = await many<{ id: string; number: string; opened: Day; closed: Day | null; status: string; balance: Cents }>(c.q, `select d.id, d.number, d.opened, d.closed, d.status, (-a.balance)::bigint balance from deposit d join acct a on a.id = d.id
            where (d.customer = $1 or exists (select 1 from deposit_owner o where o.deposit = d.id and o.customer = $1)) and d.opened <= $2 and (d.closed is null or d.closed >= $3) order by d.id`, [h.customer, x.posted, accStart]);
          for (const a of accounts) {
            matchRows++;
            await c.q.query("insert into gov_match (request, name, matched_name, kind, customer, deposit, day, amount, detail) values ($1,$2,$3,'account',$4,$5,$6,$7,$8)",
              [rid, h.name, h.customerName, h.customer, a.id, a.opened, a.balance, `Account ${a.number}, opened ${a.opened}${a.closed ? `, closed ${a.closed}` : ""}, ${a.status}.`]);
          }
          // Loans are accounts too.
          const loans = await many<{ id: string; start: Day; status: string; principal: Cents }>(c.q, `select l.id, coalesce((l.terms->>'start')::date, l.asked) start, l.status,
              coalesce((l.state->>'principal')::bigint, (l.terms->>'principal')::bigint, 0)::bigint principal
            from loan l where l.customer = $1 and coalesce((l.terms->>'start')::date, l.asked) <= $2
              and (l.status in ('asked','approved','active') or coalesce((select max(day) from loan_event e where e.loan = l.id), l.asked) >= $3) order by l.id`, [h.customer, x.posted, accStart]);
          for (const l of loans) {
            matchRows++;
            await c.q.query("insert into gov_match (request, name, matched_name, kind, customer, deposit, day, amount, detail) values ($1,$2,$3,'account',$4,$5,$6,$7,$8)",
              [rid, h.name, h.customerName, h.customer, l.id, l.start, l.principal, `Loan ${l.id}, opened ${l.start}, ${l.status}.`]);
          }
          const accIds = [...accounts.map((a) => a.id), ...loans.map((l) => l.id)];
          const txns = await many<{ id: number; day: Day; kind: string; memo: string; amount: Cents }>(c.q, `select e.id, e.day, e.kind, e.memo, coalesce((select sum(l.amount) from line l where l.entry = e.id and l.amount > 0),0)::bigint amount
            from entry e where e.day between $1 and $2 and e.kind not in ('interest','deposit-interest','start','undo','year-end','reserve')
              and (e.customer = $3 or exists (select 1 from line l where l.entry = e.id and l.acct = any($4::text[])))
            order by e.day desc, e.id desc`, [txnStart, x.posted, h.customer, accIds]);
          for (const t of txns) {
            matchRows++;
            await c.q.query("insert into gov_match (request, name, matched_name, kind, customer, entry, day, amount, detail) values ($1,$2,$3,'transaction',$4,$5,$6,$7,$8)",
              [rid, h.name, h.customerName, h.customer, t.id, t.day, t.amount, `Entry ${t.id}, ${t.kind}: ${t.memo}.`]);
          }
        }
        // People who only received a transfer from our customer are not customers. Their names are in the transfer file.
        const transfers = await many<{ id: number; deposit: string; name: string; routing: string; account: string; amount: Cents }>(c.q, "select id, deposit, name, routing, account, amount from transfer order by id");
        for (const t of transfers) {
          const m = list.best(t.name, 0.92);
          if (!m) continue;
          const idx = Number(m.entry.entNum) - 1, requested = x.names[idx]!;
          matchedNames.add(idx);
          const e = await one<{ id: number; day: Day }>(c.q, `select e.id, e.day from entry e join command cm on cm.key = e.command join line l on l.entry = e.id
            where cm.type = 'transfer.send' and cm.input->>'deposit' = $1 and cm.input->>'name' = $2 and cm.input->>'amount' ~ '^[0-9]+$' and (cm.input->>'amount')::bigint = $3
              and l.acct = $1 and e.day between $4 and $5 order by e.id desc limit 1`, [t.deposit, t.name, t.amount, txnStart, x.posted]);
          matchRows++;
          await c.q.query("insert into gov_match (request, name, matched_name, kind, customer, entry, day, amount, detail) values ($1,$2,$3,'transaction',null,$4,$5,$6,$7)",
            [rid, requested, t.name, e?.id ?? null, e?.day ?? x.posted, t.amount, `Transfer ${t.id} to ${t.name} at routing ${t.routing}, account ${t.account}.`]);
        }
        for (const i of matchedNames) await c.q.query("update gov_request_name set matched = true where request = $1 and n = $2", [rid, i + 1]);
        await addTask(c, { area: "crime", text: "Answer government name request", due, who: "compliance", page: "cases", about: `req-${rid}` });
        return { request: rid, due, matchedNames: matchedNames.size, matches: matchRows };
      },
    }),
    "request.answer": def({
      title: "Record the answer to a government name request", who: WATCH, secret: true, hide: () => ({ work: "secret case work" }),
      input: z.strictObject({ request: z.number().int().positive(), answer: text }),
      run: async (c, x) => {
        const g = await one<{ id: number; status: string }>(c.q, "select id, status from gov_request where id = $1 for update", [x.request]);
        if (!g) throw new RuleError("There is no such name request.");
        if (g.status !== "open") throw new RuleError("That request was answered already.");
        await c.q.query("update gov_request set status = 'answered', answered_day = $2, answered_by = $3, answer = $4 where id = $1", [g.id, c.day, c.staff, x.answer]);
        await finishTask(c, "crime", `req-${g.id}`);
        return { request: g.id };
      },
    }),
    "risk.scan": def({
      title: "Set a risk level for every customer who has none", who: WATCH, input: z.strictObject({}),
      run: async (c) => ({ set: await scanRisks(c) }),
    }),
    "risk.assess": def({
      title: "Set the risk level of a customer", who: WATCH,
      input: z.strictObject({ customer: id, country: text.optional(), cashUse: z.enum(["low", "medium", "high"]).optional(), businessType: text.optional() }),
      run: async (c, x) => {
        const cu = await one<{ id: string; kind: string; since: Day }>(c.q, "select id, kind, since from customer where id = $1", [x.customer]);
        if (!cu) throw new RuleError(`There is no customer ${x.customer}.`);
        const old = await one<{ country: string; cash_use: string; business_type: string }>(c.q, "select country, cash_use, business_type from risk where customer = $1", [x.customer]);
        const country = x.country ?? old?.country ?? "United States", cashUse = x.cashUse ?? old?.cash_use ?? "low", businessType = x.businessType ?? old?.business_type ?? "none";
        const r = riskOf({ kind: cu.kind, country, cashUse, businessType, ageYears: Math.max(0, daysBetween(cu.since, c.day) / 365) });
        const next = addMonths(c.day, r.reviewMonths), extra = r.extraDays === null ? null : addDays(c.day, r.extraDays);
        await c.q.query(`insert into risk (customer, country, cash_use, business_type, points, level, reasons, assessed_day, next_review, extra_due, extra_done, extra_note, assessed_by)
          values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,null,null,$11)
          on conflict (customer) do update set country = excluded.country, cash_use = excluded.cash_use, business_type = excluded.business_type, points = excluded.points, level = excluded.level, reasons = excluded.reasons, assessed_day = excluded.assessed_day, next_review = excluded.next_review, extra_due = excluded.extra_due, extra_done = null, extra_note = null, assessed_by = excluded.assessed_by`,
          [x.customer, country, cashUse, businessType, r.points, r.level, JSON.stringify(r.reasons), c.day, next, extra, c.staff]);
        await finishTask(c, "crime", `risk-${x.customer}`);
        await finishTask(c, "crime", `riskx-${x.customer}`);
        if (r.level === "high") await addTask(c, { area: "crime", text: "Extra check for high-risk customer", due: extra ?? addDays(c.day, 30), who: "compliance", page: "crime", about: `riskx-${x.customer}` });
        return { customer: x.customer, points: r.points, level: r.level, reasons: r.reasons, nextReview: next };
      },
    }),
    "risk.extra": def({
      title: "Record the extra check for a high-risk customer", who: WATCH, input: z.strictObject({ customer: id, note: text }),
      run: async (c, x) => {
        const r = await c.q.query("update risk set extra_done = $2, extra_note = $3 where customer = $1 and level = 'high'", [x.customer, c.day, x.note]);
        if (!r.rowCount) throw new RuleError("That customer is not high risk, or has no risk level.");
        await finishTask(c, "crime", `riskx-${x.customer}`);
        return { customer: x.customer };
      },
    }),
    "fraud.open": def({
      title: "Report a fraud alert", who: [...TELLERS, "operations", "compliance"],
      input: z.strictObject({ customer: id.optional(), deposit: id.optional(), kind: text, summary: text, amount: money }),
      run: async (c, x) => {
        let customer = x.customer ?? null, deposit = x.deposit ?? null;
        if (deposit) { const d = await getDeposit(c, deposit); customer = customer ?? d.customer; }
        if (!customer) throw new RuleError("Choose a customer or an account.");
        if (!(await one(c.q, "select 1 from customer where id = $1", [customer]))) throw new RuleError(`There is no customer ${customer}.`);
        const f = await one<{ id: number }>(c.q, "insert into fraud (day, customer, deposit, source, kind, summary, amount, opened_by) values ($1,$2,$3,'person',$4,$5,$6,$7) returning id", [c.day, customer, deposit, x.kind, x.summary, x.amount, c.staff]);
        return { fraud: f!.id };
      },
    }),
    "fraud.take": def({
      title: "Take a fraud alert", who: WATCH, input: z.strictObject({ fraud: z.number().int().positive() }),
      run: async (c, x) => {
        const r = await c.q.query("update fraud set owner = $2, status = case when status = 'open' then 'working' else status end where id = $1 and status <> 'closed'", [x.fraud, c.staff]);
        if (!r.rowCount) throw new RuleError("There is no such open fraud alert.");
        return { fraud: x.fraud };
      },
    }),
    "fraud.note": def({
      title: "Add a note to a fraud alert", who: WATCH, input: z.strictObject({ fraud: z.number().int().positive(), note: text }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from fraud where id = $1", [x.fraud]))) throw new RuleError("There is no such fraud alert.");
        await c.q.query("insert into fraud_note (fraud, day, staff, note) values ($1,$2,$3,$4)", [x.fraud, c.day, c.staff, x.note]);
        return { fraud: x.fraud };
      },
    }),
    "fraud.hold": def({
      title: "Hold money for a fraud alert", who: WATCH,
      input: z.strictObject({ fraud: z.number().int().positive(), mode: z.enum(["amount", "account"]), amount: money.optional(), until: date.optional(), why: text }),
      run: async (c, x) => {
        const f = await one<{ id: number; deposit: string | null; status: string }>(c.q, "select id, deposit, status from fraud where id = $1 for update", [x.fraud]);
        if (!f) throw new RuleError("There is no such fraud alert.");
        if (f.status === "closed") throw new RuleError("That fraud alert is closed.");
        if (!f.deposit) throw new RuleError("This alert is not tied to an account.");
        if (x.mode === "account") {
          const until = x.until ?? addDays(c.day, 10);
          if (until <= c.day) throw new RuleError("The block must end after today.");
          const bid = await addBlock(c, { deposit: f.deposit, way: "both", kind: "fraud", why: x.why, until });
          await c.q.query("update fraud set hold_kind = 'block', block_ref = $2, hold_until = $3, status = case when status = 'open' then 'working' else status end where id = $1", [f.id, bid, until]);
          return { fraud: f.id, block: bid, until };
        }
        if (!x.amount || !x.until) throw new RuleError("Give the amount and the day the hold ends.");
        if (x.until <= c.day) throw new RuleError("The hold must end after today.");
        const d = await getDeposit(c, f.deposit), can = available(d);
        if (x.amount > can) throw new RuleError(`Only ${usd(can)} can be held in that account today.`);
        const h = await one<{ id: number }>(c.q, "insert into hold (deposit, amount, until, why) values ($1,$2,$3,$4) returning id", [f.deposit, x.amount, x.until, x.why]);
        await c.q.query("update fraud set hold_kind = 'hold', hold_ref = $2, hold_amount = $3, hold_until = $4, status = case when status = 'open' then 'working' else status end where id = $1", [f.id, h!.id, x.amount, x.until]);
        return { fraud: f.id, hold: h!.id, amount: x.amount, until: x.until };
      },
    }),
    "fraud.loss": def({
      title: "Record a fraud loss", who: WATCH, second: () => "Recording a fraud loss needs a second person.",
      input: z.strictObject({ fraud: z.number().int().positive(), amount: money, payTo: z.union([z.literal("cash"), id]) }),
      run: async (c, x) => {
        const f = await one<{ id: number; customer: string | null; status: string }>(c.q, "select id, customer, status from fraud where id = $1", [x.fraud]);
        if (!f) throw new RuleError("There is no such fraud alert.");
        if (f.status === "closed") throw new RuleError("That fraud alert is closed.");
        const dest = x.payTo === "cash" ? await cashOf(c) : (await getDeposit(c, x.payTo)).id;
        const entry = await post(c, { kind: "fraud-loss", memo: `Fraud loss on alert ${f.id}`, customer: f.customer }, [[GL.coFraud, x.amount], [dest, -x.amount]]);
        await c.q.query("insert into fraud_posting (fraud, day, kind, amount, entry, made_by) values ($1,$2,'loss',$3,$4,$5)", [f.id, c.day, x.amount, entry, c.staff]);
        return { fraud: f.id, entry };
      },
    }),
    "fraud.recover": def({
      title: "Record money that came back after a fraud", who: WATCH, second: () => "Recording money that came back needs a second person.",
      input: z.strictObject({ fraud: z.number().int().positive(), amount: money, from: z.union([z.literal("cash"), z.literal("bank"), id]).default("bank") }),
      run: async (c, x) => {
        const f = await one<{ id: number; customer: string | null; deposit: string | null; status: string }>(c.q, "select id, customer, deposit, status from fraud where id = $1", [x.fraud]);
        if (!f) throw new RuleError("There is no such fraud alert.");
        if (f.status === "closed") throw new RuleError("That fraud alert is closed.");
        let src: string;
        if (x.from === "cash") src = await cashOf(c);
        else if (x.from === "bank") src = GL.fed; // another bank or a card company sent it back
        else {
          if (x.from !== f.deposit) throw new RuleError("Money can come back only from the account of this fraud alert.");
          const d = await getDeposit(c, x.from);
          mustHave(d, x.amount);
          src = d.id;
        }
        const entry = await post(c, { kind: "fraud-recover", memo: `Fraud money came back, alert ${f.id}`, customer: f.customer }, [[src, x.amount], [GL.coFraud, -x.amount]]);
        await c.q.query("insert into fraud_posting (fraud, day, kind, amount, entry, made_by) values ($1,$2,'recovery',$3,$4,$5)", [f.id, c.day, x.amount, entry, c.staff]);
        return { fraud: f.id, entry };
      },
    }),
    "fraud.close": def({
      title: "Close a fraud alert", who: WATCH,
      second: async (c, x) => {
        const f = await one<{ block_ref: number | null; hold_ref: number | null }>(c.q, "select block_ref, hold_ref from fraud where id = $1", [x.fraud]);
        return f && (f.block_ref !== null || f.hold_ref !== null) ? "Closing a fraud alert and releasing its hold needs a second person." : null;
      },
      input: z.strictObject({ fraud: z.number().int().positive(), outcome: text }),
      run: async (c, x) => {
        const f = await one<{ id: number; status: string; block_ref: number | null; hold_ref: number | null }>(c.q, "select id, status, block_ref, hold_ref from fraud where id = $1 for update", [x.fraud]);
        if (!f || f.status === "closed") throw new RuleError("There is no such open fraud alert.");
        if (f.block_ref) await c.q.query("update block set lifted = $2, lifted_by = $3 where id = $1 and lifted is null", [f.block_ref, c.day, c.staff]);
        if (f.hold_ref) await c.q.query("delete from hold where id = $1", [f.hold_ref]);
        await c.q.query("update fraud set status = 'closed', closed_day = $2, outcome = $3, hold_kind = null, hold_ref = null, hold_amount = null, hold_until = null, block_ref = null where id = $1", [f.id, c.day, x.outcome]);
        return { fraud: f.id };
      },
    }),
  },
  look: async (c, x) => {
    if (x.what === "open") {
      if (await personBlocked(c.q, x.customer)) throw new RuleError("This person is blocked under the sanctions rules. No new account or loan can be opened for them.");
      return;
    }
    if (x.what === "customer" || x.what === "payee") {
      const list = await currentList(c.q);
      if (!list) return;
      const matcher = await matcherFor(c.q, list), threshold = await thresholdOf(c.q), m = matcher.best(x.name, threshold);
      if (!m) { await recordCheck(c, { day: c.day, version: list.version, what: x.what, subject: x.customer ?? null, name: x.name, result: "clear" }); return; }
      const norm = normalizeName(x.name);
      let scopeKind: string, scopeValue: string;
      if (x.what === "payee") { scopeKind = "payee"; scopeValue = x.routing || x.account ? `${x.routing ?? ""}|${x.account ?? ""}` : `name:${norm}`; }
      else {
        const exists = await one<{ id: string }>(c.q, "select id from customer where id = $1", [x.customer]);
        if (exists) { scopeKind = "customer"; scopeValue = x.customer; }
        else { scopeKind = "new"; scopeValue = `${norm}|${x.kind ?? ""}|${x.born ?? ""}|${x.address ?? ""}`; }
      }
      const cleared = await one<{ id: number }>(c.q, "select id from case_file where kind = 'sanctions' and status = 'cleared' and list_version = $1 and entry_ent_num = $2 and scope_kind = $3 and scope_value = $4 order by id desc limit 1 for update", [list.version, m.entry.entNum, scopeKind, scopeValue]);
      if (cleared) {
        if (x.what === "customer" && scopeKind === "new") {
          // A clear counts for this one person. Bind it to the customer number that is about to be made.
          await c.q.query("update case_file set scope_kind = 'customer', scope_value = $2, customer = $2 where id = $1", [cleared.id, x.customer]);
        }
        await recordCheck(c, { day: c.day, version: list.version, what: x.what, subject: x.customer ?? null, name: x.name, score: m.score, entry: m.entry, result: "cleared" });
        return;
      }
      const data: SanctionsHold = { kind: "sanctions", what: x.what, customer: x.customer ?? null, name: x.name, norm, entry: m.entry, score: m.score, version: list.version, amount: x.what === "payee" ? x.amount : null, payeeKind: x.what === "payee" ? x.kind : null, scopeKind, scopeValue };
      throw new Hold("This needs a check by the rules officer.", data);
    }
    if ((x.what === "in" || x.what === "out") && x.cash) await maybeLargeCash(c, x);
  },
  held: async (c, data) => {
    const d = data as SanctionsHold;
    if (d.kind !== "sanctions") return;
    const old = await one<{ id: number }>(c.q, "select id from case_file where kind = 'sanctions' and status = 'open' and list_version = $1 and entry_ent_num = $2 and scope_kind = $3 and scope_value = $4 order by id limit 1", [d.version, d.entry.entNum, d.scopeKind, d.scopeValue]);
    let id = old?.id;
    if (id === undefined) {
      const what = d.what === "customer" ? "New customer name" : "Payment name";
      id = (await one<{ id: number }>(c.q, "insert into case_file (kind, subject, customer, name, summary, status, opened, opened_by, list_version, entry_ent_num, entry_name, score, amount, command_key, scope_kind, scope_value) values ('sanctions',$1,$2,$3,$4,'open',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id",
        [d.norm, d.customer, d.name, `${what} matched the sanctions list (${d.entry.program || "list"}).`, c.day, c.staff, d.version, d.entry.entNum, d.entry.name, d.score, d.amount, c.command, d.scopeKind, d.scopeValue]))!.id;
    }
    await recordCheck(c, { day: c.day, version: d.version, what: d.what, subject: d.customer, name: d.name, score: d.score, entry: d.entry, result: "match", caseId: id });
  },
  loanChecks: async (c, x) => {
    if (!(await personBlocked(c.q, x.customer))) return [];
    return [{ id: "sanctions-block", name: "Sanctions block", plain: "This person is blocked under the sanctions rules and cannot take a new loan.", now: "Blocked", limit: "No new loan", status: "fail", cite: "31 CFR 501.801", url: "https://www.ecfr.gov/current/title-31/section-501.801" }];
  },
  night: async (c) => {
    await ensureAlertRules(c.q);
    const alerts = await runAlerts(c), ctr = await scanLargeCash(c), risk = await scanRisks(c), fraudAlerts = await fraudFromLedger(c);
    await scanExempt(c); await dueRiskTasks(c); await annualBlockedTask(c);
    return { alerts, ctrTasks: ctr, riskSet: risk, fraudAlerts };
  },
  reports: {
    "sar-summary": {
      title: "Suspicious activity reports (count only)", who: ["board", "compliance"],
      run: async (q) => {
        const rows = await many<{ yr: string; n: number }>(q, "select to_char(filed_day, 'YYYY') yr, count(*)::int n from sar where status = 'filed' group by 1 order by 1 desc");
        return { title: "Suspicious activity reports filed (count only)", note: "The board sees only the number of reports. No names or details are in this report.", heads: ["Year", "Reports filed"], rows: rows.map((r) => [r.yr, r.n]) };
      },
    },
    "ofac-yearly": {
      title: "OFAC yearly blocked property report", who: ["compliance"],
      run: async (q, _bank, _from, to) => {
        const year = Number(to.slice(0, 4)), heldOn = `${year}-06-30`;
        const rows = await many<{ name: string; customer: string | null; amount: Cents; blocked_day: Day; report_due: Day; reported_day: Day | null }>(q, "select name, customer, amount, blocked_day, report_due, reported_day from blocked_property where blocked_day <= $1 order by id", [heldOn]);
        return { title: `Blocked property held on ${heldOn}`, note: "Yearly OFAC blocked property report (31 CFR 501.603(b)(2)(i)). Due September 30.", heads: ["Name", "Customer", "Amount", "Blocked", "Report due", "Reported"], rows: rows.map((r) => [r.name, r.customer ?? "", usd(r.amount), r.blocked_day, r.report_due, r.reported_day ?? "not yet"]) };
      },
    },
  },
  todo: async (q, day) => {
    const out: { text: string; page: string; id?: string; bad?: boolean; who?: Role[] }[] = [];
    const a = await one<{ n: number }>(q, "select count(*)::int n from alert where status <> 'closed'");
    if (a!.n) out.push({ text: `${a!.n} crime alert${a!.n === 1 ? "" : "s"} to look at`, page: "crime", who: ["compliance", "auditor"] });
    const cs = await one<{ n: number }>(q, "select count(*)::int n from case_file where status = 'open' and kind in ('sanctions', 'alert')");
    if (cs!.n) out.push({ text: `${cs!.n} case${cs!.n === 1 ? "" : "s"} need${cs!.n === 1 ? "s" : ""} a decision`, page: "cases", who: ["compliance"] });
    const s = await one<{ n: number }>(q, "select count(*)::int n from sar where status = 'filed' and to_char(filed_day, 'YYYY') = $1", [day.slice(0, 4)]);
    out.push({ text: `Suspicious activity reports filed this year: ${s!.n}`, page: "reports", who: ["board"] });
    return out;
  },
  reads: (t: Tools) => {
    const deny = (w: { role: string }): void => { if (w.role !== "compliance") throw new BadRequest("There is nothing here.", 404); };
    t.read("crime", ["compliance", "auditor"], async (b, w) => {
      const q = b.pool, d = await t.today(b), own = w.role === "compliance";
      const tasks = await many<{ id: number; text: string; due: Day | null; about: string | null; page: string }>(q, `select id, text, due, about, page from task where area = 'crime' and done is null ${own ? "" : "and about not like 'sar-%' and about not like 'req-%'"} order by due nulls last, id`);
      const alerts = await many<{ id: number; rule: string; rule_name: string; customer: string | null; customer_name: string | null; deposit: string | null; day: Day; facts: string; amount: Cents; status: string; owner: string | null; owner_name: string | null; result: string | null; case_id: number | null }>(q,
        "select a.id, a.rule, r.name rule_name, a.customer, c.name customer_name, a.deposit, a.day, a.facts, a.amount, a.status, a.owner, s.name owner_name, a.result, a.case_id from alert a join alert_rule r on r.id = a.rule left join customer c on c.id = a.customer left join staff s on s.id = a.owner where a.status <> 'closed' order by a.day desc, a.id desc limit 100");
      const notes = alerts.length ? await many<{ alert: number; day: Day; staff: string | null; staff_name: string | null; note: string }>(q, "select n.alert, n.day, n.staff, s.name staff_name, n.note from alert_note n left join staff s on s.id = n.staff where n.alert = any($1::bigint[]) order by n.id", [alerts.map((a) => a.id)]) : [];
      const riskDue = await many<{ customer: string; name: string; level: string; next_review: Day; extra_due: Day | null; extra_done: Day | null }>(q, "select r.customer, c.name, r.level, r.next_review, r.extra_due, r.extra_done from risk r join customer c on c.id = r.customer where r.next_review <= $1 or (r.level = 'high' and r.extra_due is not null and r.extra_done is null) order by r.next_review limit 100", [d]);
      const counts = await one<{ ctr: number; sanctions: number; fraud: number; sar: number; requests: number }>(q, `select (select count(*)::int from ctr where status = 'open') ctr, (select count(*)::int from case_file where kind = 'sanctions' and status = 'open') sanctions, (select count(*)::int from fraud where status <> 'closed') fraud, (select count(*)::int from sar where status = 'open') sar, (select count(*)::int from gov_request where status = 'open') requests`);
      return { day: d, tasks, rules: await alertRulesOf(q), alerts: alerts.map((a) => ({ ...a, case_id: own ? a.case_id : null, notes: notes.filter((n) => n.alert === a.id) })), riskDue, counts: { ...counts!, sar: own ? counts!.sar : 0, requests: own ? counts!.requests : 0 } };
    });
    t.read("sanctions", ["compliance", "auditor"], async (b, w) => {
      const q = b.pool, list = await currentList(q), threshold = await thresholdOf(q), own = w.role === "compliance";
      const entries = list ? await many<{ ent_num: string; name: string; sdn_type: string | null; program: string | null }>(q, "select ent_num, name, sdn_type, program from sanctions_entry where version = $1 order by ent_num limit 500", [list.version]) : [];
      const checks = await many<{ id: number; day: Day; version: number; what: string; name: string; score: number | null; entry_name: string | null; result: string; case_id: number | null }>(q, "select id, day, version, what, name, score, entry_name, result, case_id from sanctions_check order by id desc limit 100");
      const blocked = await many<{ id: number; case_id: number; name: string; customer: string | null; customer_name: string | null; amount: Cents; blocked_day: Day; report_due: Day; reported_day: Day | null; note: string | null }>(q, "select b.id, b.case_id, b.name, b.customer, c.name customer_name, b.amount, b.blocked_day, b.report_due, b.reported_day, b.note from blocked_property b left join customer c on c.id = b.customer order by b.id desc");
      const blocks = await many<{ id: number; deposit: string; customer: string | null; customer_name: string | null; way: string; kind: string; why: string; from_day: Day; until: Day | null }>(q, "select b.id, b.deposit, d.customer, c.name customer_name, b.way, b.kind, b.why, b.from_day, b.until from block b join deposit d on d.id = b.deposit left join customer c on c.id = d.customer where b.lifted is null and (b.until is null or b.until >= (select day from bank_day)) order by b.id desc");
      const rules = await loadRules(q, b.cfg.kind), day = await t.today(b), y = Number(day.slice(0, 4)), reportYear = day >= `${y}-06-30` ? y : y - 1;
      const annualRows = await many<{ id: number; name: string; customer: string | null; customer_name: string | null; amount: Cents; blocked_day: Day; report_due: Day; reported_day: Day | null }>(q, "select b.id, b.name, b.customer, c.name customer_name, b.amount, b.blocked_day, b.report_due, b.reported_day from blocked_property b left join customer c on c.id = b.customer where b.blocked_day <= $1 order by b.id", [`${reportYear}-06-30`]);
      const annualSent = await one<{ sent_day: Day; sent_by: string | null; note: string | null }>(q, "select sent_day, sent_by, note from blocked_annual where year = $1", [reportYear]);
      return { list: list ?? null, threshold, entries, checks: checks.map((k) => ({ ...k, case_id: own ? k.case_id : null })), blocked: blocked.map((x) => ({ ...x, case_id: own ? x.case_id : null })), blocks: own ? blocks : [], annual: { held: ruleOn(rules, "ofac-annual-held", b.cfg.kind, day)?.value ?? "June 30", due: ruleOn(rules, "ofac-annual-due", b.cfg.kind, day)?.value ?? "September 30", year: reportYear, rows: annualRows, sent: annualSent ?? null } };
    });
    t.read("large-cash", ["compliance", "auditor"], async (b) => {
      const q = b.pool, day = await t.today(b);
      const raw = await many<CtrRow>(q, "select k.id, k.day, k.due_day, k.customer, c.name customer_name, k.conductor, k.id_type, k.id_last4, k.on_behalf, k.status, k.filed_day, k.keep_until, k.dismissed_day, k.dismiss_reason from ctr k left join customer c on c.id = k.customer order by (k.status = 'open') desc, k.day desc, k.id desc limit 100");
      const rows = [];
      for (const k of raw) {
        const ts = await ctrTransactions(q, k.day, k.customer);
        const same = k.conductor ? await one<{ n: number }>(q, "select count(*)::int n from ctr k2 where k2.day = $1 and k2.id <> $2 and k2.conductor is not null and lower(trim(k2.conductor)) = lower(trim($3))", [k.day, k.id, k.conductor]) : undefined;
        rows.push({ ...k, cash_in: ts.filter((x) => x.way === "in").reduce((s, x) => s + x.amount, 0), cash_out: ts.filter((x) => x.way === "out").reduce((s, x) => s + x.amount, 0), moves: ts.length, same_conductor: same?.n ?? 0 });
      }
      const exempt = await many<{ customer: string; customer_name: string | null; reason: string; since: Day; reviewed: Day; next_review: Day; active: boolean }>(q, "select e.customer, c.name customer_name, e.reason, e.since, e.reviewed, e.next_review, e.active from exempt e left join customer c on c.id = e.customer order by e.active desc, e.next_review, e.customer");
      return { day, rows, exempt };
    });
    t.read("large-cash/:id/xml", "all", async (b, w, r, reply) => {
      deny(w);
      const id = t.skip(r.params["id"]), row = t.need(await one<CtrRow>(b.pool, "select k.id, k.day, k.due_day, k.customer, c.name customer_name, k.conductor, k.id_type, k.id_last4, k.on_behalf, k.status, k.filed_day, k.keep_until from ctr k left join customer c on c.id = k.customer where k.id = $1", [id]), "large cash report");
      await t.log(b, w.id, "took a draft large cash report", String(id));
      const xml = await ctrDraftFor(b.pool, { name: b.cfg.name, routing: b.cfg.routing }, row, await t.today(b));
      return reply.type("application/xml").header("content-disposition", `attachment; filename="ctr-${id}-draft.xml"`).send(xml);
    });
    t.read("cases", "all", async (b, w) => {
      deny(w);
      const q = b.pool, d = await t.today(b);
      await t.log(b, w.id, "opened the secret cases page");
      const cases = await many(q, "select f.id, f.kind, f.subject, f.customer, c.name customer_name, f.name, f.summary, f.status, f.decision, f.reason, f.decided_day, f.decided_by, f.opened, f.opened_by, f.list_version, f.entry_ent_num, f.entry_name, f.score, f.amount from case_file f left join customer c on c.id = f.customer order by (f.status = 'open') desc, f.id desc limit 200");
      const sars = await many(q, "select s.id, s.case_id, s.customer, c.name customer_name, s.opened_day, s.detected_day, s.due_day, s.has_suspect, s.status, s.category, s.amount, s.filed_day, s.bsa_id, s.keep_until, s.review_due, s.reviewed_day, s.review_note from sar s left join customer c on c.id = s.customer order by (s.status = 'open') desc, s.id desc limit 100");
      const requests = await many(q, "select g.id, g.agency, g.posted_day, g.due_day, g.status, g.answered_day, g.note, (select count(*)::int from gov_request_name n where n.request = g.id) names, (select count(*)::int from gov_request_name n where n.request = g.id and n.matched) matched_names, (select count(*)::int from gov_match m where m.request = g.id) matches from gov_request g order by (g.status = 'open') desc, g.id desc limit 50");
      const board = await one<{ n: number }>(q, "select count(*)::int n from sar where status = 'filed'");
      return { day: d, cases, sars, requests, boardCount: board!.n };
    });
    t.read("cases/:id", "all", async (b, w, r) => {
      deny(w);
      const id = t.skip(r.params["id"]), cf = t.need(await one(b.pool, "select f.*, c.name customer_name from case_file f left join customer c on c.id = f.customer where f.id = $1", [id]), "case");
      await t.log(b, w.id, "looked at a case", String(id));
      const alert = await one(b.pool, "select * from alert where case_id = $1", [id]);
      return { ...cf, alert: alert ?? null };
    });
    t.read("sars/:id", "all", async (b, w, r) => {
      deny(w);
      const id = t.skip(r.params["id"]), s = t.need(await one(b.pool, "select s.*, c.name customer_name, c.address customer_address from sar s left join customer c on c.id = s.customer where s.id = $1", [id]), "suspicious activity report");
      await t.log(b, w.id, "looked at a suspicious activity report", String(id));
      return s;
    });
    t.read("sars/:id/xml", "all", async (b, w, r, reply) => {
      deny(w);
      const id = t.skip(r.params["id"]);
      t.need(await one(b.pool, "select 1 from sar where id = $1", [id]), "suspicious activity report");
      await t.log(b, w.id, "took a draft suspicious activity report", String(id));
      const xml = await sarDraftFor(b.pool, { name: b.cfg.name, routing: b.cfg.routing }, id, await t.today(b));
      return reply.type("application/xml").header("content-disposition", `attachment; filename="sar-${id}-draft.xml"`).send(xml);
    });
    t.read("requests/:id", "all", async (b, w, r) => {
      deny(w);
      const id = t.skip(r.params["id"]), g = t.need(await one(b.pool, "select * from gov_request where id = $1", [id]), "government name request");
      await t.log(b, w.id, "looked at a government name request", String(id));
      const names = await many(b.pool, "select n, name, matched from gov_request_name where request = $1 order by n", [id]);
      const matches = await many(b.pool, "select m.id, m.name, m.matched_name, m.kind, m.customer, c.name customer_name, m.deposit, m.entry, m.day, m.amount, m.detail from gov_match m left join customer c on c.id = m.customer where m.request = $1 order by m.kind, m.id", [id]);
      return { ...g, names, matches };
    });
    t.read("fraud", ["compliance", "auditor", "manager"], async (b) => {
      const q = b.pool, d = await t.today(b);
      const rows = await many<{ id: number; [k: string]: unknown }>(q, `select f.id, f.day, f.customer, c.name customer_name, f.deposit, f.source, f.kind, f.summary, f.amount, f.status, f.owner, s.name owner_name, f.opened_by, f.closed_day, f.outcome, f.hold_kind, f.hold_ref, f.hold_amount, f.hold_until, f.block_ref,
        coalesce((select sum(amount)::bigint from fraud_posting p where p.fraud = f.id and p.kind = 'loss'),0)::bigint loss,
        coalesce((select sum(amount)::bigint from fraud_posting p where p.fraud = f.id and p.kind = 'recovery'),0)::bigint recovered
        from fraud f left join customer c on c.id = f.customer left join staff s on s.id = f.owner order by (f.status = 'closed'), f.id desc limit 100`);
      const ids = rows.map((x) => x.id);
      const notes = ids.length ? await many<{ fraud: number; [k: string]: unknown }>(q, "select n.fraud, n.day, n.staff, s.name staff_name, n.note from fraud_note n left join staff s on s.id = n.staff where n.fraud = any($1::bigint[]) order by n.id", [ids]) : [];
      const postings = ids.length ? await many<{ fraud: number; [k: string]: unknown }>(q, "select fraud, day, kind, amount, entry, made_by from fraud_posting where fraud = any($1::bigint[]) order by id", [ids]) : [];
      const totals = await one<{ loss: Cents; recovered: Cents }>(q, "select coalesce(sum(case when kind = 'loss' then amount else 0 end),0)::bigint loss, coalesce(sum(case when kind = 'recovery' then amount else 0 end),0)::bigint recovered from fraud_posting");
      return { day: d, rows: rows.map((r) => ({ ...r, notes: notes.filter((n) => n.fraud === r.id), postings: postings.filter((p) => p.fraud === r.id) })), totals };
    });
    t.read("risk/:customer", ["compliance", "auditor"], async (b, w, r) => {
      const customer = r.params["customer"] ?? "";
      const c = t.need(await one(b.pool, "select id, name, kind, since from customer where id = $1", [customer]), "customer");
      await t.staffGate(b, w, [customer], r.query, `risk of ${customer}`);
      await t.log(b, w.id, "looked at customer risk", customer);
      return { ...c, risk: (await one(b.pool, "select * from risk where customer = $1", [customer])) ?? null };
    });
    t.read("sar-count", ["board", "compliance"], async (b) => many(b.pool, "select to_char(filed_day, 'YYYY') yr, count(*)::int n from sar where status = 'filed' group by 1 order by 1 desc"));
  },
  practice: {
    start: async (k) => {
      const kind = k.b.cfg.kind;
      if (kind === "city") return;
      const csv = await readFile(new URL("../../../../../data/pretend-sanctions.csv", import.meta.url), "utf8");
      await k.act("demo-compliance", "sanctions.load", { csv, source: "data/pretend-sanctions.csv" });
      await k.act("demo-compliance", "risk.scan", {});
      // A few false alarms: near names are refused, cleared, then the same person is added.
      for (const [name, why] of [["Viktor Sorokov", "A near spelling, not the listed person."], ["Amara Ceballoz", "A near spelling, not the listed person."], ["Kestrel Dune Shipping", "A near company name, not the listed company."]] as const) {
        const add = async (): Promise<Record<string, unknown> | null> => k.act("demo-teller", "customer.add", { name, kind: name.includes("Shipping") ? "business" : "person" }, false);
        await add();
        const cs = await one<{ id: number }>(k.b.pool, "select id from case_file where kind = 'sanctions' and name = $1 and status = 'open' order by id desc limit 1", [name]);
        if (cs) await k.act("demo-compliance", "case.decide", { case: cs.id, decision: "clear", reason: why });
        await add();
      }
      // One real-looking case: a customer who is not on the first list, then the list is updated with the name.
      const miro = (await k.act("demo-teller", "customer.add", { name: "Miroslav Zelenko", kind: "person" }))?.["customer"] as string;
      await k.act("demo-teller", "deposit.open", { customer: miro, product: kind === "cu" ? "share" : "checking", amount: 500_000, from: "cash" });
      const extra = `201,"Miroslav Zelenko","individual","PRETEND-C",-0-,-0-,-0-,-0-,-0-,-0-,-0-,"Made-up practice entry for one blocked property case."\r\n`;
      await k.act("demo-compliance", "sanctions.load", { csv: csv + extra, source: "data/pretend-sanctions.csv with one new name" });
      const mc = await one<{ id: number }>(k.b.pool, "select id from case_file where kind = 'sanctions' and name = 'Miroslav Zelenko' and status = 'open' order by id desc limit 1");
      if (mc) {
        const r = await k.act("demo-compliance", "case.decide", { case: mc.id, decision: "block", reason: "The name and details match the new list entry." });
        if (r && typeof r["blocked"] === "number") await k.act("demo-compliance", "blocked.report", { blocked: r["blocked"], note: "Draft report sent to OFAC in practice." });
      }
      for (const name of ["Viktor Sorokov", "Amara Ceballoz", "Kestrel Dune Shipping"]) {
        const again = await one<{ id: number }>(k.b.pool, "select id from case_file where kind = 'sanctions' and name = $1 and status = 'open' order by id desc limit 1", [name]);
        if (again) await k.act("demo-compliance", "case.decide", { case: again.id, decision: "clear", reason: "Still a false alarm on the new list." });
      }
      // Large cash history: two cash moves in one day together pass the limit.
      const cashCust = (await k.act("demo-teller", "customer.add", { name: "Tobin Marsh", kind: "person" }))?.["customer"] as string;
      const cashAcct = (await k.act("demo-teller", "deposit.open", { customer: cashCust, product: kind === "cu" ? "share" : "checking", amount: 100_000, from: "cash" }))?.["deposit"] as string;
      await k.act("demo-teller", "cash.in", { deposit: cashAcct, amount: 600_000 });
      await k.act("demo-teller", "cash.in", { deposit: cashAcct, amount: 550_000 });
      const ctr = await one<{ id: number }>(k.b.pool, "select id from ctr where customer = $1 and day = $2 order by id desc limit 1", [cashCust, k.day]);
      if (ctr) {
        await k.act("demo-compliance", "ctr.fill", { ctr: ctr.id, conductor: "Tobin Marsh", idType: "driver's license", idNumber: "D9981234", onBehalf: "Tobin Marsh" });
        await k.act("demo-compliance", "ctr.file", { ctr: ctr.id });
      }
      // A filed SAR with its 90-day review task, and one open SAR clock left for the visitor.
      if (miro) {
        await k.act("demo-compliance", "sar.open", { customer: miro, detected: k.day, hasSuspect: true, category: "structuring", narrative: "Cash deposits were split into smaller amounts over several days.", amount: 950_000, people: "Miroslav Zelenko" });
        const s = await one<{ id: number }>(k.b.pool, "select id from sar order by id desc limit 1");
        if (s) await k.act("demo-compliance", "sar.decide", { sar: s.id, file: true, reason: "The pattern meets the filing rule.", bsaId: "31000000000001" });
      }
      // A fraud alert from a person, with a hold, a loss (second person), money back, and a close.
      if (cashCust && cashAcct) {
        const f = await k.act("demo-teller", "fraud.open", { customer: cashCust, deposit: cashAcct, kind: "forged check", summary: "A customer reported a check that was not theirs.", amount: 120_000 });
        const fid = f?.["fraud"] as number;
        if (fid) {
          await k.act("demo-compliance", "fraud.take", { fraud: fid });
          await k.act("demo-compliance", "fraud.note", { fraud: fid, note: "Called the customer. The check did not clear." });
          await k.act("demo-compliance", "fraud.hold", { fraud: fid, mode: "amount", amount: 120_000, until: addDays(k.day, 7), why: "Hold while we look into the check" });
          await k.act("demo-compliance", "fraud.loss", { fraud: fid, amount: 100_000, payTo: cashAcct });
          await k.act("demo-compliance", "fraud.recover", { fraud: fid, amount: 40_000, from: "bank" });
          await k.act("demo-compliance", "fraud.close", { fraud: fid, outcome: "The customer was made whole for the part not recovered." });
        }
      }
      if (kind === "bank") {
        const high = (await k.act("demo-teller", "customer.add", { name: "Sable Hartley Cash Services", kind: "business" }))?.["customer"] as string;
        if (high) await k.act("demo-compliance", "risk.assess", { customer: high, country: "High-risk country", cashUse: "high", businessType: "money services" });
      }
    },
    day: async (k) => {
      if (k.b.cfg.kind === "city") return;
      if (k.dice.next() < 0.25) {
        const a = await one<{ id: number }>(k.b.pool, "select id from alert where status <> 'closed' order by id limit 1");
        if (a) {
          await k.act("demo-compliance", "alert.take", { alert: a.id }, false);
          await k.act("demo-compliance", "alert.finish", { alert: a.id, result: "nothing", note: "Checked the activity. Nothing needs a report." }, false);
        }
      }
    },
    end: async (k) => {
      if (k.b.cfg.kind === "city") return;
      const kind = k.b.cfg.kind;
      // Fresh work for a visitor: a large cash report, an open SAR clock, a government request and a fraud alert.
      const cashCust = (await k.act("demo-teller", "customer.add", { name: "Sela Corvane", kind: "person" }))?.["customer"] as string;
      const cashAcct = (await k.act("demo-teller", "deposit.open", { customer: cashCust, product: kind === "cu" ? "share" : "checking", amount: 200_000, from: "cash" }))?.["deposit"] as string;
      await k.act("demo-teller", "cash.in", { deposit: cashAcct, amount: 600_000 });
      await k.act("demo-teller", "cash.in", { deposit: cashAcct, amount: 550_000 });
      if (cashCust) {
        await k.act("demo-compliance", "sar.open", { customer: cashCust, detected: k.day, hasSuspect: true, category: "structuring", narrative: "Several cash deposits and a withdrawal on the same day look unusual for this customer.", amount: 1_250_000, people: "Sela Corvane" });
      }
      const request = await k.act("demo-compliance", "request.load", { agency: "Made-up Law Enforcement Office", posted: k.day, note: "Practice request, made-up names.", names: ["Sela Corvane", "Nobody Here"] });
      void request;
      if (cashCust && cashAcct) {
        const f = await k.act("demo-teller", "fraud.open", { customer: cashCust, deposit: cashAcct, kind: "card misuse", summary: "Someone used the card in another town.", amount: 85_000 });
        const fid = f?.["fraud"] as number;
        if (fid) await k.act("demo-compliance", "fraud.hold", { fraud: fid, mode: "account", why: "Stop money leaving while we check" }, false);
      }
    },
  },
});
