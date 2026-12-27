// Kinds of account, rates by balance, fees, overdrafts, sleeping accounts, retirement, business and trust accounts, and nightly moves.
import { apyOfRate, ageAtEnd, daysBetween, GL, monthStart, usd, yearOf } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { BadRequest } from "../define.ts";
import type { Role } from "../define.ts";
import { many, one } from "../db.ts";
import { area } from "../registry.ts";
import type { Tools } from "../registry.ts";
import { show } from "../secrets.ts";
import { addTask } from "../shared.ts";
import { cardOverdraftOk, feeTotals } from "../fees.ts";
import type { Ctx } from "../ledger.ts";
import type { Report } from "../reports.ts";
import { depositRow, infoOf, ruleNumber } from "./products/common.ts";
import * as kinds from "./products/kinds.ts";
import * as money from "./products/money.ts";
import * as sleeping from "./products/sleeping.ts";
import * as retire from "./products/retire.ts";
import * as business from "./products/business.ts";
import * as moves from "./products/moves.ts";
import { look } from "./products/guard.ts";
import { practice } from "./products/practice.ts";

/**
 * May a card or cash machine payment go below zero? Only when the customer said yes (12 CFR 1005.17) and the amount fits in the limit.
 * The card area asks this, then calls `mustHave(d, amount, true)`, posts, and calls `overdraftFee(c, deposit, about, true)` from fees.ts.
 */
export async function overdraftOk(c: Ctx, deposit: string, amount: Cents, way: "card" | "atm"): Promise<boolean> {
  void way; // one yes covers both ways (12 CFR 1005.17(b))
  const d = await depositRow(c.q, deposit);
  return !!d && d.status === "open" && d.od_limit > 0 && amount <= d.balance - d.held + d.od_limit && (await cardOverdraftOk(c.q, deposit));
}

const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];

function reads(t: Tools): void {
  t.read("kinds", "all", async (b) => {
    const day = await t.today(b), q = b.pool;
    const rows = await many<{ id: string; rate: string; type: string }>(q, `select p.*, coalesce(i.template, '') template, coalesce(i.who, '{person,business,nonprofit,government}') who, i.age_under, i.payout, i.ira, coalesce(i.trust, false) trust, coalesce(i.analysis, false) analysis,
      coalesce((select r.rate from product_rate r where r.product = p.id and r.from_day <= $1 order by r.from_day desc limit 1), 0) rate, (select count(*) from deposit d where d.product = p.id and d.status = 'open') accounts
      from product p left join product_info i on i.product = p.id order by p.id`, [day]);
    const tiers = await kinds.tiersOn(q, day);
    const fees = await many(q, "select distinct on (product, kind) * from fee where from_day <= $1 order by product, kind, from_day desc", [day]);
    const later = await many(q, "select product, from_day, amount, kind from fee where from_day > $1 order by from_day", [day]);
    return {
      rows: rows.map((p) => {
        const t_ = tiers.get(p.id) ?? { way: null, tiers: [] };
        return { ...p, yield: apyOfRate(p.rate), way: t_.way, tiers: t_.tiers };
      }),
      fees, later, changes: await many(q, "select product, from_day, data from product_change where done is null order by from_day, id"),
      prices: await many(q, "select * from analysis_price order by product"), templates: Object.entries(kinds.TEMPLATES).map(([id, x]) => [id, x.name]),
    };
  });

  t.read("account-more/:id", SEE, async (b, w, { params, query }) => {
    const q = b.pool, d = t.need(await depositRow(q, params["id"]!), "account"), day = await t.today(b), info = await infoOf(q, d.product), [from, to] = await t.dates(b, query);
    await t.staffGate(b, w, (await many<{ c: string }>(b.pool, "select customer c from deposit where id = $1 union select customer from deposit_owner where deposit = $1", [d.id])).map((x) => x.c), query, `account ${d.id}`);
    await t.log(b, w.id, "looked at an account", d.id);
    const ira = await one<retire.IraRow>(q, `${retire.IRA} where i.deposit = $1`, [d.id]);
    return {
      info, odLimit: d.od_limit, balance: d.balance,
      consent: await one(q, "select yes, day, way from od_consent where deposit = $1 order by id desc limit 1", [d.id]) ?? null,
      flags: await one(q, "select paper, student, paper_by, paper_day, student_by, student_day from account_flag where deposit = $1", [d.id]) ?? { paper: false, student: false, paper_by: null, paper_day: null, student_by: null, student_day: null },
      totals: await feeTotals(q, d.id, from, to < day ? to : day),
      fees: await many(q, "select id, day, kind, about, amount, back from fee_taken where deposit = $1 order by id desc limit 50", [d.id]),
      signers: await many(q, "select id, name, limit_amount from signer where deposit = $1 and active order by id", [d.id]),
      twoAbove: (await one<{ two_above: Cents }>(q, "select two_above from sign_rule where deposit = $1", [d.id]))?.two_above ?? null,
      slips: await many(q, "select amount, signers, used from slip where deposit = $1 and day = $2 order by id desc", [d.id, day]),
      ira: ira ? { ...ira, born: undefined, moves: await many(q, "select day, way, tax_year, amount, code, withheld from ira_move where deposit = $1 order by id desc", [d.id]), limits: ira.born ? await Promise.all([yearOf(day), yearOf(day) - 1].map(async (year) => ({ year, limit: await retire.limitFor(q, b.cfg.kind, ira.born!, year), put: (await one<{ n: Cents }>(q, "select coalesce(sum(m.amount), 0)::bigint n from ira_move m join deposit x on x.id = m.deposit where x.customer = $1 and m.way = 'in' and m.tax_year = $2", [d.customer, year]))!.n, until: retire.lastDayFor(year) }))) : [], forced: await retire.forced(q, ira, yearOf(day)) } : null,
      clients: info.trust ? await many(q, "select id, name, balance from trust_client where deposit = $1 order by id", [d.id]) : [],
      trustLines: info.trust ? await many(q, "select l.day, k.name, l.amount, l.what from trust_line l join trust_client k on k.id = l.client where k.deposit = $1 order by l.id desc limit 50", [d.id]) : [],
      analysis: await many(q, "select * from analysis where deposit = $1 order by month desc limit 12", [d.id]),
      sweep: await one(q, "select other, target, refill from sweep where deposit = $1", [d.id]) ?? null,
      club: await one(q, "select payout_to from club_link where deposit = $1", [d.id]) ?? null,
      asleep: await one(q, "select marked from sleeping where deposit = $1", [d.id]) ?? null,
      losses: await many(q, "select id, day, amount, recovered from od_loss where deposit = $1 order by id", [d.id]),
    };
  });

  t.read("overdrawn", SEE, async (b, w) => {
    const day = await t.today(b), limit = await ruleNumber(b.pool, b.cfg.kind, "od-charge-off", day);
    await t.log(b, w.id, "looked at accounts below zero");
    const rows = await many<{ since: Day; id: string }>(b.pool, "select d.id, c.name holder, a.balance owed, d.od_limit, coalesce(o.since, $1) since from deposit d join acct a on a.id = d.id join customer c on c.id = d.customer left join overdrawn o on o.deposit = d.id where d.status = 'open' and a.balance > 0 order by o.since nulls last, d.id", [day]);
    const picked = "select o.*, c.name holder from ach_decision o join deposit d on d.id = o.deposit join customer c on c.id = d.customer";
    const out = {
      limit, rows: rows.map((r) => ({ ...r, days: daysBetween(r.since, day) })),
      losses: await many(b.pool, "select l.id, l.deposit, c.name holder, l.day, l.amount, l.recovered from od_loss l join deposit d on d.id = l.deposit join customer c on c.id = d.customer order by l.id desc limit 100"),
      waiting: await many(b.pool, `${picked} where o.state = 'waiting' order by o.id`),
      recent: await many(b.pool, `${picked} where o.state in ('paid','returned') order by o.id desc limit 40`),
    };
    await t.hide(b, w, [out.rows, (x) => [x.id], "holder owed od_limit"], [out.losses, (x) => [x.deposit], "holder amount recovered"], [out.waiting, (x) => [x.deposit], "holder name company what amount account reason fee"], [out.recent, (x) => [x.deposit], "holder name company what amount account reason fee"]);
    return out;
  });

  t.read("sleeping", SEE, async (b, w) => {
    const day = await t.today(b), win = await sleeping.windows(b.pool, b.cfg.kind, day);
    await t.log(b, w.id, "looked at sleeping accounts");
    const found = await sleeping.candidates(b.pool, b.cfg.kind, day);
    const out = {
      months: sleeping.SLEEP_MONTHS, year: sleeping.reportYear(day),
      asleep: await many(b.pool, `select s.deposit, s.marked, c.name holder, -a.balance balance, x.last_day from sleeping s join deposit d on d.id = s.deposit join customer c on c.id = d.customer join acct a on a.id = d.id join (${sleeping.LAST.replace("$1", "$1::text[]")}) x on x.id = d.id order by s.marked, s.deposit limit 200`, [sleeping.NOT_THE_CUSTOMER]),
      unclaimed: found.map((x) => ({ deposit: x.deposit, holder: x.holder, kind: x.product_name, balance: x.balance, last: x.last_day, abandoned: x.abandoned, notice: x.notice, ready: sleeping.ready(x, day, win) })),
      reports: await many(b.pool, "select id, year, day, items, amount, paid from unclaimed_report order by id desc"),
    };
    await t.hide(b, w, [out.asleep, (x) => [x.deposit], "holder balance"], [out.unclaimed, (x) => [x.deposit], "holder balance"]);
    return out;
  });
  t.read("unclaimed/:id/file", ["manager", "operations", "auditor"], async (b, w, { params }, reply) => {
    const id = Number(params["id"]);
    if (!Number.isSafeInteger(id)) throw new BadRequest("There is no such report.", 404);
    const r = t.need(await one<{ content: string }>(b.pool, "select content from unclaimed_report where id = $1", [id]), "report");
    await t.log(b, w.id, "took an unclaimed property report", params["id"]!);
    return reply.type("text/csv").header("content-disposition", `attachment; filename="unclaimed-${id}.csv"`).send(show(r.content));
  });
}

const TAX: Role[] = ["manager", "operations", "compliance", "auditor"];
const reports: Record<string, { title: string; who: Role[]; run: (q: Parameters<typeof many>[0], bank: unknown, from: Day, to: Day) => Promise<Report> }> = {
  "ira-5498": { title: "Retirement contributions (Form 5498 data)", who: TAX, run: async (q, _b, _from, to) => {
    const year = yearOf(to);
    const rows = await many<{ name: string; last4: string | null; deposit: string; kind: string; born: Day | null; put: Cents; late: Cents; value: Cents }>(q, `select c.name, c.tax_last4 last4, i.deposit, i.kind, c.born,
      coalesce((select sum(m.amount) from ira_move m where m.deposit = i.deposit and m.way = 'in' and m.tax_year = $1), 0)::bigint put,
      coalesce((select sum(m.amount) from ira_move m where m.deposit = i.deposit and m.way = 'in' and m.tax_year = $1 and m.day > make_date($1, 12, 31)), 0)::bigint late,
      (case when i.prior_year = $1 then i.prior_value else greatest(0, -a.balance) end)::bigint value
      from ira i join deposit d on d.id = i.deposit join customer c on c.id = d.customer join acct a on a.id = d.id order by i.deposit`, [year]);
    return { title: `Form 5498 data for ${year}`, note: "Money put in for the year (also money that came in the next year before April 15), and the value at the end of the year. Before the year ends, the value is today's. A person must file the real form.", heads: ["Account", "Name", "Tax number ends in", "Kind", "$Put in for the year", "$Of it, came in the next year", "$Value at year end", "Forced payout next year"],
      rows: rows.map((r) => [r.deposit, r.name, r.last4, r.kind, r.put, r.late, r.value, r.kind === "traditional" && r.born && ageAtEnd(r.born, year + 1) >= (yearOf(r.born) <= 1950 ? 72 : yearOf(r.born) <= 1959 ? 73 : 75) ? "Yes" : "No"]) };
  } },
  "ira-1099r": { title: "Retirement payouts (Form 1099-R data)", who: TAX, run: async (q, _b, _from, to) => {
    const year = yearOf(to);
    const rows = await many<{ deposit: string; name: string; last4: string | null; code: string; gross: Cents; tax: Cents }>(q, "select m.deposit, c.name, c.tax_last4 last4, m.code, sum(m.amount)::bigint gross, sum(m.withheld)::bigint tax from ira_move m join deposit d on d.id = m.deposit join customer c on c.id = d.customer where m.way = 'out' and m.tax_year = $1 group by 1,2,3,4 order by 1,4", [year]);
    return { title: `Form 1099-R data for ${year}`, note: "Money paid out, the tax held back for the IRS, and the code for the reason. A person must file the real form.", heads: ["Account", "Name", "Tax number ends in", "Code", "$Paid out", "$Tax held back"], rows: rows.map((r) => [r.deposit, r.name, r.last4, r.code, r.gross, r.tax]) };
  } },
};

export default area({
  id: "products",
  commands: { ...kinds.commands, ...money.commands, ...sleeping.commands, ...retire.commands, ...business.commands, ...moves.commands },
  tables: [["product_info", "product"], ["product_change", "id"], ["rate_tier", "product, from_day, floor"], ["fee", "product, kind, from_day"], ["account_flag", "deposit"], ["fee_taken", "id"], ["od_consent", "id"], ["overdrawn", "deposit"], ["od_loss", "id"], ["od_recovery", "entry"], ["ach_decision", "id"],
    ["old_activity", "deposit"], ["customer_touch", "customer"], ["sleeping", "deposit"], ["unclaimed_notice", "deposit"], ["unclaimed_report", "id"], ["unclaimed_item", "report, deposit"], ["ira", "deposit"], ["ira_move", "id"], ["ira_due", "deposit, year"], ["signer", "id"], ["sign_rule", "deposit"], ["slip", "id"],
    ["analysis_price", "product"], ["analysis", "deposit, month"], ["trust_client", "id"], ["trust_line", "id"], ["coltaf_interest", "deposit, day"], ["sweep", "deposit"], ["club_link", "deposit"]],
  sequences: ["product_change_id_seq", "fee_taken_id_seq", "od_consent_id_seq", "od_loss_id_seq", "ach_decision_id_seq", "unclaimed_report_id_seq", "ira_move_id_seq", "signer_id_seq", "slip_id_seq", "trust_client_id_seq", "trust_line_id_seq"],
  secrets: { unclaimed_report: { content: "report_text" } },
  reads,
  reports,
  look,
  practice,
  early: async (c, n) => {
    // An automatic loan payment cannot come from these accounts. Without this, the refusal would stop the close.
    const stopped = await many<{ id: string }>(c.q, "update loan set autopay = null where autopay in (select d.id from deposit d join product_info i on i.product = d.product where i.trust or i.ira is not null or i.payout is not null) returning id");
    for (const l of stopped) await addTask(c, { area: "products", text: "Choose another account for a loan's automatic payment", due: n.next, who: "teller", page: "loans", about: l.id });
    await sleeping.returnedItems(c);
    await sleeping.endedCertificates(c, n.next);
  },
  night: async (c, n) => {
    for (const x of await many<{ id: number; product: string; data: kinds.Change }>(c.q, "select id, product, data from product_change where done is null and from_day <= $1 order by from_day, id", [n.next])) {
      await kinds.applyChange(c, x.product, x.data);
      await c.q.query("update product_change set done = $2 where id = $1", [x.id, c.day]);
    }
    await moves.clubNight(c, n.next);
    await retire.forcedNight(c, n.next);
    const swept = await moves.sweepNight(c);
    const fees = n.monthEnd ? (await money.monthlyFees(c)) + (await business.analysisNight(c)) : 0;
    const writtenOff = await money.overdrawnNight(c, n.next, await ruleNumber(c.q, c.bank.cfg.kind, "od-charge-off", c.day));
    await sleeping.markSleeping(c, n.next);
    await sleeping.noticeNight(c, n.next);
    if (n.yearEnd) await retire.yearValues(c);
    return { swept, fees, writtenOff };
  },
  proof: async (q) => {
    const bad: string[] = [];
    for (const r of await many<{ id: string; parts: Cents; balance: Cents }>(q, `select d.id, coalesce((select sum(k.balance) from trust_client k where k.deposit = d.id), 0)::bigint parts, -a.balance balance from deposit d join acct a on a.id = d.id join product_info i on i.product = d.product where i.trust`))
      if (r.parts !== r.balance) bad.push(`Trust account ${r.id}: the clients' parts are ${usd(r.parts)}, but the account holds ${usd(r.balance)}.`);
    for (const r of await many<{ id: number }>(q, "select k.id from trust_client k left join trust_line l on l.client = k.id group by k.id having k.balance <> coalesce(sum(l.amount), 0)")) bad.push(`Trust client ${r.id} does not agree with its lines.`);
    for (const r of await many<{ id: number }>(q, "select f.id from fee_taken f left join line l on l.entry = f.entry and l.acct = f.deposit where l.amount is distinct from f.amount")) bad.push(`Fee ${r.id} does not agree with its entry.`);
    const state = await one<{ books: Cents; list: Cents }>(q, `select coalesce((select -sum(l.amount) from line l join entry e on e.id = l.entry join acct a on a.id = l.acct where a.gl = '${GL.toState}' and (e.kind = 'unclaimed-pay' or (e.kind = 'close' and e.memo like 'Unclaimed property:%'))), 0)::bigint books,
      coalesce((select sum(i.amount) from unclaimed_item i join unclaimed_report r on r.id = i.report where i.moved is not null and i.paid is null), 0)::bigint list`);
    if (state!.books !== state!.list) bad.push(`Unclaimed money: the books say ${state!.books}, but the reports say ${state!.list}.`);
    return bad;
  },
  todo: async (q) => {
    const out: { text: string; page: string; bad?: boolean; who?: Role[] }[] = [];
    const below = (await one<{ n: number }>(q, "select count(*) n from deposit d join acct a on a.id = d.id where d.status = 'open' and a.balance > 0"))!.n;
    if (below) out.push({ text: `${below} accounts are below zero`, page: "overdrawn", who: ["teller", "manager", "auditor"] });
    const waits = (await one<{ n: number }>(q, "select count(*) n from ach_decision where state = 'waiting'"))!.n;
    if (waits) out.push({ text: `${waits} incoming ${waits === 1 ? "payment waits" : "payments wait"} for a decision today. No answer sends them back.`, page: "overdrawn", who: ["operations", "manager"] });
    const unpaid = (await one<{ n: number }>(q, "select count(*) n from unclaimed_report where paid is null"))!.n;
    if (unpaid) out.push({ text: "An unclaimed property report waits to be paid to the state", page: "sleeping", who: ["operations", "manager", "auditor"] });
    return out;
  },
});
