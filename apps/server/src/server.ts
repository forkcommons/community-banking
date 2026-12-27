import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import fixed from "@fastify/static";
import { add, addDays, apyOfRate, checkAll, daysLate, interestDue, maturity, monthStart, nextDue, outlook, parts, payoff, ruleOn, sign, day as asDay } from "@cb/engine";
import type { Cents, Day, Group, Standing } from "@cb/engine";
import Fastify from "fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { BadRequest, COMMANDS, decide, run } from "./commands.ts";
import type { Outcome, Role } from "./commands.ts";
import { yesFrom } from "./define.ts";
import { AREAS } from "./registry.ts";
import type { Tools, Who } from "./registry.ts";
import { proof } from "./close.ts";
import { loadRules, many, one } from "./db.ts";
import type { Bank } from "./db.ts";
import { deliver } from "./deliver.ts";
import { feeTotals } from "./fees.ts";
import { available, DEPOSIT, overdrawn, totals, trial } from "./ledger.ts";
import { tiersOn } from "./areas/products/kinds.ts";
import type { DepositRow } from "./ledger.ts";
import { LOAN } from "./loans.ts";
import type { LoanRow } from "./loans.ts";
import { exportAll } from "./portable.ts";
import { months, REPORTS, statement, toCsv } from "./reports.ts";
import { hashPassword, passwordOk, sha256, show, totpStep, fingerprint } from "./secrets.ts";
import { standing } from "./standing.ts";
import { hideRows, STAFF_NAME, staffAccounts, touches } from "./limits.ts";
import type { Hide } from "./limits.ts";
import { lookSoon } from "./areas/house.ts";
import { writeLog } from "./logfile.ts";

/** The jobs that may see customers and their money. The board and the admin work without names. */
const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
/** The limits, without the name of the largest borrower for a job that must not see names. */
const standingFor = async (q: Bank["pool"], w: Who): Promise<Standing> => {
  const s = await standing(q);
  // A teller or lender does not learn that the largest borrower is a colleague.
  const theirs = HIDDEN_FROM.includes(w.role) ? (await staffAccounts(q)).map((x) => x.name) : [];
  const named = (name: string): boolean => SEE.includes(w.role) && !theirs.includes(name);
  return { ...s, topBorrower: { ...s.topBorrower, name: named(s.topBorrower.name) ? s.topBorrower.name : "The largest borrower" }, topShared: { ...s.topShared, name: named(s.topShared.name) ? s.topShared.name : "The largest shared borrower" } };
};
const PAGE = 50, IDLE = "30 minutes", LONGEST = "10 hours";
/** The reports of the core and of each area. */
const reports: typeof REPORTS = Object.assign({}, REPORTS, ...AREAS.map((a) => a.reports ?? {})) as never;
/** Commands that only the rules officer may see in the action log or the approval list. */
const SECRET_TYPES = Object.entries(COMMANDS).filter(([, d]) => d.secret).map(([k]) => k);
/** Log lines that name secret case work. Other jobs do not see them. */
const SECRET_LOG = ["opened the secret cases page", "looked at a case", "looked at a suspicious activity report", "took a draft suspicious activity report", "looked at a government name request"];
const dummy = hashPassword("no one has this password");
/** Every address that can be asked for data, so that a test can walk over all of them. */
export const ROUTES = new Set<string>();
/** Every read and the jobs that may use it. The list of who can do what is made from this. */
export const READS = new Map<string, Role[] | "all">();
/**
 * The screens that show no name, address, account number or note about a person. Every other screen writes in the record of looks,
 * so a new screen is recorded until someone puts it here on purpose. A test walks over all screens.
 */
export const NO_PERSONAL: ReadonlySet<string> = new Set(["me", "branches", "products", "books", "book-lines", "closed", "reports", "kinds", "sar-count", "returns/home-place/:id"]);
/** Lines that only say "someone looked at this list". A page that asks again by itself writes them once in ten minutes. */
const LIST_LINES: ReadonlySet<string> = new Set(["looked at the loan desk", "looked at what protects the loans", "looked at the fair-treatment figures", "looked at home loan data", "looked at a list", "looked at the list of looks", "looked at changed details", "opened the meetings page", "opened the owners and members page", "opened the audit page", "opened their findings page", "opened the secret cases page", "looked at customers to check", "looked at frozen accounts and court orders", "looked at deposit insurance", "looked at a list of papers", "looked at accounts below zero", "looked at sleeping accounts", "opened the tax forms", "looked at returned transfers", "looked at company payments"]);
/** Choices that the screens make themselves. Everything else in a filter may be words that a person typed. */
const CHOICES = new Set(["day", "from", "late", "month", "quarter", "skip", "to", "year"]);
/** Which part of a list was asked for. Search words are not kept, only that there was a search and a keyed fingerprint of them, so that the same search is seen again. The reason for opening a staff account is kept in its own line, not here. */
const filterOf = (query: Record<string, string | undefined>): string => {
  const all = Object.entries(query).filter(([k, v]) => k !== "reason" && v).sort(([a], [b]) => a.localeCompare(b));
  const choice = ([k, v]: [string, string | undefined]): boolean => CHOICES.has(k) && /^(\d{1,6}|\d{4}-\d\d(-\d\d)?|\d{4}-?Q[1-4]|true|false)$/.test(v!);
  const words = all.filter((x) => !choice(x));
  return [...all.filter(choice).map(([k, v]) => `${k}=${v}`), ...(words.length ? [`search ${fingerprint(JSON.stringify(words)).slice(0, 16)}`] : [])].join(" ");
};
/** These jobs see "Staff account" in place of the name of a colleague, and must give a reason to open one. */
const HIDDEN_FROM: Role[] = ["teller", "lender"];
/** A person who may still use the program today. */
const AT_WORK = (t: string): string => `${t}.active and not coalesce((select day from bank_day) between ${t}.lock_from and ${t}.lock_to, false)`;

export function buildServer(banks: ReadonlyMap<string, Bank>, options: { secureCookies?: boolean; web?: string; tls?: { cert: Buffer; key: Buffer } } = {}): FastifyInstance {
  const app = Fastify({ logger: { level: "warn" }, bodyLimit: 6_000_000, ...(options.tls ? { https: options.tls } : {}) }) as unknown as FastifyInstance;
  const bankOf = (r: FastifyRequest): Bank => { const b = banks.get((r.params as { bank: string }).bank); if (!b) throw new BadRequest("There is no such bank.", 404); return b; };
  const cookie = (b: Bank): string => `cb_${b.id}`;
  const tokenOf = (r: FastifyRequest, b: Bank): string | undefined => r.headers.cookie?.split(";").map((x) => x.trim().split("=")).find(([k]) => k === cookie(b))?.[1];
  const setCookie = (reply: FastifyReply, b: Bank, value: string, age: number): void => { reply.header("set-cookie", `${cookie(b)}=${value}; Path=/api/${b.id}; HttpOnly; SameSite=Strict; Max-Age=${age}${options.secureCookies ? "; Secure" : ""}`); };
  /** What the screen that is being answered has asked for, and whether it wrote its own line. */
  const reading = new AsyncLocalStorage<{ filter: string; logged: boolean }>();
  const log = async (b: Bank, staff: string | null, what: string, about: string | null = null): Promise<void> => {
    const r = reading.getStore(), list = !!r && LIST_LINES.has(what);
    if (r && what !== "opened a staff account") r.logged = true;
    if (list) about = [about, r!.filter].filter(Boolean).join(" ") || null;
    // Only the list lines are written once in ten minutes. A record that is opened is written every time.
    const done = await b.pool.query(`insert into log (staff, what, about) select $1, $2, $3${list ? " where not exists (select 1 from log where at > now() - interval '10 minutes' and staff is not distinct from $1 and what = $2 and about is not distinct from $3)" : ""}`, [staff, what, about]);
    if (done.rowCount) writeLog(b.id, { kind: "look", staff, what, about });
  };

  async function who(r: FastifyRequest, b: Bank, first = false): Promise<Who & { mustChange: boolean }> {
    const token = tokenOf(r, b);
    const s = token && await one<Who & { mustChange: boolean }>(b.pool, `update session s set expires = now() + interval '${IDLE}' from staff t where s.token_hash = $1 and s.expires > now() and s.made > now() - interval '${LONGEST}' and t.id = s.staff and ${AT_WORK("t")} returning t.id, t.name, t.role, t.must_change "mustChange"`, [sha256(token)]);
    if (!s) throw new BadRequest("Please sign in.", 401);
    if (s.mustChange && !first) throw new BadRequest("Change your first password before you do anything else.", 403);
    return s;
  }
  async function enter(b: Bank, reply: FastifyReply, w: Who): Promise<Who> {
    const token = randomBytes(32).toString("base64url");
    await b.pool.query("delete from session where expires < now()");
    await b.pool.query(`insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '${IDLE}')`, [sha256(token), w.id]);
    setCookie(reply, b, token, 36_000);
    return w;
  }

  app.addHook("onRoute", (r) => { if ([r.method].flat().includes("GET") && r.url.startsWith("/api/")) ROUTES.add(r.url); });
  app.setErrorHandler(async (e: Error & { statusCode?: number }, r, reply) => {
    if (e instanceof BadRequest) return reply.code(e.code).send({ error: e.message });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: "That request is not right." });
    r.log.error(e);
    return reply.code(500).send({ error: "Something went wrong here. Nothing was changed." });
  });
  app.addHook("onRequest", async (r, reply) => {
    if (options.tls || options.secureCookies) reply.header("strict-transport-security", "max-age=31536000");
    reply.headers({ "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    if (r.url.startsWith("/api/")) reply.header("cache-control", "no-store");
    // Another website must not be able to use a signed-in browser.
    if (r.method !== "GET" && r.method !== "HEAD") { let host = ""; try { host = new URL(r.headers.origin ?? "").host; } catch { /* stays empty */ } if (host !== r.headers.host) throw new BadRequest("This request came from another website.", 403); }
  });

  app.get("/api/banks", async () => Promise.all([...banks.values()].map(async (b) => ({ id: b.id, kind: b.cfg.kind, name: b.cfg.name, what: b.cfg.what, demo: b.cfg.demo, day: (await one<{ day: Day }>(b.pool, "select day from bank_day"))!.day }))));

  app.post("/api/:bank/login", async (r, reply) => {
    const b = bankOf(r), x = z.object({ user: z.string().max(50), password: z.string().max(200), code: z.string().max(10) }).safeParse(r.body);
    if (!x.success) throw new BadRequest("Give a name, a password and a code.");
    // Each try counts as a mistake before we look at the password. So many tries at one moment cannot get past the lock.
    const s = await one<Who & { password: string | null; totp: string | null }>(b.pool, `update staff set failed = case when failed >= 4 then 0 else failed + 1 end, locked_until = case when failed >= 4 then now() + interval '15 minutes' end where id = $1 and ${AT_WORK("staff")} and role <> 'system' and (locked_until is null or locked_until < now()) returning id, name, role, password, totp`, [x.data.user]);
    const good = await passwordOk(x.data.password, s?.password ?? dummy), step = s?.totp ? totpStep(show(s.totp), x.data.code) : null;
    // Each code works one time. The answer is the same for every kind of mistake.
    const ok = s && good && s.password && step !== null && (await b.pool.query("update staff set failed = 0, locked_until = null, totp_step = $2 where id = $1 and totp_step < $2", [s.id, step])).rowCount === 1;
    if (!s || !ok) {
      await log(b, s?.id ?? null, "sign-in failed");
      lookSoon(b);
      throw new BadRequest("The name, password or code is wrong. After five mistakes, wait 15 minutes.", 401);
    }
    await log(b, s.id, "signed in");
    return enter(b, reply, { id: s.id, name: s.name, role: s.role });
  });
  app.post("/api/:bank/demo", async (r, reply) => {
    const b = bankOf(r);
    if (!b.cfg.demo) throw new BadRequest("This is not a demo.", 403);
    const s = await one<Who>(b.pool, "select id, name, role from staff where (role = $1 or id = $1) and id like 'demo-%' and active order by id limit 1", [(r.body as { role?: string } | null)?.role ?? ""]);
    if (!s) throw new BadRequest("There is no such job.");
    await log(b, s.id, "signed in to the demo");
    return enter(b, reply, s);
  });
  app.post("/api/:bank/logout", async (r, reply) => { const b = bankOf(r), t = tokenOf(r, b); if (t) await b.pool.query("delete from session where token_hash = $1", [sha256(t)]); setCookie(reply, b, "", 0); return { ok: true }; });

  const read: Tools["read"] = (path, jobs, work) => {
    app.get(`/api/:bank/${path}`, async (r, reply) => {
      const b = bankOf(r), w = await who(r, b, path === "me");
      if (jobs !== "all" && !jobs.includes(w.role)) throw new BadRequest("Your job does not include this page.", 403);
      const query = r.query as Record<string, string | undefined>, params = r.params as Record<string, string>, asked = { filter: filterOf(query), logged: false };
      const out = await reading.run(asked, () => work(b, w, { params, query }, reply));
      // The one common line: who looked, when, which list and which filter. Never what was on it.
      if (!NO_PERSONAL.has(path) && !asked.logged) await reading.run(asked, () => log(b, w.id, "looked at a list", path.replace(/:(\w+)/g, (_, k: string) => params[k] ?? "")));
      return out;
    });
    READS.set(path, jobs);
  };
  /** The customer numbers that are hidden from this person, for searches and lists. */
  const hidden = async (b: Bank, w: Who): Promise<string[]> => (HIDDEN_FROM.includes(w.role) && !opened.has(w) ? (await staffAccounts(b.pool)).map((x) => x.id) : []);
  // A person who gave a reason to open one staff account sees it as it is. What a colleague did at work stays: only
  // their customer records are hidden.
  const hide = async (b: Bank, w: Who, ...lists: Hide[]): Promise<void> => { if (HIDDEN_FROM.includes(w.role) && !opened.has(w)) await hideRows(b.pool, lists); };
  /** Opening a staff account needs a reason, and the reason is kept. */
  const opened = new WeakSet<Who>(), reasonFor = async (b: Bank, w: Who, customers: string[], query: Record<string, string | undefined>, what: string): Promise<void> => {
    if (!HIDDEN_FROM.includes(w.role) || !(await hidden(b, w)).some((x) => customers.includes(x))) return;
    const why = (query["reason"] ?? "").trim().slice(0, 200);
    if (why.length < 5) throw new BadRequest("Staff account. Give a reason to open it. The reason is kept.", 403);
    await log(b, w.id, "opened a staff account", `${what}: ${why}`);
    opened.add(w);
  };
  const today = async (b: Bank): Promise<Day> => (await one<{ day: Day }>(b.pool, "select day from bank_day"))!.day;
  const need = <T>(x: T | undefined, what: string): T => { if (x === undefined) throw new BadRequest(`There is no such ${what}.`, 404); return x; };
  const like = (s: string | undefined): string => `%${(s ?? "").trim().replace(/[\\%_]/g, "\\$&")}%`;
  const skip = (s: string | undefined): number => Math.min(1_000_000, Math.max(0, Number.parseInt(s ?? "0", 10) || 0));
  const dates = async (b: Bank, x: Record<string, string | undefined>): Promise<[Day, Day]> => { const d = await today(b); try { return [asDay(x["from"] ?? monthStart(d)), asDay(x["to"] ?? d)]; } catch { throw new BadRequest("That is not a real date."); } };

  read("me", "all", async (b, w) => ({ ...w, bank: b.cfg, day: await today(b), can: Object.entries(COMMANDS).filter(([, d]) => (d.who as Role[]).includes(w.role)).map(([k]) => k), decides: Object.entries(COMMANDS).filter(([, d]) => yesFrom(d).includes(w.role)).map(([k]) => k) }));
  read("today", "all", async (b, w) => {
    const q = b.pool, d = await today(b), t = await trial(q), rules = await loadRules(q, b.cfg.kind);
    const loans = await many<LoanRow>(q, `${LOAN} where l.status = 'active'`), n = await one<{ deposits: number; customers: number; waiting: number; asked: number; offered: number }>(q, "select (select count(*) from deposit where status = 'open') deposits, (select count(*) from customer) customers, (select count(*) from command where status = 'waiting') + (select count(*) from staff where not active and off is null and totp_step = 0 and password is not null) waiting, (select count(*) from loan where status = 'asked') asked, (select count(*) from bought where status = 'offered') offered");
    const todo = (await Promise.all(AREAS.map((a) => a.todo?.(q, d) ?? []))).flat().filter((x) => !x.who || x.who.includes(w.role));
    // "of" says whose record a line is about. It is not part of the page.
    await hide(b, w, [todo, (x) => [x.id, x.of], "text"]);
    for (const x of todo) delete x.of;
    return { day: d, totals: totals(t, await overdrawn(q)), months: await months(q, d), findings: checkAll(rules, b.cfg.kind, d, await standingFor(q, w)), late: loans.filter((l) => daysLate(l.state!) > 0).length, loans: loans.length, proof: await proof(q), ...n, todo };
  });
  read("customers", SEE, async (b, w, { query }) => {
    const rows = await many(b.pool, `select c.id, c.name, c.kind, c.since, (select count(*) from deposit d where d.customer = c.id and d.status = 'open') deposits, (select count(*) from loan l where l.customer = c.id and l.status = 'active') loans, count(*) over () total from customer c where (c.name ilike $1 or c.id ilike $1) and ($4 = '' or not c.id = any($3) or lower(c.id) = lower($4)) order by c.id limit ${PAGE} offset $2`, [like(query["find"]), skip(query["skip"]), await hidden(b, w), (query["find"] ?? "").trim()]);
    await hide(b, w, [rows, (c) => [c.id], "name"]);
    return { rows };
  });
  read("customers/:id", SEE, async (b, w, { params, query }) => {
    const c = need(await one(b.pool, "select c.id, c.name, c.kind, c.tax_last4, c.born, c.address, c.phone, c.email, c.naics, c.insider, c.is_owner, c.linked_to, c.since from customer c where c.id = $1", [params["id"]]), "customer");
    await reasonFor(b, w, [params["id"]!], query, params["id"]!);
    await log(b, w.id, "looked at a customer", params["id"]!);
    return { ...c, deposits: await many(b.pool, `${DEPOSIT} where d.customer = $1 or d.id in (select deposit from deposit_owner where customer = $1) order by d.id`, [params["id"]]), loans: (await many<LoanRow>(b.pool, `${LOAN} where l.customer = $1 order by l.id`, [params["id"]])).map(loanLine) };
  });
  read("products", "all", async (b) => {
    const d = await today(b), tiers = await tiersOn(b.pool, d);
    return (await many<{ id: string; rate: string }>(b.pool, "select p.*, coalesce((select r.rate from product_rate r where r.product = p.id and r.from_day <= $1 order by r.from_day desc limit 1), 0) rate from product p order by p.id", [d])).map((p) => {
      const t_ = tiers.get(p.id) ?? { way: null, tiers: [] };
      return { ...p, yield: apyOfRate(p.rate), way: t_.way, tiers: t_.tiers };
    });
  });
  read("deposits", SEE, async (b, w, { query }) => {
    const rows = await many(b.pool, `select x.id, x.customer, x.number, x.holder, x.product_name, x.balance, x.status, count(*) over () total from (${DEPOSIT}) x where (x.holder ilike $1 or x.id ilike $1 or x.number like $1) and ($4 = '' or lower(x.id) = lower($4) or x.number = $4 or not (x.customer = any($3) or exists (select 1 from deposit_owner o where o.deposit = x.id and o.customer = any($3)))) order by x.id limit ${PAGE} offset $2`, [like(query["find"]), skip(query["skip"]), await hidden(b, w), (query["find"] ?? "").trim()]);
    await hide(b, w, [rows, (x) => [x.id, x.customer], "holder balance number"]);
    return { rows };
  });
  read("deposits/:id", SEE, async (b, w, { params, query }) => {
    const d = need(await one<DepositRow>(b.pool, `${DEPOSIT} where d.id = $1`, [params["id"]]), "account"), [from, to] = await dates(b, query);
    await reasonFor(b, w, [d.customer, ...(await many<{ customer: string }>(b.pool, "select customer from deposit_owner where deposit = $1", [d.id])).map((x) => x.customer)], query, d.id);
    await log(b, w.id, "looked at an account", d.id);
    return { ...d, available: d.type === "certificate" ? 0 : available(d), statement: await statement(b.pool, d.id, from, to), fees: await feeTotals(b.pool, d.id, from, to), holds: await many(b.pool, "select amount, until, why from hold where deposit = $1 and until > (select day from bank_day) order by until", [d.id]), owners: await many(b.pool, "select c.id, c.name, o.role from deposit_owner o join customer c on c.id = o.customer where o.deposit = $1", [d.id]) };
  });
  const LOAN_HIDE = "borrower purpose rate amount owed ownPart";
  const loanLine = (l: LoanRow): object => { const s = l.state; return { id: l.id, customer: l.customer, borrower: l.borrower, purpose: l.purpose, status: l.status, rate: s?.rate ?? l.terms.rate, amount: l.terms.principal, owed: s?.principal ?? 0, daysLate: s ? daysLate(s) : 0, shared: l.weights.length > 1, ownPart: l.own_part }; };
  read("loans", SEE, async (b, w, { query }) => {
    const all = (await many<LoanRow>(b.pool, `${LOAN} where (c.name ilike $1 or l.id ilike $1 or l.purpose ilike $1) and ($2 = '' or l.status = $2)
      and ($4 = '' or lower(l.id) = lower($4) or not (l.customer = any($3) or exists (select 1 from app_party p where p.loan = l.id and p.customer = any($3)))) order by l.id`, [like(query["find"]), query["status"] ?? "", await hidden(b, w), (query["find"] ?? "").trim()])).map(loanLine) as { daysLate: number }[];
    const rows = query["late"] ? all.filter((l) => l.daysLate > 0).sort((x, y) => y.daysLate - x.daysLate) : all, n = skip(query["skip"]);
    const page = rows.slice(n, n + PAGE);
    await hide(b, w, [page, (l) => [l.id, l.customer], LOAN_HIDE]);
    return { rows: page, total: rows.length };
  });
  read("loans/:id", SEE, async (b, w, { params, query }) => {
    const l = need(await one<LoanRow>(b.pool, `${LOAN} where l.id = $1`, [params["id"]]), "loan"), s = l.state;
    await reasonFor(b, w, [l.customer], query, l.id);
    await log(b, w.id, "looked at a loan", l.id);
    const events = await many(b.pool, "select e.n, e.day, e.type, e.data, e.undoes, e.cash, e.entry, exists (select 1 from loan_event u where u.loan = e.loan and u.undoes = e.n) undone from loan_event e where e.loan = $1 order by e.n desc", [l.id]);
    const partners = await many<{ n: number; lender: string; amount: Cents; status: string }>(b.pool, "select n, lender, amount, status from loan_part where loan = $1 order by n", [l.id]), cut = s ? parts(s, l.weights) : [];
    const name = (id: string): string => b.cfg.partners.find((p) => p.id === id)?.name ?? id;
    return { ...loanLine(l), terms: l.terms, apr: l.apr, fee: l.fee, autopay: l.autopay, asked: l.asked, askedBy: l.asked_by, checks: l.checks, matures: maturity(l.terms), events, state: s && { ...s, owed: undefined }, interest: s ? interestDue(s) : 0, payoff: s && s.status === "active" ? payoff(s) : 0, next: s ? nextDue(s) ?? null : null, plan: s ? outlook(l.terms, s) : [],
      owners: l.weights.length > 1 ? [{ name: b.cfg.name, amount: l.own_part, now: cut[0]?.principal ?? 0, status: "lead" }, ...partners.map((p) => ({ name: name(p.lender), amount: p.amount, now: cut[p.n]?.principal ?? 0, status: p.status }))] : [] };
  });
  read("shared", SEE, async (b, w) => {
    const name = (id: string): string => b.cfg.partners.find((p) => p.id === id)?.name ?? id;
    const ours = await many<LoanRow>(b.pool, `${LOAN} where jsonb_array_length(l.weights) > 1 order by l.id`), bought = await many<{ lender: string }>(b.pool, "select * from bought order by id");
    const p = await many<{ loan: string; lender: string; amount: Cents; status: string; paid_over: Cents }>(b.pool, "select * from loan_part order by loan, n");
    const rows = ours.map((l) => ({ ...loanLine(l), id: l.id, customer: l.customer, parts: [{ name: b.cfg.name, amount: l.own_part, status: "lead" }, ...p.filter((x) => x.loan === l.id).map((x) => ({ name: name(x.lender), amount: x.amount, status: x.status }))] }));
    await hide(b, w, [rows, (l) => [l.id, l.customer], LOAN_HIDE], ...rows.map((l): Hide => [l.parts, () => [l.id], "amount"]));
    return { ours: rows, bought: bought.map((x) => ({ ...x, leadName: name(x.lender) })) };
  });
  read("books", "all", async (b) => { const t = await trial(b.pool), gl = await many<{ code: string; name: string; group: Group }>(b.pool, 'select code, name, grp "group" from gl order by code'); return { rows: gl.map((a) => ({ ...a, amount: (t.get(a.code) ?? 0) * sign(a.group) })), totals: totals(t, await overdrawn(b.pool)), proof: await proof(b.pool), sum: add([...t.values()]) }; });
  read("entries", SEE, async (b, w, { query }) => {
    const rows = await many<{ customer: string | null; accts?: string[] }>(b.pool, `select (select array_agg(l.acct) from line l where l.entry = e.id) accts, e.id, e.day, e.kind, e.memo, e.customer, e.undoes, x.made_by, x.decided_by, (select sum(l.amount)::bigint from line l where l.entry = e.id and l.amount > 0) amount, exists (select 1 from entry u where u.undoes = e.id) undone from entry e left join command x on x.key = e.command where ($1 = '' or exists (select 1 from line l join acct a on a.id = l.acct where l.entry = e.id and a.gl = $1)) order by e.id desc limit ${PAGE} offset $2`, [query["gl"] ?? "", skip(query["skip"])]);
    // An entry that names a customer is that customer's row. One that names none is judged by the accounts it moved.
    await hide(b, w, [rows, (e) => (e.customer ? [e.customer] : e.accts ?? []), "memo amount"]);
    for (const e of rows) delete e.accts;
    return { rows };
  });
  read("entries/:id", SEE, async (b, w, { params, query }) => { const id = Number(params["id"]); if (!Number.isSafeInteger(id)) throw new BadRequest("There is no such entry.", 404);
    await reasonFor(b, w, (await many<{ c: string }>(b.pool, "select customer c from entry where id = $1 and customer is not null union select d.customer from line l join deposit d on d.id = l.acct where l.entry = $1 union select o.customer from line l join deposit_owner o on o.deposit = l.acct where l.entry = $1 union select n.customer from line l join loan n on n.id = l.acct where l.entry = $1", [id])).map((x) => x.c), query, `entry ${id}`);
    return { ...need(await one(b.pool, "select e.id, e.day, e.kind, e.memo, e.undoes, e.at, x.made_by, x.decided_by from entry e left join command x on x.key = e.command where e.id = $1", [id]), "entry"), lines: await many(b.pool, "select l.acct, g.name, l.amount from line l join acct a on a.id = l.acct join gl g on g.code = a.gl where l.entry = $1 order by l.amount desc limit 200", [id]) }; });
  read("staff", "all", async (b, w) => many(b.pool, "select s.id, name, role, active, off, lock_from, lock_to, not active and off is null and totp_step = 0 and password is not null waits, coalesce(active and totp_step = 0 and code_for = $1, false) fresh, sb.branch from staff s left join staff_branch sb on sb.staff = s.id where role <> 'system' order by s.id", [w.id]));
  // Only the second person, who let them start or said yes to a new phone, can see the phone code, and only until the first sign-in with it.
  read("staff/:id/code", ["manager", "admin"], async (b, w, { params }) => {
    const s = need(await one<{ totp: string }>(b.pool, "select totp from staff where id = $1 and active and totp is not null and totp_step = 0 and code_for = $2", [params["id"], w.id]), "new staff member for you");
    await log(b, w.id, "saw a new phone code", params["id"]!);
    return { code: show(s.totp) };
  });
  read("rules", "all", async (b, w) => { const d = await today(b), rules = await loadRules(b.pool, b.cfg.kind); return { findings: checkAll(rules, b.cfg.kind, d, await standingFor(b.pool, w)), rules: rules.map((x) => ({ ...x, now: ruleOn(rules, x.id, b.cfg.kind, d) === x })) }; });
  read("approvals", "all", async (b, w) => {
    const waiting = await many<{ key: string; type: string; input: Record<string, unknown>; why: string; made_by: string; name: string; made_at: string }>(b.pool, "select c.key, c.type, c.input, c.why, c.made_by, s.name, c.made_at from command c join staff s on s.id = c.made_by where c.status = 'waiting' and ($1 or c.type = any($2)) and ($3::boolean or not (c.type = any($4::text[]))) order by c.made_at", [SEE.includes(w.role), Object.entries(COMMANDS).filter(([, d]) => d.who.includes(w.role) || yesFrom(d).includes(w.role)).map(([k]) => k), w.role === "compliance", SECRET_TYPES]);
    const detail = async (type: string, input: Record<string, unknown>): Promise<string | null> => { for (const a of AREAS) { const x = await a.approval?.(b.pool, type, input); if (x) return x; } return null; };
    // A colleague's command: who must say yes sees all of it, because a yes without knowledge is worthless, and that look
    // is logged. A teller or lender who is not asked to say yes sees only that there is one.
    const roots = (await many<{ root: string }>(b.pool, "select coalesce(k.linked_to, k.id) root from staff s join customer k on k.id = s.customer")).map((x) => x.root), shown = [];
    for (const x of waiting) {
      const theirs = !!roots.length && await touches(b.pool, roots, x.input, x.type), yes = COMMANDS[x.type] !== undefined && x.made_by !== w.id && yesFrom(COMMANDS[x.type]!).includes(w.role);
      if (theirs && yes) await log(b, w.id, "opened a staff account", `approval of ${x.type}: ${x.key}`);
      shown.push(theirs && !yes && HIDDEN_FROM.includes(w.role) ? { ...x, input: {}, why: STAFF_NAME, detail: STAFF_NAME } : { ...x, detail: await detail(x.type, x.input) });
    }
    const loans = !SEE.includes(w.role) ? [] : (await many<LoanRow>(b.pool, `${LOAN} where l.status = 'asked' order by l.id`)).map((l) => ({ ...loanLine(l), id: l.id, customer: l.customer, askedBy: l.asked_by, checks: l.checks }));
    await hide(b, w, [loans, (l) => [l.id, l.customer], `${LOAN_HIDE} checks`]);
    return { staff: await many(b.pool, "select s.id, s.name, s.role, (select made_by from command where type = 'staff.add' and status = 'done' and input->>'id' = s.id limit 1) made_by from staff s where not s.active and s.off is null and s.totp_step = 0 and s.password is not null order by s.id"), waiting: shown, loans, offers: !SEE.includes(w.role) ? [] : (await many<{ lender: string }>(b.pool, "select * from bought where status = 'offered' order by id")).map((x) => ({ ...x, leadName: b.cfg.partners.find((p) => p.id === x.lender)?.name ?? x.lender })) };
  });
  read("actions", ["manager", "compliance", "auditor", "admin"], async (b, w, { query }) => ({ rows: await many(b.pool, `select c.key, c.type, ${SEE.includes(w.role) ? "c.input" : "null::jsonb input"}, c.status, c.why, c.error, c.day, c.made_by, c.decided_by, c.made_at from command c where ($2::boolean or not (c.type = any($3::text[]))) order by c.made_at desc, c.key limit ${PAGE} offset $1`, [skip(query["skip"]), w.role === "compliance", SECRET_TYPES]), views: await many(b.pool, "select at, staff, what, about from log where ($1::boolean or not (what = any($2::text[]) or concat(what, ' ', about) like '%sar-summary%')) order by id desc limit 50", [w.role === "compliance", SECRET_LOG]) }));
  read("files/:id", ["manager", "operations", "auditor"], async (b, w, { params }, reply) => { const f = need(await one<{ content: string }>(b.pool, "select content from ach_file where id = $1", [skip(params["id"])]), "file"); await log(b, w.id, "took a transfer file", params["id"]!); return reply.type("text/plain").header("content-disposition", `attachment; filename="transfers-${skip(params["id"])}.ach"`).send(f.content); });
  read("closed", "all", async (b) => many(b.pool, "select day, took_ms, facts from close_log order by day desc limit 400"));
  read("reports", "all", async (_b, w) => Object.entries(reports).filter(([, r]) => !r.who || r.who.includes(w.role)).map(([id, r]) => ({ id, title: r.title })));
  read("reports/:id", "all", async (b, w, { params, query }, reply) => {
    const r = need(Object.hasOwn(reports, params["id"]!) ? reports[params["id"]!] : undefined, "report"), now = await today(b), [from, to] = query["from"] === undefined && query["to"] === undefined ? [`${now.slice(0, 4)}-01-01` as Day, now] : await dates(b, query);
    if (r.who && !r.who.includes(w.role)) throw new BadRequest("Your job does not include this report.", 403);
    const { own, ...out } = await r.run(b.pool, b, from, to);
    if (own) {
      const of = new Map<unknown, string[]>(out.rows.map((x, i) => [x, own.of[i] ?? []]));
      await hide(b, w, [out.rows, (x) => of.get(x) ?? [], own.blank]);
    }
    if (query["csv"] === undefined) return out;
    await log(b, w.id, "took a report", params["id"]!);
    return reply.type("text/csv").header("content-disposition", `attachment; filename="${params["id"]}.csv"`).send(toCsv(out));
  });
  read("copy/:key", ["admin"], async (b, w, { params }, reply) => {
    const ok = z.uuid().safeParse(params["key"]).success && await one(b.pool, "select 1 from command where key = $1 and type = 'export.make' and status = 'done' and made_by = $2 and decided_at > now() - interval '1 day'", [params["key"], w.id]);
    if (w.role !== "admin" || !ok) throw new BadRequest("Ask for a copy first. A second person must say yes.", 403);
    await log(b, w.id, "took a full copy of all data");
    return reply.type("application/x-ndjson").header("content-disposition", `attachment; filename="${b.id}-full-copy.ndjson"`).send(Readable.from(exportAll(b.pool)));
  });

  const tools: Tools = { read, log, today, need, like, skip, dates, PAGE, staffGate: reasonFor, hide, hidden, secure: !!(options.tls || options.secureCookies) };
  for (const a of AREAS) { a.reads?.(tools); a.routes?.(app, banks, tools); }

  const after = async (o: Outcome): Promise<Outcome> => { if (o.status === "done") await deliver(banks, (e, from, to) => { app.log.error(e, `a notice from ${from} to ${to} waits`); }); return o; };
  app.post("/api/:bank/commands", async (r) => {
    const b = bankOf(r), w = await who(r, b, true), x = z.object({ key: z.uuid(), type: z.string(), input: z.unknown() }).safeParse(r.body);
    if (!x.success) throw new BadRequest("That request is not right.");
    if (w.mustChange && x.data.type !== "staff.password") throw new BadRequest("Change your first password before you do anything else.", 403);
    const o = await after(await run(b, w, x.data.key, x.data.type, x.data.input));
    // A new password ends every other sign-in of this person.
    if (x.data.type === "staff.password" && o.status === "done") await b.pool.query("delete from session where staff = $1 and token_hash <> $2", [w.id, sha256(tokenOf(r, b)!)]);
    return o;
  });
  app.post("/api/:bank/commands/:key/decide", async (r) => {
    const b = bankOf(r), w = await who(r, b), key = z.uuid().safeParse((r.params as { key: string }).key), yes = (r.body as { yes?: unknown } | null)?.yes;
    if (!key.success || typeof yes !== "boolean") throw new BadRequest("That request is not right.");
    return after(await decide(b, w, key.data, yes));
  });

  const web = options.web ?? fileURLToPath(new URL("../../web/dist", import.meta.url));
  if (existsSync(web)) app.register(fixed, { root: web });
  app.setNotFoundHandler(async (r, reply) => { if (r.url.startsWith("/api/") || !existsSync(web) || r.method !== "GET") return reply.code(404).send({ error: "There is nothing here." }); return reply.type("text/html").sendFile("index.html"); });
  return app;
}
export { addDays };
