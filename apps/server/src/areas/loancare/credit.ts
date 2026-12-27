// I11: the monthly file to the credit bureaus in a simple pretend form, corrections, and disputes.
// Metro 2 is a paid standard, so this file only borrows public field names. It is not Metro 2.
import { addDays, RuleError } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { creditName, credits, findCredit, isLine, lateDays, onHome, overdueOf } from "../../credits.ts";
import { z } from "zod";
import { def, id, text } from "../../define.ts";
import { addTask, finishTask } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";
import { loadRules, many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { sha256 } from "../../secrets.ts";
import { ruleNum } from "./common.ts";

/** Field names that public CFPB and CDIA descriptions of Metro 2 show. */
export const BUREAU_FIELDS = ["Account Status", "Payment Rating", "Current Balance", "Amount Past Due", "High Credit", "Scheduled Monthly Payment Amount", "Date Opened", "Date of First Delinquency", "Terms Duration"] as const;
export type BureauField = (typeof BUREAU_FIELDS)[number];

export const HEAD = ["Identification Number", "Consumer Account Number", "Portfolio Type", "Account Status", "Payment Rating", "Current Balance", "Amount Past Due", "High Credit", "Scheduled Monthly Payment Amount", "Date Opened", "Date of First Delinquency", "Date of Last Payment", "Terms Duration", "Terms Frequency", "Consumer Name", "Consumer Address", "Credit Limit"];
export const PRETEND_NOTE = "PRETEND FORM. This is not the Metro 2 file format (Metro 2 is a paid standard). The field names come from public CFPB and CDIA descriptions of Metro 2. Pipe-separated rows. Money in dollars with two decimals. All data is made up.";

/** A pretend credit bureau. It sends nothing over the internet. */
export interface BureauLink { name: string; send(content: string, day: Day): Promise<{ ack: string }> }
export const pretendBureau: BureauLink = {
  name: "Pretend Credit Bureau (no real connection)",
  send: async (content, day) => ({ ack: `PRETEND-${day.replaceAll("-", "")}-${sha256(content).slice(0, 10)}` }),
};

const dollars = (c: Cents): string => (c / 100).toFixed(2);
// Public descriptions of Metro 2 (CDIA/CFPB) show these status codes and payment ratings:
// 0-29 days 11/0, 30-59 71/1, 60-89 78/2, 90-119 80/3, 120-149 82/4, 150-179 83/5, 180+ 84/6.
const statusFor = (l: { status: string; late: number }): { status: string; rating: string } => {
  if (l.status === "paid") return { status: "13", rating: "0" };
  if (l.status === "lost") return { status: "97", rating: "L" };
  const d = l.late;
  if (d <= 29) return { status: "11", rating: "0" };
  if (d <= 59) return { status: "71", rating: "1" };
  if (d <= 89) return { status: "78", rating: "2" };
  if (d <= 119) return { status: "80", rating: "3" };
  if (d <= 149) return { status: "82", rating: "4" };
  if (d <= 179) return { status: "83", rating: "5" };
  return { status: "84", rating: "6" };
};

/** Builds the monthly file from our own records of loans and credit lines. A line is portfolio type C (line of credit). */
export async function makeBureauFile(c: Ctx, day: Day, monthEnd = false): Promise<{ file: number; items: number }> {
  const month = day.slice(0, 7);
  if (!monthEnd && await one(c.q, "select 1 from bureau_file where month = $1", [month])) throw new RuleError(`A credit report file for ${month} was made already.`);
  // A line that the borrower canceled in the time to cancel was never an account, so it is not reported.
  const canceled = new Set((await many<{ loan: string }>(c.q, "select f.loan from app_file f join credit_line l on l.id = f.loan where f.canceled is not null")).map((x) => x.loan));
  const loans = (await credits(c.q, ["active", "paid", "lost"])).filter((x) => !canceled.has(x.id));
  const people = new Map((await many<{ id: string; address: string | null }>(c.q, "select id, address from customer")).map((x) => [x.id, x.address]));
  const paidOn = new Map((await many<{ id: string; day: Day }>(c.q, `select id, max(day) "day" from (
      select e.loan id, e.day from loan_event e where e.type = 'pay' and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n)
      union all select line, day from line_event where type = 'pay') x group by id`)).map((x) => [x.id, x.day]));
  // The most that was ever out on a line, from the books of the line's own account.
  const high = new Map((await many<{ acct: string; top: Cents }>(c.q, "select acct, max(run)::bigint top from (select l.acct, sum(l.amount) over (partition by l.acct order by l.entry) run from line l join credit_line k on k.id = l.acct) x group by acct")).map((x) => [x.acct, x.top]));
  // The latest correction for each loan and field stays in every later file, not only the first file after it was made.
  const fixes = await many<{ id: number; loan: string; field: string; new_value: string; file: number | null }>(c.q, `select id, loan, field, new_value, file from (
      select distinct on (loan, field) id, loan, field, new_value, file from bureau_fix order by loan, field, id desc
    ) x order by id`);
  const override = new Map<string, string>();
  for (const f of fixes) override.set(`${f.loan}|${f.field}`, f.new_value);
  const freshFixes = fixes.filter((f) => f.file === null).map((f) => f.id);
  const rows: string[] = [];
  const neg: { loan: string; customer: string; name: string; late: number }[] = [];
  for (const l of loans) {
    const s = l.state!, n = l.status === "active" ? lateDays(l) : 0, st = statusFor({ status: l.status, late: lateDays(l) });
    const firstDel = l.status === "active" && n > 0 ? s.owed.find((o) => o.amount > o.paid)?.due ?? "" : "";
    const next = l.status === "active" ? s.owed.find((o) => o.paid < o.amount) : undefined;
    const values: Record<BureauField, string> = {
      "Account Status": st.status, "Payment Rating": st.rating, "Current Balance": dollars(l.status === "paid" || l.status === "lost" ? 0 : s.principal),
      "Amount Past Due": dollars(l.status === "active" ? overdueOf(l) : 0), "High Credit": dollars(isLine(l) ? high.get(l.id) ?? 0 : l.terms.principal),
      "Scheduled Monthly Payment Amount": dollars(next ? next.amount - next.paid : 0), "Date Opened": l.terms.start,
      "Date of First Delinquency": firstDel, "Terms Duration": isLine(l) ? "LOC" : String(l.terms.count),
    };
    for (const f of BUREAU_FIELDS) { const v = override.get(`${l.id}|${f}`); if (v !== undefined) values[f] = v; }
    const row = [c.bank.cfg.routing, l.id, isLine(l) ? "C" : onHome(l) ? "M" : "I", values["Account Status"], values["Payment Rating"], values["Current Balance"], values["Amount Past Due"], values["High Credit"], values["Scheduled Monthly Payment Amount"], values["Date Opened"], values["Date of First Delinquency"], paidOn.get(l.id) ?? "", values["Terms Duration"], "Monthly", l.borrower, people.get(l.customer) ?? "", isLine(l) ? dollars(s.limit) : ""];
    rows.push(row.map((x) => String(x).replaceAll("|", "/").replaceAll("\n", " ")).join("|"));
    if (l.status === "active" && n >= 30) neg.push({ loan: l.id, customer: l.customer, name: l.borrower, late: n });
  }
  const content = [`# ${PRETEND_NOTE}`, `# Bank: ${c.bank.cfg.name}`, HEAD.join("|"), ...rows, `# End of file. ${rows.length} accounts. Made on ${day}.`].join("\n") + "\n";
  const file = (await one<{ id: number }>(c.q, "insert into bureau_file (day, month, content, items, month_end) values ($1,$2,$3,$4,$5) returning id", [day, month, content, rows.length, monthEnd]))!.id;
  if (freshFixes.length) await c.q.query("update bureau_fix set file = $1 where id = any($2::bigint[])", [file, freshFixes]);
  // Negative information: the customer gets a written notice no later than 30 days after we report it (15 USC 1681s-2(a)(7)).
  for (const n of neg) {
    if (await one(c.q, "select 1 from collect_letter where loan = $1 and kind = 'credit-neg'", [n.loan])) continue;
    const lang = await langOf(c.q, n.customer);
    const line = n.loan.startsWith("R-"), what = line ? "credit line" : "loan", de = line ? "la línea de crédito" : "el préstamo";
    const letter = await write(c, ({ T, es }) => ({ customer: n.customer, about: n.loan, kind: "credit-neg", title: T(`Late payment reported to a credit bureau for ${T(what, de)} ${n.loan}`, `Pago atrasado reportado a una agencia de crédito por ${T(what, de)} ${n.loan}`), body: [
      `${c.bank.cfg.name}`,
      T(`We reported to the credit bureaus that ${T(what, de)} ${n.loan} is ${n.late} days late.`, `Reportamos a las agencias de crédito que ${T(what, de)} ${n.loan} tiene ${n.late} días de atraso.`),
      T("Federal law (15 USC 1681s-2(a)(7)) lets us report late payment information. It also asks us to tell you in writing no later than 30 days after we do.", "La ley federal (15 USC 1681s-2(a)(7)) nos permite reportar información de pagos atrasados. También nos pide avisarle por escrito a más tardar 30 días después de hacerlo."),
      T("If you think this is wrong, call us. You can also send us a dispute, and we will look into it within 30 days.", "Si cree que esto es un error, llámenos. También puede enviarnos una disputa, y la revisaremos dentro de 30 días."),
    ] }), lang);
    await c.q.query("insert into collect_letter (loan, kind, day, episode, letter) values ($1,'credit-neg',$2,$3,$4)", [n.loan, day, day, letter]);
  }
  return { file, items: rows.length };
}

export async function bureauNight(c: Ctx, monthEnd: boolean): Promise<{ bureauFiles: number }> {
  if (!monthEnd) return { bureauFiles: 0 };
  const month = c.day.slice(0, 7);
  // A manual file made earlier in the month does not stop the month-end file.
  if (await one(c.q, "select 1 from bureau_file where month = $1 and month_end", [month])) return { bureauFiles: 0 };
  await makeBureauFile(c, c.day, true);
  return { bureauFiles: 1 };
}

export const bureauLists = async (q: Q): Promise<{ files: { id: number; day: Day; month: string; items: number; status: string; ack: string | null; sent: Day | null }[]; fixes: { id: number; loan: string; day: Day; field: string; new_value: string; why: string; file: number | null }[]; disputes: { id: number; loan: string; borrower: string; day: Day; what: string; due: Day; status: string; result: string | null; closed: Day | null }[] }> => ({
  files: await many(q, "select id, day, month, items, status, ack, sent from bureau_file order by id desc limit 36"),
  fixes: await many(q, "select id, loan, day, field, new_value, why, file from bureau_fix order by id desc limit 50"),
  disputes: await many(q, "select d.id, d.loan, c.name borrower, d.day, d.what, d.due, d.status, d.result, d.closed from bureau_dispute d join credits l on l.id = d.loan join customer c on c.id = l.customer order by d.status, d.due desc limit 50"),
});

export const bureauCommands = {
  "bureau.make": def({
    title: "Make this month's credit report file", who: ["operations", "manager"], input: z.strictObject({}),
    run: async (c) => makeBureauFile(c, c.day),
  }),
  "bureau.send": def({
    title: "Send a credit report file to the pretend bureau", who: ["operations", "manager"],
    input: z.strictObject({ file: z.number().int().positive() }),
    run: async (c, x) => {
      const f = await one<{ id: number; content: string; status: string }>(c.q, "select id, content, status from bureau_file where id = $1 for update", [x.file]);
      if (!f) throw new RuleError("There is no such credit report file.");
      if (f.status === "sent") throw new RuleError("That file went out already.");
      const ack = await pretendBureau.send(f.content, c.day);
      await c.q.query("update bureau_file set status = 'sent', ack = $2, sent = $3 where id = $1", [f.id, ack.ack, c.day]);
      return { file: f.id, ack: ack.ack };
    },
  }),
  "bureau.correct": def({
    title: "Correct a field in the next credit report file", who: ["operations", "manager", "lender"],
    input: z.strictObject({ loan: id, field: z.enum(BUREAU_FIELDS), value: text, why: text }),
    run: async (c, x) => {
      if (!(await findCredit(c.q, x.loan))) throw new RuleError(`There is no loan or credit line ${x.loan}.`);
      const row = await one<{ id: number }>(c.q, "insert into bureau_fix (loan, day, field, old_value, new_value, why, by) values ($1,$2,$3,null,$4,$5,$6) returning id", [x.loan, c.day, x.field, x.value, x.why, c.staff]);
      return { fix: row!.id };
    },
  }),
  "bureau.dispute": def({
    title: "Record a credit report dispute", who: ["teller", "lender", "manager", "operations", "compliance"],
    input: z.strictObject({ loan: id, what: text }),
    run: async (c, x) => {
      const known = await findCredit(c.q, x.loan);
      if (!known) throw new RuleError(`There is no loan or credit line ${x.loan}.`);
      const rules = await loadRules(c.q, c.bank.cfg.kind), days = ruleNum(rules, "dispute-days", c.bank.cfg.kind, c.day, 30);
      const due = addDays(c.day, days);
      const row = await one<{ id: number }>(c.q, "insert into bureau_dispute (loan, day, what, due, by) values ($1,$2,$3,$4,$5) returning id", [x.loan, c.day, x.what, due, c.staff]);
      await addTask(c, { area: "bureau", text: `Answer credit report dispute ${row!.id} for ${creditName(known)}, due ${due} (15 USC 1681s-2)`, due, who: "lender", page: "grades", about: `dispute:${row!.id}`, whose: [x.loan] });
      return { dispute: row!.id, due };
    },
  }),
  "bureau.resolve": def({
    title: "Finish a credit report dispute", who: ["operations", "manager", "lender"],
    input: z.strictObject({ dispute: z.number().int().positive(), result: text }),
    run: async (c, x) => {
      const d = await one<{ id: number; loan: string; status: string }>(c.q, "select id, loan, status from bureau_dispute where id = $1 for update", [x.dispute]);
      if (!d) throw new RuleError("There is no such dispute.");
      if (d.status === "resolved") throw new RuleError("That dispute is closed already.");
      await c.q.query("update bureau_dispute set status = 'resolved', result = $2, closed = $3 where id = $1", [d.id, x.result, c.day]);
      await finishTask(c, "bureau", `dispute:${d.id}`);
      return { dispute: d.id };
    },
  }),
};
