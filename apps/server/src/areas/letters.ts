// Letters and legal papers, statements, "this is wrong" cases, complaints, tax forms and held-back tax.
import { addBusinessDays, routing, RuleError } from "@cb/engine";
import { z } from "zod";
import { sha256 } from "../secrets.ts";
import { BOSSES, def, id, longText, OFFICE, TELLERS, text } from "../define.ts";
import type { Role } from "../define.ts";
import { many, one } from "../db.ts";
import { area } from "../registry.ts";
import type { PracticeKit } from "../registry.ts";
import { finishTask, sendLetter } from "../shared.ts";
import { taxHeld } from "../ledger.ts";
import type { Ctx } from "../ledger.ts";
import { askForNumber } from "./letters/backup.ts";
import { complaintCommands, complaintReport } from "./letters/complaints.ts";
import { by, DEFAULTS, num, page, settings, write } from "./letters/core.ts";
import { disputeCommands, disputeProof, nightTakeBack } from "./letters/disputes.ts";
import { givePaper, openingPapers, PAPERS, yearlyPrivacy } from "./letters/papers.ts";
import { makeStatements, statementNow } from "./letters/statements.ts";
import { amounts, boxText, irisFile, snapshotLoans, taxCommands, taxProof, TYPES } from "./letters/tax.ts";
import type { Type } from "./letters/tax.ts";

export { openCase } from "./letters/disputes.ts";

const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
const WRITERS: Role[] = ["teller", "lender", "manager", "operations", "compliance"];
const way = z.enum(["mail", "online", "window"]);
const needCustomer = async (c: Ctx, customer: string): Promise<void> => { if (!(await one(c.q, "select 1 from customer where id = $1", [customer]))) throw new RuleError(`There is no customer ${customer}.`); };
/** The result letter says the exact day when it goes out, and that day starts the five business days. */
async function beforeSend(c: Ctx, id: number): Promise<void> {
  const l = await one<{ kind: string; about: string | null; body: string }>(c.q, "select kind, about, body from letter where id = $1 and sent is null for update", [id]);
  if (!l || l.kind !== "dispute-result" || !l.about) return;
  const d = await one<{ id: string; status: string; amount: number; max_loss: number; credited: number; take_on: string | null; takeback_entry: number | null }>(c.q, "select id, status, amount, max_loss, credited, take_on, takeback_entry from dispute where id = $1 for update", [l.about]);
  if (!d || (d.status !== "wrong" && d.status !== "right") || d.takeback_entry !== null || d.credited <= 0) return;
  const back = d.status === "wrong" ? d.credited : Math.max(0, d.credited - (d.amount - d.max_loss));
  const phrase = "five business days after we send this letter", esPhrase = "cinco días hábiles después de que enviemos esta carta";
  if (back <= 0 || !(l.body.includes(phrase) || l.body.includes(esPhrase))) return;
  const takeOn = d.take_on ?? addBusinessDays(c.day, await num(c, "error-honor"));
  await c.q.query("update letter set body = $2 where id = $1", [id, l.body.includes(phrase) ? l.body.replace(phrase, `on ${takeOn}`) : l.body.replace(esPhrase, `el ${takeOn}`)]);
  await c.q.query("update letter_info set en_body = replace(en_body, $2, $3) where letter = $1", [id, phrase, `on ${takeOn}`]);
  if (!d.take_on) await c.q.query("update dispute set take_on = $2 where id = $1", [d.id, takeOn]);
}
export async function send(c: Ctx, letter: number, how: z.infer<typeof way>): Promise<void> {
  await beforeSend(c, letter);
  const row = await one<{ kind: string; about: string | null }>(c.q, "select kind, about from letter where id = $1", [letter]);
  await sendLetter(c, letter, how);
  await finishTask(c, "letters", `letter:${letter}`);
  if (row?.kind === "tax-form" && row.about) {
    const year = row.about.split(":")[1];
    if (year && !(await one(c.q, "select 1 from letter where kind = 'tax-form' and sent is null and about like '%:' || $1 limit 1", [year]))) await finishTask(c, "letters", `tax-copies-${year}`);
  }
}

const letterCommands = {
  "letter.send": def({ title: "Send a letter", who: WRITERS, input: z.strictObject({ letter: z.number().int().positive(), way }), run: async (c, x) => { await send(c, x.letter, x.way); return { letter: x.letter }; } }),
  "letter.send-all": def({
    title: "Send all letters that wait", who: OFFICE, input: z.strictObject({ way }),
    run: async (c, x) => {
      const rows = await many<{ id: number }>(c.q, "select id from letter where sent is null order by id for update");
      for (const r of rows) await send(c, r.id, x.way);
      return { sent: rows.length };
    },
  }),
  "letter.again": def({
    title: "Send a letter again", who: WRITERS, input: z.strictObject({ letter: z.number().int().positive() }),
    run: async (c, x) => {
      if (await one(c.q, "select 1 from letter where id = $1 and title = 'deleted'", [x.letter])) throw new RuleError("The words of this letter were deleted after its keep date. It cannot be sent again.");
      const r = await one<{ id: number }>(c.q, "insert into letter (customer, about, kind, title, body, day, made_by) select customer, about, kind, title, body, $2, $3 from letter where id = $1 returning id", [x.letter, c.day, by(c)]);
      if (!r) throw new RuleError("There is no such letter.");
      await c.q.query("insert into letter_info select $2, lang, en_title, en_body from letter_info where letter = $1", [x.letter, r.id]);
      return { letter: r.id };
    },
  }),
  "letter.write": def({
    title: "Write a letter", who: WRITERS, input: z.strictObject({ customer: id, title: text, text: longText }),
    // The log outside the database cannot be cleaned later, so it gets a fingerprint and no words.
    outside: (x) => ({ customer: x.customer, fingerprint: sha256(JSON.stringify([x.title, x.text])) }),
    run: async (c, x) => { await needCustomer(c, x.customer); return { letter: await write(c, { customer: x.customer, kind: "general", title: x.title, body: x.text.split(/\n{2,}/) }) }; },
  }),
  "letter.template": def({
    title: "Change the first and last lines of letters", who: BOSSES, input: z.strictObject({ kind: z.string().regex(/^(\*|[a-z][a-z0-9-]{1,40})$/), lang: z.enum(["en", "es"]).default("en"), opening: text, closing: longText }),
    second: () => "New words in all letters of a kind need a second person.",
    run: async (c, x) => {
      const v = (await one<{ v: number }>(c.q, "select coalesce(max(version), 0) + 1 v from letter_template where kind = $1 and lang = $2", [x.kind, x.lang]))!.v;
      await c.q.query("insert into letter_template values ($1,$2,$3,$4,$5,$6,$7)", [x.kind, x.lang, v, x.opening, x.closing, by(c), c.day]);
      return { version: v };
    },
  }),
  "letter.settings": def({
    title: "Change the bank's address for letters, and what it does with personal facts", who: BOSSES,
    input: z.strictObject({ address: text.optional(), phone: text.optional(), street: text.optional(), city: text.optional(), state: z.string().regex(/^[A-Z]{2}$/).optional(), zip: z.string().regex(/^\d{5}$/).optional(), tin: z.string().regex(/^9\d-\d{7}$/, "A made-up tax number looks like 90-1234567.").optional(), joint: z.enum(["yes", "no"]).optional(), marketing: z.enum(["yes", "no"]).optional() }),
    second: () => "This changes legal papers. It needs a second person.",
    run: async (c, x) => {
      for (const [k, v] of Object.entries(x)) if (v !== undefined) await c.q.query("insert into letter_setting values ($1,$2) on conflict (key) do update set value = excluded.value", [k, v]);
      return { saved: true };
    },
  }),
  "letter.prefs": def({
    title: "Set how a customer wants letters", who: [...TELLERS, "operations"], input: z.strictObject({ customer: id, language: z.enum(["en", "es"]), large: z.boolean().default(false), combined: z.boolean().default(false) }),
    run: async (c, x) => {
      await needCustomer(c, x.customer);
      await c.q.query("insert into letter_pref values ($1,$2,$3,$4) on conflict (customer) do update set language = excluded.language, large = excluded.large, combined = excluded.combined", [x.customer, x.language, x.large, x.combined]);
      return { customer: x.customer };
    },
  }),
  "opening.give": def({
    title: "Make an opening paper for a customer", who: [...TELLERS, "operations"], input: z.strictObject({ customer: id, paper: z.enum(PAPERS), product: text.optional() }),
    run: async (c, x) => {
      await needCustomer(c, x.customer);
      if (x.paper === "paper-rates" && !(x.product && (await one(c.q, "select 1 from product where id = $1", [x.product])))) throw new RuleError("Choose the kind of account for the rates paper.");
      return { letter: await givePaper(c, x.customer, x.paper, x.product ?? null) };
    },
  }),
  "statement.make": def({ title: "Make a statement up to the last closed day", who: [...TELLERS, "operations"], input: z.strictObject({ deposit: id }), run: async (c, x) => ({ statement: await statementNow(c, x.deposit) }) }),
  "statement.send": def({
    title: "Send a statement", who: WRITERS, input: z.strictObject({ statement: z.number().int().positive(), way }),
    run: async (c, x) => {
      const r = await c.q.query("insert into statement_sent select id, $2, $3, $4 from statement where id = $1 on conflict do nothing", [x.statement, c.day, x.way, by(c)]);
      if (!r.rowCount) throw new RuleError("There is no such statement, or it went out already.");
      return { statement: x.statement };
    },
  }),
  "statement.send-all": def({
    title: "Send all statements that wait", who: OFFICE, input: z.strictObject({ way }),
    run: async (c, x) => {
      const r = await c.q.query("insert into statement_sent select s.id, $1, $2, $3 from statement s where not exists (select 1 from statement_sent x where x.statement = s.id)", [c.day, x.way, by(c)]);
      return { sent: r.rowCount ?? 0 };
    },
  }),
};
const fileKey = z.string().uuid();

export default area({
  id: "letters",
  commands: { ...letterCommands, ...disputeCommands, ...complaintCommands, ...taxCommands },
  tables: [["letter_pref", "customer"], ["letter_setting", "key"], ["letter_template", "kind, lang, version"], ["letter_info", "letter"], ["letter_proof", "letter"], ["statement", "id"], ["statement_account", "statement, deposit"], ["statement_sent", "statement"], ["dispute", "id"], ["complaint", "id"], ["tax_form", "id"], ["forgiven_debt", "id"], ["withholding", "id"], ["backup_tax", "id"], ["home_year", "loan, year"]],
  sequences: ["statement_no", "dispute_no", "complaint_no", "tax_form_no", "forgiven_no", "withhold_no", "backup_no"],
  // A new account of a person: the opening papers. Accounts brought over from an old system got theirs there.
  look: async (c, x) => {
    if (x.what !== "open" || c.staff === "system") return;
    await openingPapers(c, x.customer, x.product);
    if (await one(c.q, "select 1 from customer where id = $1 and kind = 'person' and tax_secret is null", [x.customer])) await askForNumber(c, x.customer);
  },
  night: async (c, n) => {
    await nightTakeBack(c);
    const statements = n.monthEnd ? (await makeStatements(c, c.day)).length : 0;
    if (n.yearEnd) { await snapshotLoans(c); await yearlyPrivacy(c); }
    return { statements };
  },
  proof: async (q) => [...await disputeProof(q), ...await taxProof(q)],
  todo: async (q) => {
    const n = (await one<{ n: number }>(q, "select count(*) n from letter where sent is null"))!.n;
    const s = (await one<{ n: number }>(q, "select count(*) n from statement where not exists (select 1 from statement_sent x where x.statement = statement.id)"))!.n;
    return [
      ...(n ? [{ text: `${n} ${n === 1 ? "letter waits" : "letters wait"} to be sent`, page: "letters", who: WRITERS }] : []),
      ...(s ? [{ text: `${s} ${s === 1 ? "statement waits" : "statements wait"} to be sent`, page: "statements", who: WRITERS }] : []),
    ];
  },
  reports: { complaints: { title: "Complaints by month", nobody: "Counts for each month and subject.", run: async (q) => complaintReport(q, (await one<{ day: string }>(q, "select day from bank_day"))!.day) } },
  reads: (t) => {
    t.read("letters", SEE, async (b, w, { query }) => {
      const show = query["show"] === "sent" || query["show"] === "waiting" ? query["show"] : "";
      const out = {
        rows: await many(b.pool, `select l.id, l.kind, l.title, l.day, l.sent, l.way, l.customer, c.name, count(*) over () total from letter l left join customer c on c.id = l.customer
          where (l.title ilike $1 or c.name ilike $1 or l.customer ilike $1 or l.about ilike $1 or l.kind ilike $1) and ($2 = '' or (l.sent is null) = ($2 = 'waiting'))
            and ($5 = '' or lower(l.customer) = lower($5) or lower(l.about) = lower($5) or not coalesce(l.customer = any($4), false)) order by l.id desc limit ${t.PAGE} offset $3`, [t.like(query["find"]), show, t.skip(query["skip"]), await t.hidden(b, w), (query["find"] ?? "").trim()]),
        waiting: (await one<{ n: number }>(b.pool, "select count(*) n from letter where sent is null"))!.n,
      };
      await t.hide(b, w, [out.rows, (x) => [x.customer], "name title"]);
      return out;
    });
    t.read("letters/:id", SEE, async (b, w, { params, query }) => {
      const p = t.need(await page(b.pool, b, t.skip(params["id"])), "letter");
      if (p.customer) await t.staffGate(b, w, [p.customer], query, `letter ${params["id"]}`);
      await t.log(b, w.id, "opened a letter", p.customer);
      return p;
    });
    t.read("letter-setup", SEE, async (b) => ({ settings: await settings(b.pool), defaults: DEFAULTS, templates: await many(b.pool, "select distinct on (kind, lang) kind, lang, version, opening, closing, made_by, day from letter_template order by kind, lang, version desc"), kinds: (await many<{ kind: string }>(b.pool, "select distinct kind from letter order by kind")).map((r) => r.kind), products: await many(b.pool, "select id, name from product where active order by id") }));
    t.read("letter-prefs/:id", SEE, async (b, w, { params, query }) => {
      await t.staffGate(b, w, [params["id"]!], query, `letter choices of ${params["id"]}`);
      return (await one(b.pool, "select language, large, combined from letter_pref where customer = $1", [params["id"]])) ?? { language: "en", large: false, combined: false };
    });
    t.read("statements", SEE, async (b, w, { query }) => {
      const out = { rows: await many(b.pool, `select s.id, s.customer, c.name, s.from_day, s.to_day, s.facts->'accounts'->0->>'id' account, jsonb_array_length(s.facts->'accounts') accounts, x.day sent, x.way, count(*) over () total
      from statement s join customer c on c.id = s.customer left join statement_sent x on x.statement = s.id
      where (c.name ilike $1 or s.customer ilike $1 or exists (select 1 from statement_account a where a.statement = s.id and a.deposit ilike $1))
      and ($4 = '' or lower(s.customer) = lower($4) or exists (select 1 from statement_account a where a.statement = s.id and lower(a.deposit) = lower($4)) or not s.customer = any($3)) order by s.id desc limit ${t.PAGE} offset $2`, [t.like(query["find"]), t.skip(query["skip"]), await t.hidden(b, w), (query["find"] ?? "").trim()]) };
      await t.hide(b, w, [out.rows, (x) => [x.customer, x.account], "name"]);
      return out;
    });
    t.read("statements/:id", SEE, async (b, w, { params, query }) => {
      const s = t.need(await one<{ customer: string }>(b.pool, "select s.id, s.customer, s.facts, x.day sent, x.way, coalesce(p.large, false) large from statement s left join statement_sent x on x.statement = s.id left join letter_pref p on p.customer = s.customer where s.id = $1", [t.skip(params["id"])]), "statement");
      await t.staffGate(b, w, [s.customer], query, `statement ${params["id"]}`);
      await t.log(b, w.id, "opened a statement", s.customer);
      return { ...s, unchecked: DEFAULTS.es.unchecked };
    });
    t.read("disputes", SEE, async (b, w, { query }) => {
      const out = { rows: await many(b.pool, `select d.*, c.name, count(*) over () total from dispute d join customer c on c.id = d.customer where (d.id ilike $1 or c.name ilike $1 or d.deposit ilike $1)
      and ($4 = '' or lower(d.id) = lower($4) or lower(d.deposit) = lower($4) or not d.customer = any($3))
      order by d.status in ('open','credited') desc, d.id desc limit ${t.PAGE} offset $2`, [t.like(query["find"]), t.skip(query["skip"]), await t.hidden(b, w), (query["find"] ?? "").trim()]) };
      await t.hide(b, w, [out.rows, (x) => [x.customer, x.deposit, x.id], "name amount what how"]);
      return out;
    });
    t.read("complaints", SEE, async (b, w, { query }) => {
      const out = { rows: await many(b.pool, `select *, count(*) over () total from complaint where (id ilike $1 or name ilike $1 or about ilike $1) and ($4 = '' or lower(id) = lower($4) or not coalesce(customer = any($3), false)) order by closed is not null, due, id limit ${t.PAGE} offset $2`, [t.like(query["find"]), t.skip(query["skip"]), await t.hidden(b, w), (query["find"] ?? "").trim()]), today: await t.today(b) };
      await t.hide(b, w, [out.rows, (x) => [x.customer, x.id], "name about what answer fair_why longer_why"]);
      return out;
    });
    t.read("tax-forms", ["manager", "operations", "compliance", "auditor"], async (b, w, { query }) => {
      const day = await t.today(b), year = Number(query["year"] ?? day.slice(0, 4));
      if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new RuleError("That is not a year.");
      await t.log(b, w.id, "opened the tax forms");
      const now = await amounts(b.pool, b, year);
      return {
        year, today: day, preview: now.slice(0, 100).map((f) => ({ type: f.type, customer: f.customer, name: f.name, about: f.about, boxes: boxText(f.type, f.boxes) })), counts: TYPES.map((type) => ({ type, n: now.filter((f) => f.type === type).length })),
        made: await many(b.pool, "select f.id, f.type, f.customer, c.name, f.about, f.version, f.letter, f.made from tax_form f join customer c on c.id = f.customer where f.year = $1 order by f.id desc limit 100", [year]),
        held: await many(b.pool, "select w.customer, c.name, w.reason, w.notice_day, w.starts, w.stopped, coalesce((select sum(tax) from backup_tax x where x.customer = w.customer), 0)::bigint tax from withholding w join customer c on c.id = w.customer order by w.stopped is not null, w.id desc limit 100"),
        unpaid: (await taxHeld(b.pool)).customers,
        forgiven: await many(b.pool, "select f.loan, f.customer, c.name, f.day, f.amount, f.code from forgiven_debt f join customer c on c.id = f.customer order by f.id desc limit 50"),
        files: await many(b.pool, "select key, input->>'type' \"type\", input->>'year' \"year\", coalesce(input->>'corrected', 'false') corrected, made_by from command where type = 'tax.file' and status = 'done' order by made_at desc limit 5"),
      };
    });
    // The file holds full tax numbers. Only the person who asked can take it, after a second person said yes.
    t.read("tax-files/:key", OFFICE, async (b, w, { params }, reply) => {
      const key = fileKey.safeParse(params["key"]), x = key.success ? await one<{ input: { year: number; type: Type; corrected?: boolean } }>(b.pool, "select input from command where key = $1 and type = 'tax.file' and status = 'done' and made_by = $2", [key.data, w.id]) : undefined;
      const { year, type, corrected } = t.need(x, "file for you").input;
      await t.log(b, w.id, "took a tax file with full tax numbers", `${type} ${year}`);
      return reply.type("text/csv").header("content-disposition", `attachment; filename="${type}-${year}${corrected ? "-corrected" : ""}-draft.csv"`).send(await irisFile(b.pool, b, year, type, !!corrected, key.data));
    });
  },
  practice: { start: practiceStart, day: practiceDay, end: practiceEnd },
});

/** Three made-up people of our own: one reads Spanish, one likes large print, one did not give a tax number. */
async function practiceStart(k: PracticeKit): Promise<void> {
  const kind = k.b.cfg.kind;
  if (kind === "city") return;
  const product = kind === "cu" ? "share" : "checking";
  for (const [name, taxId, language, large] of [["Marisol Quintero (letters practice)", "900558001", "es", false], ["Harold Norcross (letters practice)", "900558002", "en", true], ["Devi Silvanus (letters practice)", "", "en", false]] as const) {
    const who = (await k.act("demo-teller", "customer.add", { name, kind: "person", address: "12 Aspen Street, Vista Verde, CO 80000", ...(taxId ? { taxId } : {}) }, false))?.["customer"] as string | undefined;
    if (!who) continue;
    await k.act("demo-teller", "letter.prefs", { customer: who, language, large }, false);
    const account = (await k.act("demo-teller", "deposit.open", { customer: who, product, amount: 150_000 }, false))?.["deposit"] as string | undefined;
    // One small loan of our own that fails, so that there is a forgiven debt for the tax forms.
    if (account && large) await forgivenLoan(k, who, account);
  }
  await k.act("demo-teller", "complaint.add", { name: "A visitor at the window", how: "person", about: "fee", what: "Says that a fee was not explained before it was taken." }, false);
}
async function forgivenLoan(k: PracticeKit, customer: string, account: string): Promise<void> {
  const loan = (await k.act("demo-lender", "loan.ask", { customer, purpose: "Personal", amount: 90_000, rate: "9", count: 12, dueDay: 5 }, false))?.["loan"] as string | undefined;
  if (!loan) return;
  await k.act("demo-lender", "app.numbers", { loan, use: "personal", income: 900_000, debts: 45_000, summary: "Steady work for five years. The payment fits the income.", papers: ["id", "income", "debts"] }, false);
  if (!(await k.act("demo-manager", "loan.decide", { loan, yes: true }, false))) return;
  // A person signs only after getting the paper that says what the loan costs.
  const costs = await one<{ id: number }>(k.b.pool, "select id from letter where about = $1 and kind = 'truth-in-lending'", [loan]);
  if (costs) await k.act("demo-lender", "papers.give", { letter: Number(costs.id), way: "window" }, false);
  await k.act("demo-lender", "papers.sign", { loan }, false);
  if (!(await k.act("demo-lender", "loan.fund", { loan, to: account }, false))) return;
  if (await k.act("demo-lender", "loan.lose", { loan, why: "The borrower cannot pay" }, false)) await k.act("demo-lender", "tax.forgive", { loan, amount: 70_000, code: "F", what: "Personal loan" }, false);
}
/** Leaves one letter that waits, for a visitor to send. */
async function practiceEnd(k: PracticeKit): Promise<void> {
  const who = await one<{ id: string }>(k.b.pool, "select id from customer where name like 'Marisol Quintero (letters%'");
  if (who) await k.act("demo-teller", "letter.write", { customer: who.id, title: "Our hours in the holidays", text: "We are closed on the bank holidays. On all other weekdays we are open." }, false);
}
async function practiceDay(k: PracticeKit): Promise<void> {
  if (k.b.cfg.kind === "city") return;
  const q = k.b.pool;
  const own = await one<{ id: string; customer: string }>(q, "select d.id, d.customer from deposit d join customer c on c.id = d.customer where c.name like 'Harold Norcross (letters%' and d.status = 'open'");
  const open = await one<{ id: string; status: string; reported: string }>(q, "select id, status, reported from dispute where status in ('open','credited') and kind = 'transfer' order by id limit 1");
  const any = await one(q, "select 1 from dispute");
  if (own && !any) {
    const paid = await k.act("demo-teller", "transfer.send", { deposit: own.id, name: "Elk Run Hardware", routing: PAYEE, account: "55501234", type: "checking", amount: 4_500 }, false);
    if (paid) await k.act("demo-teller", "dispute.open", { deposit: own.id, entry: paid["entry"], amount: 4_500, happened: k.day, what: "I did not ask for this payment.", unauthorized: true }, false);
    await k.act("demo-manager", "tax.b-notice", { customer: own.customer, noticeDay: k.day }, false);
  } else if (open?.status === "open" && open.reported < k.day) await k.act("demo-operations", "dispute.credit", { case: open.id }, false);
  else if (own && open?.status === "credited" && !(await one(q, "select 1 from dispute where status in ('right','wrong')"))) {
    await k.act("demo-operations", "dispute.decide", { case: open.id, result: "right", why: "Our records do not show that the customer asked for it." }, false);
    const paid = await k.act("demo-teller", "transfer.send", { deposit: own.id, name: "Elk Run Hardware", routing: PAYEE, account: "55501234", type: "checking", amount: 2_000 }, false);
    if (paid) await k.act("demo-teller", "dispute.open", { deposit: own.id, entry: paid["entry"], amount: 2_000, happened: k.day, what: "The amount is not right.", how: "phone" }, false);
  }
  const roll = k.dice.next();
  if (roll < 0.3) await k.act("demo-teller", "complaint.add", { name: "A caller", how: "phone", about: k.dice.pick(["account", "loan", "payment", "fee", "staff"]), what: "The wait was long and nobody called back." }, false);
  else if (roll < 0.6) {
    const c = await one<{ id: string }>(q, "select id from complaint where closed is null order by id limit 1");
    if (c && (await one<{ n: number }>(q, "select count(*) n from complaint where closed is null"))!.n > 1) await k.act("demo-compliance", "complaint.close", { complaint: c.id, outcome: "partly", answer: "We looked into it. We will call back within one day from now on." }, false);
  }
  if (roll > 0.8) await k.act("demo-operations", "letter.send-all", { way: "mail" }, false);
}
const PAYEE = routing("99000099");
