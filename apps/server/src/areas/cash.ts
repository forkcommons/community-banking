// Cash: branches, teller drawers, the vault, cash orders, bank checks, night drops, machines and safe boxes.
import type { Hide } from "../limits.ts";
import { addDays, addMonths, GL, RuleError, ruleOn } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { noteChange, otherOwner, overToday, theirNumbers } from "../limits.ts";
import { z } from "zod";
import { BOSSES, BadRequest, date, def, from, id, money, TELLERS, text } from "../define.ts";
import type { Role } from "../define.ts";
import { cashOf, getDeposit, mustHave, post, balance } from "../ledger.ts";
import type { Ctx } from "../ledger.ts";
import { loadRules, many, one } from "../db.ts";
import { addTask, finishTask } from "../shared.ts";
import { area, guard } from "../registry.ts";
import { unclear } from "../unclear.ts";
import { canDeposit, publicMoneyOk, usd } from "../work.ts";
import { fingerprint, hide, show } from "../secrets.ts";
import { accountNumber, activeHolds, approver, branchOf, countOf, countsInput, last4Of, setting, totalOf, windowReceipt } from "./cash/helpers.ts";
import { takeFee } from "../fees.ts";
import practice from "./cash/practice.ts";

const VIEWERS: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
const ORDERERS: Role[] = ["manager", "operations"];
const drawerId = z.string().regex(/^T-\d{3,6}$/, "A drawer number looks like T-001.");
const machineId = z.string().regex(/^M-\d{3,6}$/, "A machine number looks like M-001.");
const boxId = z.string().regex(/^SB-\d{3,6}$/, "A box number looks like SB-001.");
const branchId = z.string().regex(/^BR-\d{2,4}$/, "A branch number looks like BR-01.");
const orderId = z.string().regex(/^CO-\d{4,8}$/, "An order number looks like CO-0001.");
const checkNumber = z.string().regex(/^\d{6,12}$/, "A check number has six or more digits.");
const idNumber = z.string().trim().min(3, "Write the ID number.").max(40);
const STAFF_ROLES = ["manager", "operations"];
const roleOf = async (c: Ctx): Promise<string> => (await one<{ role: string }>(c.q, "select role from staff where id = $1", [c.staff]))?.role ?? "";

/** The open drawer that this staff member uses now, if one is open. */
async function myDrawer(c: Ctx): Promise<{ id: string; limit_cents: Cents; balance: Cents } | null> {
  return (await one<{ id: string; limit_cents: Cents; balance: Cents }>(c.q, `select d.id, d.limit_cents, a.balance from drawer_session s join drawer d on d.id = s.drawer join acct a on a.id = d.id where s.status = 'open' and d.teller = $1`, [c.staff])) ?? null;
}
/** Remembers the balance that a waiting count was compared to. */
async function saveWait(c: Ctx, acct: string, expected: Cents): Promise<void> {
  if (!c.command) return;
  await c.q.query("insert into count_wait (command, acct, expected) values ($1,$2,$3) on conflict (command) do update set acct = excluded.acct, expected = excluded.expected", [c.command, acct, expected]);
}
/** Refuses a yes when the balance moved after the count was asked. */
async function checkWait(c: Ctx, acct: string): Promise<void> {
  if (!c.command) return;
  const w = await one<{ expected: Cents }>(c.q, "select expected from count_wait where command = $1 and acct = $2", [c.command, acct]);
  if (!w) return;
  if ((await balance(c.q, acct)) !== w.expected) throw new RuleError("Count again. The balance changed after this count was asked.");
  await c.q.query("delete from count_wait where command = $1", [c.command]);
}
const idKeyOf = (kind: string | undefined, number: string): string => fingerprint(`${(kind ?? "").trim().toLowerCase()}|${number.trim()}`);

const bankCheckInput = z.strictObject({
  kind: z.enum(["bank_check", "money_order"]).default("bank_check"),
  amount: money,
  from,
  payee: text,
  buyer: id.optional(),
  buyerName: text.optional(),
  buyerAddress: text.optional(),
  buyerBorn: date.optional(),
  idKind: text.optional(),
  idNumber: idNumber.optional(),
});
const visitStep = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("cash.in"), deposit: id, amount: money }),
  z.strictObject({ type: z.literal("check.in"), deposit: id, amount: money, number: z.string().trim().regex(/^\d{1,15}$/, "A check number has only digits.").optional() }),
  z.strictObject({ type: z.literal("cash.out"), deposit: id, amount: money }),
  z.strictObject({ type: z.literal("loan.pay"), loan: id, amount: money, from }),
  z.strictObject({ type: z.literal("cashback"), deposit: id, amount: money, back: money, number: z.string().trim().regex(/^\d{1,15}$/, "A check number has only digits.").optional() }),
  z.strictObject({ type: z.literal("bankcheck.sell"), ...bankCheckInput.shape }),
]);
type VisitStep = z.infer<typeof visitStep>;
type Call = { type: string; input: object };
function stepCalls(s: VisitStep): Call[] {
  if (s.type === "cashback") return [{ type: "check.in", input: { deposit: s.deposit, amount: s.amount, ...(s.number ? { number: s.number } : {}) } }, { type: "cash.out", input: { deposit: s.deposit, amount: s.back } }];
  const { type, ...rest } = s;
  return [{ type, input: rest }];
}
type CommandsMap = Awaited<typeof import("../commands.ts")>["COMMANDS"];
function parseCall(commands: CommandsMap, call: Call): { d: CommandsMap[string]; input: unknown } {
  const d = commands[call.type];
  if (!d) throw new RuleError(`There is no command ${call.type}.`);
  const parsed = d.input.safeParse(call.input);
  if (!parsed.success) throw new RuleError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(" "));
  return { d, input: parsed.data };
}

/** Called by the checks area when our bank check or money order comes through the check file. */
export async function payBankCheck(c: Ctx, number: string, amount: Cents): Promise<number> {
  const b = await one<{ number: string; amount: Cents; status: string; wait_until: Day | null }>(c.q, "select number, amount, status, wait_until from bank_check where number = $1 for update", [number]);
  if (!b) throw new RuleError(`There is no bank check with number ${number}.`);
  if (b.status === "paid" || b.status === "claimed") throw new RuleError(`Bank check ${number} was paid already.`);
  if (b.status === "void") throw new RuleError(`Bank check ${number} was voided.`);
  if (b.status === "unclaimed") throw new RuleError(`Bank check ${number} is on the unclaimed list. It cannot be paid.`);
  if (b.status === "lost" && b.wait_until && c.day >= b.wait_until) throw new RuleError(`The waiting time for lost check ${number} is over (${b.wait_until}). The claim can be enforced, so do not pay this check.`);
  if (amount !== b.amount) throw new RuleError(`Bank check ${number} is for ${usd(b.amount)}, not ${usd(amount)}.`);
  const entry = await post(c, { kind: "bank-check-paid", memo: `Bank check ${number} paid` }, [[GL.bankChecks, amount], [GL.fed, -amount]]);
  await c.q.query("update bank_check set status = 'paid', paid_day = $2, paid_amount = $3, paid_entry = $4 where number = $1", [number, c.day, amount, entry]);
  await finishTask(c, "cash", number);
  return entry;
}

export default area({
  id: "cash",
  tables: [
    ["branch", "id"], ["staff_branch", "staff"], ["customer_branch", "customer"], ["deposit_branch", "deposit"], ["loan_branch", "acct"], ["cash_setting", "name"],
    ["drawer", "id"], ["machine", "id"], ["instrument_log", "id"], ["bank_check", "number"],
    ["drawer_session", "id"], ["vault_count", "id"], ["vault_move", "id"],
    ["cash_order", "id"], ["cash_case", "id"], ["machine_load", "id"], ["machine_count", "id"],
    ["night_drop", "id"], ["box", "id"], ["box_renter", "box, customer"], ["box_open", "id"], ["box_payment", "id"], ["box_drill", "id"],
    ["count_wait", "command"], ["receipt", "id"],
  ],
  sequences: [
    "drawer_no", "machine_no", "cash_order_no", "bank_check_no", "box_no",
    "drawer_session_id_seq", "machine_load_id_seq", "machine_count_id_seq", "vault_count_id_seq", "vault_move_id_seq",
    "cash_case_id_seq", "instrument_log_id_seq", "night_drop_id_seq", "box_open_id_seq", "box_payment_id_seq", "box_drill_id_seq", "receipt_id_seq",
  ],
  secrets: { instrument_log: { id_secret: "id_number" } },
  // The branch of a loan or line comes over in the copy, so it is not set again while the copy comes in.
  fixed: ["loan", "credit_line"],

  cash: async (c) => {
    const d = await myDrawer(c);
    if (d) return d.id;
    if (c.bank.cfg.drawers) throw new RuleError("You do not have an open drawer. Open your drawer with a count first.");
    return null;
  },
  look: async (c, x) => {
    if (x.what === "cash") {
      if (x.way !== "in" || !["cash-in", "loan-cash"].includes(x.kind)) return;
      const d = await myDrawer(c);
      if (d && d.balance + x.amount > d.limit_cents) throw new RuleError(`Drawer ${d.id} holds at most ${usd(d.limit_cents)}. Move cash to the vault first.`);
      return;
    }
    if (x.what !== "in" || !["cash-in", "loan-cash"].includes(x.kind)) return;
    const d = await myDrawer(c);
    if (d && d.balance + x.amount > d.limit_cents) throw new RuleError(`Drawer ${d.id} holds at most ${usd(d.limit_cents)}. Move cash to the vault first.`);
  },
  early: async (c) => {
    const open = await many<{ drawer: string }>(c.q, "select drawer from drawer_session where status = 'open' order by drawer");
    if (open.length) throw new RuleError(`Drawer${open.length === 1 ? "" : "s"} ${open.map((d) => d.drawer).join(", ")} ${open.length === 1 ? "is" : "are"} still open. Close ${open.length === 1 ? "it" : "them"} before the day closes.`);
  },

  commands: {
    "branch.add": def({
      title: "Add a branch", who: ORDERERS, input: z.strictObject({ name: text, address: text.optional() }),
      run: async (c, x) => {
        const n = (await one<{ n: number }>(c.q, "select coalesce(max(nullif(regexp_replace(id, '\\D', '', 'g'), '')::int), 0) + 1 n from branch"))?.n ?? 1;
        const bid = `BR-${String(n).padStart(2, "0")}`;
        await c.q.query("insert into branch (id, name, address) values ($1,$2,$3)", [bid, x.name, x.address ?? null]);
        return { branch: bid };
      },
    }),
    "branch.head": def({
      title: "Choose the head office", who: BOSSES, input: z.strictObject({ branch: branchId }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from branch where id = $1", [x.branch]))) throw new RuleError(`There is no branch ${x.branch}.`);
        await c.q.query("update branch set head = false where head");
        await c.q.query("update branch set head = true where id = $1", [x.branch]);
        return { branch: x.branch };
      },
    }),
    "branch.staff": def({
      title: "Put a staff member at a branch", who: BOSSES, input: z.strictObject({ staff: text, branch: branchId }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from staff where id = $1 and role <> 'system'", [x.staff]))) throw new RuleError(`There is no staff member ${x.staff}.`);
        if (!(await one(c.q, "select 1 from branch where id = $1", [x.branch]))) throw new RuleError(`There is no branch ${x.branch}.`);
        await c.q.query("insert into staff_branch (staff, branch) values ($1,$2) on conflict (staff) do update set branch = excluded.branch", [x.staff, x.branch]);
        return { staff: x.staff, branch: x.branch };
      },
    }),
    "branch.customer": def({
      title: "Set a customer's home branch", who: TELLERS, input: z.strictObject({ customer: id, branch: branchId }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from customer where id = $1", [x.customer]))) throw new RuleError(`There is no customer ${x.customer}.`);
        if (!(await one(c.q, "select 1 from branch where id = $1", [x.branch]))) throw new RuleError(`There is no branch ${x.branch}.`);
        await c.q.query("insert into customer_branch (customer, branch) values ($1,$2) on conflict (customer) do update set branch = excluded.branch", [x.customer, x.branch]);
        return { customer: x.customer, branch: x.branch };
      },
    }),
    "branch.account": def({
      title: "Set an account's home branch", who: TELLERS, input: z.strictObject({ deposit: id, branch: branchId }),
      run: async (c, x) => {
        await getDeposit(c, x.deposit);
        if (!(await one(c.q, "select 1 from branch where id = $1", [x.branch]))) throw new RuleError(`There is no branch ${x.branch}.`);
        await c.q.query("insert into deposit_branch (deposit, branch) values ($1,$2) on conflict (deposit) do update set branch = excluded.branch", [x.deposit, x.branch]);
        return { deposit: x.deposit, branch: x.branch };
      },
    }),
    "branch.loan": def({
      title: "Set the home branch of a loan or credit line", who: TELLERS, input: z.strictObject({ loan: id, branch: branchId }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from loan where id = $1 union all select 1 from credit_line where id = $1", [x.loan]))) throw new RuleError(`There is no loan or credit line ${x.loan}.`);
        if (!(await one(c.q, "select 1 from branch where id = $1", [x.branch]))) throw new RuleError(`There is no branch ${x.branch}.`);
        await c.q.query("insert into loan_branch (acct, branch) values ($1,$2) on conflict (acct) do update set branch = excluded.branch", [x.loan, x.branch]);
        return { loan: x.loan, branch: x.branch };
      },
    }),
    "cash.setting": def({
      title: "Change a cash limit", who: BOSSES, input: z.strictObject({ name: z.enum(["vault_limit", "over_short_sign", "box_late_fee", "drawer_limit"]), cents: z.number().int().min(0).max(100_000_000_000) }),
      second: () => "A cash limit needs a second person.",
      run: async (c, x) => {
        if (x.name === "box_late_fee") {
          const old = await one<{ cents: Cents }>(c.q, "select cents from cash_setting where name = $1", [x.name]);
          await noteChange(c, "fee", "safe boxes", "late fee", old ? usd(old.cents) : "the starting amount", usd(x.cents));
        }
        await c.q.query("insert into cash_setting (name, cents) values ($1,$2) on conflict (name) do update set cents = excluded.cents", [x.name, x.cents]);
        return { name: x.name, cents: x.cents };
      },
    }),

    "drawer.add": def({
      title: "Add a teller drawer", who: ORDERERS, input: z.strictObject({ teller: text, branch: branchId, limit: money.optional() }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from staff where id = $1 and role <> 'system'", [x.teller]))) throw new RuleError(`There is no staff member ${x.teller}.`);
        if (!(await one(c.q, "select 1 from branch where id = $1", [x.branch]))) throw new RuleError(`There is no branch ${x.branch}.`);
        if (await one(c.q, "select 1 from drawer where teller = $1", [x.teller])) throw new RuleError("That teller has a drawer already.");
        const id_ = `T-${String((await one<{ n: number }>(c.q, "select nextval('drawer_no') n"))!.n).padStart(3, "0")}`;
        const limit = x.limit ?? (await setting(c, "drawer_limit", 2_000_000));
        await c.q.query("insert into acct (id, gl) values ($1, $2)", [id_, GL.cash]);
        await c.q.query("insert into drawer (id, branch, teller, limit_cents) values ($1,$2,$3,$4)", [id_, x.branch, x.teller, limit]);
        return { drawer: id_, branch: x.branch, teller: x.teller, limit };
      },
    }),
    "drawer.open": def({
      title: "Open a drawer with a count", who: TELLERS, input: z.strictObject({ drawer: drawerId, counts: countsInput }),
      second: () => "Opening a drawer moves cash from the vault. A second person must confirm the count.",
      yes: ["manager", "operations"],
      run: async (c, x) => {
        const d = await one<{ id: string; branch: string; teller: string; limit_cents: Cents }>(c.q, "select * from drawer where id = $1 for update", [x.drawer]);
        if (!d) throw new RuleError(`There is no drawer ${x.drawer}.`);
        const role = await roleOf(c);
        if (d.teller !== c.staff && !STAFF_ROLES.includes(role)) throw new RuleError("Only this drawer's teller or a manager can open it.");
        if (await one(c.q, "select 1 from drawer_session where drawer = $1 and status = 'open'", [x.drawer])) throw new RuleError(`Drawer ${x.drawer} is open already.`);
        if (await one(c.q, "select 1 from drawer_session s join drawer d on d.id = s.drawer where s.status = 'open' and d.teller = $1", [d.teller])) throw new RuleError("That teller has an open drawer already.");
        const { total, counts } = countOf(x.counts);
        if (total > d.limit_cents) throw new RuleError(`Drawer ${x.drawer} holds at most ${usd(d.limit_cents)}. Count less at the start.`);
        if (total > 0 && (await balance(c.q, GL.cash)) < total) throw new RuleError("The vault does not have that much cash.");
        const entry = total > 0 ? await post(c, { kind: "drawer-open", memo: `Drawer ${x.drawer} opened` }, [[x.drawer, total], [GL.cash, -total]]) : null;
        const s = await one<{ id: number }>(c.q, "insert into drawer_session (drawer, day, branch, teller, open_counts, open_total, open_entry, open_second_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id", [x.drawer, c.day, d.branch, d.teller, JSON.stringify(counts), total, entry, await approver(c)]);
        return { drawer: x.drawer, session: s!.id, total, entry };
      },
    }),
    "drawer.close": def({
      title: "Close a drawer with a count", who: TELLERS, input: z.strictObject({ drawer: drawerId, counts: countsInput, reason: text.optional() }),
      second: async (c, x) => {
        if (!(await one(c.q, "select 1 from drawer_session where drawer = $1 and status = 'open'", [x.drawer]))) return null;
        const counted = totalOf(x.counts);
        if (counted === null) return null;
        const expected = await balance(c.q, x.drawer);
        const diff = counted - expected;
        if (diff !== 0 && !x.reason?.trim()) return null;
        await saveWait(c, x.drawer, expected);
        const limit = await setting(c, "over_short_sign", 5000);
        return Math.abs(diff) > limit ? `An over or short of ${usd(Math.abs(diff))} needs a manager to sign.` : "Closing a drawer moves cash to the vault. A second person must confirm the count.";
      },
      yes: ["manager", "operations"],
      run: async (c, x) => {
        const d = await one<{ id: string; branch: string; teller: string }>(c.q, "select * from drawer where id = $1 for update", [x.drawer]);
        if (!d) throw new RuleError(`There is no drawer ${x.drawer}.`);
        const role = await roleOf(c);
        if (d.teller !== c.staff && !STAFF_ROLES.includes(role)) throw new RuleError("Only this drawer's teller or a manager can close it.");
        const s = await one<{ id: number }>(c.q, "select id from drawer_session where drawer = $1 and status = 'open' for update", [x.drawer]);
        if (!s) throw new RuleError(`Drawer ${x.drawer} is not open.`);
        await checkWait(c, x.drawer);
        const { total: counted, counts } = countOf(x.counts);
        const expected = await balance(c.q, x.drawer);
        const diff = counted - expected;
        if (diff !== 0 && !x.reason?.trim()) throw new RuleError("Write why the drawer is over or short.");
        let entry: number | null = null;
        if (diff !== 0) entry = await post(c, { kind: "drawer-close", memo: `Drawer ${x.drawer} ${diff > 0 ? "over" : "short"} ${usd(Math.abs(diff))}: ${x.reason}` }, [[x.drawer, diff], [GL.coCash, -diff]]);
        if (counted > 0) entry = await post(c, { kind: "drawer-close", memo: `Drawer ${x.drawer} closed` }, [[GL.cash, counted], [x.drawer, -counted]]);
        const limit = await setting(c, "over_short_sign", 5000);
        const signed = Math.abs(diff) > limit ? await approver(c) : null;
        await c.q.query("update drawer_session set status = 'closed', close_day = $2, close_counts = $3, close_total = $4, expected = $5, over_short = $6, reason = $7, signed_by = $8, close_entry = $9, close_second_by = $10 where id = $1",
          [s.id, c.day, JSON.stringify(counts), counted, expected, diff, x.reason ?? null, signed, entry, await approver(c)]);
        return { drawer: x.drawer, counted, expected, overShort: diff, entry };
      },
    }),

    "vault.count": def({
      title: "Count the vault", who: TELLERS, input: z.strictObject({ counts: countsInput, surprise: z.boolean().default(false), note: text.optional() }),
      run: async (c, x) => {
        const { total, counts } = countOf(x.counts);
        const book = await balance(c.q, GL.cash);
        const r = await one<{ id: number }>(c.q, "insert into vault_count (day, asked_by, surprise, counts, total, book_total, note) values ($1,$2,$3,$4,$5,$6,$7) returning id", [c.day, c.staff, x.surprise, JSON.stringify(counts), total, book, x.note ?? null]);
        return { count: r!.id, total };
      },
    }),
    "vault.confirm": def({
      title: "Confirm the vault count", who: TELLERS, input: z.strictObject({ count: z.number().int().positive(), counts: countsInput }),
      run: async (c, x) => {
        const row = await one<{ id: number; total: Cents; asked_by: string; status: string; book_total: Cents | null }>(c.q, "select id, total, asked_by, status, book_total from vault_count where id = $1 for update", [x.count]);
        if (!row) throw new RuleError(`There is no vault count ${x.count}.`);
        if (row.status !== "waiting") throw new RuleError("That vault count is finished already.");
        if (row.asked_by === c.staff) throw new RuleError("A second person must confirm the count.");
        const { total, counts } = countOf(x.counts);
        if (total !== row.total) {
          await c.q.query("update vault_count set status = 'mismatch', confirmed_day = $2, confirmed_by = $3, confirmed_counts = $4, confirmed_total = $5, mismatch = $6 where id = $1", [row.id, c.day, c.staff, JSON.stringify(counts), total, total - row.total]);
          return { count: row.id, status: "mismatch", mismatch: total - row.total };
        }
        const book = row.book_total ?? await balance(c.q, GL.cash);
        await c.q.query("update vault_count set status = 'confirmed', confirmed_day = $2, confirmed_by = $3, confirmed_counts = $4, confirmed_total = $5, book_total = $6, difference = $7 where id = $1", [row.id, c.day, c.staff, JSON.stringify(counts), total, book, total - book]);
        return { count: row.id, status: "confirmed", total, book, difference: total - book };
      },
    }),
    "vault.move": def({
      title: "Move cash between the vault and a drawer", who: TELLERS, input: z.strictObject({ drawer: drawerId, way: z.enum(["to_vault", "to_drawer"]), amount: money, reason: text }),
      second: () => "A vault move needs a second person to confirm.",
      run: async (c, x) => {
        const d = await one<{ id: string; branch: string; teller: string; limit_cents: Cents }>(c.q, "select * from drawer where id = $1 for update", [x.drawer]);
        if (!d) throw new RuleError(`There is no drawer ${x.drawer}.`);
        if (d.teller !== c.staff) throw new RuleError("Only this drawer's teller can ask for this vault move.");
        if (!(await one(c.q, "select 1 from drawer_session where drawer = $1 and status = 'open'", [x.drawer]))) throw new RuleError(`Open drawer ${x.drawer} first.`);
        if (x.way === "to_vault" && (await balance(c.q, x.drawer)) < x.amount) throw new RuleError("The drawer does not have that much cash.");
        if (x.way === "to_drawer") {
          if ((await balance(c.q, x.drawer)) + x.amount > d.limit_cents) throw new RuleError(`Drawer ${x.drawer} holds at most ${usd(d.limit_cents)}.`);
          if ((await balance(c.q, GL.cash)) < x.amount) throw new RuleError("The vault does not have that much cash.");
        }
        const entry = x.way === "to_vault"
          ? await post(c, { kind: "vault-move", memo: `Cash moved from ${x.drawer} to the vault: ${x.reason}` }, [[GL.cash, x.amount], [x.drawer, -x.amount]])
          : await post(c, { kind: "vault-move", memo: `Cash moved from the vault to ${x.drawer}: ${x.reason}` }, [[x.drawer, x.amount], [GL.cash, -x.amount]]);
        const m = await one<{ id: number }>(c.q, "insert into vault_move (day, drawer, branch, way, amount, reason, made_by, second_by, entry) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id", [c.day, x.drawer, d.branch, x.way, x.amount, x.reason, c.staff, await approver(c), entry]);
        return { move: m!.id, entry };
      },
    }),

    "cash.order": def({
      title: "Order cash from the Federal Reserve", who: ORDERERS, input: z.strictObject({ branch: branchId, amount: money, bags: z.array(text).min(1).max(20), courier: text, note: text.optional() }),
      second: () => "An order for cash needs two signatures.",
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from branch where id = $1", [x.branch]))) throw new RuleError(`There is no branch ${x.branch}.`);
        if ((await balance(c.q, GL.fed)) < x.amount) throw new RuleError("There is not enough money at the Federal Reserve for this order.");
        const sig2 = await approver(c);
        if (!sig2) return { order: "" };
        const oid = `CO-${String((await one<{ n: number }>(c.q, "select nextval('cash_order_no') n"))!.n).padStart(4, "0")}`;
        const entry = await post(c, { kind: "cash-order", memo: `Cash order ${oid} from the Federal Reserve (pretend)` }, [[GL.cashOnWay, x.amount], [GL.fed, -x.amount]]);
        await c.q.query("insert into cash_order (id, day, branch, amount, bags, courier, sig1, sig2, ship_entry, note) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [oid, c.day, x.branch, x.amount, JSON.stringify(x.bags), x.courier, c.staff, sig2, entry, x.note ?? null]);
        return { order: oid, entry };
      },
    }),
    "cash.arrive": def({
      title: "Count cash that arrived", who: ["teller", "lender", "manager", "operations"], input: z.strictObject({ order: orderId, amount: money, note: text.optional() }),
      run: async (c, x) => {
        const o = await one<{ id: string; amount: Cents; status: string; way: string }>(c.q, "select id, amount, status, way from cash_order where id = $1 for update", [x.order]);
        if (!o) throw new RuleError(`There is no cash order ${x.order}.`);
        if (o.way !== "in") throw new RuleError("This cash went to the Federal Reserve. Record what the Federal Reserve confirmed with \"Record what the Federal Reserve confirmed\".");
        if (o.status !== "shipped") throw new RuleError(`Cash order ${x.order} arrived before.`);
        const diff = x.amount - o.amount;
        const lines: [string, Cents][] = [[GL.cash, x.amount], [GL.cashOnWay, -o.amount]];
        if (diff !== 0) lines.push([diff > 0 ? GL.unclearIn : GL.unclearOut, -diff]);
        const entry = await post(c, { kind: "cash-arrive", memo: `Cash order ${x.order} arrived${diff ? `, ${diff > 0 ? "over" : "short"} ${usd(Math.abs(diff))}` : ""}` }, lines);
        await c.q.query("update cash_order set status = 'arrived', arrive_day = $2, arrived_amount = $3, arrive_entry = $4, arrive_by = $5, note = coalesce($6, note) where id = $1", [x.order, c.day, x.amount, entry, c.staff, x.note ?? null]);
        let cid: number | null = null;
        if (diff !== 0) {
          const r = await one<{ id: number }>(c.q, "insert into cash_case (order_id, day, difference, kind, note) values ($1,$2,$3,$4,$5) returning id", [x.order, c.day, diff, diff < 0 ? "short" : "over", x.note ?? null]);
          cid = r!.id;
        }
        return { order: x.order, difference: diff, case: cid, entry };
      },
    }),
    "cash.ship": def({
      title: "Ship surplus cash to the Federal Reserve", who: ORDERERS, input: z.strictObject({ branch: branchId, amount: money, bags: z.array(text).min(1).max(20), courier: text, note: text.optional() }),
      second: () => "Shipping cash to the Federal Reserve needs two signatures.",
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from branch where id = $1", [x.branch]))) throw new RuleError(`There is no branch ${x.branch}.`);
        if ((await balance(c.q, GL.cash)) < x.amount) throw new RuleError("The vault does not have that much cash.");
        const sig2 = await approver(c);
        if (!sig2) return { order: "" };
        const oid = `CO-${String((await one<{ n: number }>(c.q, "select nextval('cash_order_no') n"))!.n).padStart(4, "0")}`;
        const entry = await post(c, { kind: "cash-ship", memo: `Cash shipment ${oid} to the Federal Reserve (pretend)` }, [[GL.cashOnWay, x.amount], [GL.cash, -x.amount]]);
        await c.q.query("insert into cash_order (id, way, day, branch, amount, bags, courier, sig1, sig2, ship_entry, note) values ($1,'out',$2,$3,$4,$5,$6,$7,$8,$9,$10)", [oid, c.day, x.branch, x.amount, JSON.stringify(x.bags), x.courier, c.staff, sig2, entry, x.note ?? null]);
        return { order: oid, entry };
      },
    }),
    "cash.confirm": def({
      title: "Record what the Federal Reserve confirmed for shipped cash", who: ["teller", "lender", "manager", "operations"], input: z.strictObject({ order: orderId, amount: money, note: text.optional() }),
      run: async (c, x) => {
        const o = await one<{ id: string; amount: Cents; status: string; way: string }>(c.q, "select id, amount, status, way from cash_order where id = $1 for update", [x.order]);
        if (!o) throw new RuleError(`There is no cash shipment ${x.order}.`);
        if (o.way !== "out") throw new RuleError("This cash came from the Federal Reserve. Count it with \"Count cash that arrived\".");
        if (o.status !== "shipped") throw new RuleError(`Cash shipment ${x.order} was confirmed before.`);
        const diff = x.amount - o.amount;
        const lines: [string, Cents][] = [[GL.fed, x.amount], [GL.cashOnWay, -o.amount]];
        if (diff !== 0) lines.push([diff > 0 ? GL.unclearIn : GL.unclearOut, -diff]);
        const entry = await post(c, { kind: "cash-confirm", memo: `Cash shipment ${x.order} reached the Federal Reserve${diff ? `, ${diff > 0 ? "over" : "short"} ${usd(Math.abs(diff))}` : ""}` }, lines);
        await c.q.query("update cash_order set status = 'arrived', arrive_day = $2, arrived_amount = $3, arrive_entry = $4, arrive_by = $5, note = coalesce($6, note) where id = $1", [x.order, c.day, x.amount, entry, c.staff, x.note ?? null]);
        let cid: number | null = null;
        if (diff !== 0) {
          const r = await one<{ id: number }>(c.q, "insert into cash_case (order_id, day, difference, kind, note) values ($1,$2,$3,$4,$5) returning id", [x.order, c.day, diff, diff < 0 ? "short" : "over", x.note ?? null]);
          cid = r!.id;
        }
        return { order: x.order, difference: diff, case: cid, entry };
      },
    }),
    "cash.ship.undo": def({
      title: "Cancel a cash shipment", who: ORDERERS, input: z.strictObject({ order: orderId, why: text }),
      second: () => "Cancelling a cash shipment needs two signatures.",
      run: async (c, x) => {
        const o = await one<{ amount: Cents; status: string; way: string; ship_entry: number }>(c.q, "select amount, status, way, ship_entry from cash_order where id = $1 for update", [x.order]);
        if (!o || o.way !== "out") throw new RuleError(`There is no cash shipment ${x.order}.`);
        if (o.status !== "shipped") throw new RuleError("Only a shipment that the Federal Reserve has not confirmed can be cancelled.");
        const entry = await post(c, { kind: "undo", memo: `Cash shipment ${x.order} cancelled: ${x.why}`, undoes: o.ship_entry }, [[GL.cash, o.amount], [GL.cashOnWay, -o.amount]]);
        await c.q.query("update cash_order set status = 'cancelled', note = $2 where id = $1", [x.order, x.why]);
        return { order: x.order, entry };
      },
    }),
    "cash.case": def({
      title: "Close a cash difference case", who: BOSSES, input: z.strictObject({ case: z.number().int().positive(), note: text }),
      second: () => "Closing a cash difference case needs a second person.",
      run: async (c, x) => {
        const k = await one<{ id: number; difference: Cents; status: string; arrive_by: string | null }>(c.q, "select k.id, k.difference, k.status, o.arrive_by from cash_case k join cash_order o on o.id = k.order_id where k.id = $1 for update of k", [x.case]);
        if (!k) throw new RuleError(`There is no cash case ${x.case}.`);
        if (k.status !== "open") throw new RuleError("That case is closed already.");
        const second = await approver(c);
        if (k.arrive_by && (k.arrive_by === c.staff || k.arrive_by === second)) throw new RuleError("The person who counted this cash cannot close the case. Ask someone else.");
        const entry = k.difference < 0
          ? await post(c, { kind: "cash-case", memo: `Cash case ${k.id} closed as a shortage: ${x.note}` }, [[GL.coCash, -k.difference], [GL.unclearOut, k.difference]])
          : await post(c, { kind: "cash-case", memo: `Cash case ${k.id} closed as an overage: ${x.note}` }, [[GL.unclearIn, k.difference], [GL.coCash, -k.difference]]);
        await c.q.query("update cash_case set status = 'closed', close_day = $2, close_by = $3, close_note = $4, close_entry = $5 where id = $1", [k.id, c.day, c.staff, x.note, entry]);
        return { case: k.id, entry };
      },
    }),

    "machine.add": def({
      title: "Add a cash machine or coin machine", who: ORDERERS, input: z.strictObject({ branch: branchId, name: text, kind: z.enum(["atm", "coin"]).default("atm"), limit: money.optional() }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from branch where id = $1", [x.branch]))) throw new RuleError(`There is no branch ${x.branch}.`);
        const mid = `M-${String((await one<{ n: number }>(c.q, "select nextval('machine_no') n"))!.n).padStart(3, "0")}`;
        await c.q.query("insert into acct (id, gl) values ($1, $2)", [mid, GL.cash]);
        await c.q.query("insert into machine (id, branch, name, kind, limit_cents) values ($1,$2,$3,$4,$5)", [mid, x.branch, x.name, x.kind, x.limit ?? 5_000_000]);
        return { machine: mid };
      },
    }),
    "machine.load": def({
      title: "Load cash into a machine", who: ["teller", "operations", "manager"], input: z.strictObject({ machine: machineId, amount: money }),
      second: () => "Loading cash into a machine moves vault cash. A second person must confirm.",
      yes: ["manager", "operations"],
      run: async (c, x) => {
        const m = await one<{ id: string; limit_cents: Cents }>(c.q, "select id, limit_cents from machine where id = $1 for update", [x.machine]);
        if (!m) throw new RuleError(`There is no machine ${x.machine}.`);
        if ((await balance(c.q, x.machine)) + x.amount > m.limit_cents) throw new RuleError(`Machine ${x.machine} holds at most ${usd(m.limit_cents)}.`);
        if ((await balance(c.q, GL.cash)) < x.amount) throw new RuleError("The vault does not have that much cash.");
        const entry = await post(c, { kind: "machine-load", memo: `Cash loaded into ${x.machine}` }, [[x.machine, x.amount], [GL.cash, -x.amount]]);
        await c.q.query("insert into machine_load (machine, day, staff, amount, second_by, entry) values ($1,$2,$3,$4,$5,$6)", [x.machine, c.day, c.staff, x.amount, await approver(c), entry]);
        return { machine: x.machine, entry };
      },
    }),
    "machine.count": def({
      title: "Count a machine", who: TELLERS, input: z.strictObject({ machine: machineId, counts: countsInput, reason: text.optional() }),
      second: async (c, x) => {
        if (!(await one(c.q, "select 1 from machine where id = $1", [x.machine]))) return null;
        const counted = totalOf(x.counts);
        if (counted === null) return null;
        const expected = await balance(c.q, x.machine);
        const diff = counted - expected;
        if (diff !== 0 && !x.reason?.trim()) return null;
        await saveWait(c, x.machine, expected);
        const limit = await setting(c, "over_short_sign", 5000);
        return Math.abs(diff) > limit ? `An over or short of ${usd(Math.abs(diff))} needs a manager to sign.` : "Counting a machine opens it. A second person must confirm.";
      },
      yes: ["manager", "operations"],
      run: async (c, x) => {
        const m = await one<{ id: string; branch: string }>(c.q, "select id, branch from machine where id = $1 for update", [x.machine]);
        if (!m) throw new RuleError(`There is no machine ${x.machine}.`);
        await checkWait(c, x.machine);
        const { total: counted, counts } = countOf(x.counts);
        const expected = await balance(c.q, x.machine);
        const diff = counted - expected;
        if (diff !== 0 && !x.reason?.trim()) throw new RuleError("Write why the machine is over or short.");
        let entry: number | null = null;
        if (diff !== 0) entry = await post(c, { kind: "machine-count", memo: `Machine ${x.machine} ${diff > 0 ? "over" : "short"} ${usd(Math.abs(diff))}: ${x.reason}` }, [[x.machine, diff], [GL.coCash, -diff]]);
        const signed = await approver(c);
        const r = await one<{ id: number }>(c.q, "insert into machine_count (machine, day, branch, staff, counts, counted, expected, difference, reason, signed_by, entry) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id", [x.machine, c.day, m.branch, c.staff, JSON.stringify(counts), counted, expected, diff, x.reason ?? null, signed, entry]);
        return { count: r!.id, counted, expected, difference: diff, entry };
      },
    }),

    "nightdrop.drop": def({
      title: "Record a night drop bag", who: TELLERS, input: z.strictObject({ branch: branchId, bag: text, customer: id.optional(), deposit: id, amount: money, note: text.optional() }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from branch where id = $1", [x.branch]))) throw new RuleError(`There is no branch ${x.branch}.`);
        const d = await getDeposit(c, x.deposit);
        canDeposit(d);
        if (x.customer && d.customer !== x.customer) throw new RuleError("That account is not for this customer.");
        const r = await one<{ id: number }>(c.q, "insert into night_drop (day, branch, bag, customer, deposit, declared, made_by, note) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id", [c.day, x.branch, x.bag, x.customer ?? d.customer, x.deposit, x.amount, c.staff, x.note ?? null]);
        return { drop: r!.id };
      },
    }),
    "nightdrop.open": def({
      title: "Open a night drop bag", who: TELLERS, input: z.strictObject({ drop: z.number().int().positive(), amount: money, note: text.optional() }),
      second: () => "Opening a night drop needs two people.",
      run: async (c, x) => {
        const d = await one<{ id: number; branch: string; deposit: string; declared: Cents; status: string }>(c.q, "select id, branch, deposit, declared, status from night_drop where id = $1 for update", [x.drop]);
        if (!d) throw new RuleError(`There is no night drop ${x.drop}.`);
        if (d.status !== "waiting") throw new RuleError("That night drop was opened before.");
        const dep = await getDeposit(c, d.deposit);
        canDeposit(dep);
        const entry = await post(c, { kind: "night-drop", memo: `Night drop bag ${x.drop} opened`, customer: null }, [[GL.cash, x.amount], [d.deposit, -x.amount]]);
        await publicMoneyOk(c, dep);
        const diff = x.amount - d.declared;
        await c.q.query("update night_drop set status = 'opened', open_day = $2, counted = $3, difference = $4, opened_by = $5, second_by = $6, note = coalesce($7, note), entry = $8 where id = $1", [d.id, c.day, x.amount, diff, c.staff, await approver(c), x.note ?? null, entry]);
        return { drop: d.id, counted: x.amount, difference: diff, entry };
      },
    }),

    "bankcheck.sell": def({
      title: "Sell a bank check or money order", who: TELLERS, input: bankCheckInput,
      hide: (x) => ({ ...x, ...(x.idNumber ? { idNumber: `(ends in ${x.idNumber.slice(-4)})` } : {}) }),
      second: async (c, x) => (x.from !== "cash" && x.amount > c.bank.cfg.tellerLimit ? `A bank check or money order of more than ${usd(c.bank.cfg.tellerLimit)} from an account needs a second person.` : otherOwner(c, "bankcheck.sell", x)),
      run: async (c, x) => {
        let name = x.buyerName?.trim() ?? "", addr: string | null = x.buyerAddress ?? null, born: Day | null = x.buyerBorn ?? null;
        const buyerId = x.buyer ?? null;
        if (buyerId) {
          const cu = await one<{ name: string; address: string | null; born: Day | null }>(c.q, "select name, address, born from customer where id = $1", [buyerId]);
          if (!cu) throw new RuleError(`There is no customer ${buyerId}.`);
          if (!name) name = cu.name;
          addr ??= cu.address;
          born ??= cu.born;
        }
        if (!name) throw new RuleError("Write the name of the person who buys the check.");
        const cash = x.from === "cash";
        const idKey = cash && x.idNumber ? idKeyOf(x.idKind, x.idNumber) : null;
        let requiresLog = false, cashTotal = 0, related: { number: string; kind: string; amount: Cents }[] = [], logId: number | null = null;
        if (cash) {
          const rules = await loadRules(c.q, c.bank.cfg.kind);
          const threshold = Number(ruleOn(rules, "cash-instrument-log", c.bank.cfg.kind, c.day)?.value ?? 300000);
          const prior = await many<{ number: string; kind: string; amount: Cents; buyer: string | null; buyer_name: string; id_key: string | null; log_id: number | null; id_secret: string | null }>(c.q, `select bc.number, bc.kind, bc.amount, bc.buyer, bc.buyer_name, bc.id_key, bc.log_id, l.id_secret
            from bank_check bc left join instrument_log l on l.id = bc.log_id
            where bc.day = $1 and bc.from_account is null and bc.made_for is null and bc.status <> 'void' order by bc.number`, [c.day]);
          const sameName = name.trim().toLowerCase();
          const matched = prior.filter((r) => {
            if (buyerId && r.buyer && buyerId === r.buyer) return true;
            if (idKey && r.id_key && idKey === r.id_key) return true;
            if (x.idNumber && r.id_secret) { try { if (show(r.id_secret) === x.idNumber!.trim()) return true; } catch { /* not readable */ } }
            return (!buyerId || !r.buyer || buyerId === r.buyer) && (r.buyer_name ?? "").trim().toLowerCase() === sameName;
          });
          cashTotal = matched.reduce((t, r) => t + r.amount, 0) + x.amount;
          related = matched.map((r) => ({ number: r.number, kind: r.kind, amount: r.amount }));
          logId = matched.find((r) => r.log_id)?.log_id ?? null;
          if (cashTotal >= threshold) {
            requiresLog = true;
            if (!addr || !born || !x.idKind || !x.idNumber) throw new RuleError(`A cash purchase of bank checks or money orders of ${usd(threshold)} or more needs the buyer's name, address, date of birth and ID.`);
          }
        }
        let src: string;
        if (cash) {
          src = await cashOf(c);
          const d = await myDrawer(c);
          if (d && d.balance + x.amount > d.limit_cents) throw new RuleError(`Drawer ${d.id} holds at most ${usd(d.limit_cents)}. Move cash to the vault first.`);
        } else {
          const d = await getDeposit(c, x.from);
          mustHave(d, x.amount);
          if (!buyerId) throw new RuleError("Write the customer number of the account owner who buys the check.");
          const signer = d.customer === buyerId || !!(await one(c.q, "select 1 from deposit_owner where deposit = $1 and customer = $2 and role = 'joint'", [d.id, buyerId]));
          if (!signer) throw new RuleError(`Customer ${buyerId} is not an owner or signer of account ${d.id}.`);
          src = d.id;
        }
        await guard(c, { what: "payee", name: x.payee, amount: x.amount, kind: "bank-check", customer: buyerId });
        const number = String((await one<{ n: number }>(c.q, "select nextval('bank_check_no') n"))!.n);
        const entry = await post(c, { kind: "bank-check", memo: `${x.kind === "money_order" ? "Money order" : "Bank check"} ${number} sold`, customer: buyerId }, [[src, x.amount], [GL.bankChecks, -x.amount]]);
        const branch = await branchOf(c, c.staff);
        await c.q.query("insert into bank_check (number, kind, day, branch, teller, amount, payee, buyer, buyer_name, id_key, from_account, sale_entry) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)", [number, x.kind, c.day, branch, c.staff, x.amount, x.payee, buyerId, name, idKey, cash ? null : x.from, entry]);
        let log: number | null = null;
        if (requiresLog) {
          const checks = [...related, { number, kind: x.kind, amount: x.amount }].sort((a, b) => Number(a.number) - Number(b.number));
          if (logId !== null) {
            await c.q.query("update instrument_log set name = $2, address = $3, born = $4, id_kind = $5, id_secret = $6, id_last4 = $7, checks = $8, total = $9 where id = $1",
              [logId, name, addr, born, x.idKind, hide(x.idNumber!), x.idNumber!.slice(-4), JSON.stringify(checks), cashTotal]);
            log = logId;
          } else {
            const lg = await one<{ id: number }>(c.q, "insert into instrument_log (day, buyer, name, address, born, id_kind, id_secret, id_last4, checks, total, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id",
              [c.day, buyerId, name, addr, born, x.idKind, hide(x.idNumber!), x.idNumber!.slice(-4), JSON.stringify(checks), cashTotal, c.staff]);
            log = lg!.id;
          }
          await c.q.query("update bank_check set log_id = $2 where number = any($1::text[])", [checks.map((k) => k.number), log]);
        }
        const receipt = await windowReceipt(c, { what: x.kind === "money_order" ? "Money order sold" : "Bank check sold", amount: x.amount, from: x.from, customer: buyerId, kind: "bank-check" });
        return { check: number, entry, log, receipt };
      },
    }),
    "bankcheck.pay": def({
      title: "Pay a bank check from the check file", who: ORDERERS, input: z.strictObject({ number: checkNumber, amount: money }),
      run: async (c, x) => ({ number: x.number, entry: await payBankCheck(c, x.number, x.amount) }),
    }),
    "bankcheck.void": def({
      title: "Void a bank check or money order", who: TELLERS, input: z.strictObject({ number: checkNumber, why: text }),
      second: () => "Voiding a bank check needs a second person.",
      run: async (c, x) => {
        const b = await one<{ number: string; amount: Cents; status: string; from_account: string | null; made_for: string | null; buyer: string | null }>(c.q, "select number, amount, status, from_account, made_for, buyer from bank_check where number = $1 for update", [x.number]);
        if (!b) throw new RuleError(`There is no bank check ${x.number}.`);
        if (b.status === "lost") throw new RuleError("This check was reported lost. Follow the lost check steps instead.");
        if (b.status !== "issued" && b.status !== "unclaimed") throw new RuleError(`Bank check ${x.number} is ${b.status}. It cannot be voided.`);
        let entry: number, customer: string | null = null;
        const from = b.from_account ? await one<{ customer: string }>(c.q, "select customer from deposit where id = $1 and status = 'open'", [b.from_account]) : undefined;
        if (from && b.from_account) {
          customer = from.customer;
          entry = await post(c, { kind: "bank-check-void", memo: `Bank check ${x.number} voided: ${x.why}`, customer }, [[GL.bankChecks, b.amount], [b.from_account, -b.amount]]);
        } else if (b.made_for) {
          // Nobody paid cash for this check, so nobody gets cash. The money waits for a person.
          const memo = `Bank check ${x.number} voided: ${x.why}. It was written for ${b.made_for}.`, item = await unclear(c, "in", b.amount, memo, b.made_for, [b.buyer, b.from_account]);
          entry = await post(c, { kind: "bank-check-void", memo }, [[GL.bankChecks, b.amount], [item, -b.amount]]);
          await addTask(c, { area: "cash", text: `Find the right place for ${usd(b.amount)} of the voided bank check ${x.number}`, due: c.day, who: "operations", page: "unclear", about: item });
        } else {
          const cash = await cashOf(c);
          entry = await post(c, { kind: "bank-check-void", memo: `Bank check ${x.number} voided: ${x.why}` }, [[GL.bankChecks, b.amount], [cash, -b.amount]]);
        }
        await c.q.query("update bank_check set status = 'void', void_day = $2, void_why = $3, void_entry = $4 where number = $1", [x.number, c.day, x.why, entry]);
        return { check: x.number, entry };
      },
    }),
    "bankcheck.lost": def({
      title: "Report a bank check lost", who: TELLERS, input: z.strictObject({ number: checkNumber, why: text.optional() }),
      run: async (c, x) => {
        const b = await one<{ number: string; status: string; day: Day; buyer: string | null; from_account: string | null }>(c.q, "select number, status, day, buyer, from_account from bank_check where number = $1 for update", [x.number]);
        if (!b) throw new RuleError(`There is no bank check ${x.number}.`);
        if (b.status === "lost") throw new RuleError("This check was reported lost before.");
        if (b.status !== "issued") throw new RuleError(`Bank check ${x.number} is ${b.status}. It cannot be reported lost.`);
        const rules = await loadRules(c.q, c.bank.cfg.kind);
        const days = Number(ruleOn(rules, "lost-check-days", c.bank.cfg.kind, c.day)?.value ?? 90);
        const ninty = addDays(b.day, days);
        const wait = ninty > c.day ? ninty : c.day;
        await c.q.query("update bank_check set status = 'lost', lost_day = $2, wait_until = $3 where number = $1", [x.number, c.day, wait]);
        await addTask(c, { area: "cash", text: "Lost bank check waiting time ends", due: wait, who: "teller", page: "bank-checks", about: x.number, whose: [b.buyer, b.from_account] });
        return { check: x.number, waitUntil: wait };
      },
    }),
    "bankcheck.claim": def({
      title: "Pay a lost bank check to the claimant", who: BOSSES, input: z.strictObject({ number: checkNumber }),
      second: () => "Paying a lost check claim needs a second person.",
      run: async (c, x) => {
        const b = await one<{ number: string; amount: Cents; status: string; wait_until: Day | null }>(c.q, "select number, amount, status, wait_until from bank_check where number = $1 for update", [x.number]);
        if (!b) throw new RuleError(`There is no bank check ${x.number}.`);
        if (b.status !== "lost") throw new RuleError(`Bank check ${x.number} is ${b.status}. Only a lost check can be claimed.`);
        if (!b.wait_until || c.day < b.wait_until) throw new RuleError(`The waiting time for this lost check ends on ${b.wait_until ?? "a later day"}.`);
        const entry = await post(c, { kind: "bank-check-claim", memo: `Lost bank check ${x.number} paid to the claimant` }, [[GL.bankChecks, b.amount], [GL.fed, -b.amount]]);
        await c.q.query("update bank_check set status = 'claimed', paid_day = $2, paid_amount = $3, paid_entry = $4 where number = $1", [x.number, c.day, b.amount, entry]);
        await finishTask(c, "cash", x.number);
        return { check: x.number, entry };
      },
    }),

    "box.add": def({
      title: "Add a safe deposit box", who: ORDERERS, input: z.strictObject({ branch: branchId, size: z.enum(["small", "medium", "large"]), rent: money.optional() }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from branch where id = $1", [x.branch]))) throw new RuleError(`There is no branch ${x.branch}.`);
        const rent = x.rent ?? (x.size === "small" ? 3500 : x.size === "medium" ? 5000 : 7500);
        const bid = `SB-${String((await one<{ n: number }>(c.q, "select nextval('box_no') n"))!.n).padStart(3, "0")}`;
        await c.q.query("insert into box (id, branch, size, rent) values ($1,$2,$3,$4)", [bid, x.branch, x.size, rent]);
        return { box: bid, rent };
      },
    }),
    "box.rentout": def({
      title: "Rent out a safe deposit box", who: TELLERS, input: z.strictObject({ box: boxId, renters: z.array(id).min(1).max(4) }),
      run: async (c, x) => {
        if (new Set(x.renters).size !== x.renters.length) throw new RuleError("A renter is there twice.");
        const b = await one<{ id: string; status: string }>(c.q, "select id, status from box where id = $1 for update", [x.box]);
        if (!b) throw new RuleError(`There is no box ${x.box}.`);
        if (b.status !== "free") throw new RuleError(`Box ${x.box} is ${b.status}.`);
        for (const r of x.renters) if (!(await one(c.q, "select 1 from customer where id = $1", [r]))) throw new RuleError(`There is no customer ${r}.`);
        await c.q.query("update box set status = 'rented', renter = $2, rent_through = null, keys = 2 where id = $1", [x.box, x.renters[0]]);
        for (const r of x.renters) await c.q.query("insert into box_renter (box, customer) values ($1,$2)", [x.box, r]);
        return { box: x.box, renters: x.renters };
      },
    }),
    "box.open": def({
      title: "Open a safe deposit box", who: TELLERS, input: z.strictObject({ box: boxId, visitor: text, signature: z.boolean(), keys: z.boolean(), note: text.optional() }),
      run: async (c, x) => {
        const b = await one<{ id: string; status: string }>(c.q, "select id, status from box where id = $1", [x.box]);
        if (!b) throw new RuleError(`There is no box ${x.box}.`);
        if (b.status !== "rented") throw new RuleError(`Box ${x.box} is not rented.`);
        if (!x.signature) throw new RuleError("The renter must sign before the box opens.");
        if (!x.keys) throw new RuleError("Both keys are needed: the bank key and the renter's key.");
        const r = await one<{ id: number }>(c.q, "insert into box_open (box, day, staff, visitor, signature, two_keys, note) values ($1,$2,$3,$4,$5,$6,$7) returning id", [x.box, c.day, c.staff, x.visitor, x.signature, x.keys, x.note ?? null]);
        return { opened: r!.id, box: x.box, day: c.day, staff: c.staff };
      },
    }),
    "box.rent": def({
      title: "Take yearly rent for a safe deposit box", who: TELLERS, input: z.strictObject({ box: boxId, from: id }),
      second: (c, x) => otherOwner(c, "box.rent", x),
    run: async (c, x) => {
        const b = await one<{ id: string; status: string; rent: Cents; rent_through: Day | null }>(c.q, "select id, status, rent, rent_through from box where id = $1 for update", [x.box]);
        if (!b) throw new RuleError(`There is no box ${x.box}.`);
        if (b.status !== "rented") throw new RuleError(`Box ${x.box} is not rented.`);
        const d = await getDeposit(c, x.from);
        const late = b.rent_through !== null && c.day > b.rent_through;
        const want = late ? await setting(c, "box_late_fee", 2000) : 0;
        mustHave(d, b.rent + want);
        const entry = await post(c, { kind: "box-rent", memo: `Safe box ${x.box} rent${late ? " and late fee" : ""}`, customer: d.customer }, [[d.id, b.rent], [GL.inRent, -b.rent]]);
        const fee = want > 0 ? await takeFee(c, d.id, "box", `Safe box ${x.box} late fee`, want) : 0;
        const base = b.rent_through && b.rent_through > c.day ? b.rent_through : c.day;
        const through = addMonths(base, 12);
        await c.q.query("update box set rent_through = $2 where id = $1", [x.box, through]);
        await c.q.query("insert into box_payment (box, day, amount, late_fee, deposit, staff, entry) values ($1,$2,$3,$4,$5,$6,$7)", [x.box, c.day, b.rent, fee, d.id, c.staff, entry]);
        return { box: x.box, paid: b.rent + fee, lateFee: fee, late, through, entry };
      },
    }),
    "box.drill": def({
      title: "Take the next step to drill a safe deposit box", who: BOSSES, input: z.strictObject({ box: boxId, step: z.enum(["notice", "locksmith", "drill", "inventory"]), note: text.optional() }),
      second: () => "Each step of drilling a box needs two people.",
      run: async (c, x) => {
        const b = await one<{ id: string; status: string }>(c.q, "select id, status from box where id = $1 for update", [x.box]);
        if (!b) throw new RuleError(`There is no box ${x.box}.`);
        if (b.status !== "rented") throw new RuleError(`Box ${x.box} is not rented.`);
        let d = await one<{ id: number; steps: { step: string }[] }>(c.q, "select id, steps from box_drill where box = $1 and status = 'open' for update", [x.box]);
        const STEPS = ["notice", "locksmith", "drill", "inventory"] as const;
        if (!d) {
          if (x.step !== "notice") throw new RuleError("The first step is notice.");
          const r = await one<{ id: number }>(c.q, "insert into box_drill (box, asked_day, asked_by, reason, steps) values ($1,$2,$3,$4,'[]') returning id", [x.box, c.day, c.staff, x.note ?? "Drilling the box"]);
          d = { id: r!.id, steps: [] };
        }
        const next = STEPS[d.steps.length];
        if (x.step !== next) throw new RuleError(`The next step is ${next ?? "none"}.`);
        const oneStep = { step: x.step, day: c.day, by: c.staff, second: await approver(c), note: x.note ?? null };
        const steps = [...d.steps, oneStep];
        const done = x.step === "inventory";
        await c.q.query("update box_drill set steps = $2, status = $3, done_day = $4 where id = $1", [d.id, JSON.stringify(steps), done ? "done" : "open", done ? c.day : null]);
        if (done) await c.q.query("update box set status = 'drilled', keys = 0 where id = $1", [x.box]);
        return { box: x.box, step: x.step, steps: steps.length, done, drill: d.id };
      },
    }),

    "visit.do": def({
      title: "One customer visit with several steps", who: TELLERS,
      input: z.strictObject({ customer: id, steps: z.array(visitStep).min(1).max(12) }),
      hide: (x) => ({ ...x, steps: x.steps.map((s) => (s.type === "bankcheck.sell" && s.idNumber ? { ...s, idNumber: `(ends in ${s.idNumber.slice(-4)})` } : s)) }),
      second: async (c, x) => {
        // All cash of the visit counts together, so that many small steps are not smaller than one large one.
        const out = x.steps.reduce((t, s) => t + (s.type === "cash.out" ? s.amount : s.type === "cashback" ? s.back : 0), 0);
        const much = out > 0 ? await overToday(c, "cash", out, "in cash") : null;
        if (much) return much;
        // The same for money of other people: all steps of the visit count together, with what was moved today.
        const others = await otherOwner(c, "visit.do", x);
        if (others) return others;
        const { COMMANDS } = await import("../commands.ts");
        for (const step of x.steps) for (const call of stepCalls(step)) {
          const d = COMMANDS[call.type] as CommandsMap[string] | undefined;
          if (!d) return `There is no command ${call.type}.`;
          const parsed = d.input.safeParse(call.input);
          if (!parsed.success) return null;
          const why = await d.second?.(c, parsed.data);
          if (why) return why;
        }
        return null;
      },
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from customer where id = $1", [x.customer]))) throw new RuleError(`There is no customer ${x.customer}.`);
        const ownDeposit = async (deposit: string): Promise<void> => {
          const d = await one<{ customer: string; joint: boolean }>(c.q, "select d.customer, exists (select 1 from deposit_owner o where o.deposit = d.id and o.customer = $2 and o.role = 'joint') joint from deposit d where d.id = $1", [deposit, x.customer]);
          if (!d) throw new RuleError(`There is no account ${deposit}.`);
          if (d.customer !== x.customer && !d.joint) throw new RuleError(`Account ${deposit} is not for customer ${x.customer}.`);
        };
        const ownLoan = async (loan: string): Promise<void> => {
          const l = await one<{ customer: string }>(c.q, "select customer from loan where id = $1", [loan]);
          if (!l) throw new RuleError(`There is no loan ${loan}.`);
          if (l.customer !== x.customer) throw new RuleError(`Loan ${loan} is not for customer ${x.customer}.`);
        };
        const lines: { what: string; amount: Cents; last4: string | null }[] = [], deposits: string[] = [], results: object[] = [];
        let total = 0;
        for (const step of x.steps) {
          if (step.type === "bankcheck.sell") { if (step.from !== "cash") await ownDeposit(step.from); }
          else if (step.type === "loan.pay") { await ownLoan(step.loan); if (step.from !== "cash") await ownDeposit(step.from); }
          else await ownDeposit(step.deposit);
          if (step.type === "cashback" && step.back > step.amount) throw new RuleError("Cash back cannot be more than the check.");
          for (const call of stepCalls(step)) {
            const commands = (await import("../commands.ts")).COMMANDS;
            const { d, input } = parseCall(commands, call);
            const out = await d.run(c, input) as Record<string, unknown>;
            results.push({ type: call.type, ...out });
          }
          const dep = step.type === "loan.pay" ? (step.from !== "cash" ? step.from : null) : step.type === "bankcheck.sell" ? (step.from !== "cash" ? step.from : null) : step.deposit;
          let last4: string | null = null;
          if (dep) { deposits.push(dep); const a = await accountNumber(c.q, dep); last4 = a ? last4Of(a.number) : null; }
          if (step.type === "cashback") {
            lines.push({ what: "Check in", amount: step.amount, last4 }, { what: "Cash back", amount: step.back, last4 });
            total += step.amount - step.back;
          } else {
            const what = step.type === "cash.in" ? "Cash in" : step.type === "check.in" ? "Check in" : step.type === "cash.out" ? "Cash out" : step.type === "loan.pay" ? "Loan payment" : step.kind === "money_order" ? "Money order sold" : "Bank check sold";
            lines.push({ what, amount: step.amount, last4 });
            total += step.type === "cash.out" ? -step.amount : step.amount;
          }
        }
        const holds = await activeHolds(c.q, [...new Set(deposits)], c.day);
        const branch = await branchOf(c, c.staff);
        const amount = Math.abs(total);
        const receipt = await one<{ id: number }>(c.q, "insert into receipt (day, branch, teller, customer, last4, amount, holds, what, kind, lines, command, accounts) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id",
          [c.day, branch, c.staff, x.customer, lines.find((l) => l.last4)?.last4 ?? null, amount, JSON.stringify(holds.map((h) => ({ on: h.on, amount: h.amount }))), "One customer visit", "visit", JSON.stringify(lines), c.command, [...deposits, ...x.steps.flatMap((s) => (s.type === "loan.pay" ? [s.loan] : []))]]);
        return { receipt: receipt!.id, amount, lines, results };
      },
    }),
  },

  proof: async (q) => {
    const bad: string[] = [];
    const accts = await many<{ id: string; balance: Cents }>(q, "select id, balance from acct where gl = '1000'");
    const drawers = await many<{ id: string }>(q, "select id from drawer");
    const machines = await many<{ id: string }>(q, "select id from machine");
    const known = new Set(["1000", ...drawers.map((d) => d.id), ...machines.map((m) => m.id)]);
    for (const a of accts) {
      if (!known.has(a.id)) bad.push(`Account ${a.id} has gl 1000 but is not the vault, a drawer or a machine.`);
      if (a.balance < 0) bad.push(`Cash account ${a.id} is below zero.`);
    }
    for (const k of known) if (!accts.some((a) => a.id === k)) bad.push(`Cash account ${k} is missing.`);
    for (const d of await many<{ id: string; balance: Cents; open: boolean }>(q, "select d.id, a.balance, exists (select 1 from drawer_session s where s.drawer = d.id and s.status = 'open') open from drawer d join acct a on a.id = d.id")) {
      if (!d.open && d.balance !== 0) bad.push(`Drawer ${d.id} is closed but holds ${d.balance} cents.`);
    }
    for (const m of await many<{ id: string; balance: Cents }>(q, "select m.id, a.balance from machine m join acct a on a.id = m.id order by m.id")) {
      const loads = (await one<{ n: Cents }>(q, "select coalesce(sum(amount), 0)::bigint n from machine_load where machine = $1", [m.id]))!.n;
      const diffs = (await one<{ n: Cents }>(q, "select coalesce(sum(difference), 0)::bigint n from machine_count where machine = $1", [m.id]))!.n;
      const out = (await one<{ n: Cents }>(q, "select coalesce(sum(final), 0)::bigint n from card_auth where machine = $1 and status = 'posted' and final is not null", [m.id]))!.n;
      if (m.balance !== loads + diffs - out) bad.push(`Machine ${m.id}: the books say ${m.balance}, but its loads, counts and card withdrawals say ${loads + diffs - out}.`);
    }
    for (const s of await many<{ id: number; drawer: string; open_total: Cents; open_entry: number | null }>(q, "select id, drawer, open_total, open_entry from drawer_session where status = 'open' order by id")) {
      const after = s.open_entry === null
        ? (await one<{ n: Cents }>(q, "select coalesce(sum(amount), 0)::bigint n from line where acct = $1", [s.drawer]))!.n
        : (await one<{ n: Cents }>(q, "select coalesce(sum(amount), 0)::bigint n from line where acct = $1 and entry > $2", [s.drawer, s.open_entry]))!.n;
      const held = await balance(q, s.drawer);
      if (held !== s.open_total + after) bad.push(`Drawer ${s.drawer}: the books say ${held}, but its open session says ${s.open_total + after}.`);
    }
    const onWay = (await one<{ n: Cents }>(q, "select coalesce(sum(amount), 0)::bigint n from cash_order where status = 'shipped'"))!.n;
    if ((await balance(q, GL.cashOnWay)) !== onWay) bad.push(`Cash on the way: the books say ${await balance(q, GL.cashOnWay)}, but the orders say ${onWay}.`);
    const outstanding = (await one<{ n: Cents }>(q, "select coalesce(sum(amount), 0)::bigint n from bank_check where status in ('issued','lost','unclaimed')"))!.n;
    if ((await balance(q, GL.bankChecks)) !== -outstanding) bad.push(`Bank checks: the books say ${await balance(q, GL.bankChecks)}, but the unpaid checks say ${-outstanding}.`);
    const short = (await one<{ n: Cents }>(q, "select coalesce(sum(-difference), 0)::bigint n from cash_case where status = 'open' and kind = 'short'"))!.n;
    const over = (await one<{ n: Cents }>(q, "select coalesce(sum(difference), 0)::bigint n from cash_case where status = 'open' and kind = 'over'"))!.n;
    const cashUnclear = async (acct: string): Promise<Cents> => (await one<{ n: Cents }>(q, "select coalesce(sum(l.amount), 0)::bigint n from line l join entry e on e.id = l.entry where l.acct = $1 and e.kind in ('cash-arrive', 'cash-confirm', 'cash-case')", [acct]))!.n;
    if ((await cashUnclear(GL.unclearOut)) !== short) bad.push(`Cash shortages in cases: the books say ${await cashUnclear(GL.unclearOut)}, but the cases say ${short}.`);
    if ((await cashUnclear(GL.unclearIn)) !== -over) bad.push(`Cash overages in cases: the books say ${await cashUnclear(GL.unclearIn)}, but the cases say ${-over}.`);
    return bad;
  },

  todo: async (q, day) => {
    const out: { text: string; page: string; id?: string; bad?: boolean }[] = [];
    const vaultLimit = (await one<{ cents: Cents }>(q, "select cents from cash_setting where name = 'vault_limit'"))?.cents ?? 500_000_000;
    const vault = (await one<{ balance: Cents }>(q, "select balance from acct where id = '1000'"))?.balance ?? 0;
    if (vault > vaultLimit) out.push({ text: `The vault holds ${usd(vault)}, above its limit of ${usd(vaultLimit)}.`, page: "cash", bad: true });
    const last = await one<{ status: string; difference: Cents | null; mismatch: Cents | null }>(q, "select status, difference, mismatch from vault_count where status <> 'waiting' order by id desc limit 1");
    if (last?.status === "confirmed" && last.difference) out.push({ text: `The last vault count is ${usd(Math.abs(last.difference))} ${last.difference < 0 ? "short" : "over"}.`, page: "cash", bad: true });
    if (last?.status === "mismatch") out.push({ text: `The last two vault counts differ by ${usd(Math.abs(last.mismatch ?? 0))}. Count again.`, page: "cash", bad: true });
    const waiting = (await one<{ n: number }>(q, "select count(*)::int n from vault_count where status = 'waiting'"))!.n;
    if (waiting > 0) out.push({ text: `${waiting} vault count${waiting === 1 ? "" : "s"} wait${waiting === 1 ? "s" : ""} for a second person.`, page: "cash" });
    for (const d of await many<{ id: string; balance: Cents; limit_cents: Cents }>(q, "select d.id, a.balance, d.limit_cents from drawer d join acct a on a.id = d.id join drawer_session s on s.drawer = d.id and s.status = 'open' where a.balance > d.limit_cents"))
      out.push({ text: `Drawer ${d.id} holds ${usd(d.balance)}, above its limit of ${usd(d.limit_cents)}. Move cash to the vault.`, page: "cash", bad: true });
    for (const k of await many<{ id: number; order_id: string; difference: Cents; kind: string; way: string }>(q, "select k.id, k.order_id, k.difference, k.kind, o.way from cash_case k join cash_order o on o.id = k.order_id where k.status = 'open' order by k.id"))
      out.push({ text: k.way === "out" ? `Cash shipment ${k.order_id} reached the Federal Reserve ${usd(Math.abs(k.difference))} ${k.kind}. Case ${k.id} is open.` : `Cash order ${k.order_id} arrived ${usd(Math.abs(k.difference))} ${k.kind}. Case ${k.id} is open.`, page: "cash", id: String(k.id), bad: true });
    for (const b of await many<{ number: string; wait_until: Day }>(q, "select number, wait_until from bank_check where status = 'lost' order by wait_until, number"))
      out.push({ text: `Lost check ${b.number}: the waiting time ends ${b.wait_until}${b.wait_until <= day ? " (the claim can be enforced now)" : ""}.`, page: "bank-checks", id: b.number, bad: b.wait_until <= day });
    for (const b of await many<{ id: string; rent_through: Day | null }>(q, "select id, rent_through from box where status = 'rented' and (rent_through is null or rent_through < $1) order by id", [day]))
      out.push({ text: b.rent_through ? `Safe box ${b.id} rent is late since ${b.rent_through}.` : `Safe box ${b.id} rent has not been paid.`, page: "boxes", id: b.id, bad: true });
    for (const d of await many<{ id: number }>(q, "select id from night_drop where status = 'waiting' order by id"))
      out.push({ text: `Night drop bag ${d.id} waits to be opened.`, page: "cash", id: String(d.id) });
    for (const d of await many<{ box: string }>(q, "select box from box_drill where status = 'open' order by id"))
      out.push({ text: `Safe box ${d.box} is in the drilling steps.`, page: "boxes", id: d.box });
    return out;
  },

  night: async (c) => {
    const rules = await loadRules(c.q, c.bank.cfg.kind);
    const checkDays = Number(ruleOn(rules, "unclaimed-check-days", c.bank.cfg.kind, c.day)?.value ?? 1096);
    const orderDays = Number(ruleOn(rules, "unclaimed-order-days", c.bank.cfg.kind, c.day)?.value ?? 2557);
    const moved = await c.q.query("update bank_check set status = 'unclaimed', unclaimed_day = $1 where status = 'issued' and ((kind = 'bank_check' and day + $2::int <= $1) or (kind = 'money_order' and day + $3::int <= $1)) returning number", [c.day, checkDays, orderDays]);
    return { unclaimed: moved.rowCount ?? 0 };
  },

  reports: {
    "books-branch": {
      title: "The books by branch and by department",
      nobody: "Totals of the books for each branch and department.",
      run: async (q, _bank, from, to) => {
        // Debit is plus in the ledger. Debts, owners' money and income are shown with the sign turned, as in the books.
        const rows = await many<{ branch: string; dept: string; code: string; name: string; amount: Cents }>(q, `select coalesce(br.name, 'Whole bank') branch, coalesce(d.dept, 'No department') dept, g.code, g.name,
            sum(case when g.grp in ('asset','cost') then l.amount else -l.amount end)::bigint amount
          from entry e join line l on l.entry = e.id join acct a on a.id = l.acct join gl g on g.code = a.gl
            left join deposit_branch db on db.deposit = l.acct left join loan_branch lb on lb.acct = l.acct
            left join branch br on br.id = coalesce(e.branch, db.branch, lb.branch, head_office()) left join entry_dept d on d.entry = e.id
          where e.day between $1 and $2 group by 1, 2, 3, 4 having sum(l.amount) <> 0 order by 1, 2, 3`, [from, to]);
        return { title: "The books by branch and by department", note: "What changed on each line of the books from the first day to the last day. Start before the bank opened to see the totals. An entry belongs to the branch where staff made it. Night work and online banking go to the home branch of the account, and the bank's own books to the head office.", heads: ["Branch", "Department", "Line", "Name", "$Change"], rows: rows.map((r) => [r.branch, r.dept, r.code, r.name, r.amount]) };
      },
    },
    "branch-money": {
      title: "Money moved for each branch",
      nobody: "Counts and totals for each branch.",
      run: async (q, bank, from, to) => {
        const rows = await many<{ branch: string; name: string; entries: number; moved: Cents }>(q, `select coalesce(br.id, 'Whole bank') branch, coalesce(br.name, 'Whole bank') name, count(distinct e.id)::int entries,
            coalesce(sum(case when l.amount > 0 then l.amount else 0 end), 0)::bigint moved
          from entry e join line l on l.entry = e.id left join deposit_branch db on db.deposit = l.acct left join loan_branch lb on lb.acct = l.acct
            left join branch br on br.id = coalesce(e.branch, db.branch, lb.branch, head_office())
          where e.day between $1 and $2 group by 1, 2 order by 1`, [from, to]);
        return { title: "Money moved for each branch", note: "Each entry keeps the branch where staff made it. Night work and online banking go to the home branch of the account, and the bank's own books to the head office. One side of each entry is the money moved. A night entry over several branches counts in each, so the counts can add to more than the number of entries.", heads: ["Branch", "Name", "Entries that touch this branch", "$Money moved"], rows: rows.map((r) => [r.branch, r.name, r.entries, r.moved]) };
      },
    },
  },

  reads: (t) => {
    t.read("branches", "all", async (b) => many(b.pool, "select id, name from branch order by id"));
    // The home branch of a customer and of each account, for the customer page and the account page.
    t.read("branch-of/:id", VIEWERS, async (b, w, { params, query }) => (await t.staffGate(b, w, (await many<{ c: string }>(b.pool, "select $1::text c union select customer from deposit where id = $1 union select customer from deposit_owner where deposit = $1 union select customer from loan where id = $1 union select customer from credit_line where id = $1", [params["id"]])).map((x) => x.c), query, `branch of ${params["id"]}`), {
      customer: (await one<{ name: string }>(b.pool, "select br.name from customer_branch x join branch br on br.id = x.branch where x.customer = $1", [params["id"]]))?.name ?? null,
      accounts: await many(b.pool, "select d.id, br.name from deposit d left join deposit_branch x on x.deposit = d.id left join branch br on br.id = x.branch where d.id = $1 or d.customer = $1 order by d.id", [params["id"]]),
      loans: await many(b.pool, "select l.id, br.name from (select id, customer from loan union all select id, customer from credit_line) l left join loan_branch x on x.acct = l.id left join branch br on br.id = x.branch where l.id = $1 or l.customer = $1 order by l.id", [params["id"]]),
      branches: await many(b.pool, "select id, name from branch order by id"),
    }));
    t.read("window", VIEWERS, async (b, w) => {
      const day = await t.today(b);
      const branch = await one<{ branch: string; name: string }>(b.pool, "select sb.branch, br.name from staff_branch sb join branch br on br.id = sb.branch where sb.staff = $1", [w.id]);
      const drawer = await one<{ id: string; limit_cents: Cents; session: number; open_total: Cents }>(b.pool, "select d.id, d.limit_cents, s.id session, s.open_total from drawer d join drawer_session s on s.drawer = d.id and s.status = 'open' where d.teller = $1", [w.id]);
      const receipts = await many(b.pool, `select r.id, r.customer, r.accounts, r.day, r.at, r.what, r.amount, r.last4, r.holds, br.name branch_name, st.name teller_name
        from receipt r left join branch br on br.id = r.branch join staff st on st.id = r.teller order by r.id desc limit 50`);
      const out = { day, bank: b.cfg.name, branch: branch ?? null, drawer: drawer ?? null, receipts };
      await t.hide(b, w, [out.receipts, (x) => [x.customer, x.accounts], "amount last4 holds"]);
      for (const x of out.receipts) delete x["accounts"];
      return out;
    });
    t.read("window/receipt/:id", VIEWERS, async (b, w, { params, query }) => {
      const id = Number(params["id"]);
      if (!Number.isSafeInteger(id)) throw new BadRequest("There is no such receipt.", 404);
      const r = t.need(await one(b.pool, `select r.id, r.day, r.at, r.what, r.kind, r.amount, r.last4, r.holds, r.lines, r.customer, r.accounts, r.command,
          br.name branch_name, st.name teller_name, c.name customer_name
        from receipt r left join branch br on br.id = r.branch join staff st on st.id = r.teller left join customer c on c.id = r.customer where r.id = $1`, [id]), "receipt");
        const records = [r["customer"], ...(r["accounts"] as string[])].filter((x): x is string => !!x);
        if ((await theirNumbers(b.pool, records)).size) await t.staffGate(b, w, await t.hidden(b, w), query, `receipt ${id}`);
      delete r["accounts"];
      await t.log(b, w.id, "looked at a receipt", String(id));
      return { ...r, bank: b.cfg.name };
    });
    t.read("cash", VIEWERS, async (b, w) => {
      const day = await t.today(b);
      const branches = await many(b.pool, "select id, name, address from branch order by id");
      const drawers = await many(b.pool, `select d.id, d.branch, br.name branch_name, d.teller, st.name teller_name, d.limit_cents, a.balance,
          s.id session, s.day open_day, s.open_total, s.open_counts
        from drawer d join branch br on br.id = d.branch join staff st on st.id = d.teller join acct a on a.id = d.id
          left join drawer_session s on s.drawer = d.id and s.status = 'open' order by d.id`);
      const sessions = await many(b.pool, `select s.id, s.drawer, s.day, s.status, s.open_total, s.close_total, s.expected, s.over_short, s.reason, s.signed_by,
          s.teller, st.name teller_name, sign.name signed_name, s.branch, br.name branch_name
        from drawer_session s join drawer d on d.id = s.drawer join staff st on st.id = s.teller join branch br on br.id = s.branch
          left join staff sign on sign.id = s.signed_by order by s.id desc limit 40`);
      const vault = await balance(b.pool, GL.cash);
      const vaultLimit = (await one<{ cents: Cents }>(b.pool, "select cents from cash_setting where name = 'vault_limit'"))?.cents ?? 500_000_000;
      const counts = await many(b.pool, `select vc.id, vc.day, vc.asked_by, s.name asked_name, vc.surprise, vc.status, vc.note, vc.total, vc.counts,
          vc.confirmed_day, vc.confirmed_by, s2.name confirmed_name, vc.confirmed_total, vc.confirmed_counts, vc.book_total, vc.difference, vc.mismatch
        from vault_count vc join staff s on s.id = vc.asked_by left join staff s2 on s2.id = vc.confirmed_by order by vc.id desc limit 40`);
      const countPending = counts.filter((k) => k["status"] === "waiting").map((k) => ({ id: k["id"], day: k["day"], asked_by: k["asked_by"], asked_name: k["asked_name"], surprise: k["surprise"], note: k["note"] }));
      const countDone = counts.filter((k) => k["status"] !== "waiting");
      const moves = await many(b.pool, `select m.id, m.day, m.drawer, m.branch, br.name branch_name, m.way, m.amount, m.reason, m.made_by, s.name made_name, m.second_by, s2.name second_name, m.entry
        from vault_move m join branch br on br.id = m.branch join staff s on s.id = m.made_by left join staff s2 on s2.id = m.second_by order by m.id desc limit 40`);
      const orders = await many(b.pool, `select o.id, o.way, o.day, o.branch, br.name branch_name, o.amount, o.bags, o.courier, o.sig1, s1.name sig1_name, o.sig2, s2.name sig2_name,
          o.status, o.arrive_day, o.arrived_amount, o.arrive_by, o.note
        from cash_order o join branch br on br.id = o.branch join staff s1 on s1.id = o.sig1 join staff s2 on s2.id = o.sig2 order by o.id desc limit 40`);
      const cases = await many(b.pool, `select k.id, k.order_id, k.day, k.difference, k.kind, k.status, k.note, k.close_day, k.close_note, s.name close_name
        from cash_case k left join staff s on s.id = k.close_by order by k.id desc limit 40`);
      const machines = await many(b.pool, `select m.id, m.branch, br.name branch_name, m.name, m.kind, m.limit_cents, a.balance from machine m join branch br on br.id = m.branch join acct a on a.id = m.id order by m.id`);
      const machineLoads = await many(b.pool, "select l.id, l.machine, l.day, l.amount, l.staff, s.name staff_name, l.entry from machine_load l join staff s on s.id = l.staff order by l.id desc limit 40");
      const machineCounts = await many(b.pool, `select c.id, c.machine, c.day, c.counted, c.expected, c.difference, c.reason, c.signed_by, s.name staff_name, c.counts from machine_count c join staff s on s.id = c.staff order by c.id desc limit 40`);
      const drops = await many(b.pool, `select n.id, n.day, n.branch, br.name branch_name, n.bag, n.customer, c.name customer_name, n.deposit, right(d.number, 4) last4, n.declared, n.status,
          n.open_day, n.counted, n.difference, n.opened_by, so.name opened_name, n.second_by, ss.name second_name, n.note
        from night_drop n join branch br on br.id = n.branch join deposit d on d.id = n.deposit left join customer c on c.id = n.customer
          left join staff so on so.id = n.opened_by left join staff ss on ss.id = n.second_by order by n.id desc limit 40`);
      const settings = await many(b.pool, "select name, cents from cash_setting order by name");
      const staff = await many(b.pool, `select s.id, s.name, s.role, sb.branch, br.name branch_name from staff s left join staff_branch sb on sb.staff = s.id left join branch br on br.id = sb.branch where s.role <> 'system' order by s.id`);
      const out = { day, bank: b.cfg.name, branches, drawers, sessions, vault, vaultLimit, countPending, countDone, moves, orders, cases, machines, machineLoads, machineCounts, drops, settings, staff };
      await t.hide(b, w, [out.drops, (x) => [x.customer, x.deposit], "customer_name last4 declared counted difference note"]);
      return out;
    });
    t.read("bank-checks", VIEWERS, async (b, w) => {
      const day = await t.today(b);
      const cols = `bc.number, bc.kind, bc.day, bc.amount, bc.payee, bc.buyer, bc.buyer_name, bc.from_account, right(d.number, 4) last4, bc.status, bc.paid_day, bc.void_day, bc.void_why, bc.lost_day, bc.wait_until, bc.unclaimed_day, br.name branch_name, st.name teller_name`;
      const from = "from bank_check bc left join deposit d on d.id = bc.from_account left join branch br on br.id = bc.branch left join staff st on st.id = bc.teller";
      const unpaid = await many(b.pool, `select ${cols} ${from} where bc.status in ('issued','lost') order by bc.number`);
      const all = await many(b.pool, `select ${cols} ${from} order by bc.number desc limit 100`);
      const unclaimed = await many(b.pool, `select ${cols} ${from} where bc.status = 'unclaimed' order by bc.number`);
      const log = await many(b.pool, `select l.id, l.day, l.buyer, l.name, l.address, l.born, l.id_kind, l.id_last4, l.checks, l.total, l.made_by, s.name made_name
        from instrument_log l left join staff s on s.id = l.made_by order by l.id desc limit 100`);
      const out = { day, bank: b.cfg.name, unpaid, all, unclaimed, log };
      await t.hide(b, w, [out.unpaid, (x) => [x.buyer, x.from_account], "buyer_name payee amount last4"], [out.all, (x) => [x.buyer, x.from_account], "buyer_name payee amount last4"], [out.unclaimed, (x) => [x.buyer, x.from_account], "buyer_name payee amount last4"], [out.log, (x) => [x.buyer], "name address born id_kind id_last4 total"]);
      return out;
    });
    t.read("bank-checks/:number", VIEWERS, async (b, w, { params, query }) => {
      const number = params["number"] ?? "";
      if (!/^\d{6,12}$/.test(number)) throw new BadRequest("There is no such bank check.", 404);
      const bc = t.need(await one(b.pool, `select bc.*, br.name branch_name, st.name teller_name, c.name buyer_full, c.address buyer_address
        from bank_check bc left join branch br on br.id = bc.branch left join staff st on st.id = bc.teller left join customer c on c.id = bc.buyer where bc.number = $1`, [number]), "bank check");
        if (bc["buyer"]) await t.staffGate(b, w, [bc["buyer"] as string], query, `bank check ${number}`);
      await t.log(b, w.id, "looked at a bank check", number);
      return { ...bc, bank: b.cfg.name };
    });
    t.read("boxes", VIEWERS, async (b, w) => {
      const day = await t.today(b);
      const branches = await many(b.pool, "select id, name from branch order by id");
      const boxes = await many(b.pool, `select b.id, b.branch, br.name branch_name, b.size, b.rent, b.status, b.renter, c.name renter_name, b.rent_through, b.keys,
          (select coalesce(jsonb_agg(jsonb_build_object('id', o.customer, 'name', oc.name) order by oc.name), '[]'::jsonb) from box_renter o join customer oc on oc.id = o.customer where o.box = b.id) joint,
          (select max(day) from box_open where box = b.id) last_open,
          (select count(*)::int from box_open where box = b.id) opens
        from box b join branch br on br.id = b.branch left join customer c on c.id = b.renter order by b.id`);
      const opens = await many(b.pool, `select o.id, o.box, o.day, o.at, o.staff, s.name staff_name, o.visitor, o.signature, o.two_keys, o.note
        from box_open o join staff s on s.id = o.staff order by o.id desc limit 50`);
      const payments = await many(b.pool, `select p.id, p.box, p.day, p.amount, p.late_fee, p.deposit, right(d.number, 4) last4, p.staff, s.name staff_name, p.entry
        from box_payment p join deposit d on d.id = p.deposit join staff s on s.id = p.staff order by p.id desc limit 50`);
      const drills = await many(b.pool, `select d.id, d.box, d.status, d.asked_day, d.asked_by, s.name asked_name, d.reason, d.steps, d.done_day
        from box_drill d join staff s on s.id = d.asked_by order by d.id desc limit 30`);
      const out = {
        day, bank: b.cfg.name, branches,
        boxes: boxes.map((x) => ({ ...x, late: x["status"] === "rented" && (x["rent_through"] === null || String(x["rent_through"]) < day) })),
        opens, payments, drills,
      };
      await t.hide(b, w, [out.boxes, (x) => [x.renter, x.id], "renter_name"], [out.opens, (x) => [x.box], "visitor signature note"], [out.payments, (x) => [x.box, x.deposit], "amount late_fee last4"], [out.drills, (x) => [x.box], "reason steps"], ...out.boxes.map((x): Hide => [(x as unknown as { joint: { id: string; name: string }[] }).joint, (o) => [o.id], "name"]));
      return out;
    });
  },

  practice,
});
