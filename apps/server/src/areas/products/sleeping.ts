// Accounts where the customer does nothing for a long time, and Colorado unclaimed property (C.R.S. 38-13).
import { addDays, addMonths, daysBetween, dec, GL, RuleError, toCents, usd, yearOf } from "@cb/engine";
import type { Cents, Day, Kind } from "@cb/engine";
import { z } from "zod";
import { date, def, id, OFFICE, TELLERS, text } from "../../define.ts";
import { post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { addBlock, blockOn, liftBlock } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";
import { notePaid } from "../../close.ts";
import { hide, show } from "../../secrets.ts";
import { depositRow, ruleNumber } from "./common.ts";
import { guard } from "../../registry.ts";

/** The bank marks an account after this many months. This is the bank's own choice, not a law. */
export const SLEEP_MONTHS = 12;
/** Work of the bank itself shows no sign from the owner (C.R.S. 38-13-210). */
export const NOT_THE_CUSTOMER = ["interest", "interest-fix", "start", "undo", "fee", "fee-back", "charge-off", "close", "sweep", "club-payout"];
/** Each open account with the last day that its owner did something at the bank: any account or loan (C.R.S. 38-13-210). */
export const LAST = `with act as (
  select d.customer, max(e.day) act_day from line l join entry e on e.id = l.entry join deposit d on d.id = l.acct
    where e.kind <> all($1) and e.memo not like 'First deposit,%' group by d.customer
  union all select l.customer, max(le.day) act_day from loan_event le join loan l on l.id = le.loan where le.type = 'pay' group by l.customer
  union all select d.customer, max(o.day) act_day from od_consent o join deposit d on d.id = o.deposit group by d.customer
  union all select customer, max(day) act_day from customer_touch group by customer
), cust as (select customer, max(act_day) last_day from act group by customer)
select d.id, d.customer, greatest(coalesce(o.last_day, d.opened), coalesce(c.last_day, coalesce(o.last_day, d.opened))) last_day
  from deposit d left join old_activity o on o.deposit = d.id left join cust c on c.customer = d.customer where d.status = 'open'`;

/** The last day that the owner did something at the bank, for one customer. */
async function latestActivity(q: Q, customer: string): Promise<Day | null> {
  const r = await one<{ d: Day | null }>(q, `select max(act_day) d from (
    select max(e.day) act_day from line l join entry e on e.id = l.entry join deposit d on d.id = l.acct where d.customer = $1 and e.kind <> all($2) and e.memo not like 'First deposit,%'
    union all select max(le.day) from loan_event le join loan l on l.id = le.loan where l.customer = $1 and le.type = 'pay'
    union all select max(o.day) from od_consent o join deposit d on d.id = o.deposit where d.customer = $1
    union all select max(day) from customer_touch where customer = $1
    union all select max(o.last_day) from old_activity o join deposit d on d.id = o.deposit where d.customer = $1
    union all select max(d.opened) from deposit d where d.customer = $1 and d.status = 'open'
  ) x`, [customer, NOT_THE_CUSTOMER]);
  return r?.d ?? null;
}
/** Takes one account out of an unpaid report, because its owner came back before the money moved. */
async function leaveReport(c: Ctx, report: number, deposit: string, amount: Cents): Promise<void> {
  await c.q.query("delete from unclaimed_item where report = $1 and deposit = $2 and moved is null", [report, deposit]);
  await c.q.query("update unclaimed_report set items = greatest(0, items - 1), amount = greatest(0, amount - $2) where id = $1", [report, amount]);
}
/** A customer who came back leaves the report before any money moves. */
export async function returnedItems(c: Ctx): Promise<void> {
  for (const r of await many<{ report: number; deposit: string; amount: Cents; day: Day; customer: string }>(c.q, "select i.report, i.deposit, i.amount, r.day, d.customer from unclaimed_item i join unclaimed_report r on r.id = i.report join deposit d on d.id = i.deposit where i.moved is null"))
    if (await latestActivity(c.q, r.customer).then((last) => !!last && last >= r.day)) await leaveReport(c, r.report, r.deposit, r.amount);
}

export async function markSleeping(c: Ctx, next: Day): Promise<void> {
  const rows = await many<{ id: string; customer: string; holder: string; last_day: Day }>(c.q, `select x.id, x.customer, k.name holder, x.last_day from (${LAST}) x join deposit d on d.id = x.id join product p on p.id = d.product join acct a on a.id = d.id join customer k on k.id = d.customer left join product_info i on i.product = d.product
    where x.last_day <= $2 and p.type <> 'certificate' and not coalesce(i.trust, false) and i.ira is null and a.balance < 0 and not exists (select 1 from sleeping s where s.deposit = d.id) order by x.id`, [NOT_THE_CUSTOMER, addMonths(next, -SLEEP_MONTHS)]);
  for (const r of rows) {
    const block = await addBlock(c, { deposit: r.id, way: "out", kind: "sleeping", why: "Nothing happened here for a long time. Two people must wake it first." });
    const lang = await langOf(c.q, r.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
    const letter = await write(c, { customer: r.customer, about: r.id, kind: "sleeping", title: T("We have not heard from you", "No hemos sabido de usted"), body: [T(`Dear ${r.holder},`, `Estimado/a ${r.holder}:`), T(`We saw nothing from you on account ${r.id} since ${r.last_day}. To keep your money safe, no money can leave it now.`, `No hemos visto ninguna actividad suya en la cuenta ${r.id} desde el ${r.last_day}. Para proteger su dinero, ahora no puede salir dinero de ella.`), T("Come to the window, or call or write to us, and we will open it again. If we hear nothing for years, the law makes us give the money to the State of Colorado.", "Venga a la ventanilla, o llámenos o escríbanos, y la volveremos a abrir. Si no sabemos nada de usted durante años, la ley nos obliga a dar el dinero al Estado de Colorado.")] }, lang);
    await c.q.query("insert into sleeping values ($1,$2,$3,$4)", [r.id, c.day, letter, block]);
  }
}

export interface Candidate { deposit: string; customer: string; holder: string; product_name: string; type: string; balance: Cents; accrued: string; matures: Day | null; last_day: Day; abandoned: Day; year: number; notice: Day | null }
/** The report of year Y is filed before November 1 of Y. It covers what was abandoned before July 1 of Y (C.R.S. 38-13-403). */
export const reportYear = (today: Day): number => (today.slice(5) <= "10-31" ? yearOf(today) : yearOf(today) + 1);
/** Money that the law says is abandoned in time for the next report. Sign from the customer on any account counts for all of them (C.R.S. 38-13-207.5(1)(d)). */
export async function candidates(q: Q, kind: Kind, today: Day): Promise<Candidate[]> {
  const year = reportYear(today), years = await ruleNumber(q, kind, "unclaimed-deposit", today), hsa = await ruleNumber(q, kind, "unclaimed-hsa", today);
  const rows = await many<Candidate & { template: string | null; opened: Day; first_term: Day | null; months: number | null }>(q, `with x as (${LAST}), who as (select customer, max(last_day) last_day from x group by customer)
    select d.id deposit, d.customer, k.name holder, p.name product_name, p.type, p.months, -a.balance balance, d.accrued, d.matures, d.opened, w.last_day, i.template, n.day notice, (select min(from_day) from deposit_term t where t.deposit = d.id) first_term
    from x join deposit d on d.id = x.id join who w on w.customer = x.customer join product p on p.id = d.product join acct a on a.id = d.id join customer k on k.id = d.customer
    left join product_info i on i.product = d.product left join unclaimed_notice n on n.deposit = d.id
    where a.balance < 0 and not coalesce(i.trust, false) and i.ira is null and w.last_day <= $2 and not exists (select 1 from unclaimed_item u where u.deposit = d.id) order by d.id`, [NOT_THE_CUSTOMER, addMonths(`${year}-06-30`, -12 * Math.min(years, hsa + 3))]);
  return rows.map((r) => {
    // A certificate that renews by itself counts from its first end (C.R.S. 38-13-207.5(2)). A health savings account: 30 years after it opened, and 3 more.
    const start = r.type === "certificate" && r.first_term && r.months ? [addMonths(r.first_term, r.months), r.last_day].sort().at(-1)! : r.last_day;
    const abandoned = r.template === "hsa" ? addMonths(r.opened, 12 * (hsa + 3)) : addMonths(start, 12 * years);
    return { ...r, abandoned, year };
  }).filter((r) => r.abandoned <= `${year}-06-30`);
}

async function ownerLetter(c: Ctx, x: Candidate): Promise<void> {
  const lang = await langOf(c.q, x.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
  const letter = await write(c, { customer: x.customer, about: x.deposit, kind: "unclaimed", title: T("Your money may go to the State of Colorado", "Su dinero podría pasar al Estado de Colorado"), body: [T(`Dear ${x.holder},`, `Estimado/a ${x.holder}:`),
    T(`We have heard nothing from you since ${x.last_day}. Your account ${x.deposit} holds ${usd(x.balance)}.`, `No hemos sabido nada de usted desde el ${x.last_day}. Su cuenta ${x.deposit} tiene ${usd(x.balance)}.`),
    T(`If we hear nothing, we must report it to the State Treasurer before November 1, ${x.year}, and give the money to the state. You can still claim it from the state after that.`, `Si no sabemos nada de usted, debemos informarlo al Tesorero del Estado antes del 1 de noviembre de ${x.year}, y entregar el dinero al estado. Aun después, puede reclamarlo al estado.`),
    T("To keep your account, come to the window, or call or write to us now.", "Para mantener su cuenta, venga a la ventanilla, o llámenos o escríbanos ahora.")] }, lang);
  await c.q.query("insert into unclaimed_notice values ($1,$2,$3) on conflict (deposit) do update set day = excluded.day, letter = excluded.letter", [x.deposit, c.day, letter]);
}
async function window_(q: Q, kind: Kind, day: Day): Promise<{ least: number; most: number; small: Cents }> {
  return { least: await ruleNumber(q, kind, "unclaimed-notice-least", day), most: await ruleNumber(q, kind, "unclaimed-notice-most", day), small: await ruleNumber(q, kind, "unclaimed-notice-value", day) };
}
/** Writes the letters when the time for them is open: from 180 to 60 days before the report. */
export async function noticeNight(c: Ctx, next: Day): Promise<void> {
  const w = await window_(c.q, c.bank.cfg.kind, c.day);
  for (const x of await candidates(c.q, c.bank.cfg.kind, next)) {
    const filing = `${x.year}-10-31`, old = x.notice && daysBetween(x.notice, filing) > w.most;
    if (x.balance >= w.small && (!x.notice || old) && c.day >= addDays(filing, -w.most) && c.day <= addDays(filing, -w.least)) await ownerLetter(c, x);
  }
}
/** A candidate can go in a report today when its letter is old enough and not too old, or it is too small to need one; and the five years have passed by today. */
export const ready = (x: Candidate, today: Day, w: { least: number; most: number; small: Cents }): boolean => x.abandoned <= today && (x.balance < w.small || (!!x.notice && daysBetween(x.notice, today) >= w.least && daysBetween(x.notice, today) <= w.most));
export const windows = window_;

/** Moves one account's money to "money to send to the state" and closes it. */
async function toState(c: Ctx, deposit: string, report: number): Promise<Cents> {
  const d = (await depositRow(c.q, deposit))!, a = (await one<{ accrued: string }>(c.q, "select accrued from deposit where id = $1", [deposit]))!;
  const interest = toCents(dec(a.accrued)), pay = Math.max(0, interest), out = d.balance + pay;
  if (d.balance !== 0 || interest !== 0) await post(c, { kind: "close", memo: `Unclaimed property: account ${deposit} to the State of Colorado`, customer: d.customer, forced: true }, [[deposit, d.balance], [GL.depositInterest, interest], [GL.coDeposits, pay - interest], [GL.toState, -out]]);
  await c.q.query("update deposit set status = 'closed', closed = $2, accrued = 0, od_limit = 0 where id = $1", [deposit, c.day]);
  await notePaid(c, [deposit], [pay]);
  await c.q.query("update unclaimed_item set amount = $3, moved = $4 where report = $1 and deposit = $2", [report, deposit, out, c.day]);
  return out;
}
/** A certificate is paid to the state on the day that it ends, so that there is no penalty (C.R.S. 38-13-603(2)). Runs before certificates renew. */
export async function endedCertificates(c: Ctx, next: Day): Promise<void> {
  for (const r of await many<{ report: number; deposit: string; amount: Cents; day: Day; customer: string }>(c.q, "select u.report, u.deposit, u.amount, r.day, d.customer from unclaimed_item u join unclaimed_report r on r.id = u.report join deposit d on d.id = u.deposit where u.moved is null and u.paid is null and d.status = 'open' and d.matures <= $1", [next])) {
    const last = await latestActivity(c.q, r.customer);
    if (last && last >= r.day) { await leaveReport(c, r.report, r.deposit, r.amount); continue; }
    if (!(await blockOn(c, r.deposit, "out"))) await toState(c, r.deposit, r.report);
  }
}

const csv = (x: string): string => (/[",\n]/.test(x) ? `"${x.replaceAll('"', '""')}"` : x);
export const commands = {
  "sleeping.wake": def({
    title: "Wake a sleeping account", who: TELLERS, input: z.strictObject({ deposit: id, how: text }), second: () => "Two people must wake a sleeping account.",
    run: async (c, x) => {
      const s = await one<{ block: number }>(c.q, "select block from sleeping where deposit = $1", [x.deposit]);
      if (!s) throw new RuleError("That account is not asleep.");
      await liftBlock(c, s.block);
      await c.q.query("delete from sleeping where deposit = $1", [x.deposit]);
      await c.q.query("delete from unclaimed_notice where deposit = $1", [x.deposit]);
      const item = await one<{ report: number; amount: Cents }>(c.q, "select report, amount from unclaimed_item where deposit = $1 and moved is null", [x.deposit]);
      if (item) await leaveReport(c, item.report, x.deposit, item.amount);
      await c.q.query("insert into old_activity values ($1,$2,$2) on conflict (deposit) do update set last_day = excluded.last_day, noted = excluded.noted", [x.deposit, c.day]);
      return { deposit: x.deposit };
    },
  }),
  "sleeping.old": def({
    title: "Bring over the last day of activity from an older system", who: OFFICE, input: z.strictObject({ deposit: id, last: date }), second: () => "Changing the last day of activity needs a second person.",
    run: async (c, x) => {
      if (x.last >= c.day) throw new RuleError("Give a day before today.");
      if (!(await one(c.q, "select 1 from deposit where id = $1 and status = 'open'", [x.deposit]))) throw new RuleError("There is no such open account.");
      await c.q.query("insert into old_activity values ($1,$2,$3) on conflict (deposit) do update set last_day = excluded.last_day, noted = excluded.noted", [x.deposit, x.last, c.day]);
      return { deposit: x.deposit };
    },
  }),
  "unclaimed.letter": def({
    title: "Write to the owner of unclaimed money", who: OFFICE, input: z.strictObject({ deposit: id }),
    run: async (c, x) => {
      const found = (await candidates(c.q, c.bank.cfg.kind, c.day)).find((k) => k.deposit === x.deposit);
      if (!found) throw new RuleError("The law does not count this money as abandoned for the next report.");
      const w = await window_(c.q, c.bank.cfg.kind, c.day), filing = `${found.year}-10-31`;
      if (c.day < addDays(filing, -w.most) || c.day > addDays(filing, -w.least)) throw new RuleError(`The letter for the report of ${found.year} can go from ${addDays(filing, -w.most)} to ${addDays(filing, -w.least)}. If that time has passed, this money waits for the next report.`);
      await ownerLetter(c, found);
      return { deposit: x.deposit };
    },
  }),
  "unclaimed.report": def({
    title: "Report unclaimed money to the state", who: OFFICE, input: z.strictObject({}), second: () => "Sending money to the state needs a second person.",
    run: async (c) => {
      const w = await window_(c.q, c.bank.cfg.kind, c.day), all: Candidate[] = [];
      for (const x of await candidates(c.q, c.bank.cfg.kind, c.day)) {
        // A block that is not the sleeping lock, such as a court's, is for a person to solve first.
        const other = await one(c.q, "select 1 from block where deposit = $1 and lifted is null and kind <> 'sleeping' and way in ('both','out') and (until is null or until >= $2)", [x.deposit, c.day]);
        if (ready(x, c.day, w) && !other) all.push(x);
      }
      if (!all.length) throw new RuleError("Nothing is ready for a report. Owners need a letter 60 to 180 days before it.");
      const year = reportYear(c.day), lines = ["Name,Address,Tax number,Account,Kind,Cents,Last activity"];
      for (const x of all) {
        const k = await one<{ address: string | null; tax_secret: string | null }>(c.q, "select address, tax_secret from customer where id = $1", [x.customer]);
        lines.push([x.holder, k!.address ?? "", k!.tax_secret ? show(k!.tax_secret) : "", x.deposit, x.product_name, String(x.balance), x.last_day].map(csv).join(","));
      }
      const report = (await one<{ id: number }>(c.q, "insert into unclaimed_report (year, day, content, items, amount) values ($1,$2,$3,$4,$5) returning id", [year, c.day, hide(lines.join("\n") + "\n"), all.length, all.reduce((t, x) => t + x.balance, 0)]))!.id;
      for (const x of all) {
        await c.q.query("insert into unclaimed_item (report, deposit, amount, last_day) values ($1,$2,$3,$4)", [report, x.deposit, x.balance, x.last_day]);
        if (x.type !== "certificate") await toState(c, x.deposit, report);
        await c.q.query("update block set lifted = $2 where deposit = $1 and kind = 'sleeping' and lifted is null and $3", [x.deposit, c.day, x.type !== "certificate"]);
        await c.q.query("delete from sleeping where deposit = $1", [x.deposit]);
      }
      return { report, items: all.length };
    },
  }),
  "unclaimed.pay": def({
    title: "Pay reported money to the state", who: OFFICE, input: z.strictObject({ report: z.number().int().positive() }), second: () => "Paying the state needs a second person.",
    run: async (c, x) => {
      const r = await one<{ paid: Day | null }>(c.q, "select paid from unclaimed_report where id = $1 for update", [x.report]);
      if (!r) throw new RuleError("There is no such report.");
      if (r.paid) throw new RuleError("This report was paid before.");
      const ready_ = await many<{ deposit: string; amount: Cents }>(c.q, "select deposit, amount from unclaimed_item where report = $1 and moved is not null and paid is null order by deposit", [x.report]);
      const sum = ready_.reduce((t, i) => t + i.amount, 0);
      if (!sum) throw new RuleError("No money of this report is ready to pay yet.");
      await guard(c, { what: "payee", name: "State Treasurer", amount: sum, kind: "unclaimed-pay", customer: null });
      await post(c, { kind: "unclaimed-pay", memo: `Unclaimed property report ${x.report} paid to the State Treasurer` }, [[GL.toState, sum], [GL.fed, -sum]]);
      await c.q.query("update unclaimed_item set paid = $2 where report = $1 and moved is not null and paid is null", [x.report, c.day]);
      const left = await one<{ n: number }>(c.q, "select count(*) n from unclaimed_item where report = $1 and paid is null", [x.report]);
      if (!left!.n) await c.q.query("update unclaimed_report set paid = $2 where id = $1", [x.report, c.day]);
      return { paid: sum };
    },
  }),
};
