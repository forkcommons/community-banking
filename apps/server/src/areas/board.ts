// The board and its papers, the owners or members, policies, the audit work, letters to prove balances, and findings.
import { lineDaysLate, replayLine, add, addBusinessDays, addDays, checkAll, day as asDay, daysLate, GL, replay, RULES, ruleOn, RuleError, usd, yearOf } from "@cb/engine";
import type { LineEvent, LineTerms, Cents, Day, Finding, LoanEvent, LoanState, LoanTerms, Rule, Standing } from "@cb/engine";
import { z } from "zod";
import type { Role } from "../define.ts";
import { BadRequest, date, def, id, longText, money, text } from "../define.ts";
import type { Bank, Q } from "../db.ts";
import { loadRules, many, one } from "../db.ts";
import { totals, trial } from "../ledger.ts";
import type { Ctx } from "../ledger.ts";
import { owes } from "../loans.ts";
import { months } from "../reports.ts";
import type { Report } from "../reports.ts";
import { area } from "../registry.ts";
import { standing } from "../standing.ts";
import { addDocument, addTask, finishTask } from "../shared.ts";
import { langOf, write } from "./letters/core.ts";

const MANAGER: Role[] = ["manager"], OFFICE: Role[] = ["manager", "operations"], BOARD_READ: Role[] = ["manager", "board", "auditor"], AUDIT_READ: Role[] = ["manager", "auditor"];
const OWNERS_READ: Role[] = ["manager", "operations", "board", "auditor", "admin"], STAFF_ROLES: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor", "board", "admin"];
const slug = z.string().trim().regex(/^[a-z][a-z0-9-]{1,40}$/, "Use small letters, numbers and dashes. Start with a letter.");
const vote = z.enum(["yes", "no", "abstain"]), shares = z.number().int().min(1).max(1_000_000_000), pos = z.number().int().positive().max(2_000_000_000);
const monthIn = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Write the month like 2026-12.");
const monthOf = (d: Day): string => d.slice(0, 7);
const staffId = z.string().trim().regex(/^[a-z][a-z0-9.-]{1,30}$/, "Use the sign-in name of a staff member.");

/** The same seed and the same list give the same sample. Used so that an audit sample can be made again. */
export function sampleOf(seed: number, xs: readonly string[], k: number): string[] {
  let s = seed >>> 0;
  const rnd = (): number => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const a = [...xs].sort();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j]!, a[i]!]; }
  return a.slice(0, k);
}

const holding = async (q: Q, owner: string, day: Day): Promise<number> => (await one<{ n: number }>(q, "select (coalesce(sum(case when to_owner = $1 then shares end), 0) - coalesce(sum(case when from_owner = $1 then shares end), 0))::int n from share_move where day <= $2 and (to_owner = $1 or from_owner = $1)", [owner, day]))!.n;
const issued = async (q: Q): Promise<number> => (await one<{ n: number }>(q, "select coalesce(sum(shares), 0)::int n from share_move where from_owner is null"))!.n;
const isMember = (q: Q, customer: string, day: Day): Promise<unknown> => one(q, "select 1 from deposit where customer = $1 and product = 'share' and opened <= $2 and (closed is null or closed > $2)", [customer, day]);
const bodyOf = async (q: Q, body: string): Promise<{ id: string; name: string; kind: string; quorum: number; approves: string[] } | undefined> => one(q, "select id, name, kind, quorum, approves from body where id = $1", [body]);
const CHECKS = ["accounts", "loans", "entries", "rights", "changes", "sample"] as const;
type CheckFile = (typeof CHECKS)[number];
const endOfMonth = (month: string): Day => { const [y, m] = month.split("-").map(Number); const last = new Date(Date.UTC(y!, m!, 0)).getUTCDate(); return `${month}-${String(last).padStart(2, "0")}`; };
const periodEndOf = (month: string, today: Day): Day => { const end = endOfMonth(month); return end < today ? end : today; };
const under = (now: Cents, max: Cents): Finding["status"] => (now > max ? "fail" : now > max * 0.9 ? "watch" : "pass");
const rootOf = (q: Q, customer: string): Promise<{ root: string; owner: boolean } | undefined> => one(q, "select coalesce(c.linked_to, c.id) root, (c.is_owner or coalesce(r.is_owner, false)) owner from customer c left join customer r on r.id = c.linked_to where c.id = $1", [customer]);
const ownerRoots = async (q: Q): Promise<string[]> => (await many<{ root: string }>(q, "select distinct coalesce(c.linked_to, c.id) root from customer c join customer r on r.id = coalesce(c.linked_to, c.id) where c.is_owner or r.is_owner")).map((r) => r.root);
const coveredDeals = async (q: Q, root?: string): Promise<Cents> => root === undefined
  ? (await one<{ n: Cents }>(q, "select coalesce(sum(amount), 0)::bigint n from dealing where kind in ('asset','guarantee')"))!.n
  : (await one<{ n: Cents }>(q, "select coalesce(sum(d.amount), 0)::bigint n from dealing d join customer c on c.id = d.owner where d.kind in ('asset','guarantee') and coalesce(c.linked_to, c.id) = $1", [root]))!.n;
const ownerLoans = async (c: Ctx, notLoan = ""): Promise<Cents> => { let t: Cents = 0; for (const root of await ownerRoots(c.q)) t += await owes(c, root, notLoan); return t; };
const ownerLimitFinding = (r: Rule, now: Cents, ownersMoney: Cents): Finding => { const max = Math.floor((ownersMoney * Number(r.value)) / 100); return { id: r.id, name: r.name, plain: r.plain, cite: r.cite, url: r.url, now: `${usd(now)} with this loan`, limit: `${usd(max)}, which is ${r.value}% of the owners' money`, status: under(now, max) }; };
const yearlyData = async (q: Q, kind: "bank" | "cu"): Promise<{ meetings: unknown[]; votes: unknown[] }> => {
  const tallies = await many<{ year: number; yes: number; no: number; abstain: number }>(q, "select year, coalesce(sum(shares) filter (where how = 'yes'), 0)::bigint yes, coalesce(sum(shares) filter (where how = 'no'), 0)::bigint no, coalesce(sum(shares) filter (where how = 'abstain'), 0)::bigint abstain from yearly_vote group by year");
  const ms = await many<{ year: number; day: Day; record_day: Day; closed: Day | null; result: { yes: number; no: number; abstain: number; passed: boolean; unit: string } | null }>(q, "select year, day, record_day, closed, result from yearly_meeting order by year desc");
  const meetings = ms.map((m) => { const t = tallies.find((x) => x.year === m.year) ?? { year: m.year, yes: 0, no: 0, abstain: 0 }; return { ...m, yes: m.result?.yes ?? t.yes, no: m.result?.no ?? t.no, abstain: m.result?.abstain ?? t.abstain, passed: m.result?.passed ?? null, unit: m.result?.unit ?? (kind === "bank" ? "shares" : "votes") }; });
  const votes = await many(q, "select year, voter, shares, how from yearly_vote order by year desc, voter limit 500");
  return { meetings, votes };
};

/** The balances at the end of a past day, from the lines of the books. */
async function trialAt(q: Q, day: Day): Promise<Map<string, Cents>> {
  const rows = await many<{ code: string; total: number }>(q, "select g.code, coalesce(sum(l.amount) filter (where e.day <= $1), 0)::bigint total from gl g left join acct a on a.gl = g.code left join line l on l.acct = a.id left join entry e on e.id = l.entry group by g.code order by g.code", [day]);
  return new Map(rows.map((r) => [r.code, r.total]));
}
/** Where the bank stood at the end of a past day, replayed from the loan events. */
async function standingAt(q: Q, day: Day, t: Map<string, Cents>): Promise<{ s: Standing; late: number }> {
  const sum = totals(t);
  const loans = await many<{ id: string; customer: string; terms: LoanTerms; weights: number[]; state: LoanState | null }>(q, "select id, customer, terms, weights, state from loan where asked <= $1", [day]);
  const evs = await many<{ loan: string; n: number; day: Day; type: string; data: Record<string, unknown> }>(q, "select loan, n, day, type, data from loan_event e where e.day <= $1 and e.type <> 'undo' and not exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n) order by loan, n", [day]);
  const byLoan = new Map<string, LoanEvent[]>();
  for (const e of evs) { const list = byLoan.get(e.loan) ?? []; list.push({ type: e.type, day: e.day, ...e.data } as LoanEvent); byLoan.set(e.loan, list); }
  const cs = await many<{ id: string; name: string; is_owner: boolean; linked_to: string | null }>(q, "select id, name, is_owner, linked_to from customer");
  const cm = new Map(cs.map((c) => [c.id, c]));
  const roots = new Map<string, Cents>();
  let late = 0, toOwner = 0, topRate = 0;
  for (const l of loans) {
    if (!l.state || l.terms.start > day) continue;
    const s = replay(l.terms, byLoan.get(l.id) ?? [], day), c0 = cm.get(l.customer);
    if (!c0 || s.status !== "active") continue;
    const root = c0.linked_to ?? c0.id, own = Math.round((s.principal * l.weights[0]!) / add(l.weights));
    roots.set(root, (roots.get(root) ?? 0) + own);
    if (daysLate(s) > 0) late++;
    topRate = Math.max(topRate, Number(s.rate));
    if (c0.is_owner || cm.get(root)?.is_owner) toOwner += own;
  }
  // Credit lines and building promises count as they do when a new loan is approved. A late line is a late loan.
  const count = (customer: string, cents: Cents): void => {
    const c0 = cm.get(customer);
    if (!c0 || cents <= 0) return;
    const root = c0.linked_to ?? c0.id;
    roots.set(root, (roots.get(root) ?? 0) + cents);
    if (c0.is_owner || cm.get(root)?.is_owner) toOwner += cents;
  };
  for (const l of loans) {
    const terms = l.terms as LoanTerms & { plan?: { kind: string } };
    if (!l.state || terms.start > day || terms.plan?.kind !== "build") continue;
    const s = replay(l.terms, byLoan.get(l.id) ?? [], day) as LoanState & { lent: Cents };
    if (s.status === "active" && day < (s.owed.filter((o) => (o as { io?: boolean }).io).map((o) => o.due).sort().at(-1) ?? "")) count(l.customer, terms.principal - s.lent);
  }
  const lineEvs = await many<{ line: string; day: Day; type: string; data: Record<string, unknown> }>(q, "select line, day, type, data from line_event where day <= $1 order by line, n", [day]);
  for (const l of await many<{ id: string; customer: string; terms: LineTerms }>(q, "select id, customer, terms from credit_line where state is not null and terms->>'start' <= $1 order by id", [day])) {
    const s = replayLine(l.terms, lineEvs.filter((e) => e.line === l.id).map((e) => ({ type: e.type, day: e.day, ...e.data }) as LineEvent), day);
    if (s.status !== "open") continue;
    count(l.customer, Math.max(s.limit, s.principal));
    if (lineDaysLate(s) > 0) late++;
    topRate = Math.max(topRate, Number(s.rate));
  }
  const shared = new Map<string, Cents>(), ownerNames = new Set(cs.filter((c) => c.is_owner || (c.linked_to && cm.get(c.linked_to)?.is_owner)).map((c) => c.name.toLowerCase()));
  let ownerParts = 0;
  for (const b of await many<{ borrower: string; rate: string; part: { principal: Cents } | null; amount: Cents }>(q, "select borrower, rate, part, amount from bought where status = 'active'")) {
    const p = b.part?.principal ?? b.amount, k = b.borrower.toLowerCase();
    shared.set(k, (shared.get(k) ?? 0) + p);
    if (ownerNames.has(k)) ownerParts += p;
    topRate = Math.max(topRate, Number(b.rate));
  }
  const top = [...roots.values()].sort((a, b) => b - a)[0] ?? 0, topShared = [...shared.values()].sort((a, b) => b - a)[0] ?? 0;
  const gov = await many<{ cents: Cents }>(q, "select coalesce(sum(-x.bal), 0)::bigint cents from (select d.customer, (select coalesce(sum(l.amount), 0)::bigint from line l join entry e on e.id = l.entry where l.acct = d.id and e.day <= $1) bal from deposit d join customer c on c.id = d.customer where c.kind = 'government' and d.opened <= $1 and (d.closed is null or d.closed > $1)) x join customer c on c.id = x.customer group by coalesce(c.linked_to, c.id)", [day]);
  return { late, s: { assets: sum.assets, ownersMoney: sum.ownersMoney, topBorrower: { name: "", cents: top }, topShared: { name: "", cents: topShared }, topRate: String(topRate), toOwner: toOwner + ownerParts, publicMoney: gov.map((g) => g.cents), safeBonds: add([t.get("1100") ?? 0, t.get("1110") ?? 0]) } };
}

/** Plain numbers for one month of the board packet, frozen at the end of that month. No customer names: the top borrower is only a number. */
export async function packetNumbers(q: Q, bank: Bank, day: Day, month: string): Promise<Record<string, unknown>> {
  const asOf = periodEndOf(month, day), t = await trialAt(q, asOf), sum = totals(t), rules = await loadRules(q, bank.cfg.kind);
  const { s, late } = await standingAt(q, asOf, t);
  const findings = checkAll(rules, bank.cfg.kind, asOf, s);
  const result = await months(q, asOf), last = addDays(`${month}-01`, -1).slice(0, 7);
  // Counts only. The board sees how many reports went out, and never who they are about.
  const count = async (sql: string): Promise<number> => (await one<{ n: number }>(q, sql, [month]))!.n;
  const crime = await count("select count(*)::int n from sar where status = 'filed' and to_char(filed_day, 'YYYY-MM') = $1");
  // The complaint log, and complaint notes that are not in it. A note linked to an entry is that entry; an entry with no link covers the notes of its person and day.
  const complaints = await count("select ((select count(*) from complaint where to_char(day, 'YYYY-MM') = $1) + (select count(*) from cust_note n where n.kind = 'complaint' and to_char(n.day, 'YYYY-MM') = $1 and not exists (select 1 from complaint q where q.note = n.id or (q.note is null and q.customer = n.customer and q.day = n.day))))::int n");
  const attacks = await count("select count(*)::int n from house_incident where to_char(found_at, 'YYYY-MM') = $1");
  const audits = (await one<{ n: number }>(q, "select count(*)::int n from audit_packet where to_char(made, 'YYYY-MM') = $1", [month]))!.n;
  const openFindings = (await one<{ n: number }>(q, "select count(*)::int n from finding where made <= $1 and (closed is null or closed > $1)", [asOf]))!.n;
  const openMotions = (await one<{ n: number }>(q, "select count(*)::int n from motion m join meeting mt on mt.id = m.meeting where mt.day <= $1 and (m.closed is null or m.closed > $1)", [asOf]))!.n;
  return {
    month, as_of: asOf,
    money: { assets: sum.assets, deposits: sum.deposits, loans: sum.loans, ownersMoney: sum.ownersMoney, result: result.find((x) => x.month === month)?.result ?? 0, lastMonth: result.find((x) => x.month === last)?.result ?? null, cashInVault: t.get(GL.cash) ?? 0, cashAtFed: t.get(GL.fed) ?? 0 },
    lateLoans: late,
    limits: findings.map((f) => ({ name: f.name, now: f.now, limit: f.limit, status: f.status })),
    crimeReports: crime,
    complaints,
    attacks,
    audits: { packetsMade: audits, openFindings },
    votesWaiting: { motionsOpen: openMotions },
  };
}

type Row = Record<string, unknown>;
/** The CSV files of one audit packet, read again from its kept sample. */
async function auditFile(q: Q, p: { from_day: Day; to_day: Day; sample: { deposits: string[]; loans: string[] } }, file: CheckFile): Promise<[string[], unknown[][]]> {
  const values = (rows: Row[]): unknown[][] => rows.map((r) => Object.values(r));
  if (file === "accounts") return [["number", "customer", "product", "opened", "closed", "balance_cents"], values(await many<Row>(q, "select d.number, c.name, p.name product, d.opened, d.closed, coalesce((select -sum(l.amount) from line l join entry e on e.id = l.entry where l.acct = d.id and e.day <= $1), 0)::bigint balance_cents from deposit d join customer c on c.id = d.customer join product p on p.id = d.product where d.opened <= $1 and (d.closed is null or d.closed > $1) order by d.number", [p.to_day]))];
  // Credit lines are in this list too. Their amount is the limit.
  if (file === "loans") return [["loan", "customer", "status", "asked", "own_part_cents"], values(await many<Row>(q, "select l.id, c.name, l.status, l.asked, l.amount_asked from credits l join customer c on c.id = l.customer where l.asked <= $1 order by l.id", [p.to_day]))];
  if (file === "entries") return [["entry", "day", "kind", "memo", "undoes", "account", "gl", "amount_cents"], values(await many<Row>(q, "select e.id entry, e.day, e.kind, e.memo, e.undoes, l.acct account, a.gl, l.amount as amount_cents from entry e join line l on l.entry = e.id join acct a on a.id = l.acct where e.day between $1 and $2 order by e.id, l.acct", [p.from_day, p.to_day]))];
  if (file === "rights") {
    const { COMMANDS } = await import("../commands.ts");
    const rows = await many<{ id: string; name: string; role: string; active: boolean }>(q, "select id, name, role, active from staff where id <> 'online' order by id");
    return [["staff", "name", "job", "active", "commands the job may start"], rows.map((r) => [r.id, r.name, r.role, r.active ? "yes" : "no", Object.entries(COMMANDS).filter(([, d]) => (d.who as Role[]).includes(r.role as Role)).map(([k]) => k).join(" ")])];
  }
  if (file === "changes") return [["key", "type", "status", "day", "made_by", "decided_by", "made_at"], values(await many<Row>(q, "select key, type, status, day, made_by, decided_by, made_at from command where day between $1 and $2 order by made_at, key", [p.from_day, p.to_day]))];
  return [["kind", "id"], [...p.sample.deposits.map((x) => ["account", x]), ...p.sample.loans.map((x) => ["loan", x])]];
}
/** Keeps a spreadsheet from running a formula in a cell that comes from outside. */
const cell = (v: unknown): string => { let s = v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : String(v); if (typeof v === "string" && /^[=+\-@]/.test(s)) s = `'${s}`; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const csv = (heads: string[], rows: unknown[][]): string => [heads, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";

export default area({
  id: "board",
  tables: [
    ["packet", "month"], ["body", "id"], ["member", "id"], ["meeting", "id"], ["attendance", "meeting, member"], ["motion", "id"], ["vote", "motion, member"], ["left_room", "id"], ["meeting_yes", "id"],
    ["policy", "id, version"], ["policy_rule", "policy, version, rule"], ["share_total", "one"], ["share_move", "id"], ["yearly_meeting", "year"], ["yearly_vote", "year, voter"],
    ["membership", "one"], ["join_check", "id"], ["volunteer", "id"], ["committee_check", "id"], ["dealing", "id"], ["audit_packet", "id"], ["confirm_round", "id"], ["confirm", "round, deposit"], ["finding", "id"],
  ],
  sequences: ["meeting_id_seq", "motion_id_seq", "left_room_id_seq", "meeting_yes_id_seq", "share_move_id_seq", "join_check_id_seq", "volunteer_id_seq", "committee_check_id_seq", "dealing_id_seq", "audit_packet_id_seq", "confirm_round_id_seq", "finding_id_seq"],
  fixed: ["packet"],
  commands: {
    "packet.send": def({
      title: "Send the board packet for a month", who: MANAGER, input: z.strictObject({ month: monthIn }),
      run: async (c, x) => {
        if (x.month > monthOf(c.day)) throw new RuleError("That month has not come yet.");
        if (await one(c.q, "select 1 from packet where month = $1", [x.month])) throw new RuleError("This month's packet was sent already. A sent packet does not change.");
        await c.q.query("insert into packet (month, as_of, numbers, made_by) values ($1, $2, $3, $4)", [x.month, periodEndOf(x.month, c.day), JSON.stringify(await packetNumbers(c.q, c.bank, c.day, x.month)), c.staff]);
        return { month: x.month };
      },
    }),
    "body.add": def({
      title: "Add a board, a committee, or the supervisory committee", who: ["manager", "admin"],
      input: z.strictObject({ id: slug, name: text, kind: z.enum(["board", "committee", "supervisory"]), quorum: z.number().int().min(1).max(50), approves: z.array(z.enum(["minutes", "policy", "dealing"])).min(1).max(3).optional() }),
      second: () => "A new board or committee needs a board member to say yes.", yes: ["board"],
      run: async (c, x) => {
        if (x.kind === "supervisory" && c.bank.cfg.kind !== "cu") throw new RuleError("Only a credit union has a supervisory committee.");
        const approves = x.approves?.length ? [...new Set(x.approves)] : x.kind === "board" ? ["minutes", "policy", "dealing"] : ["minutes"];
        if (!(await c.q.query("insert into body (id, name, kind, quorum, approves) values ($1, $2, $3, $4, $5) on conflict do nothing", [x.id, x.name, x.kind, x.quorum, approves])).rowCount) throw new RuleError("That name is taken.");
        return { body: x.id };
      },
    }),
    "member.add": def({
      title: "Add a person to a board or committee, for a term", who: ["manager", "admin"], input: z.strictObject({ id: slug, body: slug, name: text, staff: staffId.optional(), from: date, to: date.optional() }),
      second: () => "A new board or committee member needs a board member to say yes.", yes: ["board"],
      run: async (c, x) => {
        if (!(await bodyOf(c.q, x.body))) throw new RuleError("There is no such board or committee.");
        if (x.staff && !(await one(c.q, "select 1 from staff where id = $1", [x.staff]))) throw new RuleError("There is no such staff member.");
        if (x.to !== undefined && x.to <= x.from) throw new RuleError("The term must end after it starts.");
        if (!(await c.q.query("insert into member values ($1, $2, $3, $4, $5, $6) on conflict do nothing", [x.id, x.body, x.name, x.staff ?? null, x.from, x.to ?? null])).rowCount) throw new RuleError("That name is taken.");
        return { member: x.id };
      },
    }),
    "meeting.add": def({
      title: "Write down a meeting and who came", who: MANAGER, input: z.strictObject({ body: slug, day: date, came: z.array(slug).max(100) }),
      run: async (c, x) => {
        const b = await bodyOf(c.q, x.body);
        if (!b) throw new RuleError("There is no such board or committee.");
        if (x.day > c.day) throw new RuleError("That meeting has not happened yet.");
        const members = await many<{ id: string }>(c.q, "select id from member where body = $1 and term_from <= $2 and (term_to is null or term_to > $2)", [x.body, x.day]);
        const ids = new Set(members.map((m) => m.id));
        for (const m of x.came) if (!ids.has(m)) throw new RuleError(`${m} is not a member on that day.`);
        const meeting = (await one<{ id: number }>(c.q, "insert into meeting (body, day, made_by) values ($1, $2, $3) returning id::int id", [x.body, x.day, c.staff]))!.id;
        for (const m of ids) await c.q.query("insert into attendance values ($1, $2, $3)", [meeting, m, x.came.includes(m)]);
        return { meeting, came: x.came.length, quorum: b.quorum, enough: x.came.length >= b.quorum };
      },
    }),
    "motion.add": def({
      title: "Add a motion to a meeting", who: MANAGER, input: z.strictObject({ meeting: pos, text: longText }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from meeting where id = $1", [x.meeting]))) throw new RuleError("There is no such meeting.");
        return { motion: (await one<{ id: number }>(c.q, "insert into motion (meeting, text, made_by) values ($1, $2, $3) returning id::int id", [x.meeting, x.text, c.staff]))!.id };
      },
    }),
    "room.leave": def({
      title: "Write down who left the room for a conflict", who: MANAGER, input: z.strictObject({ meeting: pos, member: slug, motion: pos.optional(), why: text }),
      run: async (c, x) => {
        await c.q.query("select 1 from meeting where id = $1 for update", [x.meeting]);
        const came = await one<{ came: boolean }>(c.q, "select came from attendance where meeting = $1 and member = $2", [x.meeting, x.member]);
        if (!came?.came) throw new RuleError("That person did not come to this meeting.");
        if (x.motion !== undefined) {
          const m = await one<{ meeting: number; result: string | null }>(c.q, "select meeting::int meeting, result from motion where id = $1 for update", [x.motion]);
          if (!m || m.meeting !== x.meeting) throw new RuleError("That motion is not at this meeting.");
          if (m.result) throw new RuleError("That motion was decided already.");
        } else if (await one(c.q, "select 1 from motion where meeting = $1 and result is not null", [x.meeting])) throw new RuleError("Votes are written down for this meeting already. Write who left the room before the vote.");
        return { left: (await one<{ id: number }>(c.q, "insert into left_room (meeting, member, motion, why, made_by) values ($1, $2, $3, $4, $5) returning id::int id", [x.meeting, x.member, x.motion ?? null, x.why, c.staff]))!.id };
      },
    }),
    "motion.vote": def({
      title: "Write down how each person voted, and the result", who: MANAGER, input: z.strictObject({ motion: pos, votes: z.array(z.strictObject({ member: slug, how: vote })).min(1).max(100) }),
      second: () => "A vote result needs a board member to say yes.", yes: ["board"],
      run: async (c, x) => {
        const m = await one<{ meeting: number; body: string; result: string | null }>(c.q, "select m.meeting::int meeting, mt.body, m.result from motion m join meeting mt on mt.id = m.meeting where m.id = $1 for update of m", [x.motion]);
        if (!m) throw new RuleError("There is no such motion.");
        if (m.result) throw new RuleError("This motion was decided already.");
        const b = (await bodyOf(c.q, m.body))!;
        const eligible = (await many<{ member: string }>(c.q, "select a.member from attendance a where a.meeting = $1 and a.came and not exists (select 1 from left_room l where l.meeting = a.meeting and l.member = a.member and (l.motion is null or l.motion = $2)) order by a.member", [m.meeting, x.motion])).map((r) => r.member);
        if (eligible.length < b.quorum) throw new RuleError(`There are not enough people for a decision. ${b.name} needs ${b.quorum} here, and ${eligible.length} came and did not leave the room.`);
        if (new Set(x.votes.map((v) => v.member)).size !== x.votes.length) throw new RuleError("Each person votes once.");
        for (const v of x.votes) {
          if (!(await one(c.q, "select 1 from attendance where meeting = $1 and member = $2 and came", [m.meeting, v.member]))) throw new RuleError(`${v.member} did not come, so cannot vote.`);
          if (await one(c.q, "select 1 from left_room where meeting = $1 and member = $2 and (motion is null or motion = $3)", [m.meeting, v.member, x.motion])) throw new RuleError(`${v.member} left the room for this vote, so cannot vote.`);
        }
        const missing = eligible.filter((id) => !x.votes.some((v) => v.member === id));
        if (missing.length) throw new RuleError(`Every person who came and did not leave the room must vote. Missing: ${missing.join(", ")}.`);
        for (const v of x.votes) await c.q.query("insert into vote values ($1, $2, $3)", [x.motion, v.member, v.how]);
        const yes = x.votes.filter((v) => v.how === "yes").length, no = x.votes.filter((v) => v.how === "no").length, result = yes > no ? "passed" : "failed";
        await c.q.query("update motion set result = $2, closed = $3 where id = $1", [x.motion, result, c.day]);
        return { motion: x.motion, result, yes, no, abstain: x.votes.length - yes - no };
      },
    }),
    "minutes.write": def({
      title: "Write the minutes of a meeting", who: MANAGER, input: z.strictObject({ meeting: pos, minutes: longText }),
      run: async (c, x) => {
        const m = await one<{ day: Day; minutes: string | null }>(c.q, "select day, minutes from meeting where id = $1", [x.meeting]);
        if (!m) throw new RuleError("There is no such meeting.");
        if (m.minutes) throw new RuleError("These minutes are written already. Write a yes at the next meeting instead.");
        await c.q.query("update meeting set minutes = $2, minutes_by = $3 where id = $1", [x.meeting, x.minutes, c.staff]);
        return { minutes: x.meeting };
      },
    }),
    "meeting.yes": def({
      title: "Count the board's yes and no", who: MANAGER,
      input: z.strictObject({ about: z.string().regex(/^(minutes:\d{1,12}|policy:[a-z][a-z0-9-]{1,40}:\d{1,6}|dealing:\d{1,12})$/, "Use minutes:<meeting number>, policy:<policy>:<version> or dealing:<number>."), meeting: pos, yes: z.number().int().min(0).max(10_000), no: z.number().int().min(0).max(10_000), away: z.number().int().min(0).max(10_000).default(0) }),
      second: () => "A board yes needs a board member to say yes.", yes: ["board"],
      run: async (c, x) => {
        if (x.yes + x.no === 0) throw new RuleError("Count the yes and no votes.");
        await c.q.query("select 1 from meeting where id = $1 for update", [x.meeting]);
        const at = await one<{ body: string; day: Day; quorum: number; kind: string; approves: string[]; came: number }>(c.q, "select mt.body, mt.day, b.quorum, b.kind, b.approves, (select count(*)::int from attendance a where a.meeting = mt.id and a.came and not exists (select 1 from left_room l where l.meeting = mt.id and l.member = a.member and l.motion is null)) came from meeting mt join body b on b.id = mt.body where mt.id = $1", [x.meeting]);
        if (!at) throw new RuleError("There is no such meeting.");
        if (at.day > c.day) throw new RuleError("That meeting has not happened yet.");
        if (at.came < at.quorum) throw new RuleError("The board did not have enough people at that meeting to decide.");
        if (addDays(at.day, 60) < c.day) throw new RuleError("That meeting is older than 60 days, so it cannot give a yes.");
        if (x.yes + x.no + x.away !== at.came) throw new RuleError(`The votes must add up to the ${at.came} people who came and did not leave the room. You gave ${x.yes} yes, ${x.no} no and ${x.away} away.`);
        if (x.about.startsWith("minutes:")) {
          if (!at.approves.includes("minutes")) throw new RuleError("This body may not approve minutes.");
          const mid = Number(x.about.slice(8));
          const m = await one<{ body: string; day: Day; minutes: string | null }>(c.q, "select body, day, minutes from meeting where id = $1", [mid]);
          if (!m?.minutes) throw new RuleError("There are no minutes for that meeting yet.");
          if (m.body !== at.body || at.day <= m.day) throw new RuleError("Minutes are approved at the next meeting of the same board. This meeting is not later.");
        } else if (x.about.startsWith("policy:")) {
          if (at.kind !== "board" || !at.approves.includes("policy")) throw new RuleError("Only the main board can approve a policy.");
          const [, pid, ver] = x.about.split(":");
          const p = await one<{ made: Day }>(c.q, "select made from policy where id = $1 and version = $2", [pid, Number(ver)]);
          if (!p) throw new RuleError("There is no such policy version.");
          if (at.day < p.made) throw new RuleError("That meeting was before this policy version was written, so it cannot give a yes.");
        } else {
          if (at.kind !== "board" || !at.approves.includes("dealing")) throw new RuleError("Only the main board can approve a dealing with the owner.");
          const did = Number(x.about.slice(8));
          if (!(await one(c.q, "select 1 from dealing where id = $1", [did]))) throw new RuleError("There is no such dealing with the owner.");
        }
        if (await one(c.q, "select 1 from meeting_yes where about = $1 and meeting = $2", [x.about, x.meeting])) throw new RuleError("This was counted at that meeting already.");
        const id = (await one<{ id: number }>(c.q, "insert into meeting_yes (about, day, meeting, yes, no, away, made_by) values ($1, $2, $3, $4, $5, $6, $7) returning id::int id", [x.about, at.day, x.meeting, x.yes, x.no, x.away, c.staff]))!.id;
        if (x.yes > x.no) await finishTask(c, "board", x.about);
        return { yes: id, approved: x.yes > x.no };
      },
    }),
    "policy.add": def({
      title: "Add a policy, or a new version of one", who: MANAGER, input: z.strictObject({ id: slug, name: text, owner: text, kind: z.enum(["text", "paper"]), body: longText.optional(), paper: pos.optional(), rules: z.array(text).max(20).optional() }),
      second: async (c, x) => ((await one(c.q, "select 1 from policy where id = $1", [x.id])) ? "A new version of a policy needs a second person." : null),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from staff where id = $1", [x.owner]))) throw new RuleError("There is no such staff member for the owner.");
        if (x.kind === "text" && (!x.body || x.paper)) throw new RuleError("A text policy needs its text, and no paper.");
        if (x.kind === "paper" && (!x.paper || x.body)) throw new RuleError("A paper policy needs the paper, kept in the documents, and no text.");
        if (x.paper && !(await one(c.q, "select 1 from document where id = $1", [x.paper]))) throw new RuleError("That paper is not in the documents.");
        const rules = [...new Set(x.rules ?? [])];
        for (const r of rules) if (!RULES.some((k) => k.id === r)) throw new RuleError(`There is no such number in the program: ${r}.`);
        const v = (await one<{ v: number }>(c.q, "select coalesce(max(version), 0)::int + 1 v from policy where id = $1", [x.id]))!.v;
        await c.q.query("insert into policy values ($1, $2, $3, $4, $5, $6, $7, $8, $9)", [x.id, v, x.name, x.owner, x.kind, x.body ?? null, x.paper ?? null, c.day, c.staff]);
        for (const r of rules) await c.q.query("insert into policy_rule values ($1, $2, $3)", [x.id, v, r]);
        if (v > 1) await finishTask(c, "board", `policy:${x.id}:${v - 1}`);
        return { policy: x.id, version: v };
      },
    }),
    "shares.total": def({
      title: "Set the number of shares in the setup", who: ["admin"], input: z.strictObject({ total: shares }), second: () => "The number of shares needs a second person.",
      run: async (c, x) => {
        if (c.bank.cfg.kind !== "bank") throw new RuleError("Only a bank has owners' shares.");
        if ((await issued(c.q)) > x.total) throw new RuleError("More shares are issued already than this number.");
        await c.q.query("insert into share_total values (true, $1, $2, $3) on conflict (one) do update set total = excluded.total, set_day = excluded.set_day, made_by = excluded.made_by", [x.total, c.day, c.staff]);
        return { total: x.total };
      },
    }),
    "share.move": def({
      title: "Move shares between owners", who: OFFICE, input: z.strictObject({ from: id.nullable(), to: id, shares, why: text }), second: () => "A move of shares needs a second person.",
      run: async (c, x) => {
        if (c.bank.cfg.kind !== "bank") throw new RuleError("Only a bank has owners' shares.");
        const total = x.from === null ? await one<{ total: number }>(c.q, "select total from share_total for update") : await one<{ total: number }>(c.q, "select total from share_total");
        if (!total) throw new RuleError("Set the number of shares first. An admin does this in the setup.");
        if (x.from === x.to) throw new RuleError("The shares must move to someone else.");
        // Lock the holder rows in one order, so two moves of the same shares cannot both pass the check.
        const ids = [...new Set([x.from, x.to].filter((v): v is string => v !== null))].sort();
        await c.q.query("select 1 from customer where id = any($1) order by id for update", [ids]);
        if (!(await one(c.q, "select 1 from customer where id = $1", [x.to]))) throw new RuleError("There is no such owner.");
        if (x.from === null) {
          const left = total.total - (await issued(c.q));
          if (x.shares > left) throw new RuleError(`There are not enough new shares. ${left} are left.`);
        } else {
          if (!(await one(c.q, "select 1 from customer where id = $1", [x.from]))) throw new RuleError("There is no such owner.");
          const have = await holding(c.q, x.from, c.day);
          if (x.shares > have) throw new RuleError(`That owner has ${have} shares, not ${x.shares}.`);
        }
        return { move: (await one<{ id: number }>(c.q, "insert into share_move (day, from_owner, to_owner, shares, why, made_by) values ($1, $2, $3, $4, $5, $6) returning id::int id", [c.day, x.from, x.to, x.shares, x.why, c.staff]))!.id };
      },
    }),
    "yearly.meet": def({
      title: "Set the yearly meeting", who: MANAGER, input: z.strictObject({ year: z.number().int().min(2000).max(2100), day: date }),
      run: async (c, x) => {
        if (c.bank.cfg.kind !== "bank" && c.bank.cfg.kind !== "cu") throw new RuleError("Only a bank or a credit union holds a yearly vote.");
        if (yearOf(x.day) !== x.year) throw new RuleError("The meeting day must be in that year.");
        if (x.day <= c.day) throw new RuleError("Choose a day after today for the yearly meeting. The record day is the day before it.");
        const record = addDays(x.day, -1);
        if (!(await c.q.query("insert into yearly_meeting (year, day, record_day, made_by) values ($1, $2, $3, $4) on conflict do nothing", [x.year, x.day, record, c.staff])).rowCount) throw new RuleError("The meeting for that year is set already.");
        return { year: x.year, record_day: record };
      },
    }),
    "yearly.vote": def({
      title: "Write down the yearly votes", who: MANAGER, input: z.strictObject({ year: z.number().int().min(2000).max(2100), votes: z.array(z.strictObject({ voter: id, how: vote })).min(1).max(5000) }),
      run: async (c, x) => {
        const m = await one<{ day: Day; record_day: Day; closed: Day | null }>(c.q, "select day, record_day, closed from yearly_meeting where year = $1 for update", [x.year]);
        if (!m) throw new RuleError("There is no yearly meeting for that year.");
        if (m.day > c.day) throw new RuleError("The meeting has not happened yet.");
        if (m.closed) throw new RuleError("The yearly meeting is closed. Its result is kept.");
        if (new Set(x.votes.map((v) => v.voter)).size !== x.votes.length) throw new RuleError("Each person votes once.");
        const kind = c.bank.cfg.kind;
        if (kind !== "bank" && kind !== "cu") throw new RuleError("Only a bank or a credit union votes like this.");
        const rows: { voter: string; shares: number; how: string }[] = [];
        for (const v of x.votes) {
          if (await one(c.q, "select 1 from yearly_vote where year = $1 and voter = $2", [x.year, v.voter])) throw new RuleError(`${v.voter} voted already at this meeting.`);
          if (kind === "bank") {
            const n = await holding(c.q, v.voter, m.record_day);
            if (n <= 0) throw new RuleError(`${v.voter} has no shares on the record day, so cannot vote.`);
            rows.push({ voter: v.voter, shares: n, how: v.how });
          } else {
            if (!(await isMember(c.q, v.voter, m.record_day))) throw new RuleError(`${v.voter} has no share account open on the record day, so cannot vote.`);
            const check = await one<{ ok: boolean; basis: string }>(c.q, "select ok, basis from join_check where customer = $1 order by id desc limit 1", [v.voter]);
            if (!check?.ok) throw new RuleError(`${v.voter} has no join check that says yes, so cannot vote.`);
            rows.push({ voter: v.voter, shares: 1, how: v.how });
          }
        }
        for (const r of rows) await c.q.query("insert into yearly_vote values ($1, $2, $3, $4)", [x.year, r.voter, r.shares, r.how]);
        const t = await one<{ yes: number; no: number; abstain: number }>(c.q, "select coalesce(sum(shares) filter (where how = 'yes'), 0)::bigint yes, coalesce(sum(shares) filter (where how = 'no'), 0)::bigint no, coalesce(sum(shares) filter (where how = 'abstain'), 0)::bigint abstain from yearly_vote where year = $1", [x.year]);
        return { year: x.year, unit: kind === "bank" ? "shares" : "votes", yes: t!.yes, no: t!.no, abstain: t!.abstain, passed: t!.yes > t!.no };
      },
    }),
    "yearly.close": def({
      title: "Close the yearly meeting and keep the result", who: MANAGER, input: z.strictObject({ year: z.number().int().min(2000).max(2100) }),
      second: () => "The yearly result needs a board member to say yes.", yes: ["board"],
      run: async (c, x) => {
        const m = await one<{ day: Day; closed: Day | null }>(c.q, "select day, closed from yearly_meeting where year = $1 for update", [x.year]);
        if (!m) throw new RuleError("There is no yearly meeting for that year.");
        if (m.day > c.day) throw new RuleError("The meeting has not happened yet.");
        if (m.closed) throw new RuleError("The yearly meeting is closed already. Its result is kept.");
        const kind = c.bank.cfg.kind;
        if (kind !== "bank" && kind !== "cu") throw new RuleError("Only a bank or a credit union votes like this.");
        const t = await one<{ yes: number; no: number; abstain: number }>(c.q, "select coalesce(sum(shares) filter (where how = 'yes'), 0)::bigint yes, coalesce(sum(shares) filter (where how = 'no'), 0)::bigint no, coalesce(sum(shares) filter (where how = 'abstain'), 0)::bigint abstain from yearly_vote where year = $1", [x.year]);
        const result = { unit: kind === "bank" ? "shares" : "votes", yes: t!.yes, no: t!.no, abstain: t!.abstain, passed: t!.yes > t!.no };
        await c.q.query("update yearly_meeting set closed = $2, result = $3 where year = $1", [x.year, c.day, JSON.stringify(result)]);
        return { year: x.year, ...result };
      },
    }),
    "membership.set": def({
      title: "Set the field of membership, in words", who: ["admin"], input: z.strictObject({ text: longText }), second: () => "The field of membership needs a second person.",
      run: async (c, x) => {
        if (c.bank.cfg.kind !== "cu") throw new RuleError("Only a credit union has a field of membership.");
        await c.q.query("insert into membership values (true, $1, $2, $3) on conflict (one) do update set text = excluded.text, set_day = excluded.set_day, made_by = excluded.made_by", [x.text, c.day, c.staff]);
        return { membership: true };
      },
    }),
    "join.check": def({
      title: "Check that a person may join", who: OFFICE, input: z.strictObject({ customer: id, ok: z.boolean(), basis: longText }),
      run: async (c, x) => {
        if (c.bank.cfg.kind !== "cu") throw new RuleError("Only a credit union checks who may join.");
        if (!(await one(c.q, "select 1 from membership"))) throw new RuleError("Set the field of membership first. An admin does this in the setup.");
        if (!(await one(c.q, "select 1 from customer where id = $1", [x.customer]))) throw new RuleError("There is no such customer.");
        await finishTask(c, "board", `join:${x.customer}`);
        return { check: (await one<{ id: number }>(c.q, "insert into join_check (customer, day, ok, basis, made_by) values ($1, $2, $3, $4, $5) returning id::int id", [x.customer, c.day, x.ok, x.basis, c.staff]))!.id };
      },
    }),
    "volunteer.add": def({
      title: "Add a volunteer", who: OFFICE, input: z.strictObject({ name: text, role: text, since: date }),
      run: async (c, x) => {
        if (c.bank.cfg.kind !== "cu") throw new RuleError("Volunteers are kept by a credit union.");
        return { volunteer: (await one<{ id: number }>(c.q, "insert into volunteer (name, role, since, made_by) values ($1, $2, $3, $4) returning id::int id", [x.name, x.role, x.since, c.staff]))!.id };
      },
    }),
    "volunteer.end": def({
      title: "End a volunteer's time", who: OFFICE, input: z.strictObject({ volunteer: pos, until: date }),
      run: async (c, x) => {
        const v = await one<{ since: Day; until: Day | null }>(c.q, "select since, until from volunteer where id = $1", [x.volunteer]);
        if (!v || v.until) throw new RuleError("There is no such volunteer who is still volunteering.");
        if (x.until < v.since) throw new RuleError("The end is before the start.");
        await c.q.query("update volunteer set until = $2 where id = $1", [x.volunteer, x.until]);
        return { volunteer: x.volunteer };
      },
    }),
    "committee.check": def({
      title: "Record the supervisory committee's yearly audit", who: MANAGER, input: z.strictObject({ body: slug, year: z.number().int().min(2000).max(2100), result: longText }), second: () => "The yearly audit record needs a second person.",
      run: async (c, x) => {
        if (c.bank.cfg.kind !== "cu") throw new RuleError("Only a credit union has a supervisory committee check.");
        const b = await bodyOf(c.q, x.body);
        if (!b || b.kind !== "supervisory") throw new RuleError("That is not the supervisory committee.");
        if (x.year > yearOf(c.day)) throw new RuleError("That year has not come yet.");
        const members = await one<{ n: number }>(c.q, "select count(*)::int n from member where body = $1 and term_from <= $2 and (term_to is null or term_to > $2)", [x.body, c.day]);
        if (!members || members.n === 0) throw new RuleError("That committee has no members, so it cannot make the check.");
        if (!(await c.q.query("insert into committee_check (body, kind, year, day, result, made_by) values ($1, 'annual audit', $2, $3, $4, $5) on conflict do nothing", [x.body, x.year, c.day, x.result, c.staff])).rowCount) throw new RuleError("That audit is recorded for that year already.");
        await finishTask(c, "board", `audit:${x.year}`);
        return { year: x.year };
      },
    }),
    "dealing.add": def({
      title: "Write down a dealing with the owner", who: MANAGER, input: z.strictObject({ owner: id, kind: z.enum(["service", "rent", "payment", "asset", "guarantee"]), what: text, amount: money, bankPays: z.boolean(), market: money.optional() }),
      run: async (c, x) => {
        if (c.bank.cfg.kind !== "npo") throw new RuleError("Only a nonprofit-owned bank has dealings with its owner.");
        const o = await rootOf(c.q, x.owner);
        if (!o?.owner) throw new RuleError("This customer is not the owner.");
        if (x.kind === "guarantee" && (x.market !== undefined || x.bankPays)) throw new RuleError("A guarantee counts against the limit. It has no market price here, and the bank does not pay for it.");
        if (x.kind !== "guarantee" && x.market === undefined) throw new RuleError("Section 23B: give the market price for the same thing, so that the bank can show the terms are fair.");
        if (x.market !== undefined && x.kind !== "guarantee") {
          if (x.bankPays && x.amount > x.market) throw new RuleError(`Section 23B: the bank may not pay more than the market price, which is ${usd(x.market)}.`);
          if (!x.bankPays && x.amount < x.market) throw new RuleError(`Section 23B: the bank may not take less than the market price, which is ${usd(x.market)}.`);
        }
        if (x.kind === "asset" || x.kind === "guarantee") {
          const s = await standing(c.q), rules = await loadRules(c.q, "npo");
          const totalOne = (await owes(c, x.owner)) + (await coveredDeals(c.q, o.root)) + x.amount;
          const totalAll = (await ownerLoans(c)) + (await coveredDeals(c.q)) + x.amount;
          for (const [rid, what, total] of [["owner-loans", "to one owner", totalOne], ["affiliate-all", "to the owner and its companies together", totalAll]] as const) {
            const r = ruleOn(rules, rid, "npo", c.day);
            if (!r) continue;
            const max = Math.floor((s.ownersMoney * Number(r.value)) / 100);
            if (total > max) throw new RuleError(`Section 23A: dealings ${what} would be ${usd(total)}. The limit is ${usd(max)}, which is ${r.value}% of the owners' money.`);
          }
        }
        return { dealing: (await one<{ id: number }>(c.q, "insert into dealing (day, owner, kind, what, amount, bank_pays, market, made_by) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id::int id", [c.day, x.owner, x.kind, x.what, x.amount, x.bankPays, x.market ?? null, c.staff]))!.id };
      },
    }),
    "audit.make": def({
      title: "Make an audit packet", who: AUDIT_READ, input: z.strictObject({ purpose: text, from: date, to: date, seed: z.number().int().min(1).max(999_999) }),
      run: async (c, x) => {
        if (x.to > c.day) throw new RuleError("The visit cannot end after today.");
        if (x.from > x.to) throw new RuleError("The start is after the end.");
        const deps = (await many<{ id: string }>(c.q, "select id from deposit where opened <= $1 and (closed is null or closed > $1)", [x.to])).map((r) => r.id);
        const loans = (await many<{ id: string }>(c.q, "select id from credits where asked <= $1 order by id", [x.to])).map((r) => r.id);
        const sample = { deposits: sampleOf(x.seed, deps, 10), loans: sampleOf(x.seed + 1, loans, 5) };
        const packet = (await one<{ id: number }>(c.q, "insert into audit_packet (purpose, from_day, to_day, seed, sample, made, made_by) values ($1, $2, $3, $4, $5, $6, $7) returning id::int id", [x.purpose, x.from, x.to, x.seed, JSON.stringify(sample), c.day, c.staff]))!.id;
        return { audit: packet, accounts: deps.length, loans: loans.length, sample: sample.deposits.length + sample.loans.length };
      },
    }),
    "confirm.make": def({
      title: "Send letters to prove balances", who: OFFICE, input: z.strictObject({ kind: z.enum(["balances", "members"]), method: z.enum(["random", "above"]), count: z.number().int().min(1).max(200).optional(), cutoff: money.optional(), seed: z.number().int().min(1).max(999_999) }),
      run: async (c, x) => {
        if (x.kind === "members" && c.bank.cfg.kind !== "cu") throw new RuleError("Only a credit union checks members' accounts.");
        if (x.method === "random" && x.count === undefined) throw new RuleError("Say how many letters for a random sample.");
        if (x.method === "above" && x.cutoff === undefined) throw new RuleError("Say the amount for a sample above an amount.");
        const all = await many<{ id: string; customer: string; bal: number; pid: string }>(c.q, "select d.id, d.customer, (-a.balance)::bigint bal, p.id pid from deposit d join acct a on a.id = d.id join product p on p.id = d.product where d.status = 'open' and -a.balance > 0 order by d.id");
        const pool = all.filter((r) => x.kind === "balances" || r.pid === "share");
        const chosen = x.method === "random" ? new Set(sampleOf(x.seed, pool.map((r) => r.id), x.count!)) : null;
        const pick = pool.filter((r) => (chosen ? chosen.has(r.id) : r.bal >= x.cutoff!));
        if (!pick.length) throw new RuleError("No account is in that sample.");
        const round = (await one<{ id: number }>(c.q, "insert into confirm_round (kind, method, seed, cutoff, day, made_by) values ($1, $2, $3, $4, $5, $6) returning id::int id", [x.kind, x.method, x.seed, x.cutoff ?? null, c.day, c.staff]))!.id;
        for (const r of pick) {
          const lang = await langOf(c.q, r.customer);
          const letter = await write(c, ({ T, es }) => ({ customer: r.customer, kind: "confirm", title: T("Please check your balance", "Por favor, revise su saldo"), about: `confirm:${round}:${r.id}`, body: [T(`We are checking the records of this bank with our customers. Our records show a balance of ${usd(r.bal)} in your account ${r.id} on ${c.day}.`, `Estamos revisando los registros de este banco con nuestros clientes. Nuestros registros muestran un saldo de ${usd(r.bal)} en su cuenta ${r.id} el ${c.day}.`), T("If this is right, sign the reply and send it back. If it is not right, write the amount that you see.", "Si esto es correcto, firme la respuesta y devuélvanosla. Si no es correcto, escriba la cantidad que ve.")] }), lang);
          await c.q.query("insert into confirm (round, deposit, customer, amount, letter) values ($1, $2, $3, $4, $5)", [round, r.id, r.customer, r.bal, letter]);
        }
        if (x.kind === "members") await finishTask(c, "audit", "members-check");
        return { round, letters: pick.length };
      },
    }),
    "confirm.answer": def({
      title: "Write down the answer to a balance letter", who: OFFICE, input: z.strictObject({ round: pos, deposit: id, answer: z.enum(["agrees", "does not agree"]), said: money.optional() }),
      run: async (c, x) => {
        const r = await one<{ amount: number; answer: string | null }>(c.q, "select amount, answer from confirm where round = $1 and deposit = $2", [x.round, x.deposit]);
        if (!r) throw new RuleError("There is no such letter.");
        if (r.answer) throw new RuleError("This letter has an answer already.");
        if (x.answer === "agrees" && x.said !== undefined && x.said !== r.amount) throw new RuleError("The answer agrees, so leave the amount out. Or choose does not agree.");
        if (x.answer === "does not agree") {
          if (x.said === undefined) throw new RuleError("Write the amount that the customer says.");
          if (x.said === r.amount) throw new RuleError("That is the same amount as ours. Choose agrees.");
        }
        await c.q.query("update confirm set answer = $3, said = $4, answered = $5 where round = $1 and deposit = $2", [x.round, x.deposit, x.answer, x.said ?? null, c.day]);
        await finishTask(c, "audit", `confirm:${x.round}:${x.deposit}`);
        return { answer: x.answer };
      },
    }),
    "confirm.second": def({
      title: "Send the second letter for a balance", who: OFFICE, input: z.strictObject({ round: pos, deposit: id }),
      run: async (c, x) => {
        const r = await one<{ customer: string; amount: number; answer: string | null; second_letter: number | null; letter_day: Day }>(c.q, "select cf.customer, cf.amount, cf.answer, cf.second_letter, l.day letter_day from confirm cf join letter l on l.id = cf.letter where cf.round = $1 and cf.deposit = $2", [x.round, x.deposit]);
        if (!r) throw new RuleError("There is no such letter.");
        if (r.answer) throw new RuleError("This letter has an answer already.");
        if (r.second_letter) throw new RuleError("The second letter was sent already.");
        const wait = addBusinessDays(r.letter_day, 10);
        if (wait > c.day) throw new RuleError(`Wait for the answer. The second letter can go on ${wait}.`);
        const lang = await langOf(c.q, r.customer);
        const letter = await write(c, ({ T }) => ({ customer: r.customer, kind: "confirm-2", title: T("Second letter: please check your balance", "Segunda carta: por favor, revise su saldo"), about: `confirm:${x.round}:${x.deposit}`, body: [T(`We have not had your answer to our letter of ${r.letter_day}. Our records show a balance of ${usd(r.amount)} in your account ${x.deposit} on ${r.letter_day}.`, `No hemos recibido su respuesta a nuestra carta del ${r.letter_day}. Nuestros registros muestran un saldo de ${usd(r.amount)} en su cuenta ${x.deposit} el ${r.letter_day}.`), T("Please check it, sign the reply and send it back, even if the balance is right.", "Por favor, revísela, firme la respuesta y devuélvanosla, aunque el saldo sea correcto.")] }), lang);
        await c.q.query("update confirm set second_letter = $3 where round = $1 and deposit = $2", [x.round, x.deposit, letter]);
        await finishTask(c, "audit", `confirm:${x.round}:${x.deposit}`);
        return { letter };
      },
    }),
    "board.paper": def({
      title: "Keep a paper, such as a policy or proof", who: STAFF_ROLES, hide: (x) => ({ ...x, data: `(${x.data.length} characters)` }),
      input: z.strictObject({ name: text, type: z.enum(["application/pdf", "image/png", "image/jpeg", "text/plain"]), data: z.string().min(1).max(6_000_000) }),
      run: async (c, x) => ({ paper: await addDocument(c, { customer: null, about: "board", name: x.name, type: x.type, data: x.data }) }),
    }),
    "finding.add": def({
      title: "Write down a finding", who: ["auditor", "manager"], input: z.strictObject({ text: longText, risk: z.enum(["high", "medium", "low"]), source: z.enum(["audit", "examiner", "inside"]), owner: text, due: date }),
      run: async (c, x) => {
        if (!(await one(c.q, "select 1 from staff where id = $1", [x.owner]))) throw new RuleError("There is no such staff member for the owner.");
        if (x.due < c.day) throw new RuleError("The due day must not be in the past.");
        return { finding: (await one<{ id: number }>(c.q, "insert into finding (text, risk, source, owner, due, made, made_by) values ($1, $2, $3, $4, $5, $6, $7) returning id::int id", [x.text, x.risk, x.source, x.owner, x.due, c.day, c.staff]))!.id };
      },
    }),
    "finding.answer": def({
      title: "Answer a finding", who: STAFF_ROLES, input: z.strictObject({ finding: pos, answer: longText, proof: pos.optional() }),
      run: async (c, x) => {
        const f = await one<{ owner: string; closed: Day | null; proof: number | null }>(c.q, "select owner, closed, proof::int proof from finding where id = $1", [x.finding]);
        if (!f) throw new RuleError("There is no such finding.");
        if (f.closed) throw new RuleError("This finding is closed.");
        if (f.owner !== c.staff) throw new RuleError("Only the owner of this finding can answer it.");
        if (x.proof !== undefined && !(await one(c.q, "select 1 from document where id = $1", [x.proof]))) throw new RuleError("That paper is not in the documents.");
        await c.q.query("update finding set answer = $2, answered = $3, proof = coalesce($4, proof) where id = $1", [x.finding, x.answer, c.day, x.proof ?? null]);
        return { finding: x.finding };
      },
    }),
    "finding.close": def({
      title: "Close a finding, with proof", who: ["auditor"], input: z.strictObject({ finding: pos }),
      run: async (c, x) => {
        const f = await one<{ owner: string; closed: Day | null; answer: string | null; proof: number | null }>(c.q, "select owner, closed, answer, proof::int proof from finding where id = $1", [x.finding]);
        if (!f) throw new RuleError("There is no such finding.");
        if (f.closed) throw new RuleError("This finding is closed already.");
        if (!f.answer) throw new RuleError("The owner has not answered yet.");
        if (!f.proof) throw new RuleError("Keep the proof before closing. Answer with the paper.");
        if (f.owner === c.staff) throw new RuleError("The owner cannot close the finding. A different auditor must do it.");
        await c.q.query("update finding set closed = $2, closed_by = $3 where id = $1", [x.finding, c.day, c.staff]);
        await finishTask(c, "audit", `finding:${x.finding}`);
        return { finding: x.finding };
      },
    }),
  },
  reports: {
    "owner-report": {
      title: "Dealings with the owner, for the nonprofit's board", who: ["manager", "board", "auditor"],
      run: async (q: Q, bank: Bank, from: Day, to: Day): Promise<Report> => {
        const title = "Dealings with the owner, for the nonprofit's board";
        if (bank.cfg.kind !== "npo") return { title, note: "Only a nonprofit-owned bank has dealings with its owner.", heads: [], rows: [] };
        const rows = await many<{ day: Day; kind: string; what: string; amount: number; bank_pays: boolean; market: number | null; owner: string }>(q, "select d.day, d.kind, d.what, d.amount, d.bank_pays, d.market, c.name owner from dealing d join customer c on c.id = d.owner where d.day between $1 and $2 order by d.day, d.id", [from, to]);
        const s = await standing(q), rules = await loadRules(q, "npo");
        const covered = await one<{ n: number }>(q, "select coalesce(sum(amount), 0)::bigint n from dealing where kind in ('asset','guarantee')");
        const cov = s.toOwner + covered!.n;
        const limits = (["owner-loans", "affiliate-all"] as const).map((rid) => { const r = ruleOn(rules, rid, "npo", to); return r ? [`Limit ${r.value}% (${r.cite})`, usd(Math.floor((s.ownersMoney * Number(r.value)) / 100)), usd(cov), cov > Math.floor((s.ownersMoney * Number(r.value)) / 100) ? "Over" : "Within"] : null; }).filter((x): x is string[] => x !== null);
        const out: (string | number | null)[][] = rows.map((r) => [r.day, r.owner, r.kind, r.what, r.amount, r.bank_pays ? "bank pays" : "owner pays", r.market, r.market === null ? "No market price given" : (r.bank_pays ? r.amount <= r.market : r.amount >= r.market) ? "On market terms" : "Not on market terms"]);
        return { title, note: `Dealings from ${from} to ${to}. The loans to the owner come from the list of loans and credit lines. Limits: covered dealings with the owner (section 23A) against the limit. Only one affiliate is known to the program: the owner.`, heads: ["Day", "Owner", "Kind", "What", "$Amount", "Who pays", "$Market price", "Market terms (23B)"], rows: [...out, ...limits.map((l) => [l[0]!, null, null, null, null, null, null, `${l[1]} limit, ${l[2]} now, ${l[3]}`])] };
      },
    },
  },
  reads: (t) => {
    t.read("board/packets", BOARD_READ, async (b) => ({ rows: await many(b.pool, "select month, as_of, numbers, made_by from packet order by month desc") }));
    t.read("board/now", BOARD_READ, async (b, _w, { query }) => {
      const d = await t.today(b), m = query["month"] ?? monthOf(d);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new BadRequest("Write the month like 2026-12.");
      if (m > monthOf(d)) throw new BadRequest("That month has not come yet.");
      return packetNumbers(b.pool, b, d, m);
    });
    t.read("meetings", BOARD_READ, async (b, w) => {
      const bodies = await many(b.pool, "select id, name, kind, quorum, approves from body order by name");
      const members = await many(b.pool, "select m.id, m.body, m.name, m.staff, m.term_from, m.term_to from member m order by m.body, m.name");
      const meetings = await many<{ id: number; body: string; day: Day; minutes: string | null; minutes_by: string | null }>(b.pool, "select id::int id, body, day, minutes, minutes_by from meeting order by day desc, id desc limit 200");
      const att = await many<{ meeting: number; member: string; came: boolean }>(b.pool, "select meeting::int meeting, member, came from attendance");
      const motions = await many<{ id: number; meeting: number; text: string; result: string | null; closed: Day | null }>(b.pool, "select id::int id, meeting::int meeting, text, result, closed from motion order by id");
      const votes = await many<{ motion: number; member: string; how: string }>(b.pool, "select motion::int motion, member, how from vote");
      const leaves = await many<{ id: number; meeting: number; member: string; motion: number | null; why: string }>(b.pool, "select id::int id, meeting::int meeting, member, motion::int motion, why from left_room order by id");
      const yes = await many<{ id: number; about: string; day: Day; meeting: number; yes: number; no: number; away: number }>(b.pool, "select id::int id, about, day, meeting::int meeting, yes, no, away from meeting_yes order by id");
      const dealings = b.cfg.kind === "npo" ? await many<{ id: number; day: Day; what: string }>(b.pool, "select id::int id, day, what from dealing order by id desc limit 100") : [];
      await t.log(b, w.id, "opened the meetings page");
      return {
        bodies, members, dealings,
        meetings: meetings.map((m) => ({
          ...m,
          came: att.filter((a) => a.meeting === m.id && a.came).map((a) => a.member),
          left: leaves.filter((l) => l.meeting === m.id),
          motions: motions.filter((x) => x.meeting === m.id).map((x) => ({ ...x, votes: votes.filter((v) => v.motion === x.id) })),
          yes: yes.filter((y) => y.meeting === m.id || y.about === `minutes:${m.id}`),
        })),
      };
    });
    t.read("policies", BOARD_READ, async (b) => {
      const d = await t.today(b);
      const all = await many<{ id: string; version: number; name: string; owner: string; kind: string; body: string | null; paper: number | null; made: Day; last: Day | null }>(b.pool, "select p.id, p.version, p.name, p.owner, p.kind, p.body, p.paper::int paper, p.made, (select max(y.day) from meeting_yes y where y.about = 'policy:' || p.id || ':' || p.version and y.yes > y.no) last from policy p order by p.id, p.version");
      const rules = await many<{ policy: string; version: number; rule: string }>(b.pool, "select policy, version, rule from policy_rule");
      const current = all.filter((p, i) => i === all.length - 1 || all[i + 1]!.id !== p.id).map((p) => {
        const due = addDays(p.last ?? p.made, p.last ? 365 : 30);
        return { ...p, rules: rules.filter((r) => r.policy === p.id && r.version === p.version).map((r) => r.rule), due, late: due < d, versions: all.filter((x) => x.id === p.id).length };
      });
      return { policies: current, history: all };
    });
    t.read("owners", OWNERS_READ, async (b, w, { query }) => {
      const d = await t.today(b), kind = b.cfg.kind, named = w.role !== "board" && w.role !== "admin";
      await t.log(b, w.id, "opened the owners and members page");
      let on = d; const qd = query["day"];
      if (qd) { try { on = asDay(qd); } catch { on = d; } }
      if (kind === "bank") {
        const total = await one<{ total: number }>(b.pool, "select total from share_total");
        const holders = await many(b.pool, `select c.id, ${named ? "c.name" : "c.id"} name, (coalesce((select sum(shares) from share_move m where m.to_owner = c.id), 0) - coalesce((select sum(shares) from share_move m where m.from_owner = c.id), 0))::int shares from customer c where c.id in (select to_owner from share_move union select from_owner from share_move where from_owner is not null) order by shares desc, c.id`);
        return { kind, total: total?.total ?? null, issued: await issued(b.pool), holders, ...(await yearlyData(b.pool, "bank")) };
      }
      if (kind === "cu") {
        const membership = await one<{ text: string; set_day: Day }>(b.pool, "select text, set_day from membership");
        const checks = await many(b.pool, `select distinct on (j.customer) j.customer id, ${named ? "c.name" : "j.customer"} name, j.ok, ${named ? "j.basis" : "null::text"} basis, j.day from join_check j join customer c on c.id = j.customer order by j.customer, j.id desc`);
        const members = await many(b.pool, `select distinct c.id, ${named ? "c.name" : "c.id"} name from deposit dp join customer c on c.id = dp.customer where dp.product = 'share' and dp.opened <= $1 and (dp.closed is null or dp.closed > $1) order by 2`, [on]);
        const volunteers = await many(b.pool, "select id, name, role, since, until from volunteer order by until nulls first, id");
        const supervisory = await many(b.pool, "select m.id, m.name, m.term_from, m.term_to from member m join body bd on bd.id = m.body where bd.kind = 'supervisory' order by m.name");
        const audits = await many(b.pool, "select cc.year, cc.day, cc.result from committee_check cc join body bd on bd.id = cc.body order by cc.year desc");
        const twoYear = await one<{ day: Day | null }>(b.pool, "select max(day) as day from confirm_round where kind = 'members'");
        return { kind, membership, checks, members, onDay: on, volunteers, supervisory, audits, lastMemberCheck: twoYear?.day ?? null, ...(await yearlyData(b.pool, "cu")) };
      }
      if (kind === "npo") {
        const s = await standing(b.pool), rules = await loadRules(b.pool, "npo");
        const dealings = await many(b.pool, `select d.id, d.day, ${named ? "c.name" : "d.owner"} owner, ${named ? "c.id" : "d.owner"} owner_id, d.kind, d.what, d.amount, d.bank_pays, d.market from dealing d join customer c on c.id = d.owner order by d.day desc, d.id desc limit 300`);
        const covered = await one<{ n: number }>(b.pool, "select coalesce(sum(amount), 0)::bigint n from dealing where kind in ('asset','guarantee')");
        const ownLoans = await many(b.pool, `select l.id, ${named ? "c.name" : "c.id"} name, l.status, (l.state->>'rate') rate from credits l join customer c on c.id = l.customer where c.is_owner and l.status = 'active' order by l.id`);
        const others = await one<{ rate: string | null }>(b.pool, "select round(avg((l.state->>'rate')::numeric), 2)::text rate from credits l join customer c on c.id = l.customer where l.status = 'active' and not c.is_owner");
        const limits = (["owner-loans", "affiliate-all"] as const).map((rid) => { const r = ruleOn(rules, rid, "npo", d); return r ? { id: rid, value: r.value, cite: r.cite, max: Math.floor((s.ownersMoney * Number(r.value)) / 100) } : null; }).filter((x) => x !== null);
        return { kind, ownersMoney: s.ownersMoney, covered: s.toOwner + covered!.n, limits, dealings, ownLoans, otherLoanRate: others?.rate ?? null };
      }
      return { kind, note: "A city bank has no owners or members page. Its owners are in the bank setup." };
    });
    t.read("audit", AUDIT_READ, async (b, w) => {
      await t.log(b, w.id, "opened the audit page");
      const packets = await many(b.pool, "select id::int id, purpose, from_day, to_day, seed, sample, made, made_by from audit_packet order by id desc");
      const rounds = await many(b.pool, "select r.id::int id, r.kind, r.method, r.seed, r.cutoff, r.day, count(c.deposit)::int letters, count(c.answer)::int answered, count(*) filter (where c.answer = 'agrees')::int agrees, count(*) filter (where c.answer = 'does not agree')::int disagrees, count(*) filter (where c.deposit is not null and c.answer is null)::int waiting from confirm_round r left join confirm c on c.round = r.id group by r.id order by r.id desc");
      const findings = await many(b.pool, "select id::int id, text, risk, source, owner, due, made, answer, answered, proof::int proof, closed, closed_by from finding order by closed nulls first, due, id");
      const letters = await many(b.pool, "select cf.round::int round, cf.deposit, cf.customer, c.name, cf.amount, cf.letter, cf.second_letter, cf.answer, cf.said, cf.answered, l.title, l.body, l.day, l.sent, l.way, l2.body second_body from confirm cf join customer c on c.id = cf.customer join letter l on l.id = cf.letter left join letter l2 on l2.id = cf.second_letter order by cf.round desc, cf.deposit limit 500");
      return { packets, rounds, findings, letters, kind: b.cfg.kind };
    });
    t.read("audit/:id/:file", AUDIT_READ, async (b, w, { params }, reply) => {
      const pid = Number(params["id"]), file = params["file"] as CheckFile;
      if (!Number.isSafeInteger(pid) || !CHECKS.includes(file)) throw new BadRequest("There is no such file.", 404);
      const p = await one<{ from_day: Day; to_day: Day; sample: { deposits: string[]; loans: string[] } }>(b.pool, "select from_day, to_day, sample from audit_packet where id = $1", [pid]);
      if (!p) throw new BadRequest("There is no such audit packet.", 404);
      await t.log(b, w.id, "took an audit file", `${pid}/${file}`);
      const [heads, rows] = await auditFile(b.pool, p, file);
      return reply.type("text/csv").header("content-disposition", `attachment; filename="${b.id}-audit-${pid}-${file}.csv"`).send(csv(heads, rows));
    });
    t.read("my-findings", "all", async (b, w) => {
      const findings = await many(b.pool, "select id::int id, text, risk, source, owner, due, made, answer, answered, proof::int proof, closed, closed_by from finding where owner = $1 order by closed nulls first, due, id", [w.id]);
      await t.log(b, w.id, "opened their findings page");
      return { findings, me: w.id };
    });
    t.read("board/paper/:id", STAFF_ROLES, async (b, w, { params }, reply) => {
      const id = Number(params["id"]);
      if (!Number.isSafeInteger(id) || id <= 0) throw new BadRequest("There is no such paper.", 404);
      const doc = await one<{ name: string; type: string; data: Buffer }>(b.pool, "select name, type, data from document where id = $1", [id]);
      if (!doc) throw new BadRequest("There is no such paper.", 404);
      const policy = await one<{ id: string }>(b.pool, "select id from policy where paper = $1 limit 1", [id]);
      const finding = await one<{ owner: string }>(b.pool, "select owner from finding where proof = $1 limit 1", [id]);
      const allowed = ["manager", "auditor"].includes(w.role) || ((w.role === "board" || w.role === "admin") && !!policy) || (!!finding && finding.owner === w.id);
      if (!allowed) throw new BadRequest("This paper is not for your job.", 403);
      await t.log(b, w.id, "opened a paper", String(id));
      const name = doc.name.replace(/[^a-zA-Z0-9._-]/g, "_");
      return reply.type(doc.type).header("content-disposition", `inline; filename="${name}"`).send(doc.data);
    });
  },
  look: async (c, x) => {
    if (x.what !== "open" || c.bank.cfg.kind !== "cu") return;
    const latest = await one<{ ok: boolean; basis: string }>(c.q, "select ok, basis from join_check where customer = $1 order by id desc limit 1", [x.customer]);
    if (latest && !latest.ok) throw new RuleError(`This person is not in the field of membership, so no account can be opened. ${latest.basis}`);
    if (!latest) {
      const open = await one(c.q, "select 1 from deposit where customer = $1 and status = 'open'", [x.customer]);
      if (open) return;
      const who = await one<{ since: Day }>(c.q, "select since from customer where id = $1", [x.customer]);
      const start = await one<{ d: Day | null }>(c.q, "select min(day) as d from entry");
      if (who && start?.d && who.since < start.d) return; // joined before this program, so no check for each old account
      await addTask(c, { area: "board", text: "Check that a new member may join, before the account is used", due: c.day, who: "operations", page: "owners", about: `join:${x.customer}` });
    }
  },
  loanChecks: async (c, x) => {
    if (c.bank.cfg.kind !== "npo") return [];
    const who = await rootOf(c.q, x.customer);
    if (!who?.owner) return [];
    const rules = await loadRules(c.q, "npo"), ownersMoney = totals(await trial(c.q)).ownersMoney, notLoan = x.id ?? "";
    const loansOne = (await owes(c, x.customer, notLoan)) + x.ownPart, dealsOne = await coveredDeals(c.q, who.root);
    const loansAll = (await ownerLoans(c, notLoan)) + x.ownPart, dealsAll = await coveredDeals(c.q);
    const out: Finding[] = [], addRule = (rid: string, total: Cents): void => { const r = ruleOn(rules, rid, "npo", c.day); if (r) out.push(ownerLimitFinding(r, total, ownersMoney)); };
    if (dealsOne > 0) addRule("owner-loans", loansOne + dealsOne);
    addRule("affiliate-all", loansAll + dealsAll);
    return out;
  },
  proof: async (q) => {
    const bad: string[] = [], t = await one<{ total: number }>(q, "select total from share_total");
    const iss = await issued(q);
    if (t && iss > t.total) bad.push(`Shares issued (${iss}) are more than the number in the setup (${t.total}).`);
    for (const n of await many<{ owner: string; n: number }>(q, "select owner, sum(delta)::int n from (select to_owner owner, shares delta from share_move union all select from_owner, -shares from share_move where from_owner is not null) x group by owner having sum(delta) < 0"))
      bad.push(`${n.owner} would have ${n.n} shares, which is less than none.`);
    const kind = (await one<{ kind: string }>(q, "select value->>'kind' kind from setting where key = 'config'"))?.kind;
    if (kind === "bank" || kind === "cu") {
      for (const v of await many<{ year: number; voter: string; shares: number; record_day: Day }>(q, "select v.year, v.voter, v.shares, y.record_day from yearly_vote v join yearly_meeting y on y.year = v.year")) {
        if (kind === "bank") {
          const have = await holding(q, v.voter, v.record_day);
          if (v.shares > have) bad.push(`Owner ${v.voter} voted with ${v.shares} shares at the ${v.year} meeting, but held ${have} on the record day ${v.record_day}.`);
        } else if (!(await isMember(q, v.voter, v.record_day))) bad.push(`Member ${v.voter} voted at the ${v.year} meeting, but had no share account on the record day ${v.record_day}.`);
      }
    }
    return bad;
  },
  night: async (c) => {
    // Policies: a yes from the board each year. The task shows 30 days before it is due.
    const pols = await many<{ id: string; version: number; name: string; made: Day; last: Day | null }>(c.q, "select p.id, p.version, p.name, p.made, (select max(y.day) from meeting_yes y where y.about = 'policy:' || p.id || ':' || p.version and y.yes > y.no) last from policy p where p.version = (select max(q.version) from policy q where q.id = p.id)");
    for (const p of pols) {
      const due = addDays(p.last ?? p.made, p.last ? 365 : 30);
      if (due <= addDays(c.day, 30)) await addTask(c, { area: "board", text: `The board must say yes to this policy: ${p.name}`, due, who: "board", page: "policies", about: `policy:${p.id}:${p.version}` });
    }
    if (c.bank.cfg.kind === "cu") {
      const y = yearOf(c.day);
      if (!(await one(c.q, "select 1 from committee_check where year = $1 and kind = 'annual audit'", [y]))) await addTask(c, { area: "board", text: `The supervisory committee must finish its audit for ${y}`, due: `${y}-12-31`, who: "board", page: "owners", about: `audit:${y}` });
      const rules = await loadRules(c.q, "cu"), r = ruleOn(rules, "member-check-days", "cu", c.day);
      const last = await one<{ day: Day | null }>(c.q, "select max(day) as day from confirm_round where kind = 'members'");
      if (r) {
        const due = last?.day ? addDays(last.day, Number(r.value)) : c.day;
        if (due <= addDays(c.day, 30)) await addTask(c, { area: "audit", text: "Check members' accounts against the books, every two years", due, who: "manager", page: "audit", about: "members-check" });
      }
    }
    // Balance letters with no answer after 10 business days: the second letter is due.
    for (const r of await many<{ round: number; deposit: string; day: Day }>(c.q, "select cf.round::int round, cf.deposit, l.day from confirm cf join letter l on l.id = cf.letter where cf.answer is null and cf.second_letter is null")) {
      const due = addBusinessDays(r.day, 10);
      if (due <= c.day) await addTask(c, { area: "audit", text: "A letter to prove a balance has no answer. Send the second letter.", due, who: "manager", page: "audit", about: `confirm:${r.round}:${r.deposit}` });
    }
    for (const f of await many<{ id: number; text: string; due: Day }>(c.q, "select id::int id, text, due from finding where closed is null")) await addTask(c, { area: "audit", text: `Open finding ${f.id}: ${f.text.slice(0, 80)}`, due: f.due, who: "auditor", page: "audit", about: `finding:${f.id}` });
  },
  practice: {
    start: async (k) => {
      if (k.b.cfg.kind === "bank") {
        await k.act("demo-admin", "shares.total", { total: 1000 });
        const owners = (await many<{ id: string }>(k.b.pool, "select id from customer where kind = 'person' order by id limit 3")).map((r) => r.id);
        for (const [i, to] of owners.entries()) await k.act("demo-operations", "share.move", { from: null, to, shares: [400, 300, 300][i]!, why: "First issue of shares" });
        await k.act("demo-admin", "body.add", { id: "board", name: "Board of directors", kind: "board", quorum: 2 }, false);
        for (const [id, name, staff] of [["bea", "Bea Hathorne", "demo-board"], ["ruth", "Ruth Adair", undefined], ["sam", "Sam Ocampo", undefined]] as const) await k.act("demo-manager", "member.add", { id, body: "board", name, staff, from: "2026-01-01" }, false);
        await k.act("demo-manager", "policy.add", { id: "conflicts", name: "Conflicts of interest", owner: "demo-manager", kind: "text", body: "A board member who has a conflict tells the board, and leaves the room for that vote.", rules: ["one-borrower"] }, false);
      }
      if (k.b.cfg.kind === "cu") {
        await k.act("demo-admin", "membership.set", { text: "People who live or work in Vista Verde County." });
        await k.b.pool.query("insert into join_check (customer, day, ok, basis, made_by) select c.id, $1, true, 'joined before this program', 'system' from customer c where c.since < (select min(day) from entry)", [k.day]);
        await k.act("demo-admin", "body.add", { id: "supervisory", name: "Supervisory committee", kind: "supervisory", quorum: 2 }, false);
        for (const [id, name] of [["gwen", "Gwen Teal"], ["hal", "Hal Brisk"]] as const) await k.act("demo-manager", "member.add", { id, body: "supervisory", name, from: "2026-01-01" }, false);
      }
      if (k.b.cfg.kind === "npo") {
        const owner = await one<{ id: string }>(k.b.pool, "select id from customer where is_owner order by id limit 1");
        if (owner) await k.act("demo-manager", "dealing.add", { owner: owner.id, kind: "service", what: "Core processing, paid to the owner's company", amount: 120_000, bankPays: true, market: 150_000 }, false);
      }
    },
    day: async (k) => {
      if (k.b.cfg.kind === "bank" && k.day === "2026-09-28") {
        const meeting = await k.act("demo-manager", "meeting.add", { body: "board", day: k.day, came: ["bea", "ruth", "sam"] }, false);
        if (meeting) {
          const motion = await k.act("demo-manager", "motion.add", { meeting: meeting.meeting, text: "Accept the minutes of the last meeting" }, false);
          if (motion) await k.act("demo-manager", "motion.vote", { motion: motion.motion, votes: [{ member: "bea", how: "yes" }, { member: "ruth", how: "yes" }, { member: "sam", how: "abstain" }] }, false);
          await k.act("demo-manager", "minutes.write", { meeting: meeting.meeting, minutes: "The board met. The owners' shares were issued. The minutes were accepted." }, false);
        }
      }
      if (k.b.cfg.kind === "npo" && k.day === "2026-09-29") await k.act("demo-operations", "confirm.make", { kind: "balances", method: "random", count: 3, seed: 7 }, false);
      if (k.b.cfg.kind === "cu" && k.day === "2026-09-28") {
        for (const c of await many<{ id: string }>(k.b.pool, "select id from customer order by id limit 2")) await k.act("demo-operations", "join.check", { customer: c.id, ok: true, basis: "Lives in the county." }, false);
      }
    },
    end: async (k) => {
      if (k.b.cfg.kind === "bank") {
        const who = await one<{ id: string }>(k.b.pool, "select id from customer where kind = 'person' order by id limit 1");
        if (who) await k.act("demo-auditor", "finding.add", { text: "Two board members did not sign the conflicts form.", risk: "medium", source: "audit", owner: "demo-operations", due: addDays(k.day, 30) }, false);
        await k.act("demo-manager", "packet.send", { month: "2026-09" }, false);
        await k.act("demo-auditor", "audit.make", { purpose: "Visit in the first weeks", from: "2026-09-26", to: k.day, seed: 2026 }, false);
      }
    },
  },
});
