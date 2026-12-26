// Who a customer is (31 CFR 1020.220), who owns a company (31 CFR 1010.230) and the history at other banks.
import { addBusinessDays, RuleError } from "@cb/engine";
import { z } from "zod";
import { date, def, id, longText, BOSSES, TELLERS, text } from "../../define.ts";
import { one } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { hide, show } from "../../secrets.ts";
import { addTask, finishTask } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";
import { accountsOf, by, customerOf, rule } from "./common.ts";

const KINDS = ["license", "state-id", "passport", "company-papers", "court-papers", "old-records"] as const;
const last4 = (s: string): string => s.slice(-4);
export const WAIT_WHY = "Money cannot leave until the identity check of this customer is done.";
export const passed = async (c: Pick<Ctx, "q">, customer: string): Promise<boolean> => (await one<{ result: string }>(c.q, "select result from cust_id where customer = $1 order by id desc limit 1", [customer]))?.result === "passed";
/** The rule is on only where the bank set it. So a bank that was made without it keeps working. */
export const identityOn = async (c: Pick<Ctx, "q">): Promise<boolean> => (await one<{ value: unknown }>(c.q, "select value from setting where key = 'identity-check'"))?.value === true;
/** The customer may open an account or be a joint owner, because the check is done or a manager let it wait. */
export async function mustKnow(c: Pick<Ctx, "q" | "day">, customer: string): Promise<void> {
  if (!(await identityOn(c))) return;
  if (!(await passed(c, customer)) && !(await one(c.q, "select 1 from cust_wait where customer = $1 and due >= $2", [customer, c.day])))
    throw new RuleError("First check who this customer is, on the page New customers to check. Or a manager writes why the check can wait.");
}
/** Puts the identity-wait stop on one account. It is a block, so work at night sees it. */
export async function blockWait(c: Ctx, deposit: string): Promise<void> {
  await c.q.query("insert into block (deposit, way, kind, why, from_day, made_by) select $1, 'out', 'identity-wait', $2, $3, $4 where not exists (select 1 from block where deposit = $1 and kind = 'identity-wait' and lifted is null)", [deposit, WAIT_WHY, c.day, by(c)]);
}
export async function clearWait(c: Ctx, customer: string): Promise<void> {
  await c.q.query("update block set lifted = $2, lifted_by = $3 where kind = 'identity-wait' and lifted is null and deposit in (select id from deposit where customer = $1)", [customer, c.day, by(c)]);
}

/** A pretend service. A real one would be asked over a network. Its answer here follows a fixed rule on the made-up tax number. */
export const fraudService = {
  name: "Pretend account history service", address: "100 Made Up Road, Vista Verde", phone: "1-800-555-0100",
  check(taxId: string): { found: boolean; remarks: string | null } { return taxId.endsWith("7") ? { found: true, remarks: "An account at another bank was closed with money still owed after bad checks." } : { found: false, remarks: null }; },
};

const owner = z.strictObject({ name: text, born: date, address: text, idNumber: z.string().regex(/^\d{9}$/, "A tax number has nine digits."), percent: z.number().int().min(0).max(100), control: z.boolean() });

export const identityCommands = {
  "id.check": def({
    title: "Check who a customer is", who: TELLERS, hide: (x) => ({ ...x, ...(x.number ? { number: `(ends in ${last4(x.number)})` } : {}) }),
    input: z.strictObject({ customer: id, kind: z.enum(KINDS), number: z.string().trim().min(4).max(30), place: text, expires: date.optional(), method: z.enum(["saw the paper", "asked a data company", "called the customer", "saw the company papers"]), result: z.enum(["passed", "failed"]) }),
    run: async (c, x) => {
      const who = await customerOf(c.q, x.customer);
      if (x.result === "passed" && x.expires && x.expires < c.day) throw new RuleError("That paper has run out. Ask for one that is still good.");
      if (who.kind === "person" && !["license", "state-id", "passport"].includes(x.kind)) throw new RuleError("For a person, use a license, a state ID or a passport.");
      if (who.kind === "person" && !x.expires) throw new RuleError("Write the day when the ID runs out.");
      await c.q.query("insert into cust_id (customer, kind, number_secret, last4, place, expires, method, result, day, by_staff) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [x.customer, x.kind, hide(x.number), last4(x.number), x.place, x.expires ?? null, x.method, x.result, c.day, by(c)]);
      if (x.result === "passed") { await clearWait(c, x.customer); await c.q.query("delete from cust_wait where customer = $1", [x.customer]); await finishTask(c, "customers", `id-${x.customer}`); }
      return { customer: x.customer };
    },
  }),
  "id.wait": def({
    title: "Let the identity check wait", who: BOSSES, input: z.strictObject({ customer: id, why: longText, days: z.number().int().min(1).max(30).default(10) }),
    run: async (c, x) => {
      await customerOf(c.q, x.customer);
      if (await passed(c, x.customer)) throw new RuleError("The check is done already.");
      const due = addBusinessDays(c.day, x.days);
      await c.q.query("insert into cust_wait values ($1,$2,$3,$4,$5) on conflict (customer) do update set why = excluded.why, day = excluded.day, due = excluded.due, by_staff = excluded.by_staff", [x.customer, x.why, c.day, due, by(c)]);
      for (const a of await accountsOf(c.q, x.customer)) await blockWait(c, a.id);
      await addTask(c, { area: "customers", text: "Finish an identity check", due, who: "teller", page: "identity", about: `id-${x.customer}` });
      return { customer: x.customer, due };
    },
  }),
  "company.owners": def({
    title: "Write down who owns a company", who: TELLERS, hide: (x) => ({ ...x, owners: x.owners.map((o) => ({ ...o, idNumber: `(ends in ${last4(o.idNumber)})` })) }),
    input: z.strictObject({ customer: id, reason: z.enum(["first account", "something changed", "regular review"]), signedBy: text, signed: z.boolean(), owners: z.array(owner).min(1).max(5) }),
    run: async (c, x) => {
      const who = await customerOf(c.q, x.customer), least = await rule(c, "owner-share");
      if (who.kind !== "business" && who.kind !== "nonprofit") throw new RuleError("Only a company or a nonprofit has owners to write down.");
      if (!x.signed) throw new RuleError("The person who opens the account must sign that this is true.");
      if (x.owners.filter((o) => o.control).length !== 1) throw new RuleError("Name exactly one person who runs it.");
      if (x.owners.reduce((t, o) => t + o.percent, 0) > 100) throw new RuleError("The parts add up to more than 100%.");
      // A nonprofit has no owners, so only the person who runs it is asked for.
      const extra = x.owners.find((o) => !o.control && (who.kind === "nonprofit" || o.percent < least));
      if (extra) throw new RuleError(who.kind === "nonprofit" ? "For a nonprofit, name only the person who runs it." : `${extra.name} owns less than ${least}% and does not run the company. Leave this person out.`);
      const cert = (await one<{ id: number }>(c.q, "insert into cust_cert (customer, reason, signed_by, day, by_staff) values ($1,$2,$3,$4,$5) returning id", [x.customer, x.reason, x.signedBy, c.day, by(c)]))!.id;
      for (const [i, o] of x.owners.entries()) await c.q.query("insert into cust_owner values ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [cert, i + 1, o.name, o.born, o.address, hide(o.idNumber), last4(o.idNumber), o.percent, o.control]);
      await c.q.query("delete from cust_doubt where customer = $1", [x.customer]);
      await finishTask(c, "customers", `owners-${x.customer}`);
      return { customer: x.customer };
    },
  }),
  "company.changed": def({
    title: "Say that a company's owners may have changed", who: TELLERS, input: z.strictObject({ customer: id, why: longText }),
    run: async (c, x) => {
      if (!(await one(c.q, "select 1 from cust_cert where customer = $1", [x.customer]))) throw new RuleError("Nothing is written down about the owners yet.");
      await c.q.query("insert into cust_doubt values ($1,$2,$3,$4) on conflict (customer) do update set why = excluded.why, day = excluded.day", [x.customer, x.why, c.day, by(c)]);
      await addTask(c, { area: "customers", text: "Ask again who owns a company", who: "teller", page: "identity", about: `owners-${x.customer}` });
      return { customer: x.customer };
    },
  }),
  "fraud.ask": def({
    title: "Ask about misuse of accounts at other banks", who: TELLERS, input: z.strictObject({ customer: id }),
    run: async (c, x) => {
      await customerOf(c.q, x.customer);
      const t = await one<{ tax_secret: string | null }>(c.q, "select tax_secret from customer where id = $1", [x.customer]);
      if (!t?.tax_secret) throw new RuleError("The service needs a tax number. This customer has none.");
      const a = fraudService.check(show(t.tax_secret));
      await c.q.query("insert into cust_fraud (customer, found, remarks, day, by_staff) values ($1,$2,$3,$4,$5)", [x.customer, a.found, a.remarks, c.day, by(c)]);
      if (a.found) await addTask(c, { area: "customers", text: "Decide about a bad account history", due: addBusinessDays(c.day, 3), who: "manager", page: "identity", about: `fraud-${x.customer}` });
      return { found: a.found };
    },
  }),
  "fraud.decide": def({
    title: "Decide about a bad account history", who: BOSSES, input: z.strictObject({ customer: id, refuse: z.boolean() }),
    run: async (c, x) => {
      const who = await customerOf(c.q, x.customer);
      const f = await one<{ id: number; found: boolean; remarks: string }>(c.q, "select id, found, remarks from cust_fraud where customer = $1 and found and decided is null order by id desc limit 1", [x.customer]);
      if (!f?.found) throw new RuleError("The service told of nothing bad. There is nothing to decide.");
      let letter: number | null = null;
      if (x.refuse) {
        await c.q.query("update cust_fraud set refused = $2, decided = $2 where id = $1", [f.id, c.day]);
        const days = await rule(c, "adverse-free-report");
        const lang = await langOf(c.q, x.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
        letter = await write(c, { customer: x.customer, about: x.customer, kind: "adverse-action", title: T("We did not open your account", "No abrimos su cuenta"), body: [
          T(`Dear ${who.name},`, `Estimado/a ${who.name}:`), T(`We did not open an account for you. We decided this in whole or in part because of a report from ${fraudService.name}, ${fraudService.address}, phone ${fraudService.phone}. It is a pretend company.`, `No le abrimos una cuenta. Decidimos esto en todo o en parte por un informe de ${fraudService.name}, ${fraudService.address}, teléfono ${fraudService.phone}. Es una empresa ficticia.`),
          T(`${fraudService.name} did not make this decision and cannot tell you why we made it.`, `${fraudService.name} no tomó esta decisión y no puede decirle por qué la tomamos.`), T(`You can ask ${fraudService.name} for a free copy of your report within ${days} days.`, `Puede pedirle a ${fraudService.name} una copia gratis de su informe dentro de ${days} días.`),
          T("If something in the report is wrong or not complete, you can dispute it with that company.", "Si algo en el informe está mal o incompleto, puede disputarlo con esa empresa.")] }, lang);
      } else await c.q.query("update cust_fraud set refused = null, decided = $2 where id = $1", [f.id, c.day]);
      await finishTask(c, "customers", `fraud-${x.customer}`);
      return { customer: x.customer, ...(letter ? { letter } : {}) };
    },
  }),
};
