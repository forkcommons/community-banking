// Loads a file from other banks. Each entry gets its own result, so one bad entry never stops the good ones.
import { AchError, changeData, CHANGE_CODES, GL, isCredit, isNoteOnly, isPrenote, readAch, readChange, RETURN_REASON, RuleError } from "@cb/engine";
import type { AchBatch, AchEntry, Cents, Day } from "@cb/engine";
import { one } from "../../db.ts";
import { available, DEPOSIT, post } from "../../ledger.ts";
import type { Ctx, DepositRow } from "../../ledger.ts";
import { sha256 } from "../../secrets.ts";
import { addTask, blockOn } from "../../shared.ts";
import { attempt } from "./common.ts";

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
  await c.q.query("select 1 from acct where id in (select id from deposit where number = any($1) union select deposit from transfer where trace = any($2) union select deposit from ach_pull where trace = any($2)) order by id for update", [all.map((x) => x.e.account), traces]);
  let done = 0, refused = 0, n = 0;
  for (const { e, b } of all) {
    n++;
    // The item is written first, because a return or a notice that we make points at it.
    await c.q.query("insert into ach_item (file, n, trace, code, account, name, amount, result, company, secc, note) values ($1,$2,$3,$4,$5,$6,$7,'new',$8,$9,$10)", [file.id, n, e.trace, e.code, e.account, e.name, e.amount, b.company, b.kind, e.notes?.join(" ") ?? null]);
    const tried = await attempt(c, () => one_(c, file.id, n, e, b));
    const r: Result = tried.ok ? tried.value : { result: "needs a person", why: tried.why };
    await c.q.query("update ach_item set result = $3, entry = $4 where file = $1 and n = $2", [file.id, n, r.result, r.entry ?? null]);
    if (/^R\d\d$/.test(r.result)) await c.q.query("insert into ach_back (file, n, reason, day) values ($1,$2,$3,$4)", [file.id, n, r.result, c.day]);
    if (r.result === "needs a person") await addTask(c, { area: "transfers", text: `A received entry for ${e.name} could not be used${r.why ? `: ${r.why}` : "."}`, who: "operations", page: "transfer-returns", about: `item-${file.id}-${n}` });
    if (r.entry || ["test ok", "note only", "return used", "change noted"].includes(r.result)) done++; else refused++;
  }
  return { file: file.id, posted: done, sentBack: refused };
}

interface Result { result: string; entry?: number; why?: string }
async function one_(c: Ctx, file: number, n: number, e: AchEntry, b: AchBatch): Promise<Result> {
  if (e.bad) return { result: "needs a person", why: e.bad };
  if (e.change) return noticeIn(c, file, n, e);
  if (e.returns) return returnIn(c, e);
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
  if (money && (await blockOn(c, d.id, credit ? "in" : "out")) !== null) return { result: "R16" };
  if (money && !credit && available(d) < e.amount) return { result: "R01" };
  let entry: number | undefined;
  if (money) entry = await post(c, { kind: credit ? "transfer-in" : "transfer-debit", memo: `${b.company}: ${b.what}`, customer: d.customer }, credit ? [[GL.fed, e.amount], [d.id, -e.amount]] : [[d.id, e.amount], [GL.fed, -e.amount]]);
  const code = (d.type === "checking" ? 20 : 30) + (e.code % 10), kind = code !== e.code;
  if (account || kind) await noticeOut(c, file, n, account && kind ? "C06" : account ? "C01" : "C05", { routing: c.bank.cfg.routing, account: d.number, code: (d.type === "checking" ? 20 : 30) + (credit ? 2 : 7) });
  return entry ? { result: "posted", entry } : { result: isPrenote(e.code) ? "test ok" : "note only" };
}
async function noticeOut(c: Ctx, file: number, n: number, change: string, right: { routing: string; account: string; code: number }): Promise<void> {
  await c.q.query("insert into ach_noc (way, file, n, change, data, day) values ('out',$1,$2,$3,$4,$5)", [file, n, change, changeData(change, right), c.day]);
}

/** Something that we sent came back. */
async function returnIn(c: Ctx, e: AchEntry): Promise<Result> {
  const r = e.returns!, why = RETURN_REASON[r.reason] ?? r.reason;
  const t = await one<{ id: number; deposit: string; amount: Cents; status: string }>(c.q, "select id, deposit, amount, status from transfer where trace = $1 and status in ('sent','settled') and amount = $2 for update", [r.trace, e.amount]);
  if (t) {
    const d = await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [t.deposit]);
    if (d?.status !== "open") return { result: "needs a person", why: `it came back (${why}), and the account is closed` };
    await c.q.query("update transfer set status = 'returned', why = $2 where id = $1", [t.id, r.reason]);
    // Forced: this is the customer's own money coming home, so a block does not stop it.
    const entry = await post(c, { kind: "transfer-back", memo: `Transfer came back: ${why}`, customer: d.customer, forced: true }, [[t.status === "sent" ? GL.transfersOut : GL.fed, t.amount], [d.id, -t.amount]]);
    return { result: "posted", entry };
  }
  const p = await one<{ id: number; deposit: string; auth: number | null; amount: Cents; status: string; hold: number | null; paid: Day | null }>(c.q, "select * from ach_pull where trace = $1 and status in ('sent','settled') and amount = $2 for update", [r.trace, e.amount]);
  if (p) {
    await c.q.query("update ach_pull set status = 'returned', why = $2 where id = $1", [p.id, r.reason]);
    if (p.auth && ["R02", "R03", "R04", "R05", "R07", "R10", "R29"].includes(r.reason)) await stopAuth(c, p.auth, why);
    if (p.status === "sent") return { result: "return used" };
    const d = (await one<DepositRow>(c.q, `${DEPOSIT} where d.id = $1`, [p.deposit]))!;
    await c.q.query("update hold set until = $2 where id = $1 and until > $2", [p.hold, c.day]);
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
  await addTask(c, { area: "transfers", text: `We cannot take money from the other bank any more (permission ${auth}). ${why}. Speak with the customer.`, who: "teller", page: "transfer-returns", about: `auth-${auth}` });
}

/** The other bank says that our stored facts need a correction. We use it, and a person checks it. */
async function noticeIn(c: Ctx, file: number, n: number, e: AchEntry): Promise<Result> {
  const x = e.change!, fix = readChange(x.code, x.data);
  const t = await one<{ source: string; ref: number | null }>(c.q, "select source, ref from transfer where trace = $1", [x.trace]);
  const p = await one<{ auth: number | null }>(c.q, "select auth from ach_pull where trace = $1", [x.trace]);
  const a = await one<{ id: number }>(c.q, "select id from ach_auth where test_trace = $1", [x.trace]);
  if (!t && !p && !a) return { result: "needs a person", why: "a change notice that matches nothing that we sent" };
  // A notice keeps the way of the money: pay stays pay, and a debit stays a debit.
  const code = (last: number): number | null => (fix.code === undefined ? null : Math.floor(fix.code / 10) * 10 + last);
  const auth = p?.auth ?? a?.id;
  let used = "Nothing is stored for later. Tell the person who gave us the facts.";
  const facts = Object.entries(fix).map(([k, v]) => `${k === "code" ? "kind" : k}: ${k === "account" ? `ends in ${String(v).slice(-4)}` : k === "code" ? (Number(v) < 30 ? "checking" : "savings") : v}`).join(", ");
  if (!facts) used = "We could not read the new facts.";
  else if (t?.source === "repeat") { await c.q.query("update ach_repeat set routing = coalesce($2, routing), account = coalesce($3, account), code = coalesce($4, code) where id = $1", [t.ref, fix.routing ?? null, fix.account ?? null, code(2)]); used = `Repeat payment ${t.ref} now uses ${facts}.`; }
  else if (auth) { await c.q.query("update ach_auth set routing = coalesce($2, routing), account = coalesce($3, account), code = coalesce($4, code) where id = $1", [auth, fix.routing ?? null, fix.account ?? null, code(7)]); used = `Permission ${auth} now uses ${facts}.`; }
  const id = (await one<{ id: number }>(c.q, "insert into ach_noc (way, file, n, change, data, day, used) values ('in',$1,$2,$3,$4,$5,$6) returning id", [file, n, x.code, x.data, c.day, used]))!.id;
  await addTask(c, { area: "transfers", text: `A bank says: ${CHANGE_CODES[x.code] ?? x.code}, for ${e.name}. ${used} Please check it.`, who: "operations", page: "transfer-returns", about: `noc-${id}` });
  return { result: "change noted" };
}
