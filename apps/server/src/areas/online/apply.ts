// Asking for an account or a loan online. A form comes in; staff decide. Nothing opens by itself.
import { RuleError, usd } from "@cb/engine";
import { z } from "zod";
import { many, one, tx } from "../../db.ts";
import type { Bank } from "../../db.ts";
import { BadRequest, date, def, id, LENDERS, money, rate, TELLERS, text } from "../../define.ts";
import type { Role } from "../../define.ts";
import type { Ctx } from "../../ledger.ts";
import { hide, sha256, show } from "../../secrets.ts";
import { addDocument, addTask, finishTask } from "../../shared.ts";
import { langOf, write } from "../letters/core.ts";
import { passed } from "../customers/identity.ts";
import { code } from "./auth.ts";
import type { Lang } from "./es.ts";
import { commandOf, mine, notify, today, userRow, watchers } from "./core.ts";
import { notOwn } from "../../limits.ts";
import type { User } from "./core.ts";

const picture = z.strictObject({ data: z.string().min(8).max(2_800_000), type: z.enum(["image/png", "image/jpeg"]) });
const terms = {
  kind: z.enum(["account", "loan"]), product: text.optional(), amount: money, months: z.number().int().min(1).max(360).optional(), purpose: text.optional(), fromAccount: id.optional(),
};
export const applyInput = z.strictObject({
  ...terms, name: text.optional(), born: date.optional(), address: text.optional(), phone: text.optional(), email: text.optional(),
  taxId: z.string().regex(/^9\d{2}-?\d{2}-?\d{4}$/, "A made-up tax number starts with 9.").optional(),
  // The typed name, and the fingerprint of the words that were on the screen.
  signName: text, signSha: z.string().regex(/^[0-9a-f]{64}$/), papers: z.array(picture.extend({ name: text })).max(3).default([]),
});
export type Application = z.infer<typeof applyInput>;
export const textInput = z.strictObject({ ...terms, signName: text });

export type CustomerKind = "person" | "business" | "nonprofit" | "government";
/**
 * The kinds of account that a customer of this kind may open online. Lawyer trust accounts are never opened online: they are opened at the bank only.
 * A kind with no product_info row is open to every customer kind, as the product's default says.
 */
export async function offerable(b: Bank, product: string, kind: CustomerKind): Promise<{ id: string; name: string; type: string } | null> {
  return (await one<{ id: string; name: string; type: string }>(b.pool, "select p.id, p.name, p.type from product p left join product_info i on i.product = p.id where p.id = $1 and p.active and not coalesce(i.trust, false) and $2 = any(coalesce(i.who, '{person,business,nonprofit,government}'))", [product, kind])) ?? null;
}
/** The kind of the customer that this user belongs to. */
export async function kindOf(b: Bank, u: User): Promise<CustomerKind> {
  return (await one<{ kind: CustomerKind }>(b.pool, "select kind from customer where id = $1", [u.customer]))?.kind ?? "person";
}
export async function onlineProducts(b: Bank, kind: CustomerKind): Promise<{ id: string; name: string; type: string }[]> {
  return many(b.pool, "select p.id, p.name, p.type from product p left join product_info i on i.product = p.id where p.active and not coalesce(i.trust, false) and $1 = any(coalesce(i.who, '{person,business,nonprofit,government}')) order by p.id", [kind]);
}
/** The words that the person signs. The screen shows exactly these, and their fingerprint is kept. */
export async function signWords(b: Bank, x: z.infer<typeof textInput>, kind: CustomerKind = "person", lang: Lang = "en"): Promise<{ text: string; sha: string; english: string }> {
  let what: string, que: string;
  if (x.kind === "loan") {
    if (!x.purpose || !x.months) throw new BadRequest("Say what the loan is for, and for how many months.");
    what = `a loan of ${usd(x.amount)} for ${x.purpose}, to pay back over ${x.months} months`;
    que = `un préstamo de ${usd(x.amount)} para ${x.purpose}, a pagar en ${x.months} meses`;
  } else {
    const exists = await one<{ id: string }>(b.pool, "select id from product where id = $1 and active", [x.product ?? ""]);
    if (!exists) throw new BadRequest("Choose a kind of account.");
    const p = await offerable(b, exists.id, kind);
    if (!p) throw new BadRequest("You cannot open that kind of account online. Please call the bank or come in.");
    what = `a new account (${p.name}) with a first deposit of ${usd(x.amount)}${x.fromAccount ? ` from my account ${x.fromAccount}` : ""}`;
    que = `una cuenta nueva (${p.name}) con un primer depósito de ${usd(x.amount)}${x.fromAccount ? ` desde mi cuenta ${x.fromAccount}` : ""}`;
  }
  const day = await today(b.pool);
  const english = `I, ${x.signName}, ask ${b.cfg.name} for ${what}. What I wrote on this form is true. I know that the bank decides, and that nothing opens by itself. My typed name is my signature. Day: ${day}.`;
  const words = lang === "es" ? `Yo, ${x.signName}, pido a ${b.cfg.name} ${que}. Lo que escribí en este formulario es verdad. Sé que el banco decide y que nada se abre solo. Mi nombre escrito es mi firma. Fecha: ${day}.` : english;
  return { text: words, sha: sha256(words), english };
}
function paperOk(p: { data: string; type: string }): Buffer {
  const b = Buffer.from(p.data, "base64");
  const ok = p.type === "image/png" ? b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) : b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (!ok || b.length > 1_500_000) throw new BadRequest("Each picture must be a small JPEG or PNG picture.");
  return b;
}

/** More pictures for a form, when staff asked for them. The form is locked, so a yes or no at the same moment cannot be undone. */
export async function addPapers(b: Bank, apply: number, papers: { name: string; type: string; data: string }[]): Promise<void> {
  const clean = papers.map((p) => ({ ...p, data: paperOk(p) }));
  await tx(b.pool, async (q) => {
    const row = (await one<{ state: string }>(q, "select state from online_apply where id = $1 for update", [apply]))!;
    if (row.state !== "more") throw new BadRequest("We did not ask for more.");
    if ((await one<{ n: number }>(q, "select count(*) n from online_apply_paper where apply = $1", [apply]))!.n + clean.length > 9) throw new BadRequest("There are many pictures on this form already. Please call us.", 429);
    for (const p of clean) await q.query("insert into online_apply_paper (apply, name, type, data) values ($1,$2,$3,$4)", [apply, p.name || "picture", p.type, p.data]);
    await q.query("update online_apply set state = 'sent', note = null where id = $1", [apply]);
  });
}

/** Takes in a form from a new person, or from a signed-in customer. */
export async function applyFor(b: Bank, x: Application, u: User | null, address?: string, key?: string): Promise<{ application: number; ticket?: string }> {
  const me = u ? await one<{ name: string; born: string | null; address: string | null; phone: string | null; email: string | null; kind: CustomerKind }>(b.pool, "select name, born, address, phone, email, kind from customer where id = $1", [u.customer]) : null;
  const terms = { kind: x.kind, product: x.product, amount: x.amount, months: x.months, purpose: x.purpose, fromAccount: x.fromAccount, signName: x.signName };
  // The person signed the words in one of the two languages; the fingerprint says which.
  let words = await signWords(b, terms, me?.kind ?? "person");
  if (words.sha !== x.signSha) words = await signWords(b, terms, me?.kind ?? "person", "es");
  if (words.sha !== x.signSha) throw new BadRequest("The words changed since you read them. Read them again and sign.");
  const who = me ?? { name: x.name, born: x.born, address: x.address, phone: x.phone, email: x.email };
  if (!me && (!x.name || !x.born || !x.address || !x.phone || !x.taxId)) throw new BadRequest("Give your name, birth date, address, telephone and made-up tax number.");
  if (!u && x.fromAccount) throw new BadRequest("Sign in to use money of your account.");
  if (x.fromAccount && !(await one(b.pool, "select 1 from deposit where id = $1 and customer = $2 and status = 'open'", [x.fromAccount, u!.customer]))) throw new BadRequest("There is no such account.", 404);
  // Money of an account is asked for only by a person who may pay from it.
  if (x.fromAccount) await mine(b.pool, u!, x.fromAccount, "pay");
  const papers = x.papers.map((p) => ({ ...p, data: paperOk(p) }));
  const day = await today(b.pool), ticket = u ? null : code(10), tax = u ? null : x.taxId!.replace(/-/g, "");
  return tx(b.pool, async (q) => {
    await q.query("lock table online_apply in exclusive mode");
    const sent = key && u ? await one<{ id: number }>(q, 'select id from online_apply where asked = $1 and "user" = $2', [key, u.id]) : undefined;
    if (sent) return { application: sent.id };
    const fromHash = !u && address ? sha256(address) : null;
    if (fromHash) {
      const n = (await one<{ open: number; today: number }>(q, "select count(*) filter (where state in ('sent','more','identity'))::int open, count(*) filter (where at > now() - interval '1 day')::int today from online_apply where from_hash = $1", [fromHash]))!;
      if (n.open >= 3 || n.today >= 5) throw new BadRequest("There are forms from here that wait already. Please call us.", 429);
    }
    if ((await one<{ n: number }>(q, "select count(*) n from online_apply where state in ('sent','more') and ($1::text is null or customer = $1)", [u?.customer ?? null]))!.n >= (u ? 3 : 200)) throw new BadRequest("There are forms that wait already. Please call us.", 429);
    const row = await one<{ id: number }>(q, `insert into online_apply (kind, customer, "user", name, born, address, phone, email, tax_secret, tax_last4, product, amount, months, purpose, from_account, sign_name, sign_day, sign_text, sign_sha, ticket_hash, day, from_hash, asked, sign_text_en)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$17,$21,$22,$23) returning id`,
    [x.kind, u?.customer ?? null, u?.id ?? null, who.name, who.born ?? null, who.address ?? null, who.phone ?? null, who.email ?? null, tax && hide(tax), tax?.slice(-4) ?? null, x.product ?? null, x.amount, x.months ?? null, x.purpose ?? null, x.fromAccount ?? null, x.signName, day, words.text, words.sha, ticket && sha256(ticket), fromHash, key ?? null, words.text === words.english ? null : words.english]);
    for (const p of papers) await q.query("insert into online_apply_paper (apply, name, type, data) values ($1,$2,$3,$4)", [row!.id, p.name, p.type, p.data]);
    await addTask({ q, bank: b, day, staff: "system", command: null }, { area: "online", text: `Look at online application ${row!.id} of ${who.name}`, due: day, who: x.kind === "loan" ? "lender" : "teller", page: "online", about: `apply-${row!.id}`, whose: [u?.customer] });
    return { application: row!.id, ...(ticket ? { ticket } : {}) };
  });
}
/** What an applicant may know. Staff words stay inside the bank. */
export const STATE_WORDS: Record<string, string> = { sent: "We have it. Staff will look at it.", more: "We need something from you.", identity: "We are checking who you are.", approved: "Yes. Come to the bank to finish.", loan: "A loan officer is working on it.", declined: "We could not say yes. Please call us." };
export const statusRow = (r: { id: number; kind: string; day: string; state: string; note: string | null; amount: number }): object => ({ id: r.id, kind: r.kind, day: r.day, amount: r.amount, state: STATE_WORDS[r.state], ...(r.state === "more" ? { note: r.note } : {}) });

interface Row { id: number; kind: "account" | "loan"; customer: string | null; user: string | null; name: string; born: string | null; address: string | null; phone: string | null; email: string | null; tax_secret: string | null; product: string | null; amount: number; months: number | null; purpose: string | null; from_account: string | null; state: string }
async function open(c: Ctx, apply: number): Promise<Row> {
  const r = await one<Row>(c.q, "select * from online_apply where id = $1 for update", [apply]);
  if (!r) throw new RuleError("There is no such application.");
  if (["approved", "declined", "loan"].includes(r.state)) throw new RuleError("This application was answered already.");
  return r;
}
/** Runs a command of another part of the bank inside this one, with the same checks of the input. */
async function other(c: Ctx, type: string, input: object): Promise<Record<string, unknown>> {
  const d = commandOf(type);
  if (!d) throw new RuleError("This bank cannot do that here.");
  const role = (await one<{ role: Role }>(c.q, "select role from staff where id = $1", [c.staff]))!.role;
  if (!d.who.includes(role)) throw new RuleError("Your job does not let you do this part.");
  await notOwn(c.q, c.staff, input);
  return await d.run(c, d.input.parse(input)) as Record<string, unknown>;
}
async function tell(c: Ctx, r: Row, words: string): Promise<void> {
  if (r.user) await notify(c.q, r.user, "Your application", words);
  else if (r.customer) for (const u of await watchers(c.q, r.customer, null)) await notify(c.q, u.id, "Your application", words);
}
const apply = z.number().int().positive();

export const applyCommands = {
  "apply.take": def({
    title: "Take up an online application", who: [...new Set([...TELLERS, ...LENDERS])], input: z.strictObject({ apply }),
    run: async (c, x) => {
      const r = await open(c, x.apply);
      let customer = r.customer;
      if (!customer) {
        const made = await other(c, "customer.add", { name: r.name, kind: "person", ...(r.tax_secret ? { taxId: show(r.tax_secret) } : {}), ...(r.born ? { born: r.born } : {}), ...(r.address ? { address: r.address } : {}), ...(r.phone ? { phone: r.phone } : {}), ...(r.email ? { email: r.email } : {}) });
        customer = made["customer"] as string;
      }
      await c.q.query("update online_apply set customer = $2, state = 'identity' where id = $1", [r.id, customer]);
      for (const p of await many<{ name: string; type: string; data: Buffer }>(c.q, "select name, type, data from online_apply_paper where apply = $1 order by id", [r.id])) {
        await addDocument(c, { customer, about: `apply-${r.id}`, name: p.name, type: p.type, data: p.data.toString("base64") });
      }
      if (!(await passed(c, customer))) await addTask(c, { area: "customers", text: `Check who ${r.name} is (online application ${r.id})`, due: c.day, who: "teller", page: "identity", about: `id-${customer}` });
      return { application: r.id, customer };
    },
  }),
  "apply.more": def({
    title: "Ask an applicant for something more", who: [...new Set([...TELLERS, ...LENDERS])], input: z.strictObject({ apply, note: text }),
    run: async (c, x) => {
      const r = await open(c, x.apply);
      await c.q.query("update online_apply set state = 'more', note = $2, told = $3 where id = $1", [r.id, x.note, c.day]);
      await tell(c, r, "We need something more for your application. Please look at it.");
      return { application: r.id };
    },
  }),
  "apply.account": def({
    title: "Say yes to an online account application", who: TELLERS, input: z.strictObject({ apply }),
    run: async (c, x) => {
      const r = await open(c, x.apply);
      if (r.kind !== "account") throw new RuleError("This is a loan application.");
      if (!r.customer) throw new RuleError("Take up the application first.");
      if (!(await passed(c, r.customer))) throw new RuleError("Check who this person is first, on the page New customers to check.");
      await notOwn(c.q, c.staff, { customer: r.customer, from: r.from_account });
      // The right to use the money is looked at again at the yes.
      if (r.from_account) {
        const asker = r.user ? await userRow(c.q, r.user) : undefined;
        try { if (!asker) throw new BadRequest(""); await mine(c.q, asker, r.from_account, "pay"); }
        catch (e) { if (e instanceof BadRequest) throw new RuleError("The person may not pay from that account now."); throw e; }
      }
      let deposit: string | null = null;
      if (r.from_account) deposit = (await other(c, "deposit.open", { customer: r.customer, product: r.product, amount: r.amount, from: r.from_account }))["deposit"] as string;
      await c.q.query("update online_apply set state = 'approved', deposit = $2, decided_by = $3, decided = $4 where id = $1", [r.id, deposit, c.staff, c.day]);
      await finishTask(c, "online", `apply-${r.id}`);
      if (!deposit) await addTask(c, { area: "online", text: `Open the account of ${r.name} (${r.customer}) when the first money comes in`, due: c.day, who: "teller", page: "online", about: `apply-${r.id}-open` });
      await tell(c, r, deposit ? "Your new account is open." : "Yes. Bring your first money to the bank to open the account.");
      return { application: r.id, deposit };
    },
  }),
  "apply.loan": def({
    title: "Send an online loan application to the loan list", who: LENDERS, input: z.strictObject({ apply, rate, count: z.number().int().min(1).max(360), dueDay: z.number().int().min(1).max(28) }),
    run: async (c, x) => {
      const r = await open(c, x.apply);
      if (r.kind !== "loan") throw new RuleError("This is an account application.");
      if (!r.customer) throw new RuleError("Take up the application first.");
      if (!(await passed(c, r.customer))) throw new RuleError("Check who this person is first, on the page New customers to check.");
      const made = await other(c, "loan.ask", { customer: r.customer, purpose: r.purpose, amount: r.amount, rate: x.rate, count: x.count, dueDay: x.dueDay });
      const loan = made["loan"] as string;
      await c.q.query("update online_apply set state = 'loan', loan = $2, decided_by = $3, decided = $4 where id = $1", [r.id, loan, c.staff, c.day]);
      await finishTask(c, "online", `apply-${r.id}`);
      await tell(c, r, "A loan officer is working on your loan application.");
      return { application: r.id, loan };
    },
  }),
  // A no for a loan goes through the loan list, so that the letter with the reasons goes out.
  "apply.decline": def({
    title: "Say no to an online account application", who: TELLERS, input: z.strictObject({ apply, why: text }), second: () => "Saying no to a person needs a second person.",
    run: async (c, x) => {
      const r = await open(c, x.apply);
      if (r.kind !== "account") throw new RuleError("Send a loan application to the loan list and decide there. Then the right letter goes out.");
      await c.q.query("update online_apply set state = 'declined', note = $2, decided_by = $3, decided = $4 where id = $1", [r.id, x.why, c.staff, c.day]);
      await finishTask(c, "online", `apply-${r.id}`);
      if (r.customer) {
        const lang = await langOf(c.q, r.customer);
        await write(c, ({ T }) => ({ customer: r.customer, kind: "apply-no", title: T("About your application for an account", "Sobre su solicitud de cuenta"), about: `apply-${r.id}`, body: [T("We could not open the account that you asked for. If you have a question, please call us.", "No pudimos abrir la cuenta que usted pidió. Si tiene una pregunta, por favor llámenos.")] }), lang);
      }
      await tell(c, r, "We could not say yes. Please call us.");
      return { application: r.id };
    },
  }),
};
