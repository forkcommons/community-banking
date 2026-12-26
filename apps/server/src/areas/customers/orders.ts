// Freezes and court orders. A levy is a court's or the IRS's order to take money.
import { addBusinessDays, addDays, addMonths, benefitLines, GL, garnish, lookback, routingOk, RuleError, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { z } from "zod";
import { BOSSES, date, def, id, longText, money, OFFICE, TELLERS, text, WATCH } from "../../define.ts";
import type { Role } from "../../define.ts";
import { many, one } from "../../db.ts";
import { getDeposit, post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { writeBankCheck } from "../cash/helpers.ts";
import { addBlock, addTask, finishTask, liftBlock, sendLetter } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";
import { by, customerOf, noOtherStop, roleOf, rule } from "./common.ts";
import { guard } from "../../registry.ts";

export const ORDER_WORDS: Record<string, string> = { death: "Death of the owner", "court-levy": "Court levy", "tax-levy": "Tax levy (IRS)", bankruptcy: "Bankruptcy", "court-order": "Court order", "customer-wish": "The customer asked", crime: "Possible crime", other: "Frozen" };
/** Who may lift each kind. A death ends on its own page, with the papers. */
export const LIFTERS: Record<string, Role[]> = { "customer-wish": TELLERS, bankruptcy: BOSSES, "court-order": BOSSES, "court-levy": BOSSES, "tax-levy": BOSSES, crime: WATCH };
export const ASK = "Ask a manager.";

interface Order { id: number; deposit: string; kind: string; status: string; block: number | null; hold: number | null; held: Cents | null; pay_after: Day | null; source: string | null; reference: string | null }
const orderOf = async (c: Ctx, n: number): Promise<Order> => {
  const o = await one<Order>(c.q, "select * from cust_order where id = $1 for update", [n]);
  if (!o || o.status !== "open") throw new RuleError("There is no such order, or it is closed already.");
  return o;
};
async function freeze(c: Ctx, x: { deposit: string; kind: string; why: string; shown: string; reference?: string | undefined; until?: Day | undefined }): Promise<object> {
  await getDeposit(c, x.deposit);
  if (x.until && x.until < c.day) throw new RuleError("The last day is in the past.");
  const block = await addBlock(c, { deposit: x.deposit, way: "out", kind: x.kind === "crime" ? "other" : x.kind, why: x.shown, until: x.until ?? null });
  const o = await one<{ id: number }>(c.q, "insert into cust_order (deposit, kind, why, reference, day, block, by_staff) values ($1,$2,$3,$4,$5,$6,$7) returning id", [x.deposit, x.kind, x.why, x.reference ?? null, c.day, block, by(c)]);
  return { order: o!.id };
}
/** Federal benefits that came into the account during the time that the law looks back. */
export async function benefitsIn(c: Ctx, number: string): Promise<{ total: Cents; list: { day: Day; company: string; amount: Cents }[] }> {
  const [from, to] = lookback(c.day, await rule(c, "benefit-look"));
  const rows = await many<{ file: number; n: number; amount: Cents; day: Day; content: string; company: string }>(c.q, "select i.file, i.n, i.amount, e.day, f.content, e.memo company from ach_item i join ach_file f on f.id = i.file join entry e on e.id = i.entry where f.way = 'in' and i.account = $1 and i.code in (22, 32) and i.result = 'posted' and e.day between $2 and $3 and not exists (select 1 from entry u where u.undoes = e.id) order by e.day, i.file, i.n", [number, from, to]);
  const known = new Map<number, Set<number>>(), list = rows.filter((r) => { if (!known.has(r.file)) known.set(r.file, benefitLines(r.content)); return known.get(r.file)!.has(r.n); }).map((r) => ({ day: r.day, company: r.company, amount: r.amount }));
  return { total: list.reduce((t, r) => t + r.amount, 0), list };
}

export const orderCommands = {
  "order.hold": def({
    title: "Freeze an account because the customer asks", who: TELLERS, input: z.strictObject({ deposit: id, why: longText, until: date.optional() }),
    run: async (c, x) => freeze(c, { ...x, kind: "customer-wish", shown: "The customer asked us to stop money going out." }),
  }),
  "order.freeze": def({
    title: "Freeze an account for a court or a bankruptcy", who: OFFICE, input: z.strictObject({ deposit: id, kind: z.enum(["bankruptcy", "court-order"]), why: longText, reference: text }),
    run: async (c, x) => freeze(c, { ...x, shown: x.kind === "bankruptcy" ? "The customer is in bankruptcy. Money cannot leave." : "A court ordered that money cannot leave." }),
  }),
  "order.crime": def({
    title: "Freeze an account for a possible crime", who: [...WATCH, "manager"], hide: (x) => ({ deposit: x.deposit }), input: z.strictObject({ deposit: id, why: longText, until: date.optional() }),
    run: async (c, x) => freeze(c, { ...x, kind: "crime", shown: ASK }),
  }),
  "order.lift": def({
    title: "Lift a freeze or a court order", who: [...TELLERS, "operations", "compliance"], input: z.strictObject({ order: z.number().int().positive(), why: longText.optional() }),
    second: async (c, x) => ((await one<{ kind: string }>(c.q, "select kind from cust_order where id = $1", [x.order]))?.kind === "customer-wish" ? null : "Lifting this freeze needs a second person."),
    run: async (c, x) => {
      const o = await orderOf(c, x.order), may = LIFTERS[o.kind];
      if (!may) throw new RuleError("A freeze after a death ends when the accounts are settled.");
      if (!may.includes(await roleOf(c))) throw new RuleError(o.kind === "crime" ? ASK : `Only these jobs can lift this: ${may.join(", ")}.`);
      // While it waits for a second person, others can read the command. So a crime freeze takes no reason here.
      if (o.kind === "crime" && x.why) throw new RuleError("Leave the reason empty. Others can read it here. Write it in the crime case.");
      if (o.kind !== "crime" && !x.why) throw new RuleError("Write why it can be lifted.");
      if (o.block) await liftBlock(c, o.block);
      if (o.hold) await c.q.query("delete from hold where id = $1", [o.hold]);
      await c.q.query("update cust_order set status = 'lifted', ended = $2, ended_by = $3, ended_why = $4, hold = null where id = $1", [o.id, c.day, by(c), x.why ?? null]);
      await finishTask(c, "customers", `order-${o.id}`);
      return { order: o.id };
    },
  }),
  "order.levy": def({
    title: "Enter a levy: an order to take money", who: OFFICE,
    input: z.strictObject({ deposit: id, kind: z.enum(["court-levy", "tax-levy"]), amount: money, source: text, reference: text, federalNotice: z.boolean().default(false) }),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit), who = await customerOf(c.q, d.customer);
      await guard(c, { what: "payee", name: x.source, amount: x.amount, kind: x.kind, customer: d.customer });
      // The account is looked at one time for each order, also when the order is served again. One order covers all accounts of the person, so it cannot hold the same money twice.
      if (await one(c.q, "select 1 from cust_order o join deposit a on a.id = o.deposit where a.customer = $1 and o.source = $2 and o.reference = $3", [d.customer, x.source, x.reference])) throw new RuleError("This order was entered before for this customer. It is looked at only one time.");
      // An order that carries the federal or child support notice, and an IRS levy, do not follow the benefit rule.
      const protects = x.kind === "court-levy" && !x.federalNotice, benefits = protects ? await benefitsIn(c, d.number) : { total: 0, list: [] };
      const other = (await one<{ n: Cents }>(c.q, "select coalesce(sum(amount), 0)::bigint n from hold where deposit = $1 and until > $2", [d.id, c.day]))!.n;
      const g = garnish(d.balance, other, benefits.total, x.amount);
      const payAfter = x.kind === "tax-levy" ? addDays(c.day, await rule(c, "levy-tax-wait")) : null;
      const hold = g.held > 0 ? (await one<{ id: number }>(c.q, "insert into hold (deposit, amount, until, why) values ($1,$2,$3,$4) returning id", [d.id, g.held, addMonths(c.day, 120), `${ORDER_WORDS[x.kind]}, ${x.reference}`]))!.id : null;
      const n = (await one<{ id: number }>(c.q, "insert into cust_order (deposit, kind, why, source, reference, day, amount, benefits, protected, held, hold, pay_after, by_staff) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id",
        [d.id, x.kind, `${ORDER_WORDS[x.kind]} from ${x.source}`, x.source, x.reference, c.day, x.amount, benefits.total, g.protected, g.held, hold, payAfter, by(c)]))!.id;
      // The notice is due only when benefits came in, something is protected, and there is money beyond it (31 CFR 212.7(a)).
      const tell = benefits.list.length > 0 && g.protected > 0 && d.balance > g.protected;
      if (tell) {
        const lang = await langOf(c.q, d.customer), T = (en: string, es: string): string => (lang === "es" ? es : en);
        const letter = await write(c, { customer: d.customer, about: d.id, kind: "garnishment", title: T("A court order and your protected money", "Una orden del tribunal y su dinero protegido"), body: [
          T(`Dear ${who.name},`, `Estimado/a ${who.name}:`), T(`We received an order against you from ${x.source}, reference ${x.reference}. It was served on ${c.day}.`, `Recibimos una orden contra usted de ${x.source}, referencia ${x.reference}. Se le entregó el ${c.day}.`),
          T("A levy, also called garnishment, is a legal order that makes a bank hold money of a customer to pay a debt.", "Un embargo, también llamado garnishment, es una orden legal que obliga a un banco a retener dinero de un cliente para pagar una deuda."),
          T("Federal rules say that we must keep money up to the protected amount free for you when a Federal benefit was paid into your account in the last two months.", "Las reglas federales dicen que debemos dejarle libre el dinero hasta la cantidad protegida cuando un beneficio federal se depositó en su cuenta en los últimos dos meses."),
          T(`Account ${d.id}. Protected amount: ${usd(g.protected)}. You can use it as always.`, `Cuenta ${d.id}. Cantidad protegida: ${usd(g.protected)}. Puede usarla como siempre.`), T(`State law makes us hold other money in the account for the order. Amount held: ${usd(g.held)}.`, `La ley estatal nos obliga a retener otro dinero de la cuenta por la orden. Cantidad retenida: ${usd(g.held)}.`),
          T("We charge no fee for this order.", "No le cobramos ningún cargo por esta orden."), T(`Federal benefit payments that we found: ${benefits.list.map((b) => `${b.day}, ${usd(b.amount)}`).join("; ")}.`, `Pagos de beneficios federales que encontramos: ${benefits.list.map((b) => `${b.day}, ${usd(b.amount)}`).join("; ")}.`),
          T("For money above the protected amount, you may claim more protection from the creditor who started the order: fill in an exemption claim form, or contact the court or the creditor.", "Para el dinero por encima de la cantidad protegida, puede pedir más protección al acreedor que inició la orden: llene un formulario de reclamo de exención, o comuníquese con el tribunal o con el acreedor."),
          T("You may talk to a lawyer or a legal aid service about this.", "Puede hablar de esto con un abogado o con un servicio de ayuda legal.")] }, lang);
        await c.q.query("update cust_order set letter = $2 where id = $1", [n, letter]);
        await addTask(c, { area: "customers", text: "Send the letter about protected money", due: addBusinessDays(c.day, await rule(c, "garnish-notice")), who: "operations", page: "blocks", about: `order-${n}` });
      }
      if (g.held > 0) await addTask(c, { area: "customers", text: "Pay a levy", due: addBusinessDays(payAfter ?? c.day, 5), who: "operations", page: "blocks", about: `order-${n}` });
      return { order: n, protected: g.protected, held: g.held, notice: tell };
    },
  }),
  "order.notice": def({
    title: "The letter about protected money went out", who: OFFICE, input: z.strictObject({ order: z.number().int().positive(), way: z.enum(["mail", "online", "window"]) }),
    run: async (c, x) => {
      const o = await one<{ letter: number | null; sent: Day | null }>(c.q, "select o.letter, l.sent from cust_order o left join letter l on l.id = o.letter where o.id = $1", [x.order]);
      if (!o?.letter) throw new RuleError("This order needs no letter.");
      if (!o.sent) await sendLetter(c, o.letter, x.way);
      // The task for the payment has the same name for what it is about, so only the letter task is closed.
      await c.q.query("update task set done = $2, done_by = $3 where area = 'customers' and about = $1 and text = 'Send the letter about protected money' and done is null", [`order-${x.order}`, c.day, by(c)]);
      return { order: x.order };
    },
  }),
  "order.pay": def({
    title: "Pay the money of a levy", who: OFFICE,
    second: async (c, x) => {
      const o = await one<{ deposit: string; source: string | null; reference: string | null; held: Cents | null }>(c.q, "select deposit, source, reference, held from cust_order where id = $1", [x.order]);
      return o ? `Sending ${usd(o.held ?? 0)} from account ${o.deposit} to ${o.source} (${o.reference}) needs a second person.` : "Sending money to a court or the IRS needs a second person.";
    },
    input: z.strictObject({ order: z.number().int().positive(), how: z.enum(["check", "transfer"]), routing: z.string().refine(routingOk, "That is not a good routing number.").optional(), account: z.string().regex(/^[0-9A-Za-z-]{1,17}$/).optional() }),
    run: async (c, x) => {
      const o = await orderOf(c, x.order);
      if (!o.hold || !o.held) throw new RuleError("No money is held for this order. Lift it instead.");
      if (o.pay_after && c.day <= o.pay_after) throw new RuleError(`The law says to wait. The money can go after ${o.pay_after}.`);
      if (x.how === "transfer" && !(x.routing && x.account)) throw new RuleError("Give the routing number and the account number.");
      if (o.kind === "court-levy" && (await one(c.q, "select 1 from cust_order where id = $1 and letter in (select id from letter where sent is null)", [o.id]))) throw new RuleError("Send the letter to the customer first. Then write down here that it went out.");
      await noOtherStop(c, o.deposit, o.id);
      await c.q.query("delete from hold where id = $1", [o.hold]);
      const d = await getDeposit(c, o.deposit), pay = Math.min(o.held, Math.max(0, d.balance));
      if (pay <= 0) throw new RuleError("The account has no money left.");
      await guard(c, { what: "payee", name: o.source ?? "The court", amount: pay, kind: "levy-pay", customer: d.customer });
      const line = x.how === "check" ? GL.bankChecks : GL.transfersOut;
      const entry = await post(c, { kind: "levy-pay", memo: `${ORDER_WORDS[o.kind]} paid to ${o.source}, ${o.reference}`, customer: d.customer, forced: true }, [[d.id, pay], [line, -pay]]);
      if (x.how === "check") await writeBankCheck(c, { amount: pay, payee: o.source ?? "The court", entry, about: `order-${o.id}`, customer: d.customer, from: d.id });
      if (x.how === "transfer") await c.q.query("insert into transfer (deposit, name, routing, account, code, amount) values ($1,$2,$3,$4,22,$5)", [d.id, o.source, x.routing, x.account, pay]);
      await c.q.query("update cust_order set status = 'paid', ended = $2, ended_by = $3, entry = $4, hold = null where id = $1", [o.id, c.day, by(c), entry]);
      await finishTask(c, "customers", `order-${o.id}`);
      return { entry, amount: pay };
    },
  }),
};
