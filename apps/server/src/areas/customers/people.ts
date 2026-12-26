// Joint owners, people who act for others, the death of an owner, notes, links and papers.
import { giveHome } from "../cash/helpers.ts";
import { addBusinessDays, addDays, addMonths, dec, GL, RuleError, split, toCents, usd } from "@cb/engine";
import type { Cents } from "@cb/engine";
import { z } from "zod";
import { BOSSES, date, def, id, LENDERS, longText, money, OFFICE, TELLERS, text, WATCH } from "../../define.ts";
import { many, one } from "../../db.ts";
import { getDeposit, post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { notePaid } from "../../close.ts";
import { hide, sha256 } from "../../secrets.ts";
import { writeBankCheck } from "../cash/helpers.ts";
import { addBlock, addDocument, addTask, finishTask, liftBlock } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";

/** The papers a family must bring, in Spanish, for the letter to a customer who chose Spanish. */
const PAPER_ES: Record<string, string> = { "Death certificate": "Acta de defunción", "ID of each beneficiary": "identificación de cada beneficiario", "Court letter that names who handles the estate": "carta del tribunal que nombra a quien maneja la sucesión", "Tax number of the estate": "número de contribuyente de la sucesión" };
import { nextNo, no } from "../../work.ts";
import { accountsOf, by, customerOf, isDead, noOtherStop } from "./common.ts";
import { guard } from "../../registry.ts";

const BAD_NAME = /\.(hta|htm|html|xhtml|svg|js|mjs|exe|bat|cmd|com|scr|pif|vbs|vbe|jse|wsf|wsh|ps1|msi|jar|cpl|reg|lnk)$/i;
const isText = (b: Buffer): boolean => { if (b.includes(0)) return false; try { new TextDecoder("utf-8", { fatal: true }).decode(b); return true; } catch { return false; } };
/** The browser says what kind of file it is. The bytes and the name must agree. */
function checkPaper(name: string, type: string, data: string): void {
  if (BAD_NAME.test(name)) throw new RuleError("The file name ends with a kind that can run a program. Give it a safe name such as .txt or .pdf.");
  const b = Buffer.from(data, "base64");
  if (!b.length) return;
  const ok = type === "application/pdf" ? b.subarray(0, 5).toString("latin1") === "%PDF-"
    : type === "image/png" ? b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : type === "image/jpeg" ? b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
    : isText(b);
  if (!ok) throw new RuleError("The file is not the kind of file that it says it is. Use a real PDF, PNG, JPEG or plain text file.");
}

const EVERY = [...new Set([...TELLERS, ...LENDERS, ...OFFICE, ...WATCH])];
export const ROLE_WORDS = { attorney: "Holds a power of attorney", guardian: "Guardian", conservator: "Conservator", trustee: "Trustee", payee: "Gets benefits for this person", parent: "Parent of a child" } as const;

async function noteAbout(c: Ctx, about: string): Promise<string> {
  const t = await one<{ customer: string }>(c.q, about.startsWith("A-") ? "select customer from deposit where id = $1" : "select customer from loan where id = $1", [about]);
  if (!t || !/^[AL]-/.test(about)) throw new RuleError(`There is no account or loan ${about}.`);
  return t.customer;
}
const needsDone = async (c: Ctx, customer: string): Promise<void> => {
  const n = await many<{ text: string }>(c.q, "select text from cust_need where customer = $1 and done is null order by id", [customer]);
  if (n.length) throw new RuleError(`Papers are still missing: ${n.map((x) => x.text).join("; ")}.`);
};
const deathOf = async (c: Ctx, deposit: string): Promise<{ id: string; customer: string }> => {
  const d = await getDeposit(c, deposit);
  if (!(await isDead(c.q, d.customer))) throw new RuleError("The main owner of this account has not died.");
  return d;
};
/** Ends the freeze that the death of an owner put on the account. */
async function endDeathBlock(c: Ctx, deposit: string, why: string): Promise<void> {
  for (const o of await many<{ id: number; block: number }>(c.q, "select id, block from cust_order where deposit = $1 and kind = 'death' and status = 'open'", [deposit])) {
    await liftBlock(c, o.block);
    await c.q.query("update cust_order set status = 'lifted', ended = $2, ended_by = $3, ended_why = $4 where id = $1", [o.id, c.day, by(c), why]);
  }
}
const living = (c: Ctx, deposit: string, role: "joint" | "beneficiary"): Promise<{ id: string; name: string }[]> =>
  many(c.q, "select c.id, c.name from deposit_owner o join customer c on c.id = o.customer where o.deposit = $1 and o.role = $2 and not exists (select 1 from cust_death x where x.customer = c.id) order by c.id", [deposit, role]);

/** What one owner set up before stops when the owners must act together: cards, nightly moves and automatic loan payments. */
async function stopOnePerson(c: Ctx, deposit: string): Promise<void> {
  await c.q.query("update card set status = 'closed', closed = $2 where deposit = $1 and status in ('ordered','active','locked')", [deposit, c.day]);
  await c.q.query("delete from sweep where deposit = $1 or (other = $1 and refill)", [deposit]);
  for (const l of await many<{ id: string }>(c.q, "update loan set autopay = null where autopay = $1 and status = 'active' returning id", [deposit]))
    await addTask(c, { area: "lending", text: `Loan ${l.id}: automatic payment stopped, because the owners of account ${deposit} must now act together. Ask how the loan will be paid.`, due: addDays(c.day, 5), who: "teller", page: "loans", about: l.id });
}

export const peopleCommands = {
  "owner.remove": def({
    title: "Take an owner or beneficiary off an account", who: TELLERS, input: z.strictObject({ deposit: id, customer: id, why: longText }), second: () => "Taking a name off an account needs a second person.",
    run: async (c, x) => {
      await getDeposit(c, x.deposit);
      if (!(await c.q.query("delete from deposit_owner where deposit = $1 and customer = $2", [x.deposit, x.customer])).rowCount) throw new RuleError("That person is not a second owner or a beneficiary of this account.");
      return { deposit: x.deposit };
    },
  }),
  "account.rights": def({
    title: "Say how the owners may act", who: TELLERS, input: z.strictObject({ deposit: id, rights: z.enum(["alone", "together"]) }), second: () => "Changing what owners may do needs a second person.",
    run: async (c, x) => {
      await getDeposit(c, x.deposit);
      if (x.rights === "together" && !(await living(c, x.deposit, "joint")).length) throw new RuleError("This account has one owner. Add a second owner first.");
      await c.q.query("insert into cust_account (deposit, together) values ($1,$2) on conflict (deposit) do update set together = excluded.together", [x.deposit, x.rights === "together"]);
      if (x.rights === "together") await stopOnePerson(c, x.deposit);
      return { deposit: x.deposit };
    },
  }),
  "account.card": def({
    title: "Keep the signature card of an account", who: TELLERS, input: z.strictObject({ deposit: id, paper: z.number().int().positive() }),
    run: async (c, x) => {
      await getDeposit(c, x.deposit);
      if (!(await one(c.q, "select 1 from document where id = $1 and about = $2", [x.paper, x.deposit]))) throw new RuleError("Add the card as a paper of this account first. Then give its number.");
      await c.q.query("insert into cust_account (deposit, card) values ($1,$2) on conflict (deposit) do update set card = excluded.card", [x.deposit, x.paper]);
      return { deposit: x.deposit };
    },
  }),
  "account.signed": def({
    title: "All owners signed a withdrawal slip", who: TELLERS, input: z.strictObject({ deposit: id, amount: money }),
    run: async (c, x) => {
      await getDeposit(c, x.deposit);
      if (!(await one(c.q, "select 1 from cust_account where deposit = $1 and together", [x.deposit]))) throw new RuleError("The owners of this account may act alone. No slip is needed.");
      await c.q.query("insert into cust_slip (deposit, amount, day, by_staff) values ($1,$2,$3,$4)", [x.deposit, x.amount, c.day, by(c)]);
      return { deposit: x.deposit };
    },
  }),
  "account.retirement": def({
    title: "Mark an account as retirement money", who: TELLERS, input: z.strictObject({ deposit: id, retirement: z.boolean() }),
    run: async (c, x) => {
      const d = await getDeposit(c, x.deposit);
      if (d.owner_kind !== "person" || (await living(c, x.deposit, "joint")).length) throw new RuleError("A retirement account belongs to one person.");
      await c.q.query("insert into cust_account (deposit, retirement) values ($1,$2) on conflict (deposit) do update set retirement = excluded.retirement", [x.deposit, x.retirement]);
      return { deposit: x.deposit };
    },
  }),
  "actor.add": def({
    title: "Let a person act for another", who: TELLERS, second: () => "Letting someone act for a customer needs a second person.",
    input: z.strictObject({ customer: id, agent: id, role: z.enum(["attorney", "guardian", "conservator", "trustee", "payee", "parent"]), may: z.enum(["look", "money", "all"]), from: date.optional(), until: date.optional(), paper: z.number().int().positive() }),
    run: async (c, x) => {
      const who = await customerOf(c.q, x.customer), agent = await customerOf(c.q, x.agent);
      if (x.customer === x.agent) throw new RuleError("A person cannot act for themselves.");
      if (agent.kind !== "person" && x.role !== "trustee" && x.role !== "payee") throw new RuleError("Only a person can do this.");
      if (await isDead(c.q, x.customer) || await isDead(c.q, x.agent)) throw new RuleError("That person has died.");
      if (!(await one(c.q, "select 1 from document where id = $1 and customer = $2", [x.paper, x.customer]))) throw new RuleError(`Add the paper that allows this to ${who.name} first. Then give its number.`);
      let until = x.until ?? null;
      if (x.role === "parent") {
        const adult = who.born ? addMonths(who.born, 216) : null;
        if (!adult || adult <= c.day) throw new RuleError("A parent acts only for a child. Write the child's birth day, under 18.");
        until = until && until < adult ? until : adult;
      }
      const from = x.from ?? c.day;
      if (until && until < from) throw new RuleError("The last day is before the first day.");
      const r = await one<{ id: number }>(c.q, "insert into cust_actor (customer, agent, role, may, from_day, until, paper, by_staff) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id", [x.customer, x.agent, x.role, x.may, from, until, x.paper, by(c)]);
      return { actor: r!.id };
    },
  }),
  "actor.end": def({
    title: "Stop a person acting for another", who: TELLERS, input: z.strictObject({ actor: z.number().int().positive(), why: longText }),
    run: async (c, x) => {
      if (!(await c.q.query("update cust_actor set ended = $2, why_ended = $3 where id = $1 and ended is null", [x.actor, c.day, x.why])).rowCount) throw new RuleError("That is not in force, or it ended already.");
      return { actor: x.actor };
    },
  }),

  "death.report": def({
    title: "Write down that a customer died", who: TELLERS, input: z.strictObject({ customer: id, died: date }), second: () => "A death freezes money. It needs a second person.",
    run: async (c, x) => {
      const who = await customerOf(c.q, x.customer);
      if (who.kind !== "person") throw new RuleError("Only a person can die.");
      if (x.died > c.day) throw new RuleError("That day is in the future.");
      if (await isDead(c.q, x.customer)) throw new RuleError("This death is written down already.");
      await c.q.query("insert into cust_death (customer, died, day, by_staff) values ($1,$2,$3,$4)", [x.customer, x.died, c.day, by(c)]);
      await c.q.query("update cust_actor set ended = $2, why_ended = 'Died' where ended is null and (customer = $1 or agent = $1)", [x.customer, c.day]);
      const papers = new Set(["Death certificate"]), lines: string[] = [], linesEs: string[] = [];
      for (const a of await accountsOf(c.q, x.customer)) {
        const joint = await living(c, a.id, "joint"), to = await living(c, a.id, "beneficiary");
        if (joint.length) { lines.push(`Account ${a.id} is a joint account. It goes on for ${joint.map((p) => p.name).join(" and ")}.`); linesEs.push(`La cuenta ${a.id} es una cuenta conjunta. Sigue para ${joint.map((p) => p.name).join(" y ")}.`); continue; }
        const block = await addBlock(c, { deposit: a.id, way: "out", kind: "death", why: "The owner died. See the court orders page." });
        await c.q.query("insert into cust_order (deposit, kind, why, day, block, by_staff) values ($1,'death',$2,$3,$4,$5)", [a.id, `${who.name} died on ${x.died}.`, c.day, block, by(c)]);
        if (to.length) { papers.add("ID of each beneficiary"); lines.push(`Account ${a.id} goes to the people named as beneficiaries: ${to.map((p) => p.name).join(" and ")}.`); linesEs.push(`La cuenta ${a.id} pasa a las personas nombradas como beneficiarias: ${to.map((p) => p.name).join(" y ")}.`); }
        else { papers.add("Court letter that names who handles the estate"); papers.add("Tax number of the estate"); lines.push(`Account ${a.id} belongs to the estate. The estate is all that the person leaves behind.`); linesEs.push(`La cuenta ${a.id} pertenece a la sucesión. La sucesión es todo lo que deja la persona.`); }
      }
      for (const p of papers) await c.q.query("insert into cust_need (customer, text) values ($1,$2)", [x.customer, p]);
      const lang = await langOf(c.q, x.customer);
      const paperList = [...papers].join("; "), paperListEs = [...papers].map((p) => PAPER_ES[p] ?? p).join("; ");
      await write(c, ({ T, lang }) => ({ customer: x.customer, about: x.customer, kind: "death", title: T("To the family: what we need now", "A la familia: lo que necesitamos ahora"), body: [
        T(`We are sorry about the death of ${who.name}.`, `Lamentamos el fallecimiento de ${who.name}.`), ...(lang === "es" ? linesEs : lines), T(`Please bring these papers: ${T(paperList, paperListEs)}.`, `Por favor, traiga estos documentos: ${T(paperList, paperListEs)}.`), T("Until we have them, money cannot leave the accounts that are frozen.", "Hasta que los tengamos, no puede salir dinero de las cuentas congeladas.")] }), lang);
      await addTask(c, { area: "customers", text: "Settle the accounts after a death", due: addBusinessDays(c.day, 30), who: "operations", page: "blocks", about: `death-${x.customer}` });
      await done(c, x.customer);
      return { customer: x.customer };
    },
  }),
  "death.paper": def({
    title: "A paper for a death case arrived", who: [...TELLERS, "operations"], input: z.strictObject({ need: z.number().int().positive() }),
    run: async (c, x) => {
      if (!(await c.q.query("update cust_need set done = $2, done_by = $3 where id = $1 and done is null", [x.need, c.day, by(c)])).rowCount) throw new RuleError("That paper is not waited for.");
      return { need: x.need };
    },
  }),
  "death.number": def({
    title: "Write down the tax number of an estate", who: [...TELLERS, "operations"], hide: (x) => ({ ...x, taxId: `(ends in ${x.taxId.slice(-4)})` }),
    input: z.strictObject({ customer: id, taxId: z.string().regex(/^\d{9}$/, "A tax number has nine digits.") }),
    run: async (c, x) => {
      if (!(await c.q.query("update cust_death set tax_secret = $2, tax_last4 = $3 where customer = $1 and estate is null", [x.customer, hide(x.taxId), x.taxId.slice(-4)])).rowCount) throw new RuleError("There is no death case that waits for a tax number.");
      await c.q.query("update cust_need set done = $2, done_by = $3 where customer = $1 and text = 'Tax number of the estate' and done is null", [x.customer, c.day, by(c)]);
      return { customer: x.customer };
    },
  }),
  "death.joint": def({
    title: "Put the other owner first on a joint account", who: OFFICE, input: z.strictObject({ deposit: id }), second: () => "Changing the owner of an account needs a second person.",
    run: async (c, x) => {
      const d = await deathOf(c, x.deposit), next = (await living(c, x.deposit, "joint"))[0];
      if (!next) throw new RuleError("This account has no other living owner.");
      await needsDone(c, d.customer);
      await c.q.query("delete from deposit_owner where deposit = $1 and customer = $2", [x.deposit, next.id]);
      await c.q.query("update deposit set customer = $2 where id = $1", [x.deposit, next.id]);
      await c.q.query("update cust_account set together = false where deposit = $1", [x.deposit]);
      await done(c, d.customer);
      return { deposit: x.deposit };
    },
  }),
  "death.pay": def({
    title: "Pay the beneficiaries in equal parts", who: OFFICE, input: z.strictObject({ deposit: id }),
    second: async (c, x) => {
      const d = await one<{ balance: Cents }>(c.q, "select -a.balance balance from deposit d join acct a on a.id = d.id where d.id = $1", [x.deposit]);
      return `Paying out account ${x.deposit}${d ? ` (${usd(Math.max(0, d.balance))})` : ""} needs a second person.`;
    },
    run: async (c, x) => {
      const d = await deathOf(c, x.deposit), to = await living(c, x.deposit, "beneficiary");
      if (!to.length) throw new RuleError("No living beneficiary is named. The money belongs to the estate.");
      if ((await living(c, x.deposit, "joint")).length) throw new RuleError("A second owner is still living. The account goes on.");
      await needsDone(c, d.customer);
      const full = await getDeposit(c, x.deposit);
      if (full.held > 0) throw new RuleError("Some money is still on hold.");
      const interest = Math.max(0, toCents(dec(full.accrued))), total = full.balance + interest;
      if (total <= 0) throw new RuleError("There is no money to pay.");
      const parts: Cents[] = split(total, to.map(() => 1));
      for (const [i, p] of to.entries()) await guard(c, { what: "payee", name: p.name, amount: parts[i]!, kind: "death-pay", customer: d.customer });
      await endDeathBlock(c, x.deposit, "Paid to the beneficiaries");
      await noOtherStop(c, x.deposit);
      // A death is no early end of a certificate, so there is no penalty. Each beneficiary gets a bank check.
      const entry = await post(c, { kind: "close", memo: `Account ${x.deposit} paid to the beneficiaries`, customer: d.customer, forced: true }, [[x.deposit, full.balance], [GL.depositInterest, interest], [GL.bankChecks, -total]]);
      await c.q.query("update deposit set status = 'closed', closed = $2, accrued = 0 where id = $1", [x.deposit, c.day]);
      await notePaid(c, [x.deposit], [interest]);
      for (const [i, p] of to.entries()) {
        const check = parts[i]! > 0 ? await writeBankCheck(c, { amount: parts[i]!, payee: p.name, entry, about: `death-${d.customer}`, customer: d.customer }) : null;
        await c.q.query("insert into cust_payout values ($1,$2,$3,$4)", [x.deposit, p.id, parts[i], c.day]);
        const lang = await langOf(c.q, p.id);
        await write(c, ({ T, es }) => ({ customer: p.id, about: x.deposit, kind: "beneficiary", title: T("Your part of an account", "Su parte de una cuenta"), body: [T(`Dear ${p.name},`, `Estimado/a ${p.name}:`), T(`You were named to get money from account ${x.deposit} after its owner died. Your part is ${usd(parts[i]!)}.${check ? ` Bank check ${check} for this amount is enclosed. The check is pretend.` : " There is no check for an amount of zero."}`, `Usted fue nombrado/a para recibir dinero de la cuenta ${x.deposit} después del fallecimiento de su dueño. Su parte es ${usd(parts[i]!)}.${check ? ` Se adjunta el cheque de banco ${check} por esta cantidad. El cheque es ficticio.` : " No hay cheque por una cantidad de cero."}`)] }), lang);
      }
      await done(c, d.customer);
      return { entry, paid: total };
    },
  }),
  "death.estate": def({
    title: "Move the accounts to the estate", who: OFFICE, second: () => "Changing the owner of an account needs a second person.",
    input: z.strictObject({ customer: id, executor: text }),
    run: async (c, x) => {
      const who = await customerOf(c.q, x.customer);
      if (!(await isDead(c.q, x.customer))) throw new RuleError("This person has not died.");
      await needsDone(c, x.customer);
      const tax = (await one<{ tax_secret: string | null; tax_last4: string | null }>(c.q, "select tax_secret, tax_last4 from cust_death where customer = $1", [x.customer]))!;
      if (!tax.tax_secret) throw new RuleError("Write down the tax number of the estate first.");
      const mine: string[] = [];
      for (const a of await accountsOf(c.q, x.customer)) if (!(await living(c, a.id, "joint")).length && !(await living(c, a.id, "beneficiary")).length) mine.push(a.id);
      if (!mine.length) throw new RuleError("No account belongs to the estate.");
      const estate = no(await nextNo(c, "customer_no"), "C", 5);
      await c.q.query("insert into customer (id, name, kind, tax_secret, tax_last4, address, linked_to, since) values ($1,$2,'person',$3,$4,$5,$6,$7)", [estate, `Estate of ${who.name}, care of ${x.executor}`, tax.tax_secret, tax.tax_last4, who.address, who.linked_to ?? who.id, c.day]);
      await giveHome(c.q, estate, c.staff);
      await c.q.query("insert into cust_id (customer, kind, place, method, result, day, by_staff) values ($1,'court-papers','Court','saw the paper','passed',$2,$3)", [estate, c.day, by(c)]);
      await c.q.query("update cust_death set estate = $2 where customer = $1", [x.customer, estate]);
      for (const a of mine) { await endDeathBlock(c, a, "Moved to the estate"); await c.q.query("delete from deposit_owner where deposit = $1", [a]); await c.q.query("update deposit set customer = $2 where id = $1", [a, estate]); }
      await done(c, x.customer);
      return { customer: estate };
    },
  }),
  "death.wrong": def({
    title: "Undo a death written down by mistake", who: OFFICE, input: z.strictObject({ customer: id, why: longText }), second: () => "Undoing a death report needs a second person.",
    run: async (c, x) => {
      const d = await one<{ estate: string | null }>(c.q, "select estate from cust_death where customer = $1 for update", [x.customer]);
      if (!d) throw new RuleError("This customer is not written down as dead.");
      if (d.estate) throw new RuleError("The accounts already moved to the estate. This cannot be undone here.");
      if (await one(c.q, "select 1 from cust_payout p join deposit a on a.id = p.deposit where a.customer = $1", [x.customer])) throw new RuleError("Money was paid out already. This cannot be undone here.");
      for (const o of await many<{ id: number; block: number | null }>(c.q, "select id, block from cust_order where kind = 'death' and status = 'open' and deposit in (select id from deposit where customer = $1) order by id", [x.customer])) {
        if (o.block) await liftBlock(c, o.block);
        await c.q.query("update cust_order set status = 'lifted', ended = $2, ended_by = $3, ended_why = $4 where id = $1", [o.id, c.day, by(c), `Death written down by mistake: ${x.why}`]);
      }
      await c.q.query("delete from cust_need where customer = $1", [x.customer]);
      await c.q.query("update cust_actor set ended = null, why_ended = null where why_ended = 'Died' and (customer = $1 or agent = $1)", [x.customer]);
      await c.q.query("delete from cust_death where customer = $1", [x.customer]);
      await finishTask(c, "customers", `death-${x.customer}`);
      return { customer: x.customer };
    },
  }),

  "note.add": def({
    title: "Write a note about a customer", who: EVERY, input: z.strictObject({ customer: id, kind: z.enum(["note", "call", "visit", "complaint"]), text: longText }),
    run: async (c, x) => {
      await customerOf(c.q, x.customer);
      await c.q.query("insert into cust_note (customer, kind, text, day, by_staff) values ($1,$2,$3,$4,$5)", [x.customer, x.kind, x.text, c.day, by(c)]);
      return { customer: x.customer };
    },
  }),
  "customer.link": def({
    title: "Count two customers together", who: [...new Set([...TELLERS, ...LENDERS])], input: z.strictObject({ customer: id, with: id }), second: () => "Linking customers changes how much they may borrow. It needs a second person.",
    run: async (c, x) => {
      const a = await customerOf(c.q, x.customer), b = await customerOf(c.q, x.with), from = a.linked_to ?? a.id, to = b.linked_to ?? b.id;
      if (from === to) throw new RuleError("These two are counted together already.");
      // Everyone in the first group joins the second, so there is one head for each group.
      await c.q.query("update customer set linked_to = $2 where id = $1 or linked_to = $1", [from, to]);
      return { customer: x.customer };
    },
  }),
  "customer.unlink": def({
    title: "Stop counting a customer with others", who: BOSSES, input: z.strictObject({ customer: id }), second: () => "Unlinking customers changes how much they may borrow. It needs a second person.",
    run: async (c, x) => {
      const a = await customerOf(c.q, x.customer);
      if (!a.linked_to) throw new RuleError("This customer heads the group or is in none. Unlink one of the others.");
      await c.q.query("update customer set linked_to = null where id = $1", [a.id]);
      return { customer: x.customer };
    },
  }),

  "paper.add": def({
    title: "Keep a paper", who: EVERY, hide: (x) => ({ ...x, data: sha256(x.data) }),
    input: z.strictObject({ customer: id.optional(), about: id.optional(), name: text, type: z.string().max(100), data: z.string().max(5_600_000).regex(/^[A-Za-z0-9+/]*={0,2}$/, "The file did not arrive whole."), keepUntil: date.optional() }),
    run: async (c, x) => {
      if (!x.customer === !x.about) throw new RuleError("Say whose paper this is: one customer, account or loan.");
      const customer = x.about ? await noteAbout(c, x.about) : (await customerOf(c.q, x.customer!)).id;
      if (x.keepUntil && x.keepUntil < c.day) throw new RuleError("The keep-until day is in the past.");
      if (["application/pdf", "image/png", "image/jpeg", "text/plain"].includes(x.type)) checkPaper(x.name, x.type, x.data);
      return { paper: await addDocument(c, { customer, about: x.about ?? null, name: x.name, type: x.type, data: x.data, keepUntil: x.keepUntil ?? null }) };
    },
  }),
};
/** Closes the death case when no open account of the person is left in their name. */
async function done(c: Ctx, customer: string): Promise<void> {
  if ((await accountsOf(c.q, customer)).length) return;
  if (await one(c.q, "select 1 from cust_order o join deposit d on d.id = o.deposit where d.customer = $1 and o.kind = 'death' and o.status = 'open'", [customer])) return;
  await c.q.query("update cust_death set settled = $2 where customer = $1 and settled is null", [customer, c.day]);
  await finishTask(c, "customers", `death-${customer}`);
}
