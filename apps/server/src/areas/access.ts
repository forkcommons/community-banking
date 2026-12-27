// Staff rights: who works here and what each one may do, what changed, who looked, and loans to insiders.
import { langOf, write } from "./letters/core.ts";
import { addDays, addMonths, RuleError, ruleOn, usd, yearOf } from "@cb/engine";
import type { Cents, Day, Finding } from "@cb/engine";
import { z } from "zod";
import { ADMIN, date, def, id, ROLES, text } from "../define.ts";
import type { Role } from "../define.ts";
import { loadRules, many, one } from "../db.ts";
import type { Bank } from "../db.ts";
import type { Ctx } from "../ledger.ts";
import { totals, trial } from "../ledger.ts";
import { owes } from "../loans.ts";
import { hashPassword, hide, newTotpSecret, passwordOk, sha256 } from "../secrets.ts";
import { area } from "../registry.ts";
import type { LoanLook, PracticeKit } from "../registry.ts";
import { addLetter } from "../shared.ts";
import { allInsidersOwe, boardAmount, boardSaidYes, boughtTotal, notOwn, insiderBoardFrom, insiderOwes, insidersOn, INSIDER, isInsider, needsBoard, noteChange, staffAccounts, WHAT } from "../limits.ts";

export { needsBoard };
const job = z.enum(ROLES as [Role, ...Role[]]), what = z.enum(["cash", "move", "transfer", "loan", "waive"]), sign = z.string().regex(/^[a-z][a-z0-9.-]{1,30}$/);
const amount = z.number().int().min(0).max(100_000_000_000);

interface Person { id: string; name: string; role: Role; active: boolean; off: Day | null; lock_from: Day | null; lock_to: Day | null; customer: string | null; password: string | null }
async function person(c: Ctx, staff: string): Promise<Person> {
  const s = await one<Person>(c.q, "select id, name, role, active, off, lock_from, lock_to, customer, password from staff where id = $1 and role <> 'system' for update", [staff]);
  if (!s) throw new RuleError(`There is no staff member ${staff}.`);
  return s;
}
/** The demo lets visitors enter as these people, so they stay. */
const keepDemo = (c: Ctx, staff: string): void => { if (c.bank.cfg.demo && staff.startsWith("demo-")) throw new RuleError("The demo needs this person, so that visitors can enter. Try it with a person that you added."); };
const notSelf = (c: Ctx, staff: string): void => { if (c.staff === staff) throw new RuleError("Ask another person. You cannot do this for yourself."); };
/** An institution must never be left without a manager or an admin who can work. */
async function notLast(c: Ctx, s: Person, from: Day = c.day, to: Day = "9999-12-31"): Promise<void> {
  if (s.role !== "admin" && s.role !== "manager") return;
  // All of this job are locked in the database for a moment, so that two changes at once see each other.
  const others = (await many<{ id: string; active: boolean; lock_from: Day | null; lock_to: Day | null }>(c.q, "select id, active, lock_from, lock_to from staff where role = $1 order by id for update", [s.role])).filter((o) => o.id !== s.id && o.active);
  // A day without anyone can only begin on the first day, or on the first day of another lock.
  for (const day of [from, ...others.flatMap((o) => (o.lock_from && o.lock_from > from && o.lock_from <= to ? [o.lock_from] : []))]) {
    if (!others.some((o) => !(o.lock_from && o.lock_to && o.lock_from <= day && day <= o.lock_to))) throw new RuleError(`${s.name} is the last ${s.role} who can work on ${day}. Choose other days, or add another one first.`);
  }
}
/** The person whom a change is about never says yes to it. */
const notTheirOwnYes = async (c: Ctx, staff: string): Promise<void> => { if ((await second(c))?.id === staff) throw new RuleError("A person cannot say yes to a change about themselves."); };
const endSessions = (c: Ctx, staff: string): Promise<unknown> => c.q.query("delete from session where staff = $1", [staff]);
/** The person who said yes to this command. It is empty while the command still waits. */
const second = async (c: Ctx): Promise<{ id: string; role: Role } | undefined> => one<{ id: string; role: Role }>(c.q, "select s.id, s.role from command x join staff s on s.id = x.decided_by where x.key = $1", [c.command]);

/** Every command, read and limit, made from the code, so that the list cannot be old. */
export async function rightsList(): Promise<{ commands: { id: string; title: string; who: Role[]; second: boolean; yes: Role[] }[]; reads: { path: string; who: Role[] | "all" }[] }> {
  const [{ COMMANDS }, { yesFrom }, { buildServer, READS }] = await Promise.all([import("../commands.ts"), import("../define.ts"), import("../server.ts")]);
  // The server notes each read when it is built. The practice run has no server, so it builds one that no one can reach.
  if (!READS.size) buildServer(new Map(), { web: "/nowhere" });
  return { commands: Object.entries(COMMANDS).map(([key, d]) => ({ id: key, title: d.title, who: d.who, second: !!d.second, yes: d.second ? yesFrom(d) : [] })).sort((a, b) => (a.id < b.id ? -1 : 1)), reads: [...READS].map(([path, who]) => ({ path, who })).sort((a, b) => (a.path < b.path ? -1 : 1)) };
}
/** A fingerprint of the list and of all limits. A sign-off is for this exact list. */
export async function rightsHash(q: Ctx["q"] | Bank["pool"]): Promise<string> {
  const limits = [await many(q, "select job, what, amount from job_limit order by job, what"), await many(q, "select staff, what, amount from staff_limit order by staff, what"), await many(q, "select id, role from staff where role <> 'system' and off is null order by id")];
  return sha256(JSON.stringify([await rightsList(), limits]));
}

/** Loans to insiders: how much to one, how much to all, and no better terms than others get. 12 CFR 215 and 701.21(d). */
async function insiderChecks(c: Ctx, x: LoanLook): Promise<Finding[]> {
  const insiders = await insidersOn(c, x.customer, x.id);
  if (!insiders.length) return [];
  const kind = c.bank.cfg.kind, rules = await loadRules(c.q, kind), capital = totals(await trial(c.q)).ownersMoney, out: Finding[] = [];
  const add = (rid: string, ok: boolean, now: string, limit: string): void => { const r = ruleOn(rules, rid, kind, c.day)!; out.push({ id: rid, name: r.name, plain: r.plain, now, limit, status: ok ? "pass" : "fail", cite: r.cite, url: r.url }); };
  if (kind !== "cu") {
    let most = 0;
    for (const who of insiders) most = Math.max(most, await insiderOwes(c, who, x.id));
    const one_ = most + x.ownPart, all = (await allInsidersOwe(c, x.id)) + x.ownPart;
    const top = (rid: string): Cents => Math.floor((capital * Number(ruleOn(rules, rid, kind, c.day)!.value)) / 100);
    add("insider-one", one_ <= top("insider-one"), usd(one_), usd(top("insider-one")));
    add("insider-all", all <= top("insider-all"), usd(all), usd(top("insider-all")));
  }
  // Rate, fee and late charge are compared with those of others: the same kind of borrower and about the same number of months.
  const borrowerKind = (await one<{ kind: string }>(c.q, "select kind from customer where id = $1", [x.customer]))!.kind;
  const MONTHS = "((extract(year from age((l.terms->>'ends')::date, (l.terms->>'start')::date)) * 12) + extract(month from age((l.terms->>'ends')::date, (l.terms->>'start')::date)))::int";
  const line = x.line ?? (x.id ? await one<{ kind: string; months: number; lateFee: Cents }>(c.q, `select l.kind, ${MONTHS} months, (l.terms->>'lateFee')::bigint "lateFee" from credit_line l where l.id = $1`, [x.id]) : undefined);
  const loan = line || !x.id ? undefined : await one<{ count: number; fee: Cents; lateFee: Cents; amount: Cents }>(c.q, `select (terms->>'count')::int count, fee, (terms->>'lateFee')::bigint "lateFee", (terms->>'principal')::bigint amount from loan where id = $1`, [x.id]);
  const months = line?.months ?? x.count ?? loan?.count ?? null, fee = loan?.fee ?? x.fee ?? 0, amount = loan?.amount ?? x.amount ?? x.ownPart, lateFee = line?.lateFee ?? loan?.lateFee ?? x.lateFee;
  const low = Math.ceil((months ?? 0) * 0.75), high = Math.floor((months ?? 100_000) * 1.25), peers = `${line ? "credit lines of the same kind" : "loans"} to others: ${borrowerKind}, ${low} to ${high} months`;
  const best = (await one<{ rate: string | null; fee: string | null; late: Cents | null }>(c.q, line
    ? `select min(coalesce(l.state->>'rate', l.terms->>'rate')::numeric)::text rate, null fee, min((l.terms->>'lateFee')::bigint)::bigint late from credit_line l join customer c on c.id = l.customer
      where l.status in ('open','closed') and not ${INSIDER} and l.id is distinct from $1 and c.kind = $2 and ${MONTHS} between $3 and $4 and l.kind = $5`
    : `select min(coalesce(l.state->>'rate', l.terms->>'rate')::numeric)::text rate, min(l.fee::numeric / (l.terms->>'principal')::numeric)::text fee, min((l.terms->>'lateFee')::bigint)::bigint late from loan l join customer c on c.id = l.customer
      where l.status in ('approved','active','paid') and not ${INSIDER} and l.id is distinct from $1 and c.kind = $2 and (l.terms->>'count')::int between $3 and $4`,
    [x.id ?? null, borrowerKind, low, high, ...(line ? [line.kind] : [])]))!;
  if (best.rate === null) {
    add("insider-terms", true, `${x.rate}%`, `there are no ${peers}, so a written reason and a board yes are needed`);
    out.at(-1)!.status = "watch";
    return out;
  }
  // A change of the rate is tested on the rate only: it does not touch the fee or the late charge.
  const feeOk = x.rateOnly || best.fee === null || fee / amount >= Number(best.fee) - 1e-9, lateOk = x.rateOnly || best.late === null || lateFee === undefined || lateFee >= best.late;
  const now = [`${x.rate}%`, ...(line ? [] : [`fee ${usd(fee)}`]), ...(lateFee === undefined ? [] : [`late charge ${usd(lateFee)}`])].join(", ");
  const limit = [`not below ${Number(best.rate)}%`, ...(best.fee === null ? [] : [`a fee of ${(Number(best.fee) * 100).toFixed(2)}% of the loan`]), ...(best.late === null ? [] : [`a late charge of ${usd(best.late)}`])].join(", ");
  add("insider-terms", Number(x.rate) >= Number(best.rate) && feeOk && lateOk, now, `${limit}: the lowest of ${peers}`);
  return out;
}

export default area({ id: "access",
  tables: [["change", "n"], ["change_review", "day"], ["job_limit", "job, what"], ["staff_limit", "staff, what"], ["loan_vote", "loan, \"by\""], ["board_yes", "about, \"by\""], ["rights_sign", "year, \"by\""], ["look_review", "day"]],
  sequences: ["change_n_seq"],
  loanChecks: insiderChecks,
  // Every line of money on an account or a loan, whatever command writes it. Night work is free. A transfer file has its own second person.
  look: async (c, x) => {
    if (c.staff === "system" || !c.command || (x.what !== "in" && x.what !== "out" && x.what !== "loan")) return;
    const type = (await one<{ type: string }>(c.q, "select type from command where key = $1", [c.command]))?.type;
    if (type !== "day.close" && type !== "ach.receive") await notOwn(c.q, c.staff, { id: x.what === "loan" ? x.loan : x.deposit.id });
  },
  commands: {
    "staff.off": def({
      title: "Turn a staff member off", who: ["manager", "admin"], input: z.strictObject({ staff: sign, why: text }),
      run: async (c, x) => {
        const s = await person(c, x.staff);
        notSelf(c, s.id); keepDemo(c, s.id);
        if (s.off) throw new RuleError("This person is turned off already.");
        await notLast(c, s);
        await c.q.query("update staff set active = false, off = $2, code_for = null where id = $1", [s.id, c.day]);
        await endSessions(c, s.id);
        await noteChange(c, "staff", s.id, "turned off", "no", `yes: ${x.why}`);
        return { staff: s.id };
      },
    }),
    "staff.on": def({
      title: "Turn a staff member on again", who: ["manager", "admin"], input: z.strictObject({ staff: sign }), second: () => "Turning a person on again needs a second person.",
      run: async (c, x) => {
        const s = await person(c, x.staff);
        notSelf(c, s.id);
        await notTheirOwnYes(c, s.id);
        if (!s.off) throw new RuleError("This person is not turned off.");
        // A person who never signed in goes back to waiting for a second person.
        await c.q.query(`update staff set off = null, failed = 0, locked_until = null, active = not exists (select 1 from command where type = 'staff.add' and status = 'done' and input->>'id' = $1)
          or exists (select 1 from command where type = 'staff.start' and status = 'done' and input->>'staff' = $1) where id = $1`, [s.id]);
        await noteChange(c, "staff", s.id, "turned off", "yes", "no");
        return { staff: s.id };
      },
    }),
    "staff.job": def({
      title: "Change a staff member's job", who: ADMIN, input: z.strictObject({ staff: sign, role: job }), second: () => "A new job needs a second person.",
      run: async (c, x) => {
        const s = await person(c, x.staff);
        notSelf(c, s.id); keepDemo(c, s.id);
        await notTheirOwnYes(c, s.id);
        if (s.role === x.role) throw new RuleError("This person has that job already.");
        await notLast(c, s);
        await c.q.query("update staff set role = $2 where id = $1", [s.id, x.role]);
        // Limits that were set for this person belonged to the old job.
        await c.q.query("delete from staff_limit where staff = $1", [s.id]);
        await endSessions(c, s.id);
        await noteChange(c, "staff", s.id, "job", s.role, x.role);
        return { staff: s.id };
      },
    }),
    "staff.lock": def({
      title: "Lock a staff member for a vacation", who: ["manager", "admin"], input: z.strictObject({ staff: sign, from: date, to: date }),
      second: async (c, x) => ((await one(c.q, "select 1 from staff where id = $1 and lock_to >= $2", [x.staff, c.day])) ? "This person has a lock already. Changing it needs a second person." : null),
      run: async (c, x) => {
        const s = await person(c, x.staff);
        notSelf(c, s.id); keepDemo(c, s.id);
        if (x.to < x.from || x.to < c.day) throw new RuleError("The last day must be today or later, and not before the first day.");
        await notTheirOwnYes(c, s.id);
        await notLast(c, s, x.from > c.day ? x.from : c.day, x.to);
        await c.q.query("update staff set lock_from = $2, lock_to = $3 where id = $1", [s.id, x.from, x.to]);
        if (x.from <= c.day) await endSessions(c, s.id);
        await noteChange(c, "staff", s.id, "vacation lock", s.lock_from ? `${s.lock_from} to ${s.lock_to}` : null, `${x.from} to ${x.to}`);
        return { staff: s.id };
      },
    }),
    "staff.unlock": def({
      title: "Take a vacation lock away", who: ["manager", "admin"], input: z.strictObject({ staff: sign }), second: () => "Ending a lock early needs a second person.",
      run: async (c, x) => {
        const s = await person(c, x.staff);
        notSelf(c, s.id);
        await notTheirOwnYes(c, s.id);
        if (!s.lock_from) throw new RuleError("This person has no lock.");
        await c.q.query("update staff set lock_from = null, lock_to = null where id = $1", [s.id]);
        await noteChange(c, "staff", s.id, "vacation lock", `${s.lock_from} to ${s.lock_to}`, null);
        return { staff: s.id };
      },
    }),
    "staff.password": def({
      title: "Change your own password", who: [...ROLES], hide: () => ({ old: "(hidden)", password: "(hidden)" }),
      input: z.strictObject({ old: z.string().max(200), password: z.string().min(12, "Use at least 12 letters.").max(200) }),
      run: async (c, x) => {
        const tries = (await one<{ n: number }>(c.q, "select count(*) n from command where type = 'staff.password' and status = 'refused' and made_by = $1 and made_at > now() - interval '15 minutes'", [c.staff]))!.n;
        if (tries >= 5) throw new RuleError("Too many wrong tries. Wait 15 minutes.");
        const s = await person(c, c.staff);
        if (!s.password) throw new RuleError("You sign in without a password here, so there is none to change.");
        if (!(await passwordOk(x.old, s.password))) throw new RuleError("The old password is wrong.");
        if (x.old === x.password) throw new RuleError("Choose a new password. It must not be the old one.");
        await c.q.query("update staff set password = $2, must_change = false where id = $1", [s.id, hashPassword(x.password)]);
        await noteChange(c, "staff", s.id, "password", "old", "new");
        return { staff: s.id };
      },
    }),
    "staff.phone": def({
      title: "Give a new phone code", who: ADMIN, input: z.strictObject({ staff: sign }), second: () => "A new phone code needs a second person. Only that person can see the code.",
      run: async (c, x) => {
        const s = await person(c, x.staff);
        if (!s.active || !s.password) throw new RuleError("Only a person who signs in with a password can get a new phone code.");
        const by = await second(c);
        if (by?.id === s.id) throw new RuleError("A person cannot say yes to their own new phone code.");
        await c.q.query("update staff set totp = $2, totp_step = 0, code_for = $3 where id = $1", [s.id, hide(newTotpSecret()), by?.id ?? null]);
        await endSessions(c, s.id);
        await noteChange(c, "staff", s.id, "phone code", "old", "new");
        return { staff: s.id };
      },
    }),
    "staff.link": def({
      title: "Say which customer a staff member is", who: ADMIN, input: z.strictObject({ staff: sign, customer: id.nullable() }), second: () => "Linking a staff member to a customer needs a second person.",
      run: async (c, x) => {
        const s = await person(c, x.staff);
        notSelf(c, s.id);
        if ((await second(c))?.id === s.id) throw new RuleError("A person cannot say yes to their own link.");
        if (x.customer && !(await one(c.q, "select 1 from customer where id = $1", [x.customer]))) throw new RuleError(`There is no customer ${x.customer}.`);
        await c.q.query("update staff set customer = $2 where id = $1", [s.id, x.customer]);
        await noteChange(c, "staff", s.id, "own customer number", s.customer, x.customer);
        return { staff: s.id };
      },
    }),
    "limit.set": def({
      title: "Set the limit of one person", who: ADMIN, yes: ["manager", "board"], input: z.strictObject({ staff: sign, what, amount: amount.nullable() }), second: () => "A limit needs a manager to say yes.",
      run: async (c, x) => {
        const s = await person(c, x.staff);
        notSelf(c, s.id);
        const by = await second(c);
        if (by?.id === s.id) throw new RuleError("No one can say yes to their own limit.");
        const jobs = (await one<{ amount: Cents }>(c.q, "select amount from job_limit where job = $1 and what = $2", [s.role, x.what]))?.amount ?? (x.what === "cash" || x.what === "transfer" ? c.bank.cfg.tellerLimit : 0);
        const now = (await one<{ amount: Cents }>(c.q, "select amount from staff_limit where staff = $1 and what = $2", [s.id, x.what]))?.amount ?? jobs;
        // A manager's higher limit is for the board, so that managers cannot raise each other.
        const board = s.role === "manager" && (x.amount ?? jobs) > now;
        if (by && by.role !== (board ? "board" : "manager") && !(by.role === "board" && s.role === "manager")) throw new RuleError(board ? "A board member must say yes to a higher limit of a manager." : "A manager must say yes to this limit.");
        const old = (await one<{ amount: Cents }>(c.q, "select amount from staff_limit where staff = $1 and what = $2", [s.id, x.what]))?.amount;
        if (x.amount === null) await c.q.query("delete from staff_limit where staff = $1 and what = $2", [s.id, x.what]);
        else await c.q.query("insert into staff_limit values ($1,$2,$3) on conflict (staff, what) do update set amount = excluded.amount", [s.id, x.what, x.amount]);
        await noteChange(c, "limit of a person", s.id, WHAT[x.what], old === undefined ? "as the job" : usd(old), x.amount === null ? "as the job" : usd(x.amount));
        return { staff: s.id };
      },
    }),
    // A limit that managers or the board live under is for the board to change, so that no one raises their own.
    "job.limit": def({
      title: "Set the limit of a job", who: ADMIN, yes: ["manager", "board"], input: z.strictObject({ job: z.union([job, z.literal("board")]), what, amount }), second: () => "A limit needs a second person.",
      run: async (c, x) => {
        const by = await second(c);
        if (by && (x.job === "manager" || x.job === "board" ? by.role !== "board" : by.role !== "manager")) throw new RuleError(x.job === "manager" || x.job === "board" ? "A board member must say yes to this limit." : "A manager must say yes to this limit.");
        if (x.job === "board" && x.what !== "loan") throw new RuleError("The board votes only on loans.");
        const old = (await one<{ amount: Cents }>(c.q, "select amount from job_limit where job = $1 and what = $2", [x.job, x.what]))?.amount;
        await c.q.query("insert into job_limit values ($1,$2,$3) on conflict (job, what) do update set amount = excluded.amount", [x.job, x.what, x.amount]);
        await noteChange(c, "limit of a job", x.job, WHAT[x.what], old === undefined ? null : usd(old), usd(x.amount));
        return { job: x.job };
      },
    }),
    "loan.vote": def({
      title: "Say yes in the loan committee", who: ["manager"], input: z.strictObject({ loan: z.string().trim().min(1).max(60) }),
      run: async (c, x) => {
        // A higher limit of an open line is voted on as "R-00001 limit 500000".
        const raise = /^(R-\d+) limit \d+$/.exec(x.loan)?.[1];
        const l = await one<{ status: string; asked_by: string | null }>(c.q, raise ? "select 'asked' status, null asked_by from credit_line where id = $1 and status = 'open'" : "select status, asked_by from loan where id = $1 union all select status, asked_by from credit_line where id = $1 union all select 'asked', null from bought where id = $1 and status = 'offered'", [raise ?? x.loan]);
        if (l?.status !== "asked") throw new RuleError("There is no application that waits with that number.");
        if (l.asked_by === c.staff) throw new RuleError("You wrote this application, so you have no vote.");
        await c.q.query("insert into loan_vote values ($1,$2,$3) on conflict do nothing", [x.loan, c.staff, c.day]);
        return { loan: x.loan };
      },
    }),
    "board.yes": def({
      title: "Say yes for the board", who: ["board"], input: z.strictObject({ about: z.string().trim().min(1).max(60) }),
      run: async (c, x) => {
        const rate = /^(L-\d+) rate \d+(\.\d+)?$/.exec(x.about)?.[1];
        if (/^L-/.test(x.about) && !(await one(c.q, "select 1 from loan where id = $1 and status = any($2)", [rate ?? x.about, rate ? ["asked", "approved", "active"] : ["asked"]]))) throw new RuleError("There is no application that waits with that number.");
        // A new yes for an open line renews the board's approval, which lasts 14 months for an insider.
        const line = /^(R-\d+)( limit \d+)?$/.exec(x.about);
        if (/^R-/.test(x.about) && !(line && (await one(c.q, "select 1 from credit_line where id = $1 and status = any($2)", [line[1], line[2] ? ["open"] : ["asked", "open"]])))) throw new RuleError("There is no application that waits with that number.");
        await c.q.query("insert into board_yes values ($1,$2,$3) on conflict (about, \"by\") do update set day = excluded.day", [x.about, c.day, c.staff]);
        return { about: x.about };
      },
    }),
    "change.review": def({
      title: "Mark a day of changes as looked at", who: ["manager", "compliance"], input: z.strictObject({ day: date }),
      run: async (c, x) => {
        if (x.day >= c.day) throw new RuleError("Look at a day after it is over.");
        if (await one(c.q, `select 1 from change where day = $1 and (who = $2 or second = $2 or (what in ('staff','limit of a person') and id = $2) or (what = 'limit of a job' and id = (select role from staff where id = $2)))`, [x.day, c.staff])) throw new RuleError("A change on that day is yours, or about you, so another person must look at it.");
        if (!(await c.q.query("insert into change_review values ($1,$2,$3) on conflict do nothing", [x.day, c.staff, c.day])).rowCount) throw new RuleError("That day was looked at already.");
        return { day: x.day };
      },
    }),
    "looks.review": def({
      title: "Mark the weekly list of looks as read", who: ["manager"], input: z.strictObject({ note: text.optional() }),
      run: async (c, x) => { await c.q.query("insert into look_review values ($1,$2,$3) on conflict (day) do update set \"by\" = excluded.\"by\", note = excluded.note", [c.day, c.staff, x.note ?? null]); return { day: c.day }; },
    }),
    "rights.sign": def({
      title: "Sign the list of who can do what", who: ["manager", "board"], input: z.strictObject({}),
      run: async (c) => {
        const me = await person(c, c.staff);
        await c.q.query("insert into rights_sign values ($1,$2,$3,$4,$5) on conflict (year, \"by\") do update set day = excluded.day, hash = excluded.hash, role = excluded.role", [yearOf(c.day), me.id, me.role, c.day, await rightsHash(c.q)]);
        return { year: yearOf(c.day) };
      },
    }),
    "cert.end": def({
      title: "Choose what happens when a certificate ends", who: ["teller", "lender", "manager"], input: z.strictObject({ deposit: id, choice: z.enum(["renew", "move", "wait"]), to: id.optional() }),
      run: async (c, x) => {
        const d = await one<{ customer: string; type: string; status: string; matures: Day | null; term_start: Day | null }>(c.q, "select d.customer, p.type, d.status, d.matures, d.term_start from deposit d join product p on p.id = d.product where d.id = $1 for update of d", [x.deposit]);
        if (d?.type !== "certificate" || d.status !== "open") throw new RuleError("Choose an open certificate.");
        if (d.matures && d.term_start && d.term_start >= d.matures) throw new RuleError("This certificate ended and waits. Close it to pay out the money.");
        if (x.choice === "move" && !(x.to && (await one(c.q, "select 1 from deposit d join product p on p.id = d.product where d.id = $1 and d.customer = $2 and d.status = 'open' and p.type <> 'certificate'", [x.to, d.customer])))) throw new RuleError("Choose a checking or savings account of the same owner for the money.");
        await c.q.query("update deposit set at_end = $2, end_to = $3 where id = $1", [x.deposit, x.choice, x.choice === "move" ? x.to : null]);
        return { deposit: x.deposit };
      },
    }),
  },
  reads: (t) => {
    t.read("access", ["manager", "admin", "auditor", "compliance", "board"], async (b) => ({
      staff: await many(b.pool, "select s.id, s.name, s.role, s.active, s.off, s.lock_from, s.lock_to, s.customer, s.password is not null has_password from staff s where s.role <> 'system' order by s.id"),
      jobLimits: await many(b.pool, "select job, what, amount from job_limit order by job, what"), staffLimits: await many(b.pool, "select staff, what, amount from staff_limit order by staff, what"),
      tellerLimit: b.cfg.tellerLimit, what: WHAT,
    }));
    t.read("access/rights", ["manager", "board", "auditor", "compliance", "admin"], async (b) => {
      const year = yearOf(await t.today(b)), hash = await rightsHash(b.pool);
      return { year, ...(await rightsList()), signed: (await many<{ by: string; role: string; day: Day; hash: string }>(b.pool, "select \"by\", role, day, hash from rights_sign where year = $1 order by day", [year])).map((s) => ({ by: s.by, role: s.role, day: s.day, current: s.hash === hash })) };
    });
    t.read("access/changes", ["manager", "compliance", "auditor"], async (b, w, { query }) => {
      await t.log(b, w.id, "looked at changed details", query["day"] ?? null);
      return { days: await many(b.pool, "select c.day, count(*) changes, r.\"by\" reviewed, r.on_day from change c left join change_review r on r.day = c.day group by c.day, r.\"by\", r.on_day order by c.day desc limit 60"),
        rows: await many(b.pool, "select n, what, id, field, old, new, day, who, second from change where day = coalesce($1::date, (select max(day) from change)) order by n limit 500", [/^\d{4}-\d\d-\d\d$/.test(query["day"] ?? "") ? query["day"] : null]) };
    });
    t.read("access/looks", ["manager", "compliance", "auditor"], async (b, w) => {
      await t.log(b, w.id, "looked at the list of looks");
      // The look log keeps the time of the computer, so the week is a week of that clock.
      const week = "at > now() - interval '7 days' and staff is not null";
      return {
        people: await many(b.pool, `select staff, count(*) filter (where what like 'looked at a %' and what <> 'looked at a list') opened, count(*) filter (where what = 'looked at a list') lists, count(*) filter (where what = 'opened a staff account') staff_accounts, count(*) filter (where what like 'took %') downloads from log where ${week} group by staff order by 4 desc, 2 desc, staff`),
        unusual: await many(b.pool, `select at, staff, what, about from log where ${week} and (what in ('opened a staff account','sign-in failed','saw a new phone code','took a full copy of all data')) order by id desc limit 100`),
        reviews: await many(b.pool, "select day, \"by\", note from look_review order by day desc limit 10"),
      };
    });
    t.read("access/loans", ["manager", "lender", "board", "auditor"], async (b, w) => {
      const q = await b.pool.connect();
      let out: object;
      try {
        const c: Ctx = { q, bank: b, day: (await one<{ day: Day }>(q, "select day from bank_day"))!.day, staff: w.id, command: null }, rows: object[] = [];
        for (const l of await many<{ id: string; customer: string; borrower: string; purpose: string; own_part: Cents; rate: string }>(q, "select l.id, l.customer, c.name borrower, l.purpose, l.own_part, l.terms->>'rate' rate from loan l join customer c on c.id = l.customer where l.status = 'asked' order by l.id")) {
          const board = await needsBoard(c, l);
          const votes = (await many<{ by: string }>(q, "select \"by\" from loan_vote where loan = $1 order by 1", [l.id])).map((v) => v.by), yes = (await many<{ by: string }>(q, "select \"by\" from board_yes where about = $1 order by 1", [l.id])).map((v) => v.by);
          rows.push({ ...l, insider: await isInsider(c, l.customer), board, boardDone: board ? await boardSaidYes(c, l.id) : false, votes, yes });
        }
        for (const l of await many<{ id: string; customer: string; borrower: string; purpose: string; own_part: Cents; rate: string }>(q, "select l.id, l.customer, c.name borrower, l.purpose, (l.terms->>'limit')::bigint own_part, l.terms->>'rate' rate from credit_line l join customer c on c.id = l.customer where l.status = 'asked' order by l.id")) {
          const board = await needsBoard(c, l);
          const votes = (await many<{ by: string }>(q, "select \"by\" from loan_vote where loan = $1 order by 1", [l.id])).map((v) => v.by), yes = (await many<{ by: string }>(q, "select \"by\" from board_yes where about = $1 order by 1", [l.id])).map((v) => v.by);
          rows.push({ ...l, insider: await isInsider(c, l.customer), board, boardDone: board ? await boardSaidYes(c, l.id) : false, votes, yes });
        }
        for (const p of await many<{ id: string; borrower: string; purpose: string; amount: Cents; rate: string }>(q, "select id, borrower, purpose, amount, rate from bought where status = 'offered' order by id")) {
          const total = await boughtTotal(q, p), top = await boardAmount(c), board = total > top ? "With this part the borrower is above the amount where the board votes." : null;
          const votes = (await many<{ by: string }>(q, "select \"by\" from loan_vote where loan = $1 order by 1", [p.id])).map((v) => v.by), yes = (await many<{ by: string }>(q, "select \"by\" from board_yes where about = $1 order by 1", [p.id])).map((v) => v.by);
          rows.push({ id: p.id, borrower: p.borrower, purpose: p.purpose, own_part: p.amount, rate: p.rate, insider: false, board, boardDone: board ? await boardSaidYes(c, p.id) : false, votes, yes, bought: true });
        }
        out = { rows, boardAmount: await boardAmount(c), insiderFrom: await insiderBoardFrom(c) };
      } finally { q.release(); }
      // Only after the one connection is free again, so that many readers cannot wait for each other.
      await t.log(b, w.id, "looked at a list", "loans that wait");
      await t.hide(b, w, [(out! as { rows: object[] }).rows, (x) => [x.id, x.customer], "borrower purpose own_part rate"]);
      return out;
    });
    t.read("access/certificate/:id", ["teller", "lender", "manager", "operations", "compliance", "auditor"], async (b, w, { params, query }) => (await t.staffGate(b, w, (await many<{ c: string }>(b.pool, "select customer c from deposit where id = $1 union select customer from deposit_owner where deposit = $1", [params["id"]])).map((x) => x.c), query, `certificate ${params["id"]}`), {
      ...t.need(await one(b.pool, "select d.opened, d.term_start, d.matures, d.at_end, d.end_to, d.customer from deposit d join product p on p.id = d.product where d.id = $1 and p.type = 'certificate'", [params["id"]]), "certificate"),
      terms: await many(b.pool, "select from_day, rate from deposit_term where deposit = $1 order by from_day desc", [params["id"]]),
      others: await many(b.pool, "select d.id, p.name from deposit d join product p on p.id = d.product where d.customer = (select customer from deposit where id = $1) and d.status = 'open' and p.type <> 'certificate' order by d.id", [params["id"]]),
    }));
  },
  reports: {
    "insider-loans": { title: "Loans to insiders", who: ["manager", "compliance", "auditor", "board"], run: async (q) => {
      const rows = await many<{ id: string; name: string; purpose: string; status: string; rate: string; amount: Cents; asked: Day; board: number }>(q, `select l.id, c.name, l.purpose, l.status, l.terms->>'rate' rate, l.own_part amount, l.asked, (select count(*) from board_yes y where y.about = l.id) board from loan l join customer c on c.id = l.customer where l.status in ('asked','approved','active') and (${INSIDER} or exists (select 1 from app_party a join customer c on c.id = a.customer where a.loan = l.id and ${INSIDER}))
        union all select l.id, c.name, l.purpose, l.status, l.terms->>'rate', coalesce(l.state->>'limit', l.terms->>'limit')::bigint, l.asked, (select count(*) from board_yes y where y.about = l.id) from credit_line l join customer c on c.id = l.customer where l.status in ('asked','open') and (${INSIDER} or exists (select 1 from app_party a join customer c on c.id = a.customer where a.loan = l.id and ${INSIDER})) order by 2, 1`);
      return { title: "Loans to insiders", note: "Insiders are directors, officers and large owners, and everyone who counts together with them. The amount is our part of the loan when it was made, or the limit of a credit line.", heads: ["Loan", "Borrower", "For", "State", "Rate", "$Our part", "Asked on", "Board yes votes"], rows: rows.map((r) => [r.id, r.name, r.purpose, r.status, `${r.rate}%`, r.amount, r.asked, r.board]) };
    } },
    "insider-activity": { title: "Activity on staff and insider accounts", who: ["manager", "compliance", "auditor"], run: async (q, _b, from, to) => {
      const staff = new Set((await staffAccounts(q)).map((x) => x.id));
      const insiders = (await many<{ id: string }>(q, `select c.id from customer c where ${INSIDER}`)).map((x) => x.id);
      const rows = await many<{ day: Day; customer: string; name: string; account: string; memo: string; amount: Cents; made_by: string | null }>(q, `with x as (select id from customer where id = any($1))
        select e.day, c.id customer, c.name, l.acct account, e.memo, (case when l.acct like 'L-%' or l.acct like 'R-%' then l.amount else -l.amount end)::bigint amount, m.made_by from entry e join line l on l.entry = e.id
        join (select id, customer from deposit union all select id, customer from credits) a on a.id = l.acct join customer c on c.id = a.customer left join command m on m.key = e.command
        where c.id in (select id from x) and e.day between $2 and $3 and e.kind not in ('deposit-interest','loan-interest') order by e.day, e.id limit 2000`, [[...staff, ...insiders], from, to]);
      return { title: "Activity on staff and insider accounts", note: "Every movement of money on these accounts, loans and credit lines in the period. A plus amount makes an account balance larger, or a debt larger.", heads: ["Day", "Customer", "Name", "Why on this list", "Account or loan", "What", "$Amount", "Who did it"], rows: rows.map((r) => [r.day, r.customer, r.name, [staff.has(r.customer) ? "staff" : "", insiders.includes(r.customer) ? "insider" : ""].filter(Boolean).join(" and "), r.account, r.memo, r.amount, r.made_by ?? "the program"]) };
    } },
    "changed-details": { title: "Changed details", who: ["manager", "compliance", "auditor"], run: async (q, _b, from, to) => {
      const rows = await many<{ day: Day; what: string; id: string; field: string; old: string | null; new: string | null; who: string | null; second: string | null; reviewed: string | null }>(q, "select c.day, c.what, c.id, c.field, c.old, c.new, c.who, c.second, r.\"by\" reviewed from change c left join change_review r on r.day = c.day where c.day between $1 and $2 order by c.n", [from, to]);
      return { title: "Changed details", note: "Every change of a customer's details, a limit, a rate or a staff member.", heads: ["Day", "Kind", "Of", "Detail", "Before", "After", "Who", "Second person", "Looked at by"], rows: rows.map((r) => [r.day, r.what, r.id, r.field, r.old, r.new, r.who, r.second, r.reviewed]) };
    } },
  },
  // 30 days before a certificate ends, the owner gets a letter. 12 CFR 1030.5(b); 12 CFR 707.5(b) for credit unions.
  night: async (c, n) => {
    const kind = c.bank.cfg.kind, days = Number(ruleOn(await loadRules(c.q, kind), "cd-notice", kind, c.day)!.value);
    const due = await many<{ id: string; customer: string; name: string; months: number; penalty_days: number; min_balance: Cents; matures: Day; at_end: string; end_to: string | null; rate: string | null }>(c.q, `select d.id, d.customer, p.name, p.months, p.penalty_days, p.min_balance, d.matures, d.at_end, d.end_to,
      (select r.rate from product_rate r where r.product = p.id and r.from_day <= $1 order by r.from_day desc limit 1) rate
      from deposit d join product p on p.id = d.product where p.type = 'certificate' and d.status = 'open' and d.matures > $1 and d.matures <= $2
      and not exists (select 1 from letter l where l.kind = 'certificate-end' and l.about = d.id and l.day >= d.matures - 90) order by d.id`, [n.next, addDays(n.next, days)]);
    for (const d of due) {
      const until = addMonths(d.matures, d.months);
      const lang = await langOf(c.q, d.customer);
      const thenEs = d.at_end === "move" ? [
        `Usted eligió que termine. Termina el ${d.matures}. Entonces pasamos el dinero y el interés a su cuenta ${d.end_to}.`,
        "Si esa cuenta no puede recibir el dinero ese día, el dinero espera, sin penalidad y sin interés.",
      ] : d.at_end === "wait" ? [
        `Usted eligió que termine. Termina el ${d.matures}. Entonces el dinero espera por usted, sin penalidad. No se paga interés mientras espera.`,
      ] : [
        `Si usted no hace nada, empieza otra vez el ${d.matures} por ${d.months} meses. El nuevo termina entonces el ${until}.`,
        `La tasa de interés y el rendimiento anual del nuevo certificado no se han decidido. Se fijan el ${d.matures}. La tasa de hoy para uno nuevo es ${d.rate}%. Para saber la tasa nueva, llame al 303-555-0100.`,
        `Las otras condiciones siguen iguales: una penalidad por retiro anticipado de ${d.penalty_days} días de interés, y al menos ${usd(d.min_balance)} para abrirlo.`,
        "Usted puede elegir que termine. Entonces pasamos el dinero a su cuenta de cheques o de ahorros, o espera sin penalidad y sin interés.",
        "Si empieza otra vez, tiene 10 días para cerrarlo y sacar el dinero sin penalidad.",
      ];
      const then = d.at_end === "move" ? [
        `You chose that it stops. It stops on ${d.matures}. Then we move the money and the interest to your account ${d.end_to}.`,
        "If that account cannot take the money on that day, the money waits, with no penalty and no interest.",
      ] : d.at_end === "wait" ? [
        `You chose that it stops. It stops on ${d.matures}. Then the money waits for you, with no penalty. No interest is paid while it waits.`,
      ] : [
        `If you do nothing, it starts again on ${d.matures} for ${d.months} months. The new one then ends on ${until}.`,
        `The interest rate and the yearly yield for the new certificate are not decided yet. They are set on ${d.matures}. Today's rate for a new one is ${d.rate}%. To learn the new rate, call 303-555-0100.`,
        `The other terms stay the same: an early penalty of ${d.penalty_days} days of interest, and at least ${usd(d.min_balance)} to open.`,
        "You can choose that it stops. Then we move the money to your checking or savings account, or it waits with no penalty and no interest.",
        "If it starts again, you have 10 days to close it and take the money without a penalty.",
      ];
      await write(c, ({ es }) => ({ customer: d.customer, about: d.id, kind: "certificate-end", title: es ? `Su certificado ${d.id} termina el ${d.matures}` : `Your certificate ${d.id} ends on ${d.matures}`, body: es ? [`Su certificado (${d.name}), número ${d.id}, termina el ${d.matures}.`, ...thenEs] : [`Your ${d.name.toLowerCase()}, number ${d.id}, ends on ${d.matures}.`, ...then] }), lang);
    }
    return { certificateLetters: due.length };
  },
  todo: async (q, day) => [
    ...(await many<{ n: number }>(q, "select count(distinct day) n from change c where day < $1 and day >= $1::date - 14 and not exists (select 1 from change_review r where r.day = c.day)", [day])).filter((x) => x.n).map((x) => ({ text: `Days with changed details that no one looked at (${x.n})`, page: "changes", who: ["manager", "compliance"] as Role[] })),
  ],
  practice: { start: practiceStart, day: practiceDay, end: practiceEnd },
});

// ---- Practice data. A few made-up people, so that each screen has something to show. ----
const mine = async (k: PracticeKit, name: string): Promise<string | undefined> => (await one<{ id: string }>(k.b.pool, "select id from customer where name = $1", [name]))?.id;
async function newCustomer(k: PracticeKit, name: string, more: object = {}): Promise<string> { return String((await k.act("demo-teller", "customer.add", { name, kind: "person", address: "12 Mesa Street, Vista Verde", phone: "303-555-0142", ...more }))!["customer"]); }
const certificate = async (k: PracticeKit, who: string, value: number): Promise<string> => {
  const cu = k.b.cfg.kind === "cu";
  if (cu) await k.act("demo-teller", "deposit.open", { customer: who, product: "share", amount: 500 });
  return String((await k.act("demo-teller", "deposit.open", { customer: who, product: cu ? "cert" : "cd12", amount: value }))!["deposit"]);
};
async function practiceStart(k: PracticeKit): Promise<void> {
  // A person who left.
  const branch = (await one<{ id: string }>(k.b.pool, "select id from branch order by id limit 1"))?.id;
  await k.act("demo-admin", "staff.add", { id: "pat.quill", name: "Pat Quill", role: "teller", password: "practice-only-password", ...(branch ? { branch } : {}) });
  await k.act("demo-manager", "staff.start", { staff: "pat.quill" });
  await k.act("demo-manager", "staff.off", { staff: "pat.quill", why: "Moved to another town" });
  await k.act("demo-admin", "limit.set", { staff: "demo-lender", what: "waive", amount: 5_000 });
  if (k.b.cfg.kind === "city") return;
  // A teller who is also a customer.
  const own = await newCustomer(k, "Tess Marchetti-Sorrel");
  await certificate(k, own, 120_000);
  await k.act("demo-admin", "staff.link", { staff: "demo-teller", customer: own });
  // A certificate that ends soon, so that its letter can be seen. The date is set by hand, because no practice run is a year long.
  const soon = await newCustomer(k, "Arlo Fennimore", { born: "1951-04-02" }), cert = await certificate(k, soon, 750_000);
  await k.b.pool.query("update deposit set matures = $2 where id = $1", [cert, addDays(k.day, 33)]);
  // An insider with a small loan, and a large one that waits for the board.
  const insider = await newCustomer(k, "Bea Hathorne-Vale", { insider: true }), cu = k.b.cfg.kind === "cu";
  await certificate(k, insider, 500_000);
  const small = (await k.act("demo-lender", "loan.ask", { customer: insider, purpose: "Roof repair", amount: 900_000, rate: "9.5", count: 36, dueDay: 12 }))!["loan"];
  // If no loan can be compared with it, the board says yes and the manager writes why.
  await k.act("demo-board", "board.yes", { about: String(small) }, false);
  await k.act("demo-manager", "loan.decide", { loan: small, yes: true, why: "The usual rate for a roof loan here" }, false);
  await k.act("demo-lender", "loan.ask", { customer: insider, purpose: "Land purchase", amount: cu ? 3_000_000 : 60_000_000, rate: "9.5", count: 120, dueDay: 12 });
  // A changed detail, and one that waits for a second person.
  await k.act("demo-teller", "customer.change", { customer: soon, address: "48 River Street, Vista Verde" });
  await k.ask("demo-teller", "customer.change", { customer: soon, name: "Arlo J. Fennimore" });
}
async function practiceDay(k: PracticeKit): Promise<void> {
  const soon = k.b.cfg.kind === "city" ? undefined : await mine(k, "Arlo Fennimore");
  if (soon && k.dice.next() < 0.3) await k.act("demo-teller", "customer.change", { customer: soon, phone: `303-555-01${String(k.dice.int(10, 99))}` }, false);
}
async function practiceEnd(k: PracticeKit): Promise<void> {
  const last = await one<{ day: Day }>(k.b.pool, "select max(day) as day from change where day < (select day from bank_day)");
  if (last?.day) await k.act("demo-compliance", "change.review", { day: last.day }, false);
  // The board member has not signed yet, so that a visitor can.
  await k.act("demo-manager", "rights.sign", {});
}
