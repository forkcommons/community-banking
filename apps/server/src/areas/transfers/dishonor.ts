// The two steps after a return. The sending bank can refuse a return (R61 to R70), and the bank that returned can answer
// that it was right (R71 to R77). Each step turns the money of the step before it around. No real network is connected.
import { addBusinessDays, CONTEST_REASONS, DISHONOR_REASONS, GL, RETURN_REASON, RuleError, usd } from "@cb/engine";
import type { AchEntry, Cents, Day } from "@cb/engine";
import { z } from "zod";
import { many, one } from "../../db.ts";
import type { Q } from "../../db.ts";
import { def, OFFICE } from "../../define.ts";
import { post } from "../../ledger.ts";
import type { Ctx } from "../../ledger.ts";
import { notOwn } from "../../limits.ts";
import { addDocument, addTask, finishTask } from "../../shared.ts";
import { coverFromLine, payBackLine } from "../plans/lines.ts";
import { clearWait } from "./wait.ts";
import { rule } from "./common.ts";

interface Ours { id: number; deposit: string; amount: Cents; status: string; from_line: Cents; hold: number | null }
interface Got { file: number; n: number; got: string; answers: string; amount: Cents; result: string; returned: string | null; wait_item: string | null; entry: number | null; day: Day }
const GOT = "select i.file, i.n, i.got, i.answers, i.amount, i.result, i.returned, i.wait_item, i.entry, f.day from ach_item i join ach_file f on f.id = i.file";

/** Writes the opposite of an earlier entry. Money that was still on its way to the other bank now goes from our Fed account. */
async function turnAround(c: Ctx, lines: { acct: string; amount: Cents }[], customer: string, memo: string): Promise<number> {
  const entry = await post(c, { kind: "transfer-back", memo, customer, forced: true }, lines.map((l) => [l.acct === GL.transfersOut ? GL.fed : l.acct, -l.amount]));
  const account = lines.find((l) => l.acct.startsWith("A-"))!.acct;
  if (await one(c.q, "select 1 from acct where id = $1 and balance > 0", [account])) await addTask(c, { area: "transfers", text: `Account ${account} is below zero after: ${memo}. Speak with the customer.`, who: "teller", page: "transfer-returns", about: `under-${entry}` });
  return entry;
}
/** The lines of an earlier entry and the customer, only if the account is still open. */
async function earlier(c: Ctx, entry: number): Promise<{ lines: { acct: string; amount: Cents }[]; customer: string; account: string } | null> {
  const lines = await many<{ acct: string; amount: Cents }>(c.q, "select acct, amount from line where entry = $1 order by acct", [entry]);
  const d = await one<{ id: string; customer: string }>(c.q, "select id, customer from deposit where id = any($1) and status = 'open'", [lines.map((l) => l.acct)]);
  return d ? { lines, customer: d.customer, account: d.id } : null;
}
/** Our transfer or our collection that a trace number names. */
const ours = async (c: Ctx, trace: string): Promise<(Ours & { table: "transfer" | "ach_pull" }) | undefined> => {
  const t = await one<Ours>(c.q, "select id, deposit, amount, status, from_line, null::bigint hold from transfer where trace = $1 for update", [trace]);
  if (t) return { table: "transfer", ...t };
  const p = await one<Ours>(c.q, "select id, deposit, amount, status, 0::bigint from_line, hold from ach_pull where trace = $1 for update", [trace]);
  return p ? { table: "ach_pull", ...p } : undefined;
};

/** Our own answer to a return that came to us: we refuse it, or we say that our return was right. */
async function answer(c: Ctx, x: { file: number; n: number; reason: string; why: string }, step: "dishonor" | "contest"): Promise<object> {
  const i = await one<Got>(c.q, `${GOT} where i.file = $1 and i.n = $2 for update of i`, [x.file, x.n]);
  const first = step === "dishonor";
  if (!i?.got || (first ? /^R[67]/.test(i.got) : !/^R6/.test(i.got))) throw new RuleError(first ? "There is no return like that to refuse." : "There is no refusal of our return like that to answer.");
  if (i.returned) throw new RuleError("This return was answered already.");
  // A return that matched nothing of ours, such as a second copy, is parked. It can be refused from there.
  const parked = first && !!i.wait_item;
  if (i.wait_item && !parked) throw new RuleError("The money of this entry waits for a person. Book it or send it back first.");
  if (i.amount <= 0 || (!parked && !["posted", "return used"].includes(i.result))) throw new RuleError("This entry did not move money of a transfer of ours.");
  if (x.reason === "R77" && i.got !== "R62") throw new RuleError("R77 answers only a refusal with code R62.");
  // "Within" so many banking days: the day it came is not counted.
  const days = await rule(c, first ? "dishonor-days" : "contest-days"), last = addBusinessDays(i.day, days);
  if (c.day > last) throw new RuleError(`It is too late. A bank has ${days} banking days, and the last day to do this was ${last}.`);
  if (parked) {
    const entry = await clearWait(c, i.wait_item!, GL.fed, `Return refused (${x.reason} ${RETURN_REASON[x.reason]}), entry ${x.file}-${x.n}`);
    await c.q.query("update ach_item set wait_item = null, entry = $3 where file = $1 and n = $2", [x.file, x.n, entry]);
    await finishTask(c, "transfers", `item-${x.file}-${x.n}`);
    return queue(c, x, step, null, entry);
  }
  const t = first ? await ours(c, i.answers) : undefined;
  if (first && t?.status !== "returned") throw new RuleError("The transfer that this return answered is not marked as returned.");
  const was = i.entry ? await earlier(c, i.entry) : null;
  if (i.entry && !was) throw new RuleError("The account is closed. Handle this money by hand.");
  const account = was?.account ?? t!.deposit;
  await notOwn(c.q, c.staff, { id: account });
  const customer = was?.customer ?? (await one<{ customer: string }>(c.q, "select customer from deposit where id = $1", [account]))!.customer;
  // A transfer that an overdraft line paid: the return gave the line its money back, so the line pays it again.
  if (t?.table === "transfer" && t.from_line) await coverFromLine(c, account, t.amount);
  const entry = was ? await turnAround(c, was.lines, customer, `${first ? "Return refused" : "Our return stands"} (${x.reason} ${RETURN_REASON[x.reason]})`) : null;
  // A collection that came back before its money arrived is on its way again.
  if (t) await c.q.query(`update ${t.table} set status = $2, why = null where id = $1`, [t.id, i.entry ? "settled" : "sent"]);
  return queue(c, x, step, customer, entry);
}
/** Writes down why, and puts our answer in the next returns file. */
async function queue(c: Ctx, x: { file: number; n: number; reason: string; why: string }, step: string, customer: string | null, entry: number | null): Promise<object> {
  const paper = await addDocument(c, { customer, about: `${step}-${x.file}-${x.n}`, name: "Why we answered the return", type: "text/plain", data: Buffer.from(x.why).toString("base64") });
  await c.q.query("update ach_item set returned = $3 where file = $1 and n = $2", [x.file, x.n, x.reason]);
  await c.q.query("insert into ach_back (file, n, reason, day, statement, entry) values ($1,$2,$3,$4,$5,$6)", [x.file, x.n, x.reason, c.day, paper, entry]);
  return { entry };
}

const input = (codes: readonly (readonly [string, string])[]) => z.strictObject({ file: z.number().int().positive(), n: z.number().int().positive(), reason: z.enum(codes.map((r) => r[0]) as [string, ...string[]]), why: z.string().trim().min(10, "Write why.").max(2000) });
export const dishonorCommands = {
  "ach.dishonor": def({ title: "Refuse a return that came to us", who: OFFICE, input: input(DISHONOR_REASONS),
    second: async (c, x) => {
      const i = await one<{ amount: Cents }>(c.q, "select amount from ach_item where file = $1 and n = $2", [x.file, x.n]);
      return i && i.amount > c.bank.cfg.tellerLimit ? `Refusing a return of ${usd(i.amount)} moves that money again, so a second person must say yes.` : null;
    }, run: (c, x) => answer(c, x, "dishonor") }),
  "ach.contest": def({ title: "Say that our return was right", who: OFFICE, input: input(CONTEST_REASONS), run: (c, x) => answer(c, x, "contest") }),
};

/** The other bank refused a return of ours, or answered our refusal of its return. */
export async function answerIn(c: Ctx, file: number, n: number, e: AchEntry): Promise<{ result: string; entry?: number; why?: string }> {
  const r = e.returns!, refusal = /^R6/.test(r.reason), name = RETURN_REASON[r.reason] ?? r.reason;
  const nobody = { result: "needs a person", why: `${refusal ? "a refused return" : "an answer to our refusal"} (${name}) that matches nothing that we sent` };
  if (!(refusal ? DISHONOR_REASONS : CONTEST_REASONS).some((x) => x[0] === r.reason)) return nobody;
  const again = await one(c.q, "select 1 from ach_item where answers = $1 and amount = $2 and got ~ $3 and (file, n) <> ($4, $5)", [r.trace, e.amount, refusal ? "^R6" : "^R7", file, n]);
  if (again) return nobody;
  // A refusal names the entry that we sent back. An answer names our own transfer, whose return we refused.
  const b = await one<{ entry: number | null }>(c.q, `select b.entry from ach_back b join ach_item i on i.file = b.file and i.n = b.n
    where b.sent is not null and i.amount = $2 and ${refusal ? "i.trace = $1 and b.reason !~ '^R[67]'" : "i.answers = $1 and b.reason ~ '^R6'"} for update of b`, [r.trace, e.amount]);
  if (!b) return nobody;
  const t = refusal ? undefined : await ours(c, r.trace);
  let entry: number | undefined;
  if (b.entry) {
    const was = await earlier(c, b.entry);
    if (!was) return { result: "needs a person", why: `${name}: the account is closed or the money was not on an account. Look at it by hand` };
    entry = await turnAround(c, was.lines, was.customer, `${refusal ? "The other bank refused our return" : "The other bank says its return was right"} (${r.reason} ${name})`);
  } else if (t?.table === "ach_pull" && t.status === "settled") {
    // The money of the collection arrived after we refused its return. It goes back now.
    const d = await one<{ customer: string }>(c.q, "select customer from deposit where id = $1 and status = 'open'", [t.deposit]);
    if (!d) return { result: "needs a person", why: `${name}: the account is closed` };
    // The wait on that money ends, so that it is not held back twice.
    await c.q.query("update hold set until = $2 where id = $1 and until > $2", [t.hold, c.day]);
    const customer = d.customer;
    entry = await turnAround(c, [{ acct: GL.fed, amount: t.amount }, { acct: t.deposit, amount: -t.amount }], customer, `The other bank says its return was right (${r.reason} ${name})`);
  } else if (refusal) return { result: "needs a person", why: `${name}: we sent this entry back without booking it` };
  if (t) await c.q.query(`update ${t.table} set status = 'returned', why = $2 where id = $1`, [t.id, r.reason]);
  if (t?.table === "transfer" && t.from_line && entry) await payBackLine(c, t.deposit, t.from_line);
  return entry ? { result: "posted", entry } : { result: "return used" };
}

/** What waits for an answer on the page of returns. */
interface RefuseRow { [field: string]: unknown; acct_no: string }
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
export async function dishonorReads(q: Q) {
  const list = (where: string): Promise<RefuseRow[]> => many<RefuseRow>(q, `select i.account acct_no, i.file, i.n, i.name, i.amount, i.got reason, f.day from ach_item i join ach_file f on f.id = i.file where i.returned is null and i.amount > 0 and ${where} order by i.file desc, i.n limit 50`);
  return { dishonorReasons: DISHONOR_REASONS, contestReasons: CONTEST_REASONS, toDishonor: await list("i.got ~ '^R[0-5]' and (i.wait_item is not null or i.result in ('posted','return used'))"), toContest: await list("i.got ~ '^R6' and i.wait_item is null and i.result in ('posted','return used')") };
}
