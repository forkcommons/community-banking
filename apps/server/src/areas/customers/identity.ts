// Who a customer is (31 CFR 1020.220), who owns a company (31 CFR 1010.230) and the history at other banks.
import { addBusinessDays, RuleError } from "@cb/engine";
import { z } from "zod";
import { date, def, id, longText, BOSSES, TELLERS, text } from "../../define.ts";
import { one } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { hide, show } from "../../secrets.ts";
import { addLetter, addTask, finishTask } from "../../shared.ts";
import { by, customerOf, rule } from "./common.ts";

const KINDS = ["license", "state-id", "passport", "company-papers", "court-papers", "old-records"] as const;
const last4 = (s: string): string => s.slice(-4);
export const passed = async (c: Pick<Ctx, "q">, customer: string): Promise<boolean> => (await one<{ result: string }>(c.q, "select result from cust_id where customer = $1 order by id desc limit 1", [customer]))?.result === "passed";
/** The rule is on only where the bank set it. So a bank that was made without it keeps working. */
export const identityOn = async (c: Pick<Ctx, "q">): Promise<boolean> => (await one<{ value: unknown }>(c.q, "select value from setting where key = 'identity-check'"))?.value === true;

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
      if (x.result === "passed") { await c.q.query("delete from cust_wait where customer = $1", [x.customer]); await finishTask(c, "customers", x.customer); }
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
      await addTask(c, { area: "customers", text: "Finish an identity check", due, who: "teller", page: "identity", about: x.customer });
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
      await finishTask(c, "customers", x.customer);
      return { customer: x.customer };
    },
  }),
  "company.changed": def({
    title: "Say that a company's owners may have changed", who: TELLERS, input: z.strictObject({ customer: id, why: longText }),
    run: async (c, x) => {
      if (!(await one(c.q, "select 1 from cust_cert where customer = $1", [x.customer]))) throw new RuleError("Nothing is written down about the owners yet.");
      await c.q.query("insert into cust_doubt values ($1,$2,$3,$4) on conflict (customer) do update set why = excluded.why, day = excluded.day", [x.customer, x.why, c.day, by(c)]);
      await addTask(c, { area: "customers", text: "Ask again who owns a company", who: "teller", page: "identity", about: x.customer });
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
      if (a.found) await addTask(c, { area: "customers", text: "Decide about a bad account history", due: addBusinessDays(c.day, 3), who: "manager", page: "identity", about: x.customer });
      return { found: a.found };
    },
  }),
  "fraud.decide": def({
    title: "Decide about a bad account history", who: BOSSES, input: z.strictObject({ customer: id, refuse: z.boolean() }),
    run: async (c, x) => {
      const who = await customerOf(c.q, x.customer);
      const f = await one<{ id: number; found: boolean; remarks: string }>(c.q, "select id, found, remarks from cust_fraud where customer = $1 order by id desc limit 1", [x.customer]);
      if (!f?.found) throw new RuleError("The service told of nothing bad. There is nothing to decide.");
      let letter: number | null = null;
      if (x.refuse) {
        await c.q.query("update cust_fraud set refused = $2 where id = $1", [f.id, c.day]);
        const days = await rule(c, "adverse-free-report");
        letter = await addLetter(c, { customer: x.customer, about: x.customer, kind: "adverse-action", title: "We did not open your account", body: [
          `Dear ${who.name},`, `We did not open an account for you. We decided this in whole or in part because of a report from ${fraudService.name}, ${fraudService.address}, phone ${fraudService.phone}. It is a pretend company.`,
          `${fraudService.name} did not make this decision and cannot tell you why we made it.`, `You can ask ${fraudService.name} for a free copy of your report within ${days} days.`,
          "If something in the report is wrong or not complete, you can dispute it with that company."] });
      } else await c.q.query("update cust_fraud set refused = null where id = $1", [f.id]);
      await finishTask(c, "customers", x.customer);
      return { customer: x.customer, ...(letter ? { letter } : {}) };
    },
  }),
};
