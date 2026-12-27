// Loads a file from other banks. Each entry gets its own result, so one bad entry never stops the good ones.
import { AchError, changeData, CHANGE_CODES, GL, isCredit, isNoteOnly, isPrenote, readAch, readChange, RETURN_REASON, RuleError, usd } from "@cb/engine";
import type { AchBatch, AchEntry, Cents, Day } from "@cb/engine";
import { many, one } from "../../db.ts";
import { available, canPay, DEPOSIT, post } from "../../ledger.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import { sha256 } from "../../secrets.ts";
import { addTask, blockOn } from "../../shared.ts";
import { overdraftFee } from "../../fees.ts";
import { coverFromLine, payBackLine } from "../plans/lines.ts";
import { kindStop } from "../products/guard.ts";
import { stopped } from "../checks.ts";
import { attempt } from "./common.ts";
import { park } from "./wait.ts";
import { answerIn } from "./dishonor.ts";

const ACCOUNT = /^[0-9A-Za-z-]{1,17}$/;
const NEED: Record<string, ("routing" | "account" | "code")[]> = { C01: ["account"], C02: ["routing"], C03: ["routing", "account"], C05: ["code"], C06: ["account", "code"], C07: ["routing", "account", "code"] };

export async function receiveAch(c: Ctx, content: string): Promise<object> {
  let f; try { f = readAch(content); } catch (e) { if (e instanceof AchError) throw new RuleError(`The file is not good. ${e.message}`); throw e; }
  if (f.to !== c.bank.cfg.routing) throw new RuleError("This file is for another bank.");
  const all = f.batches.flatMap((b) => b.entries.map((e) => ({ e, b })));
  const late = f.batches.find((b) => b.effective > c.day);
  if (late) throw new RuleError(`This file is for ${late.effective}. Load it on that day.`);
  const total = (credit: boolean): Cents => all.filter((x) => isCredit(x.e.code) === credit).reduce((t, x) => t + x.e.amount, 0);
  const file = await one<{ id: number }>(c.q, "insert into ach_file (way, day, hash, content, items, debit, credit) values ('in',$1,$2,$3,$4,$5,$6) on conflict (hash) do nothing returning id", [c.day, sha256(content.replaceAll("\r", "")), content, all.length, total(false), total(true)]);
  if (!file) throw new RuleError("This file was loaded before. Nothing was posted twice.");
  // Lock every account in the file first. Then nobody can empty or close one between our look and our entry.
  const traces = all.flatMap((x) => x.e.returns?.trace ?? []);
  await c.q.query("select 1 from acct where id in (select l.acct from ach_item i join line l on l.entry = i.entry and l.acct like 'A-%' where i.trace = any($1) or i.answers = any($1)) order by id for update", [traces]);
  await c.q.query("select 1 from acct where id in (select id from deposit where number = any($1) union select deposit from transfer where trace = any($2) union select deposit from ach_pull where trace = any($2)) order by id for update", [all.map((x) => x.e.account), traces]);
  let done = 0, refused = 0, waiting = 0, n = 0;
  for (const { e, b } of all) {
    n++;
    // The item is written first, because a return or a notice that we make points at it.
    await c.q.query("insert into ach_item (file, n, trace, code, account, name, amount, result, company, secc, note, got, answers) values ($1,$2,$3,$4,$5,$6,$7,'new',$8,$9,$10,$11,$12)", [file.id, n, e.trace, e.code, e.account, e.name, e.amount, b.company, b.kind, e.notes?.join(" ") ?? null, e.returns?.reason ?? null, e.returns?.trace ?? null]);
    const tried = await attempt(c, () => one_(c, file.id, n, e, b));
    const r: Result = tried.ok ? tried.value : { result: "needs a person", why: tried.why };
    // Money that cannot be placed yet waits in the unclear line, so it is never lost.
    if (r.result === "needs a person" && !r.entry && e.amount > 0) {
      const parked = await park(c, file.id, n, isCredit(e.code) ? "in" : "out", e.amount, r.why ? `${e.name}: ${r.why}` : `A received entry for ${e.name} needs a person.`, GL.fed, [e.account]);
      r.entry = parked.entry;
    }
    await c.q.query("update ach_item set result = $3, entry = $4 where file = $1 and n = $2", [file.id, n, r.result, r.entry ?? null]);
    if (/^R\d\d$/.test(r.result)) await c.q.query("insert into ach_back (file, n, reason, day) values ($1,$2,$3,$4)", [file.id, n, r.result, c.day]);
    if (r.result === "needs a person") await addTask(c, { area: "transfers", text: `A received entry for ${e.name} could not be used${r.why ? `: ${r.why}` : "."}`, who: "operations", page: "transfer-returns", about: `item-${file.id}-${n}`, whose: [e.account] });
    if (r.result === "decision") waiting++;
    else if (r.entry || ["test ok", "note only", "return used", "change noted"].includes(r.result)) done++; else refused++;
  }
  return { file: file.id, posted: done, sentBack: refused, waiting };
}

interface Result { result: string; entry?: number; why?: string }
async function one_(c: Ctx, file: number, n: number, e: AchEntry, b: AchBatch): Promise<Result> {
  if (e.bad) return { result: "needs a person", why: e.bad };
  if (e.change) return noticeIn(c, file, n, e);
  if (e.returns) return /^R[67]/.test(e.returns.reason) ? answerIn(c, file, n, e) : returnIn(c, file, n, e);
  if (e.routing !== c.bank.cfg.routing) return { result: "R13" };
  let d = await one<DepositRow>(c.q, `${DEPOSIT} where d.number = $1`, [e.account]), account = false;
  if (!d) {
    // Only letters, spaces, dashes or zeros in front are a small mistake: the digits still name one account.
    const digits = e.account.replace(/\D/g, "").replace(/^0+/, "");
    if (digits) d = await one<DepositRow>(c.q, `${DEPOSIT} where ltrim(d.number, '0') = $1`, [digits]);
    account = d !== undefined;
  }
  if (!d) return { result: "R03" };
  if (d.status !== "open") return { result: "R02" };
  if (d.type === "certificate") return { result: "R20" };
  const credit = isCredit(e.code), money = !isPrenote(e.code) && !isNoteOnly(e.code);
  // A blocked or special account sends the money back.
  if (money && ((await blockOn(c, d.id, credit ? "in" : "out")) !== null || (await kindStop(c, d, credit ? "in" : "out", credit ? "transfer-in" : "transfer-debit")) !== null)) return { result: "R16" };
  // A stop on one ACH payment (R08) or on all payments of one company (R07) sends the debit back with no fee.
  if (money && !credit) {
    const st = await stopped(c, d.id, { company: b.company, companyId: b.companyId, amount: e.amount, again: b.what.trim().toUpperCase() === "RETRY PYMT" });
    if (st) {
      // A stop on one payment is used up by that payment. A stop on a company stays until the customer takes it back.
      if (st.amount !== null) await c.q.query("update check_stop set used = true, cancelled = coalesce(cancelled, $2) where id = $1", [st.id, c.day]);
      return { result: st.amount === null ? "R07" : "R08" };
    }
  }
  // The customer's own overdraft line fills the account first, so that the payment does not bounce and costs no fee.
  if (money && !credit && available(d) < e.amount && (await coverFromLine(c, d.id, e.amount))) d = (await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [d.id]))!;
  if (money && !credit && !canPay(d, e.amount, true)) {
    // The limit does not cover this payment. A person says pay or send back before the close.
    const row = await one<{ id: number }>(c.q, "insert into ach_decision (file, n, trace, account, deposit, name, company, what, amount, day, state, reason) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'waiting','Not enough money') returning id", [file, n, e.trace, e.account, d.id, e.name, b.company, b.what, e.amount, c.day]);
    await addTask(c, { area: "products", text: `Decide on a payment of ${usd(e.amount)} from account ${d.id} today: pay it or send it back. No answer sends it back.`, due: c.day, who: "operations", page: "overdrawn", about: `ach-${row!.id}` });
    return { result: "decision" };
  }
  let entry: number | undefined;
  if (money) entry = await post(c, { kind: credit ? "transfer-in" : "transfer-debit", memo: `${b.company}: ${b.what}`, customer: d.customer }, credit ? [[GL.fed, e.amount], [d.id, -e.amount]] : [[d.id, e.amount], [GL.fed, -e.amount]]);
  if (money && !credit) await overdraftFee(c, d.id, `${b.company}: ${b.what}`);
  const code = (d.type === "checking" ? 20 : 30) + (e.code % 10), kind = code !== e.code;
  if (account || kind) await noticeOut(c, file, n, account && kind ? "C06" : account ? "C01" : "C05", { routing: c.bank.cfg.routing, account: d.number, code: (d.type === "checking" ? 20 : 30) + (credit ? 2 : 7) });
  return entry ? { result: "posted", entry } : { result: isPrenote(e.code) ? "test ok" : "note only" };
}
async function noticeOut(c: Ctx, file: number, n: number, change: string, right: { routing: string; account: string; code: number }): Promise<void> {
  await c.q.query("insert into ach_noc (way, file, n, change, data, day) values ('out',$1,$2,$3,$4,$5)", [file, n, change, changeData(change, right), c.day]);
}

/** Something that we sent came back. */
async function returnIn(c: Ctx, file: number, n: number, e: AchEntry): Promise<Result> {
  const r = e.returns!, why = RETURN_REASON[r.reason] ?? r.reason;
  const t = await one<{ id: number; deposit: string; amount: Cents; status: string; from_line: Cents }>(c.q, "select id, deposit, amount, status, from_line from transfer where trace = $1 and status in ('sent','settled') and amount = $2 for update", [r.trace, e.amount]);
  if (t) {
    const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [t.deposit]);
    await c.q.query("update transfer set status = 'returned', why = $2 where id = $1", [t.id, r.reason]);
    if (d?.status !== "open") {
      const parked = await park(c, file, n, "in", t.amount, `A transfer came back (${why}) to closed account ${t.deposit}.`, t.status === "sent" ? GL.transfersOut : GL.fed, [t.deposit]);
      await addTask(c, { area: "transfers", text: `A transfer of ${usd(t.amount)} came back to closed account ${t.deposit}. The money is in the unclear line. Book it or tell the staff.`, who: "operations", page: "transfer-returns", about: `item-${file}-${n}` });
      return { result: "posted", entry: parked.entry };
    }
    // Forced: this is the customer's own money coming home, so a block does not stop it.
    const entry = await post(c, { kind: "transfer-back", memo: `Transfer came back: ${why}`, customer: d.customer, forced: true }, [[t.status === "sent" ? GL.transfersOut : GL.fed, t.amount], [d.id, -t.amount]]);
    if (t.from_line) await payBackLine(c, d.id, t.from_line);
    return { result: "posted", entry };
  }
  const p = await one<{ id: number; deposit: string; auth: number | null; amount: Cents; status: string; hold: number | null; paid: Day | null }>(c.q, "select * from ach_pull where trace = $1 and status in ('sent','settled') and amount = $2 for update", [r.trace, e.amount]);
  if (p) {
    await c.q.query("update ach_pull set status = 'returned', why = $2 where id = $1", [p.id, r.reason]);
    if (p.auth && ["R02", "R03", "R04", "R05", "R07", "R10", "R29"].includes(r.reason)) await stopAuth(c, p.auth, why);
    if (p.status === "sent") return { result: "return used" };
    const d = (await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [p.deposit]))!;
    await c.q.query("update hold set until = $2 where id = $1 and until > $2", [p.hold, c.day]);
    if (d.status !== "open") {
      const parked = await park(c, file, n, "out", p.amount, `Money from another bank came back (${why}) to closed account ${p.deposit}.`, GL.fed, [p.deposit]);
      await addTask(c, { area: "transfers", text: `Money from another bank (${usd(p.amount)}) came back to closed account ${p.deposit}. It is in the unclear line. Collect it or book it.`, who: "operations", page: "transfer-returns", about: `item-${file}-${n}` });
      return { result: "posted", entry: parked.entry };
    }
    // Forced: the other bank takes the money back even when it was spent. The account can go below zero.
    const entry = await post(c, { kind: "transfer-back", memo: `Money taken from another bank came back: ${why}`, customer: d.customer, forced: true }, [[d.id, p.amount], [GL.fed, -p.amount]]);
    if (p.amount > d.balance || p.paid) await addTask(c, { area: "transfers", text: `Money from another bank came back after it was used (account ${d.id}). Collect it from the customer.`, who: "teller", page: "transfer-returns", about: `pull-${p.id}` });
    return { result: "posted", entry };
  }
  const a = await one<{ id: number }>(c.q, "select id from ach_auth where test_trace = $1", [r.trace]);
  if (a && e.amount === 0) { await stopAuth(c, a.id, why); return { result: "return used" }; }
  return { result: "needs a person", why: `a return (${why}) that matches nothing that we sent` };
}
async function stopAuth(c: Ctx, auth: number, why: string): Promise<void> {
  await c.q.query("update ach_auth set status = 'stopped', why = $2 where id = $1", [auth, why]);
  await c.q.query("update ach_pull set status = 'cancelled', why = $2 where auth = $1 and status = 'waiting'", [auth, why]);
  await addTask(c, { area: "transfers", text: `We cannot take money from the other bank any more (permission ${auth}). ${why}. Speak with the customer.`, who: "teller", page: "transfer-returns", about: `auth-${auth}`, whose: [(await one<{ deposit: string }>(c.q, "select deposit from ach_auth where id = $1", [auth]))?.deposit] });
}

/** The other bank says that our stored facts need a correction. We write it down, and a person must say yes before we use it. */
async function noticeIn(c: Ctx, file: number, n: number, e: AchEntry): Promise<Result> {
  const x = e.change!, fix = readChange(x.code, x.data);
  const t = await one<{ source: string; ref: number | null }>(c.q, "select source, ref from transfer where trace = $1", [x.trace]);
  const p = await one<{ auth: number | null }>(c.q, "select auth from ach_pull where trace = $1", [x.trace]);
  const a = await one<{ id: number }>(c.q, "select id from ach_auth where test_trace = $1", [x.trace]);
  const auth = p?.auth ?? a?.id;
  let target: { kind: "repeat" | "auth"; id: number; account: string; routing: string; code: number } | null = null;
  if (t?.source === "repeat" && t.ref) {
    const r = await one<{ account: string; routing: string; code: number }>(c.q, "select account, routing, code from ach_repeat where id = $1", [t.ref]);
    if (r) target = { kind: "repeat", id: t.ref, ...r };
  } else if (auth) {
    const r = await one<{ account: string; routing: string; code: number }>(c.q, "select account, routing, code from ach_auth where id = $1", [auth]);
    if (r) target = { kind: "auth", id: auth, ...r };
  }
  const need = NEED[x.code] ?? [], malformed = !need.length || need.some((k) => fix[k] === undefined) || (fix.account !== undefined && !ACCOUNT.test(fix.account));
  const newCode = fix.code === undefined || !target ? null : Math.floor(fix.code / 10) * 10 + (target.kind === "repeat" ? 2 : 7);
  const tail = (s: string | null): string => (s ? `ends in ${s.slice(-4)}` : "none");
  let used: string, task: string, link: { target: "repeat" | "auth"; id: number } | null = null;
  if (malformed) {
    used = "Not used: the new facts do not have the right form.";
    task = `A bank says: ${CHANGE_CODES[x.code] ?? x.code}, for ${e.name}. The notice was not used. Check the new account, routing and kind.`;
  } else if (!target) {
    used = "Nothing is stored for later. Tell the person who gave us the facts.";
    task = `A bank says: ${CHANGE_CODES[x.code] ?? x.code}, for ${e.name}. ${used} Please check it.`;
  } else {
    link = { target: target.kind, id: target.id };
    used = `Waits for a person to say yes. Account ${tail(target.account)} becomes ${tail(fix.account ?? target.account)}.`;
    task = `A bank says: ${CHANGE_CODES[x.code] ?? x.code}, for ${e.name}. Account ${tail(target.account)} becomes ${tail(fix.account ?? target.account)}. A person must say yes before it is used.`;
  }
  const id = (await one<{ id: number }>(c.q, "insert into ach_noc (way, file, n, change, data, day, used, target, target_id, old_account, old_routing, old_code, new_account, new_routing, new_code) values ('in',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id",
    [file, n, x.code, x.data, c.day, used, link?.target ?? null, link?.id ?? null, target?.account ?? null, target?.routing ?? null, target?.code ?? null, fix.account ?? null, fix.routing ?? null, newCode]))!.id;
  await addTask(c, { area: "transfers", text: task, who: "operations", page: "transfer-returns", about: `noc-${id}`, whose: (await many<{ deposit: string }>(c.q, "select deposit from transfer where trace = $1 union select deposit from ach_pull where trace = $1 union select deposit from ach_auth where id = $2 union select deposit from ach_repeat where id = $3", [x.trace, auth ?? null, target?.kind === "repeat" ? target.id : null])).map((r) => r.deposit) });
  return { result: "change noted" };
}
