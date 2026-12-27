// What staff do for online banking, and the two commands that only the program runs for a customer.
import { readCsv, RuleError, usd } from "@cb/engine";
import type { Day } from "@cb/engine";
import { z } from "zod";
import { many, one } from "../../db.ts";
import { date, def, id, longText, money, TELLERS, text } from "../../define.ts";
import type { Role } from "../../define.ts";
import type { Ctx } from "../../ledger.ts";
import type { Q } from "../../db.ts";
import { sha256 } from "../../secrets.ts";
import { addTask, finishTask } from "../../shared.ts";
import { mustKnow } from "../customers/identity.ts";
import { depositByPicture, PICTURE_LETTERS, TOO_LARGE } from "../checks.ts";
import { clearTries, sendCode } from "./auth.ts";
import { applyCommands } from "./apply.ts";
import { commandOf, notify, userRow, watchers } from "./core.ts";
import { closeUser, newUser, personFor } from "./act.ts";

const HELP: Role[] = [...new Set<Role>([...TELLERS, "operations"])];
const userId = z.string().regex(/^U-\d{5,8}$/, "An online customer number looks like U-00001.");
const need = async (c: Ctx, user: string) => { const u = await userRow(c.q, user); if (!u || u.status === "closed") throw new RuleError("There is no such online customer."); return u; };
const image = z.strictObject({ data: z.string().min(8).max(PICTURE_LETTERS, TOO_LARGE), type: z.string().max(40) });

/** The end date of a hold that only a staff look or a returned check ends. */
export const NEVER = "2999-12-31";
/** A picture deposit that nobody looked at after two days gets a task. The money stays held. */
export async function pictureTasks(c: Ctx, day: Day): Promise<void> {
  for (const d of await many<{ id: number; deposit: string; amount: number; reviewed: Day | null; state: string; old: boolean }>(c.q, "select i.id, i.deposit, i.amount, i.reviewed, i.state, o.day <= $1::date - 2 old from online_deposit o join check_item i on i.id = o.check_item", [day])) {
    if (d.reviewed || d.state === "returned" || d.state === "cancelled") await finishTask(c, "online", `picture-${d.id}`);
    else if (d.old) await addTask(c, { area: "online", text: `Look at the pictures of a check of ${usd(d.amount)} from online banking. The money waits until you do.`, due: day, who: "teller", page: "checks", about: `picture-${d.id}`, whose: [d.deposit] });
  }
}
/** What the bank reads before it says yes to a list: the list of that request, the amount, and both people. */
export async function listWords(q: Q, request: number, sha: string): Promise<string> {
  const r = await one<{ what: string; amount: number; csv: string; made: string; yes: string | null }>(q, `select r.what, r.amount, r.input->>'csv' csv, m.name made, s.name yes from online_request r join online_user m on m.id = r."user" left join online_user s on s.id = r.second where r.id = $1`, [request]);
  if (!r || sha256(r.csv) !== sha) return "The list changed after it was asked for. Say no.";
  const lines = readCsv(r.csv).map((l) => `${l.name}, account ending ${l.account.slice(-4)}, ${usd(l.amount)}`);
  return `${r.what}, ${usd(r.amount)} in all: ${lines.join("; ")}. ${r.made} made it and ${r.yes ?? "nobody yet"} of the business said yes.`;
}

/** What the bank reads before it says yes to a person of a business. */
export async function personWords(q: Q, user: string): Promise<string> {
  const u = await one<{ name: string; born: string | null; customer: string | null; business: string }>(q, "select p.name, p.born, p.customer, b.name business from online_user u join online_person p on p.id = u.person join customer b on b.id = u.customer where u.id = $1", [user]);
  return u ? `${u.name}, born ${u.born ?? "not given"}${u.customer ? `, customer ${u.customer}` : ", not a customer"}, is to say yes to payments or sign for ${u.business}.` : "There is no such person.";
}

export const staffCommands = {
  ...applyCommands,
  "online.invite": def({
    title: "Give a customer online banking", who: HELP, input: z.strictObject({ customer: id, name: text.optional(), born: date.optional(), person: id.optional() }),
    second: () => "Online banking opens a way to the money. It needs a second person.",
    run: async (c, x) => {
      const who = await one<{ name: string; kind: string; phone: string | null }>(c.q, "select name, kind, phone from customer where id = $1", [x.customer]);
      if (!who) throw new RuleError(`There is no customer ${x.customer}.`);
      if (await one(c.q, "select 1 from cust_death where customer = $1 or estate = $1", [x.customer])) throw new RuleError("This customer has died.");
      await mustKnow(c, x.customer);
      const role = who.kind === "person" ? "person" : "owner", name = x.name ?? who.name;
      if (await one(c.q, "select 1 from online_user where customer = $1 and role = $2 and status <> 'closed'", [x.customer, role])) throw new RuleError("This customer has online banking already. Send a new code if it was lost.");
      // For a business, the bank writes down which person the owner's sign-in belongs to.
      const person = role === "owner" ? await personFor(c.q, { name, born: x.born, customer: x.person }) : null;
      if (role === "owner" && person === null) throw new RuleError("Give the name of the person who signs in, with the day of birth or the customer number.");
      const user = await newUser(c.q, x.customer, name, role, who.phone, c.staff === "online" ? "online" : c.staff);
      if (person !== null) await c.q.query("update online_user set person = $2, checked = true where id = $1", [user, person]);
      await sendCode(c, user);
      return { user, customer: x.customer };
    },
  }),
  "online.code": def({
    title: "Send a new code for online banking", who: HELP, input: z.strictObject({ user: userId }), second: () => "A new code opens a way to the money. It needs a second person.",
    run: async (c, x) => { await need(c, x.user); await sendCode(c, x.user); return { user: x.user }; },
  }),
  "online.lock": def({
    title: "Lock a customer's online banking", who: [...HELP, "compliance"], input: z.strictObject({ user: userId, why: text }),
    run: async (c, x) => {
      await need(c, x.user);
      await c.q.query("update online_user set locked = $2, lock_why = $3 where id = $1", [x.user, c.day, x.why]);
      await c.q.query('delete from online_session where "user" = $1', [x.user]);
      return { user: x.user };
    },
  }),
  "online.unlock": def({
    title: "Open a locked online banking again", who: HELP, input: z.strictObject({ user: userId }), second: () => "Opening it again needs a second person.",
    run: async (c, x) => {
      await need(c, x.user);
      if (!(await c.q.query("update online_user set locked = null, lock_why = null where id = $1 and locked is not null", [x.user])).rowCount) throw new RuleError("It is not locked.");
      await clearTries(c.q, (await userRow(c.q, x.user))!);
      return { user: x.user };
    },
  }),
  "online.close": def({
    title: "Close a customer's online banking", who: HELP, input: z.strictObject({ user: userId }), second: () => "Closing online banking needs a second person.",
    run: async (c, x) => { await need(c, x.user); await closeUser(c.q, x.user); return { user: x.user }; },
  }),
  "message.answer": def({
    title: "Write to an online customer", who: [...HELP, "compliance"], input: z.strictObject({ user: userId, subject: text, text: longText }),
    run: async (c, x) => {
      await need(c, x.user);
      await notify(c.q, x.user, x.subject, x.text, "message", c.staff);
      await c.q.query('update online_msg set seen = true, staff = $2 where "user" = $1 and not from_bank and staff is null', [x.user, c.staff]);
      return { user: x.user };
    },
  }),
  // A message that needs no answer is marked so that it leaves the list.
  "message.done": def({
    title: "Say that a message needs no answer", who: [...HELP, "compliance"], input: z.strictObject({ user: userId }),
    run: async (c, x) => { await c.q.query('update online_msg set staff = $2 where "user" = $1 and not from_bank and staff is null', [x.user, c.staff]); return { user: x.user }; },
  }),
  // The two below are only for the program, which runs them for a signed-in customer.
  "my.check": def({
    title: "Deposit a check by picture, from online banking", who: [], input: z.strictObject({ deposit: id, amount: money, routing: z.string().regex(/^\d{9}$/), account: z.string().max(40), number: z.string().max(40), front: image, back: image }),
    hide: (x) => ({ deposit: x.deposit, amount: x.amount, number: x.number }),
    run: async (c, x) => {
      const made = await depositByPicture(c, x);
      // Nothing of it can be used until a staff member has looked at the pictures: one hold for all of it. The normal holds
      // of the check wait aside and come back with that look.
      const later = (await many(c.q, "delete from hold where entry = $1 returning deposit, amount, until, why, entry", [made.entry]));
      const hold = (await one<{ id: number }>(c.q, "insert into hold (deposit, amount, until, why, entry) values ($1,$2,$3,'Waits until the bank has looked at the pictures of the check.',$4) returning id", [x.deposit, x.amount, NEVER, made.entry]))!.id;
      const user = (await one<{ u: string }>(c.q, "select input->>'online' u from command where key = $1", [c.command]))!.u;
      await c.q.query('insert into online_deposit (check_item, "user", hold, later, day) values ($1,$2,$3,$4,$5)', [made.check, user, hold, JSON.stringify(later), c.day]);
      await notify(c.q, user, "Your check arrived", `We received your check for ${usd(x.amount)}. The money is yours to use after we looked at the pictures.`);
      return { check: made.check, free: made.free };
    },
  }),
  "my.approver": def({
    title: "A person of a business who may say yes or sign, from online banking", who: [], yes: HELP, input: z.strictObject({ user: userId }), second: () => "A new person who may say yes to payments needs a yes by the bank.",
    run: async (c, x) => {
      const u = await need(c, x.user);
      await c.q.query("update online_user set checked = true where id = $1", [u.id]);
      await notify(c.q, u.id, "The bank said yes", "You may now do what your business gave you.");
      return { user: u.id };
    },
  }),
  "my.batch": def({
    title: "Send a company file from online banking", who: [],
    input: z.strictObject({ company: z.number().int().positive(), way: z.enum(["pay", "collect"]), secc: z.enum(["PPD", "CCD"]), csv: z.string().min(1).max(100_000), sha: z.string().length(64), request: z.number().int().positive() }),
    hide: (x) => ({ company: x.company, way: x.way, secc: x.secc, sha: x.sha, request: x.request }),
    // Two people of the business said yes already. The bank's own check comes on top, for every file.
    second: () => "A company file from online banking. The bank looks before it leaves.",
    run: async (c, x) => {
      const make = commandOf("batch.make")!, send = commandOf("batch.send")!;
      const asked = await one<{ csv: string }>(c.q, "select input->>'csv' csv from online_request where id = $1 and type = 'my.batch'", [x.request]);
      if (!asked || sha256(asked.csv) !== x.sha || sha256(x.csv) !== x.sha) throw new RuleError("The list changed after it was asked for.");
      const { batch } = await make.run(c, make.input.parse({ company: x.company, way: x.way, secc: x.secc, csv: x.csv })) as { batch: number };
      await send.run(c, { batch });
      const user = (await one<{ u: string }>(c.q, "select input->>'online' u from command where key = $1", [c.command]))!.u;
      await notify(c.q, user, "The bank said yes to your list", "Your list goes out when the bank makes its next file.");
      return { batch };
    },
  }),
  "my.address": def({
    title: "A new address from online banking", who: [], yes: HELP, input: z.strictObject({ customer: id, address: text }), second: () => "A new address from online banking needs a yes by the bank.",
    run: async (c, x) => {
      await commandOf("customer.change")!.run(c, x);
      for (const u of await watchers(c.q, x.customer, null)) await notify(c.q, u.id, "Your address changed", `Your address is now: ${x.address}. If you did not ask for this, call us at once.`);
      return { customer: x.customer };
    },
  }),
};

