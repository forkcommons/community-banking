import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { routing, writeAch } from "@cb/engine";
import { COMMANDS, run } from "../src/commands.ts";
import { AREAS } from "../src/registry.ts";
import { REPORTS } from "../src/reports.ts";
import { many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { fingerprint, hashPassword, hide, sha256, totp } from "../src/secrets.ts";
import { exportAll } from "../src/portable.ts";
import { writeLog } from "../src/logfile.ts";
import { hideRows } from "../src/limits.ts";
import { translate } from "../src/areas/online/es.ts";
import { buildServer, NO_PERSONAL, READS, ROUTES } from "../src/server.ts";
import { WATCHED } from "../src/changes.ts";
import { applyFor, signWords } from "../src/areas/online/apply.ts";
import { LOOK_EVERY, lookForSignals, watchHourly } from "../src/areas/house.ts";
import { keepReason, keptReason, reasonsFor } from "../../web/src/reasons.ts";
import { militaryOf } from "../src/areas/origination/math.ts";
import { hmdaReport } from "../src/areas/origination/hmda.ts";
import { insuranceSign } from "../../web/src/areas/houseText.ts";
import { act, answer, bank, clean, customer, dayOf, loan, ok, open, refused, until, papersDone } from "./helpers.ts";

const HOST = { host: "bank.test", origin: "http://bank.test" };
const session = async (b: Bank, staff: string): Promise<string> => {
  const t = randomUUID();
  await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]);
  return `cb_${b.id}=${t}`;
};
/** The real sign-in: a password and a phone code, through the same door as a person at work. */
const signIn = async (app: ReturnType<typeof buildServer>, b: Bank, staff: string): Promise<string> => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  await b.pool.query("update staff set password = $2, totp = $3, totp_step = 0 where id = $1", [staff, hashPassword("a long password"), hide(secret)]);
  const r = await app.inject({ method: "POST", url: `/api/${b.id}/login`, headers: HOST, payload: { user: staff, password: "a long password", code: totp(secret, Date.now()) } });
  assert.equal(r.statusCode, 200, r.body);
  return String([r.headers["set-cookie"]].flat()[0]).split(";")[0]!;
};
const waitFor = async (what: () => Promise<boolean>): Promise<boolean> => { for (let i = 0; i < 100; i++) { if (await what()) return true; await new Promise((yes) => setTimeout(yes, 50)); } return false; };
const n = async (b: Bank, sql: string, p: unknown[] = []): Promise<number> => (await one<{ n: number }>(b.pool, `select count(*)::int n from ${sql}`, p))!.n;
const branchOfEntry = async (b: Bank, where: string, p: unknown[]): Promise<(string | null)[]> => (await many<{ branch: string | null }>(b.pool, `select branch from entry where ${where} order by id`, p)).map((r) => r.branch);

test("D4: customers, loans, lines and entries have a home branch, and the branch report adds up to the ledger", async () => {
  const b = await bank("lasta_branch", "bank", "2026-10-05");
  try {
    await ok(b, "office", "branch.add", { name: "Main" });
    await ok(b, "office", "branch.add", { name: "North" });
    await ok(b, "boss", "branch.staff", { staff: "teller", branch: "BR-02" });
    const north = await customer(b, "North Nora"), homeOf = async (c: string): Promise<string | undefined> => (await one<{ branch: string }>(b.pool, "select branch from customer_branch where customer = $1", [c]))?.branch;
    assert.equal(await homeOf(north), "BR-02", "the branch of the person who adds them");
    await b.pool.query("delete from staff_branch where staff = 'teller'");
    assert.equal(await homeOf(await customer(b, "Main Mo")), "BR-01", "the first branch when that person has none");
    await ok(b, "boss", "branch.staff", { staff: "teller", branch: "BR-02" });
    const acct = await open(b, north, "checking", 5_000_000);
    await ok(b, "boss", "branch.staff", { staff: "lender", branch: "BR-01" });
    const l = await loan(b, north, { amount: 1_000_000, count: 12 });
    const inBranch = async (id: string): Promise<string | undefined> => (await one<{ branch: string }>(b.pool, "select branch from loan_branch where acct = $1", [id]))?.branch;
    assert.equal(await inBranch(l), "BR-01", "the branch of the staff member who opens it");
    await refused(b, "teller", "branch.loan", { loan: l, branch: "BR-09" }, /no branch/);
    await ok(b, "teller", "branch.loan", { loan: l, branch: "BR-02" });
    assert.equal(await inBranch(l), "BR-02");
    const idx = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Home rate", source: "Made up" })).index;
    await ok(b, "office", "index.value", { index: idx, day: "2026-10-05", value: "6" });
    const line = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: north, kind: "home", purpose: "Repairs", limit: 1_000_000, index: idx, margin: "0.5", maxRate: "12", months: 120 })).line;
    assert.equal(await inBranch(line), "BR-01");
    // A payment that the night work takes is about the loan, so it goes to its branch, not to whoever closed the day.
    await papersDone(b, l); await ok(b, "lender", "loan.fund", { loan: l, to: acct });
    await ok(b, "lender", "loan.autopay", { loan: l, deposit: acct });
    await ok(b, "teller", "branch.account", { deposit: acct, branch: "BR-02" });
    await ok(b, "boss", "branch.staff", { staff: "boss", branch: "BR-01" });
    await until(b, "2026-11-05");
    assert.deepEqual([...new Set(await branchOfEntry(b, "kind = 'loan-pay' and memo like 'Automatic payment%'", []))], ["BR-02"]);
    // A night's interest is one total in the bank's own books. It touches no customer account, so it is the head office's.
    assert.deepEqual([...new Set(await branchOfEntry(b, "kind = 'loan-interest'", []))], ["BR-01"]);
    // Online banking: the command is made by the program's own name, which has no branch.
    const savings = await open(b, north, "savings", 100_000);
    await b.pool.query("update deposit_branch set branch = 'BR-01' where deposit = $1", [savings]);
    const o = await run(b, { id: "system", role: "system" }, randomUUID(), "move", { from: savings, to: acct, amount: 500 }, "U-1");
    assert.equal(o.status, "done", o.error ?? "");
    assert.deepEqual(await branchOfEntry(b, "command = $1", [o.key]), ["BR-01"], "the account the money left");
    const report = (await (await import("../src/registry.ts")).AREAS.find((a) => a.id === "cash")!.reports!["books-branch"]!.run(b.pool, b, "2000-01-01", await dayOf(b))).rows;
    const sum = new Map<string, number>();
    for (const r of report) sum.set(String(r[2]), (sum.get(String(r[2])) ?? 0) + Number(r[4]));
    const books = await many<{ code: string; total: number }>(b.pool, "select g.code, (case when g.grp in ('asset','cost') then 1 else -1 end * coalesce(sum(a.balance), 0))::bigint total from gl g join acct a on a.gl = g.code group by g.code, g.grp having coalesce(sum(a.balance), 0) <> 0 order by g.code");
    for (const x of books) assert.equal(sum.get(x.code) ?? 0, x.total, `line ${x.code}`);
    assert.ok(report.some((r) => r[0] === "Main") && report.some((r) => r[0] === "North"));
    await clean(b);
  } finally { await b.pool.end(); }
});

/** Every screen for staff that writes in the record of looks. A new screen fails the test until someone puts it here or in NO_PERSONAL. */
const LOGGED = `access access/rights access/changes access/looks access/loans access/certificate/:id account-more/:id account-transfers/:id actions approvals audit audit/:id/:file bank-checks bank-checks/:number bill-pay bills board/now board/packets board/paper/:id bonds boxes branch-of/:id card-disputes cards cases cases/:id cash cash-plan check-docs/:id checks checks-back checks-files checks-files/:id checks-match checks-paid companies complaints copy/:key crime cust/account/:id cust/blocks cust/customer/:id cust/identity cust/insurance cust/paper/:id cust/papers customers customers/:id deposits deposits/:id disputes entries entries/:id files/:id fraud house/building house/concerns house/records house/safety house/suppliers house/training instant applications collateral fair hmda hmda/file loan-file/:id large-cash large-cash/:id/xml letter-prefs/:id letter-setup letters letters/:id line-papers/:id lines lines/:id loancare/bureau-files/:id loancare/collect loancare/grades loancare/line/:id loancare/loan/:id loancare/taken loans loans/:id loss-money match match/pretend meetings messages messages/:id month my-findings online online/apply-paper/:id online/apply/:id overdrawn owners past payments plans/loan/:id policies rates rates-what-if reports/:id requests/:id returns/community returns/moving returns/parent returns/quarter returns/quarter/:id/draft.csv returns/quarter/:id/draft.xbrl risk/:customer rules sanctions sars/:id sars/:id/xml shared sleeping spread staff staff/:id/code statements statements/:id tax-files/:key tax-forms today transfer-returns transfers unclaimed/:id/file unclear window window/receipt/:id wires`.split(/\s+/);
/** Addresses that staff do not use: a customer's own pages, the public form for reports, and the list of banks. */
const OUTSIDE = [/^\/api\/banks$/, /^\/api\/:bank\/my\//, /^\/api\/:bank\/speak-up\/:code$/];

test("O4: every screen is on one of the two lists, and a list look is written once in ten minutes with its filter", async () => {
  const b = await bank("lasta_looks", "bank", "2026-10-05");
  const app = buildServer(new Map([[b.id, b]]), { web: "/nowhere" });
  try {
    await app.ready();
    const unknown: string[] = [];
    for (const url of ROUTES) {
      const path = url.replace("/api/:bank/", "");
      if (OUTSIDE.some((x) => x.test(url))) continue;
      if (!READS.has(path) || !(NO_PERSONAL.has(path) || LOGGED.includes(path))) unknown.push(url);
    }
    assert.deepEqual(unknown, [], "add each new screen to the test's list, or to NO_PERSONAL in server.ts when it shows nobody");
    assert.ok([...NO_PERSONAL].every((p) => !LOGGED.includes(p) && READS.has(p)));
    const teller = await session(b, "teller"), get = async (url: string): Promise<void> => { const r = await app.inject({ method: "GET", url: `/api/${b.id}/${url}`, headers: { ...HOST, cookie: teller } }); assert.equal(r.statusCode, 200, `${url}: ${r.body}`); };
    await customer(b, "Zed Zephyr");
    for (const url of ["customers", "customers", "customers?find=Zed", "customers?find=Zed", "checks", "checks", "letters", "boxes", "complaints", "cash", "books", "books"]) await get(url);
    const lines = async (about: string): Promise<number> => n(b, "log where staff = 'teller' and what = 'looked at a list' and about = $1", [about]);
    const found = `customers search ${fingerprint(JSON.stringify([["find", "Zed"]])).slice(0, 16)}`;
    for (const about of ["customers", found, "checks", "letters", "boxes", "complaints", "cash"]) assert.equal(await lines(about), 1, about);
    assert.equal(await n(b, "log where about like 'books%'"), 0, "the books name nobody");
    assert.equal(await n(b, "log where about like '%Zephyr%'"), 0, "what was on the list is not kept");
    await b.pool.query("alter table log disable trigger user");
    await b.pool.query("update log set at = at - interval '11 minutes'");
    await b.pool.query("alter table log enable trigger user");
    await get("customers");
    assert.equal(await lines("customers"), 2, "after ten minutes it is written again");
    await clean(b);
  } finally { await app.close(); await b.pool.end(); }
});

/** Commands whose name sounds like a setting that write no line in the daily change list here, and why. */
const LEFT_OUT: Record<string, string> = {
  "loan.rate.ask": "only asks the partner lenders", "sar.update": "secret case work", "hmda.set": "the data of one application for a file", "grade.set": "a grade with its reason, kept as its own history", "setoff.run": "moves money", "stafffile.set": "writes that a check was made", "code.changed": "is itself the record of a change", "change.review": "a review of the list", "asset.buy": "moves money", "asset.sell": "moves money", "company.changed": "asks staff to look at a company",
};
/** These write their own lines inside the command. */
const WRITES_ITSELF = ["customer.change", "product.rate", "loan.rate", "fee.set", "rule.set", "limit.set", "job.limit"];

test("P3: every command that sets something is in the daily change list, or has a reason", () => {
  const named = Object.keys(COMMANDS).filter((k) => /set|change|limit|rate|tier/.test(k));
  const missing = named.filter((k) => !WATCHED[k] && !WRITES_ITSELF.includes(k) && !LEFT_OUT[k]);
  assert.deepEqual(missing, []);
  assert.deepEqual(Object.keys(WATCHED).filter((k) => !COMMANDS[k]), [], "no watch for a command that is gone");
});

test("P3: card limits, overdraft limits, account terms, rate steps, company limits and more are listed with old and new", async () => {
  const b = await bank("lasta_change", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Change Cam"), biz = await customer(b, "Cam Works", "business"), acct = await open(b, who, "checking", 100_000), bacct = await open(b, biz, "checking", 100_000);
    const card = (await ok<{ card: string }>(b, "teller", "card.issue", { deposit: acct })).card;
    await ok(b, "teller", "card.activate", { card });
    const rows = async (what: string): Promise<[string, string | null, string | null][]> => (await many<{ field: string; old: string | null; new: string | null }>(b.pool, "select field, old, new from change where what = $1 order by n", [what])).map((r) => [r.field, r.old, r.new]);
    await ok(b, "teller", "card.limits", { card, atm: 10_000 });
    assert.deepEqual((await rows("card limit")).map((r) => [r[0], r[2]]), [["limit atm", "$100.00"]]);
    await ok(b, "boss", "overdraft.set", { deposit: acct, limit: 20_000 });
    assert.deepEqual(await rows("overdraft limit"), [["od limit", "$0.00", "$200.00"]]);
    await ok(b, "boss", "product.change", { product: "savings", from: "2026-10-05", minKeep: 1_000 });
    assert.deepEqual(await rows("account kind"), [["minKeep, from 2026-10-05", "$0.00", "$10.00"]]);
    await ok(b, "boss", "product.tiers", { product: "savings", from: "2026-11-01", way: "whole", tiers: [{ floor: 0, rate: "1" }, { floor: 100_000, rate: "2" }] });
    assert.match((await rows("rate steps by balance"))[0]![2]!, /whole: \$0.00 1%, \$1,000.00 2%/);
    await ok(b, "office", "company.add", { customer: biz, deposit: bacct, name: "Payroll Co", pays: true, collects: false, fileLimit: 500_000, dayLimit: 900_000, agreement: "Payroll agreement signed by the owner" });
    assert.deepEqual((await rows("company that sends files")).slice(0, 2), [["file limit", null, "$5,000.00"], ["day limit", null, "$9,000.00"]]);
    await ok(b, "boss", "cash.setting", { name: "vault_limit", cents: 1_000_000 });
    assert.deepEqual((await rows("cash limit")).map((r) => r[2]), ["$10,000.00"]);
    // The same value again is not a change.
    await ok(b, "boss", "cash.setting", { name: "vault_limit", cents: 1_000_000 });
    assert.equal((await rows("cash limit")).length, 1);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("P3: a daily limit that a customer changes in online banking is listed", async () => {
  const b = await bank("lasta_online", "bank", "2027-01-04");
  const app = buildServer(new Map([[b.id, b]]), { web: "/nowhere" });
  try {
    const who = await customer(b, "Ola Online", "person", { born: "1980-02-03", address: "5 Elm Street", phone: "303-555-0111" });
    await open(b, who, "checking", 100_000);
    await ok(b, "teller", "id.check", { customer: who, kind: "license", number: "D1234567", place: "Colorado", method: "saw the paper", result: "passed", expires: "2031-01-01" });
    const user = (await ok<{ user: string }>(b, "teller", "online.invite", { customer: who })).user;
    const t = randomUUID();
    await b.pool.query(`insert into online_session (token_hash, "user", expires) values ($1, $2, now() + interval '5 minutes')`, [sha256(t), user]);
    await b.pool.query("update online_user set status = 'active' where id = $1", [user]);
    const info = await app.inject({ method: "GET", url: `/api/${b.id}/my/info`, headers: HOST });
    assert.equal(info.json().kind, "bank", "the screens need the kind to show the right sign");
    const r = await app.inject({ method: "POST", url: `/api/${b.id}/my/do/limit.set`, payload: { key: randomUUID(), input: { limit: 1_000 } }, headers: { ...HOST, cookie: `cbmy_${b.id}=${t}` } });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(await one(b.pool, "select what, id, field, old, new from change where what = 'online limit'"), { what: "online limit", id: user, field: "daily limit", old: "$2,500.00", new: "$10.00" });
  } finally { await app.close(); await b.pool.end(); }
});

test("R7: letters past their keep date lose their words, two people, a hold wins, and each leaves a line", async () => {
  const b = await bank("lasta_keep", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Old Olga");
    const add = async (title: string, keep: string | null, sent: boolean): Promise<number> => (await one<{ id: number }>(b.pool,
      `insert into letter (customer, kind, title, body, day, sent, way, keep_until) values ($1, 'note', $2, 'Words about Olga', '2024-01-02', $3, $4, $5) returning id`, [who, title, sent ? "2024-01-03" : null, sent ? "mail" : null, keep]))!.id;
    const old = await add("Old", "2026-01-01", true), young = await add("Young", "2027-01-01", true), waits = await add("Waits", "2026-01-01", false), forever = await add("Forever", null, true);
    await b.pool.query("insert into letter_info (letter, lang, en_title, en_body) values ($1, 'es', 'Old', 'English words about Olga')", [old]);
    const entries = await n(b, "entry");
    const hold = (await ok<{ hold: number }>(b, "boss", "hold.start", { why: "Court case" })).hold;
    await refused(b, "boss", "records.purge", {}, /legal hold/);
    await ok(b, "boss", "hold.end", { id: hold });
    const asked = await act(b, "boss", "records.purge", {});
    assert.equal(asked.status, "waiting", "it needs a second person");
    assert.equal((await ok<{ letters: number }>(b, "boss", "records.purge", {})).letters, 1);
    const text = async (id: number): Promise<string> => (await one<{ body: string }>(b.pool, "select body from letter where id = $1", [id]))!.body;
    assert.equal(await text(old), "deleted");
    assert.deepEqual(await one(b.pool, "select lang, en_title, en_body from letter_info where letter = $1", [old]), { lang: "es", en_title: null, en_body: null }, "the English copy goes too");
    for (const id of [young, waits, forever]) assert.equal(await text(id), "Words about Olga");
    assert.deepEqual(await one(b.pool, "select letter::int letter, kind, customer, day::text, sent::text, keep_until::text from house_purge_letter"), { letter: old, kind: "note", customer: who, day: "2024-01-02", sent: "2024-01-03", keep_until: "2026-01-01" });
    assert.equal(await n(b, "letter_proof where letter = $1", [old]), 0);
    assert.equal(await n(b, "entry"), entries, "never the books");
    await clean(b);
  } finally { await b.pool.end(); }
});

test("R9: the sign words for a bank and a credit union, and none for a city bank", () => {
  assert.ok(insuranceSign("bank")!.lines.some((l) => l.text === "FDIC-Insured—Backed by the full faith and credit of the U.S. Government." && l.italic));
  assert.equal(insuranceSign("cu")!.agency, "NCUA");
  assert.equal(insuranceSign("city"), null);
});

test("H10: a home equity line has income, value, debt ratio, combined loan to value and the answers in the file", async () => {
  const b = await bank("lasta_hmda", "bank", "2026-10-05");
  try {
    const who = await customer(b, "Lin Line", "person", { born: "1980-02-03", address: "3 River Road, Vista Verde, CO 80000" });
    const idx = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Home rate", source: "Made up" })).index;
    await ok(b, "office", "index.value", { index: idx, day: "2026-10-05", value: "6" });
    const ask = async (): Promise<string> => (await ok<{ line: string }>(b, "lender", "line.ask", { customer: who, kind: "home", purpose: "Repairs", limit: 1_000_000, index: idx, margin: "0", maxRate: "12", months: 120 })).line;
    const eq = await ask(), none = await ask();
    await refused(b, "lender", "line.numbers", { line: "R-99999", income: 1, debts: 1, propertyValue: 1 }, /no credit line/);
    await b.pool.query("update rule set value = '0' where id = 'hmda-open-min'");
    // Debts to us: a loan with a yes and no money out yet, and another open credit line.
    const approved = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Car", amount: 1_200_000, rate: "6", count: 12, dueDay: 5 })).loan;
    await ok(b, "boss", "loan.decide", { loan: approved, yes: true });
    const other = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: who, kind: "business", purpose: "Stock", limit: 100_000, rate: "12", months: 12 })).line;
    await ok(b, "boss", "line.decide", { line: other, yes: true });
    // $6,000 a month of income, $1,200 other debt; the whole $10,000 in use costs $250 a month (2% and 6% a year), the other line $30.
    const got = await ok<{ dti: string; payment: number; ours: number }>(b, "lender", "line.numbers", { line: eq, income: 600_000, debts: 120_000, propertyValue: 20_000_000, houseDebt: 7_000_000 });
    assert.equal(got.payment, 25_000);
    assert.ok(got.ours > 106_200 && got.ours < 106_400, `the approved loan and the other line: ${got.ours}`);
    assert.equal(got.dti, ((100 * (120_000 + got.ours + got.payment)) / 600_000).toFixed(2));
    await ok(b, "lender", "line.answers", { line: eq, ethnicity: "not-hispanic", race: "white", sex: "female", marital: "married" });
    // The person who decides sees the numbers; a teller does not.
    const app = buildServer(new Map([[b.id, b]]), { web: "/nowhere" });
    try {
      for (const [staff, sees] of [["boss", true], ["teller", false]] as const) {
        const r = await app.inject({ method: "GET", url: `/api/${b.id}/lines/${eq}`, headers: { ...HOST, cookie: await session(b, staff) } });
        assert.equal(r.statusCode, 200, r.body);
        assert.equal(r.json().numbers?.dti ?? null, sees ? got.dti : null, staff);
      }
    } finally { await app.close(); }
    await ok(b, "boss", "line.decide", { line: eq, yes: true });
    await ok(b, "boss", "line.decide", { line: none, yes: true });
    const report = async (fair: boolean): Promise<Awaited<ReturnType<typeof hmdaReport>>> => hmdaReport(b.pool, b, await dayOf(b), "2026-01-01", "2026-12-31", fair);
    const line = async (id: string, fair = true): Promise<Awaited<ReturnType<typeof hmdaReport>>["lines"][number]> => (await report(fair)).lines.find((x) => x.row.id === id)!;
    const l = await line(eq), f = (k: number): string => l.fields[k - 1]!;
    assert.deepEqual([57, 80, 81, 88, 55, 19, 33, 51].map(f), ["72", got.dti, "40.00", "200000", "46", "2", "5", "2"]);
    assert.ok(!l.missing.some((m) => /income|value|answers/.test(m)));
    assert.equal((await line(eq, false)).fields[18], "hidden", "answers stay apart");
    // Decided without numbers: they cannot be written afterwards, and the ratios are NA even when a value is typed for the file.
    await refused(b, "lender", "line.numbers", { line: none, income: 600_000, debts: 1, propertyValue: 100 }, /decided/);
    await ok(b, "lender", "hmda.set", { loan: none, propertyValue: 30_000_000 });
    const bare = await line(none);
    assert.deepEqual([80, 81].map((k) => bare.fields[k - 1]), ["NA", "NA"]);
    await refused(b, "lender", "line.numbers", { line: eq, income: 1, debts: 1, propertyValue: 100 }, /decided/);
    const biz = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: await customer(b, "Works", "business"), kind: "business", purpose: "Stock", limit: 1_000_000, rate: "8", months: 12 })).line;
    await refused(b, "lender", "line.answers", { line: biz, ethnicity: "not-given", race: "not-given", sex: "not-given", marital: "not-given" }, /home equity/);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("R7: the words of a letter leave the action record, never reach the outside log, and a deleted letter is not sent again", async () => {
  const b = await bank("lasta_words", "bank", "2026-10-05"), dir = mkdtempSync(join(tmpdir(), "cb-log-"));
  process.env["CB_LOG_DIR"] = dir;
  try {
    const who = await customer(b, "Word Wanda");
    const written = (await ok<{ letter: number }>(b, "teller", "letter.write", { customer: who, title: "Very private heading", text: "Very private sentence." })).letter;
    await ok(b, "teller", "letter.send", { letter: written, way: "mail" });
    await b.pool.query("update letter set keep_until = '2026-01-01' where id = $1", [written]);
    await ok(b, "boss", "records.purge", {});
    const kept = (await one<{ input: { customer: string; title: string; text: string } }>(b.pool, "select input from command where type = 'letter.write'"))!.input;
    assert.deepEqual(kept, { customer: who, title: "deleted", text: "deleted" });
    const log = readFileSync(join(dir, `${b.id}.log`), "utf8");
    assert.match(log, /letter\.write/);
    assert.doesNotMatch(log, /Very private/);
    await refused(b, "teller", "letter.again", { letter: written }, /deleted after its keep date/);
    await clean(b);
  } finally { delete process.env["CB_LOG_DIR"]; rmSync(dir, { recursive: true, force: true }); await b.pool.end(); }
});

test("R7: a letter about a loan or line stays while it runs, and then for its keep time", async () => {
  const b = await bank("lasta_open", "bank", "2026-10-05");
  try {
    await b.pool.query("update house_keep set years = null, months = 1 where kind = 'Other letters and papers'");
    const who = await customer(b, "Loan Lou");
    const ask = async (): Promise<string> => (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: who, purpose: "Shop", amount: 100_000, rate: "6", count: 12, dueDay: 5 })).loan;
    const runs = await ask(), ended = await ask();
    await ok(b, "boss", "loan.decide", { loan: runs, yes: true });
    await ok(b, "boss", "loan.decide", { loan: ended, yes: false, why: "Cash flow", reasons: ["debts-high"] });
    const add = async (about: string): Promise<number> => (await one<{ id: number }>(b.pool, "insert into letter (customer, about, kind, title, body, day, sent, way, keep_until) values ($1, $2, 'note', 'A note', 'Words', '2024-01-02', '2024-01-03', 'mail', '2026-01-01') returning id", [who, about]))!.id;
    const open = await add(runs), shut = await add(ended);
    const text = async (id: number): Promise<string> => (await one<{ body: string }>(b.pool, "select body from letter where id = $1", [id]))!.body;
    await ok(b, "boss", "records.purge", {});
    assert.deepEqual([await text(open), await text(shut)], ["Words", "Words"], "the loan runs; the other ended today");
    await until(b, "2026-11-10");
    await ok(b, "boss", "records.purge", {});
    assert.deepEqual([await text(open), await text(shut)], ["Words", "deleted"]);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("P3: the rule about numbers, escrow bills and small balances reach the daily change list, in dollars", async () => {
  const b = await bank("lasta_more", "bank", "2026-10-05");
  try {
    const rows = async (what: string): Promise<[string, string | null, string | null][]> => (await many<{ field: string; old: string | null; new: string | null }>(b.pool, "select field, old, new from change where what = $1 order by n", [what])).map((r) => [r.field, r.old, r.new]);
    await ok(b, "admin", "app.require", { on: false });
    assert.equal((await rows("rule of the house")).at(-1)![2], "no");
    await ok(b, "boss", "product.make", { id: "kept", name: "Kept", type: "savings", minKeep: 1_000, rate: "1" });
    assert.deepEqual((await rows("account kind")).filter((r) => r[0] === "min balance").map((r) => r[2]), ["$10.00"]);
    const who = await customer(b, "Escrow Ed"), acct = await open(b, who, "checking", 5_000_000);
    const home = await loan(b, who, { purpose: "Home", amount: 5_000_000, count: 120 });
    await papersDone(b, home); await ok(b, "lender", "loan.fund", { loan: home, to: acct });
    await ok(b, "teller", "loan.autopay", { loan: home, deposit: acct });
    const escrow = (await ok<{ escrow: string }>(b, "lender", "escrow.open", { loan: home, cushionMonths: 2 })).escrow;
    const item = (await ok<{ item: number }>(b, "lender", "escrow.item", { escrow, what: "City tax", payee: "Treasurer", amount: 60_000, due: "2026-11-15" })).item;
    await ok(b, "lender", "escrow.item.edit", { item, amount: 70_000 });
    assert.deepEqual((await rows("escrow bill")).filter((r) => r[0] === "amount"), [["amount", null, "$600.00"], ["amount", "$600.00", "$700.00"]]);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("O4: the loan desk pages write one line in ten minutes", async () => {
  const b = await bank("lasta_desk", "bank", "2026-10-05"), app = buildServer(new Map([[b.id, b]]), { web: "/nowhere" });
  try {
    const cookie = await session(b, "watch");
    for (const url of ["applications", "collateral", "fair", "hmda"]) for (let i = 0; i < 3; i++) assert.equal((await app.inject({ method: "GET", url: `/api/${b.id}/${url}`, headers: { ...HOST, cookie } })).statusCode, 200, url);
    for (const what of ["looked at the loan desk", "looked at what protects the loans", "looked at the fair-treatment figures", "looked at home loan data"]) assert.equal(await n(b, "log where staff = 'watch' and what = $1", [what]), 1, what);
  } finally { await app.close(); await b.pool.end(); }
});

test("R9: the sign-in screen and the signed-in screens of online banking show the sign", () => {
  const source = readFileSync(new URL("../../web/src/areas/online.tsx", import.meta.url), "utf8");
  const my = source.slice(source.indexOf("function My("), source.indexOf("// ---------- staff pages"));
  const signIn = my.split("\n").find((l) => l.includes("<Door "))!;
  assert.match(signIn, /<InsuranceSign /);
  assert.match(my.slice(my.lastIndexOf('return <main className="my" id="mymain"')), /<InsuranceSign /);
});

test("joined 1: a full copy holds no sign-up code of a customer who reads Spanish", async () => {
  const b = await bank("lasta_copy", "bank", "2027-01-04");
  try {
    const who = await customer(b, "Sol Sanchez", "person", { born: "1980-02-03", address: "5 Elm Street", phone: "303-555-0111" });
    await open(b, who, "checking", 100_000);
    await ok(b, "teller", "letter.prefs", { customer: who, language: "es", large: false });
    await ok(b, "teller", "id.check", { customer: who, kind: "license", number: "D1234567", place: "Colorado", method: "saw the paper", result: "passed", expires: "2031-01-01" });
    await ok(b, "teller", "online.invite", { customer: who });
    const english = (await one<{ en_body: string }>(b.pool, "select en_body from letter_info i join letter l on l.id = i.letter where l.kind = 'online-code'"))!.en_body;
    const code = /[A-Z2-9]{10}/.exec(english)![0];
    assert.ok(!(await Array.fromAsync(exportAll(b.pool))).join("").includes(code), "the code is in the copy");
  } finally { await b.pool.end(); }
});

test("joined 2: nobody works on their own line, card, collateral or box", async () => {
  const b = await bank("lasta_own", "bank", "2026-10-05");
  try {
    const me = await customer(b, "Lena Lender"), acct = await open(b, me, "checking", 500_000);
    const card = (await ok<{ card: string }>(b, "teller", "card.issue", { deposit: acct })).card;
    const idx = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Home rate", source: "Made up" })).index;
    await ok(b, "office", "index.value", { index: idx, day: "2026-10-05", value: "6" });
    const line = (await ok<{ line: string }>(b, "boss2", "line.ask", { customer: me, kind: "home", purpose: "Repairs", limit: 1_000_000, index: idx, margin: "0", maxRate: "12", months: 120 })).line;
    const owed = (await ok<{ loan: string }>(b, "boss2", "loan.ask", { customer: me, purpose: "Home", amount: 100_000, rate: "6", count: 12, dueDay: 5 })).loan;
    const house = (await ok<{ collateral: number }>(b, "boss2", "col.add", { loan: owed, kind: "house", what: "A house", value: 9_000_000, valuedBy: "Appraiser", building: 8_000_000 })).collateral;
    await b.pool.query("update staff set customer = $1 where id in ('lender', 'teller')", [me]);
    const own = /your own money/;
    await refused(b, "lender", "line.numbers", { line, income: 900_000, debts: 0, propertyValue: 90_000_000 }, own);
    await refused(b, "lender", "line.answers", { line, ethnicity: "not-given", race: "not-given", sex: "not-given", marital: "not-given" }, own);
    await refused(b, "lender", "col.value", { collateral: house, value: 90_000_000, valuedBy: "Me" }, own);
    await refused(b, "teller", "card.activate", { card }, own);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("joined 3 and 5: search words and typed names stay out of the look log and the outside log", async () => {
  const b = await bank("lasta_typed", "bank", "2026-10-05"), dir = mkdtempSync(join(tmpdir(), "cb-log-")), app = buildServer(new Map([[b.id, b]]), { web: "/nowhere" });
  process.env["CB_LOG_DIR"] = dir;
  try {
    const cookie = await session(b, "teller");
    for (let i = 0; i < 2; i++) assert.equal((await app.inject({ method: "GET", url: `/api/${b.id}/customers?find=Jane%20Doe`, headers: { ...HOST, cookie } })).statusCode, 200);
    const lines = await many<{ about: string }>(b.pool, "select about from log where staff = 'teller' and what = 'looked at a list'");
    assert.equal(lines.length, 1, "the same search is one line");
    assert.match(lines[0]!.about, /^customers search [0-9a-f]{16}$/);
    writeLog(b.id, { kind: "action", staff: "office", what: "death.estate", about: { executor: "Jane Doe", what: "House at 12 River Road", values: { "cover 9017": "Jane Doe, 1 Main Street" }, customer: "C-00001", reason: "R01" } });
    await COMMANDS["parent.fill"]!.outside!({ form: "Y-6", period: "2026", values: {} } as never);
    const log = readFileSync(join(dir, `${b.id}.log`), "utf8");
    assert.doesNotMatch(log, /Jane|River Road/);
    assert.match(log, /C-00001/);
    assert.match(log, /R01/);
    const out = COMMANDS["parent.fill"]!.outside!({ form: "Y-6", period: "2026", values: { "cover 9017": "Jane Doe" } } as never);
    assert.doesNotMatch(JSON.stringify(out), /Jane/);
    assert.deepEqual((out as { items: string[] }).items, ["cover 9017"]);
  } finally { delete process.env["CB_LOG_DIR"]; rmSync(dir, { recursive: true, force: true }); await app.close(); await b.pool.end(); }
});

test("joined 4: the Spanish screen leaves typed words as they were typed", () => {
  const typed = { rows: [{ kind: "message", subject: "Pay the rent", text: "Pay the rent from savings, not checking" }], history: [{ memo: "Pay the rent" }], payees: [{ id: "P-00001", name: "Loan: Larry" }] };
  assert.deepEqual(translate("es", typed), typed);
  assert.deepEqual(translate("es", { what: "Pay Paid" }), { what: "Pagar a Paid" }, "a name in a sentence stays");
  assert.deepEqual(translate("es", { message: "Saved. It is now $5.00." }), { message: "Guardado. Ahora es $5.00." });
  assert.deepEqual(translate("es", { id: "L-0001", name: "Loan: Shop" }), { id: "L-0001", name: "Préstamo: Shop" });
});

test("joined 6: a language chosen in online banking is in the daily change list", async () => {
  const b = await bank("lasta_lang", "bank", "2027-01-04"), app = buildServer(new Map([[b.id, b]]), { web: "/nowhere" });
  try {
    const who = await customer(b, "Luz Language", "person", { born: "1980-02-03", address: "5 Elm Street", phone: "303-555-0111" });
    await open(b, who, "checking", 100_000);
    await ok(b, "teller", "id.check", { customer: who, kind: "license", number: "D1234567", place: "Colorado", method: "saw the paper", result: "passed", expires: "2031-01-01" });
    const user = (await ok<{ user: string }>(b, "teller", "online.invite", { customer: who })).user, t = randomUUID();
    await b.pool.query(`insert into online_session (token_hash, "user", expires) values ($1, $2, now() + interval '5 minutes')`, [sha256(t), user]);
    await b.pool.query("update online_user set status = 'active' where id = $1", [user]);
    const r = await app.inject({ method: "POST", url: `/api/${b.id}/my/do/language.set`, payload: { key: randomUUID(), input: { language: "es" } }, headers: { ...HOST, cookie: `cbmy_${b.id}=${t}` } });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(await one(b.pool, "select what, id, field, old, new from change where what = 'letter choice' and field = 'language'"), { what: "letter choice", id: who, field: "language", old: "en", new: "es" });
  } finally { await app.close(); await b.pool.end(); }
});

test("D4: a new staff member must have a branch when the bank has several, and staff without one can be seen", async () => {
  const b = await bank("lasta_staffbr", "bank", "2026-10-05");
  try {
    const add = (id: string, more: object = {}): Promise<unknown> => ok(b, "admin", "staff.add", { id, name: id, role: "teller", password: "a long password 1", ...more });
    const branch = async (id: string): Promise<string | null> => (await one<{ branch: string | null }>(b.pool, "select x.branch from staff s left join staff_branch x on x.staff = s.id where s.id = $1", [id]))!.branch;
    await add("early.bird");
    assert.equal(await branch("early.bird"), null, "a bank with no branch yet");
    await ok(b, "office", "branch.add", { name: "Main" });
    await add("only.one");
    assert.equal(await branch("only.one"), "BR-01", "the only branch is chosen");
    await ok(b, "office", "branch.add", { name: "North" });
    await refused(b, "admin", "staff.add", { id: "new.one", name: "x", role: "teller", password: "a long password 1" }, /Choose a branch/);
    await add("new.two", { branch: "BR-01" });
    assert.equal(await branch("new.two"), "BR-01", "the branch asked for on the form");
    await refused(b, "admin", "staff.add", { id: "new.three", name: "x", role: "teller", password: "a long password 1", branch: "BR-09" }, /no branch/);
    const app = buildServer(new Map([[b.id, b]]));
    const rows = (await app.inject({ url: `/api/${b.id}/staff`, headers: { ...HOST, cookie: await session(b, "admin") } })).json() as { id: string; branch: string | null }[];
    assert.equal(rows.find((r) => r.id === "early.bird")?.branch, null);
    assert.equal(rows.find((r) => r.id === "new.two")?.branch, "BR-01");
    await app.close();
  } finally { await b.pool.end(); }
});

test("P3: owners, signers, people who act and other rights are in the daily change list", async () => {
  const b = await bank("lasta_rights", "bank", "2026-10-05");
  try {
    const ann = await customer(b, "Ann Owner"), bo = await customer(b, "Bo Helper"), acct = await open(b, ann, "checking", 100_000);
    const lines = async (what: string): Promise<{ id: string; old: string | null; new: string | null }[]> => many(b.pool, "select id, old, new from change where what = $1 order by n", [what]);
    const second = async (who: "teller" | "office" | "boss", type: string, input: object): Promise<void> => {
      const key = randomUUID(), o = await act(b, who, type, input, key);
      if (o.status === "waiting") assert.equal((await answer(b, "boss2", key)).status, "done", type);
      else assert.equal(o.status, "done", `${type}: ${o.error}`);
    };
    await second("teller", "deposit.owner", { deposit: acct, customer: bo, role: "joint" });
    await second("teller", "owner.remove", { deposit: acct, customer: bo, why: "Asked to be taken off" });
    assert.deepEqual((await lines("owners of an account")).map((l) => [l.id, l.old, l.new]), [[acct, null, `${bo} joint`], [acct, `${bo} joint`, null]]);
    const biz = await customer(b, "Biz Shop", "business");
    await ok(b, "boss", "product.make", { id: "biz", template: "business" });
    const bacct = await open(b, biz, "biz", 100_000);
    await second("teller", "signer.add", { deposit: bacct, name: "Sam Signer", limit: 50_000 });
    const signer = (await one<{ id: number }>(b.pool, "select id::int id from signer where deposit = $1", [bacct]))!.id;
    await second("teller", "signer.remove", { signer });
    assert.deepEqual((await lines("signers of an account")).map((l) => [l.id, l.old, l.new]), [[bacct, null, "Sam Signer up to 500.00"], [bacct, "Sam Signer up to 500.00", null]]);
    const paper = (await ok<{ paper: number }>(b, "teller", "paper.add", { customer: ann, name: "Power of attorney", type: "text/plain", data: Buffer.from("made up").toString("base64") })).paper;
    await second("teller", "actor.add", { customer: ann, agent: bo, role: "attorney", may: "money", paper });
    const actor = (await one<{ id: number }>(b.pool, "select id::int id from cust_actor where customer = $1", [ann]))!.id;
    await second("teller", "actor.end", { actor, why: "Taken back" });
    assert.deepEqual((await lines("people who act for a customer")).map((l) => [l.id, l.old, l.new]), [[ann, null, `${bo} as attorney, may money`], [ann, `${bo} as attorney, may money`, null]]);
    for (const type of ["deposit.owner", "owner.remove", "signer.add", "signer.remove", "actor.add", "actor.end", "death.joint", "death.estate", "death.report", "death.wrong", "company.owners", "box.rentout", "online.invite", "online.close", "online.lock", "online.unlock", "key.give", "key.back", "member.add", "volunteer.add", "volunteer.end", "account.card"]) assert.ok(WATCHED[type] && COMMANDS[type], type);
    await clean(b);
  } finally { await b.pool.end(); }
});

test("R7: a refused online application is dated, and the purge empties it and its pictures with two people", async () => {
  const b = await bank("lasta_apply", "bank", "2026-10-05");
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]).toString("base64");
    const terms = { kind: "loan" as const, amount: 500_000, months: 12, purpose: "A used boat", signName: "Fern Stranger" };
    const sent = await applyFor(b, { ...terms, name: "Fern Stranger", born: "1980-02-03", address: "1 Pretend Road", phone: "555-0100", taxId: "900-55-6677", signSha: (await signWords(b, terms)).sha, papers: [{ name: "pay slip", type: "image/png", data: png }] }, null, "10.0.0.1");
    const row = async (): Promise<{ name: string; tax_secret: string | null; sign_text: string; keep_until: string | null; emptied: string | null; state: string }> => (await one(b.pool, "select * from online_apply where id = $1", [sent.application]))!;
    assert.equal((await row()).keep_until, "2028-11-05", "25 months from the day it came in, while nobody has answered");
    await ok(b, "lender", "apply.take", { apply: sent.application });
    const copy = async (): Promise<{ name: string; keep_until: string | null }> => (await one(b.pool, "select name, keep_until from document where about = $1", [`apply-${sent.application}`]))!;
    assert.equal((await copy()).keep_until, "2028-11-05");
    await until(b, "2026-10-07");
    assert.equal((await copy()).keep_until, "2028-11-05", "the night work keeps the day");
    const run = async (): Promise<void> => { const key = randomUUID(); assert.equal((await act(b, "boss", "records.purge", {}, key)).status, "waiting"); assert.equal((await answer(b, "boss2", key)).status, "done"); };
    await run();
    assert.equal((await row()).name, "Fern Stranger", "not yet");
    await b.pool.query("update online_apply set day = '2023-01-05' where id = $1", [sent.application]);
    assert.equal((await copy()).keep_until, "2025-02-05");
    await run();
    const gone = await row();
    assert.deepEqual([gone.name, gone.tax_secret, gone.sign_text, gone.state], ["deleted", null, "deleted", "declined"]);
    assert.ok(gone.emptied);
    assert.equal(await n(b, "online_apply_paper"), 0);
    assert.equal((await copy()).name, "deleted");
    assert.equal(await n(b, "task where text like '%Fern Stranger%'"), 0, "the words of finished tasks lose the name");
    await clean(b);
  } finally { await b.pool.end(); }
});

test("O6: a failed or missing backup becomes one task and a line on the safety page, and the timer files are there", async () => {
  const b = await bank("lasta_backup", "bank", "2026-10-05");
  try {
    const tasks = async (): Promise<number> => n(b, "task where about like 'signal:backup-%'");
    await lookForSignals(b);
    assert.equal(await tasks(), 0, "a program that never saw a backup is not told, unless it is set to expect one");
    await b.pool.query("insert into house_backup (kind, ok, what) values ('backup', true, ''), ('load test', true, '')");
    await lookForSignals(b);
    assert.equal(await tasks(), 0);
    await b.pool.query("insert into house_backup (kind, ok, what) values ('backup', false, 'the backup of cb_bank did not finish')");
    await lookForSignals(b); await lookForSignals(b);
    assert.equal(await tasks(), 1, "failed, and only once");
    await b.pool.query("update house_backup set at = now() - interval '4 days'");
    await lookForSignals(b);
    assert.equal(await tasks(), 2, "failed and missing backup; each of four databases is loaded once in four days");
    await b.pool.query("update house_backup set at = now() - interval '6 days'");
    await lookForSignals(b);
    assert.equal(await tasks(), 3, "no load test for more than five days");
    // A new install: the first backup is an hour old and no load test could have run yet.
    await b.pool.query("delete from house_backup; delete from task where about like 'signal:backup-%'");
    await b.pool.query("insert into house_backup (kind, ok, what) values ('backup', true, '')");
    await lookForSignals(b);
    assert.equal(await tasks(), 0, "not told before a load test is due");
    await b.pool.query("insert into house_backup (kind, ok, what) values ('backup', false, 'the backup of cb_bank did not finish')");
    const app = buildServer(new Map([[b.id, b]]));
    const safety = (await app.inject({ url: `/api/${b.id}/house/safety`, headers: { ...HOST, cookie: await signIn(app, b, "admin") } })).json() as { backups: { problems: { say: string }[] } };
    assert.ok(safety.backups.problems.some((p) => p.say.includes("did not finish")));
    await app.close();
    const ops = (f: string): string => readFileSync(new URL(`../../../scripts/ops/${f}`, import.meta.url), "utf8");
    assert.match(ops("cb-backup.timer"), /OnCalendar=.*\*:05:00/);
    assert.match(ops("cb-verify.timer"), /OnCalendar=.*02:30/);
    for (const f of ["cb-backup", "cb-verify"]) assert.match(ops(`${f}.service`), /ExecStart=.*@REPO@.*\.sh/);
    assert.match(ops("install-timers.sh"), /systemctl --user enable --now cb-backup\.timer cb-verify\.timer/);
  } finally { await b.pool.end(); }
});

test("O8: failed sign-ins raise one task at once, without a day close and without holding up the answer", async () => {
  const b = await bank("lasta_signals", "bank", "2026-10-05"), every = LOOK_EVERY.ms;
  try {
    LOOK_EVERY.ms = 200;
    const app = buildServer(new Map([[b.id, b]]));
    const fail = (): Promise<unknown> => app.inject({ method: "POST", url: `/api/${b.id}/login`, headers: HOST, payload: { user: "teller", password: "wrong", code: "000000" } });
    // Another look holds the lock: the person at the door is answered all the same.
    const holder = await b.pool.connect();
    await holder.query("begin; select pg_advisory_xact_lock(hashtext('signals'))");
    let answered = false;
    const first = fail().then(() => { answered = true; });
    assert.ok(await waitFor(async () => answered), "the sign-in does not wait for the look");
    await holder.query("rollback");
    holder.release();
    await first;
    for (let i = 0; i < 7; i++) await fail();
    // Eight mistakes, and only the sign-in path calls the look. The last look comes after the pause.
    assert.ok(await waitFor(async () => (await n(b, "task where about like 'signal:failed:teller:%' and who = 'admin' and done is null")) === 1));
    await new Promise((yes) => setTimeout(yes, 600));
    await app.close();
  } finally { LOOK_EVERY.ms = every; await b.pool.end(); }
});

test("O6 and O8: the program looks each hour, and the day close waits for a look that runs", async () => {
  const b = await bank("lasta_hourly", "bank", "2026-10-05"), every = { ...LOOK_EVERY };
  try {
    LOOK_EVERY.ms = 10;
    LOOK_EVERY.hour = 100;
    const timer = watchHourly([b]);
    await new Promise((yes) => setTimeout(yes, 50));
    await b.pool.query("insert into house_backup (kind, ok, what) values ('backup', false, 'did not finish')");
    assert.ok(await waitFor(async () => (await n(b, "task where about like 'signal:backup-failed:%'")) === 1), "the timer found it");
    clearInterval(timer);
    await new Promise((yes) => setTimeout(yes, 300));
    const holder = await b.pool.connect();
    await holder.query("begin; select pg_advisory_xact_lock(hashtext('signals'))");
    let closed = false;
    const close = ok(b, "boss", "day.close", { day: "2026-10-05" }).then(() => { closed = true; });
    await new Promise((yes) => setTimeout(yes, 1500));
    assert.equal(closed, false, "the night work takes the same lock");
    await holder.query("rollback");
    holder.release();
    await close;
  } finally { Object.assign(LOOK_EVERY, every); await b.pool.end(); }
});

test("H9: a personal overdraft line of a military borrower is held to 36% when asked for and when approved", async () => {
  const b = await bank("lasta_military", "bank", "2026-10-05");
  try {
    let t = 900_000_000; while (!militaryOf(String(t))) t++;
    let u = 900_100_000; while (militaryOf(String(u))) u++;
    const soldier = await customer(b, "Sol Dier", "person", { taxId: String(t) }), civil = await customer(b, "Civ Il", "person", { taxId: String(u) });
    const a = await open(b, soldier, "checking", 100_000), c = await open(b, civil, "checking", 100_000);
    const ask = (who: string, deposit: string, rate: string): object => ({ customer: who, kind: "overdraft", purpose: "Overdrafts", limit: 50_000, rate, months: 12, deposit });
    await refused(b, "lender", "line.ask", ask(soldier, a, "37"), /military/);
    await ok(b, "lender", "line.ask", ask(civil, c, "37"));
    const line = (await ok<{ line: string }>(b, "lender", "line.ask", ask(soldier, a, "36"))).line;
    await b.pool.query("update credit_line set terms = terms || '{\"rate\": \"40\"}' where id = $1", [line]);
    await refused(b, "boss", "line.decide", { line, yes: true }, /military/);
    await b.pool.query("update credit_line set terms = terms || '{\"rate\": \"36\"}' where id = $1", [line]);
    await ok(b, "boss", "line.decide", { line, yes: true });
    // A joint owner of the account who is in the military.
    const j = await open(b, civil, "checking", 100_000);
    await ok(b, "teller", "deposit.owner", { deposit: j, customer: soldier, role: "joint" });
    await refused(b, "lender", "line.ask", ask(civil, j, "37"), /military/);
    // A line that follows a public rate: 35 percent today, and the rate goes up by three points.
    const idx = (await ok<{ index: string }>(b, "lender", "index.add", { name: "Prime", source: "Made up" })).index;
    await ok(b, "office", "index.value", { index: idx, day: "2026-10-05", value: "6" });
    const floating = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: soldier, kind: "overdraft", purpose: "Overdrafts", limit: 50_000, index: idx, margin: "29", months: 12, deposit: await open(b, soldier, "checking", 100_000) })).line;
    await ok(b, "boss", "line.decide", { line: floating, yes: true });
    await until(b, "2026-10-06");
    await ok(b, "office", "index.value", { index: idx, day: "2026-10-06", value: "9" });
    await until(b, "2026-11-02");
    assert.equal((await one<{ rate: string }>(b.pool, "select state->>'rate' rate from credit_line where id = $1", [floating]))!.rate, "36");
  } finally { await b.pool.end(); }
});

test("O3: a teller or lender needs a reason for every page of a colleague's accounts", async () => {
  const b = await bank("lasta_staffgate", "bank", "2026-10-05");
  try {
    const col = await customer(b, "Col League"), acct = await open(b, col, "checking", 500_000);
    await b.pool.query("update staff set customer = $1 where id = 'office'", [col]);
    const l = await loan(b, col, { amount: 100_000, count: 6 });
    const line = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: col, kind: "overdraft", purpose: "Cover", limit: 50_000, rate: "12", months: 12, deposit: acct })).line;
    await ok(b, "teller", "card.issue", { deposit: acct });
    await until(b, "2026-11-02");
    const app = buildServer(new Map([[b.id, b]])), cookie = await signIn(app, b, "lender");
    const get = async (path: string): Promise<number> => (await app.inject({ url: `/api/${b.id}/${path}`, headers: { ...HOST, cookie } })).statusCode;
    for (const path of [`lines/${line}`, `line-papers/${line}`, `plans/loan/${l}`, `loancare/loan/${l}`, `loancare/line/${line}`, `loan-file/${l}`, `cust/customer/${col}`, `cust/account/${acct}`, `cust/papers?about=${col}`, `letter-prefs/${col}`, `account-more/${acct}`, `account-transfers/${acct}`, `branch-of/${col}`, `cards?customer=${col}`, `cards?deposit=${acct}`, `transfer-returns?customer=${col}`, `transfer-returns?account=${acct}`]) {
      assert.equal(await get(path), 403, path);
      assert.equal(await get(`${path}${path.includes("?") ? "&" : "?"}reason=Helping at the window`), 200, path);
    }
    const letter = (await one<{ id: number }>(b.pool, "select id::int id from letter where customer = $1 order by id limit 1", [col]))?.id;
    assert.ok(letter, "the work above wrote a letter to the colleague");
    assert.equal(await get(`letters/${letter}`), 403, "letter");
    assert.equal(await get(`letters/${letter}?reason=Helping at the window`), 200, "letter");
    await ok(b, "teller", "statement.make", { deposit: acct });
    const statement = (await one<{ id: number }>(b.pool, "select id::int id from statement where customer = $1 order by id limit 1", [col]))?.id;
    assert.ok(statement, "the month end wrote a statement");
    assert.equal(await get(`statements/${statement}`), 403, "statement");
    await app.close();
  } finally { await b.pool.end(); }
});

test("O5: a line paid from another customer's account, and split moves between owners, need a second person", async () => {
  const b = await bank("lasta_split", "bank", "2026-10-05");
  try {
    const ann = await customer(b, "Ann Borrower"), bo = await customer(b, "Bo Other");
    const a = await open(b, ann, "checking", 100_000), o = await open(b, bo, "checking", 500_000);
    const line = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: ann, kind: "business", purpose: "Stock", limit: 500_000, rate: "9", months: 12 })).line;
    await ok(b, "boss", "line.decide", { line, yes: true });
    await papersDone(b, line); await ok(b, "teller", "line.draw", { line, amount: 300_000, to: a });
    const status = async (type: string, input: object): Promise<string> => (await act(b, "teller", type, input)).status;
    assert.equal(await status("line.pay", { line, amount: 150_000, from: o }), "waiting");
    assert.equal(await status("line.pay", { line, amount: 60_000, from: o }), "done");
    assert.equal(await status("move", { from: o, to: a, amount: 60_000 }), "waiting", "the first 600 of today counts");
    assert.equal(await status("move", { from: o, to: a, amount: 40_000 }), "done");
    assert.equal(await status("move", { from: o, to: a, amount: 1 }), "waiting");
    assert.equal(await status("line.pay", { line, amount: 100, from: a }), "done", "the borrower's own money");
  } finally { await b.pool.end(); }
});

test("R1: a finished opening list needs a second person to confirm it", async () => {
  const b = await bank("lasta_confirm", "bank", "2026-10-05");
  try {
    const steps = ["outside look", "all-clear sign", "alarm", "vault", "lights", "cameras"];
    await ok(b, "office", "building.place", { name: "Main office" });
    await refused(b, "boss", "building.confirm", { place: "Main office", kind: "open" }, /not finished/);
    await ok(b, "teller", "building.check", { place: "Main office", kind: "open", steps, atTime: "08:00" });
    await refused(b, "teller", "building.confirm", { place: "Main office", kind: "open" }, /second person/);
    await ok(b, "boss", "building.confirm", { place: "Main office", kind: "open" });
    await refused(b, "boss2", "building.confirm", { place: "Main office", kind: "open" }, /already/);
    // Two people share the steps of the closing. Two are enough: each one confirms the other's steps.
    const close = { place: "Main office", kind: "close" };
    await ok(b, "boss2", "building.check", { ...close, steps: ["alarm"], atTime: "17:00" });
    await ok(b, "lender", "building.check", { ...close, steps: steps.filter((x) => x !== "alarm"), atTime: "17:05" });
    assert.equal((await ok<{ done: boolean }>(b, "boss2", "building.confirm", close)).done, false, "nobody else saw the alarm yet");
    await refused(b, "boss2", "building.confirm", close, /already/);
    assert.equal((await ok<{ done: boolean }>(b, "lender", "building.confirm", close)).done, true);
  } finally { await b.pool.end(); }
});

test("R7: an account made from an online form keeps everything until five years after the account closed", async () => {
  const b = await bank("lasta_applyacct", "bank", "2026-10-05");
  try {
    const terms = { kind: "account" as const, product: "savings", amount: 5_000, signName: "Gil Newman" };
    const sent = await applyFor(b, { ...terms, name: "Gil Newman", born: "1980-02-03", address: "1 Pretend Road", phone: "555-0100", taxId: "900-55-6611", signSha: (await signWords(b, terms)).sha, papers: [] }, null, "10.0.0.2");
    const row = async (): Promise<{ name: string; keep_until: string | null; emptied: string | null }> => (await one(b.pool, "select name, keep_until, emptied from online_apply where id = $1", [sent.application]))!;
    const who = (await ok<{ customer: string }>(b, "teller", "apply.take", { apply: sent.application })).customer;
    await b.pool.query("update online_apply set day = '2020-01-05' where id = $1", [sent.application]);
    // 12 CFR 1002.12(b)(1): the time starts at the notice that the form is not complete.
    await ok(b, "teller", "apply.more", { apply: sent.application, note: "Send a picture of your licence." });
    assert.equal((await row()).keep_until, "2031-10-05");
    await ok(b, "teller", "id.check", { customer: who, kind: "license", number: "D1234567", place: "Colorado", method: "saw the paper", result: "passed", expires: "2031-01-01" });
    await ok(b, "teller", "apply.account", { apply: sent.application });
    await b.pool.query("update online_apply set decided = '2019-01-05', told = null where id = $1", [sent.application]);
    assert.equal((await row()).keep_until, "2021-02-05", "no money came: 25 months from the notice");
    const acct = await open(b, who, "savings", 5_000);
    const run = async (): Promise<void> => { const key = randomUUID(); assert.equal((await act(b, "boss", "records.purge", {}, key)).status, "waiting"); assert.equal((await answer(b, "boss2", key)).status, "done"); };
    await run();
    assert.equal((await row()).name, "Gil Newman", "the account is open");
    await b.pool.query("update deposit set status = 'closed', closed = '2022-01-05' where id = $1", [acct]);
    await run();
    assert.equal((await row()).name, "Gil Newman", "closed for less than five years");
    await b.pool.query("update deposit set closed = '2020-01-05' where id = $1", [acct]);
    await run();
    assert.equal((await row()).name, "deleted");
    assert.equal(await n(b, "task where text like '%Gil Newman%'"), 0);
  } finally { await b.pool.end(); }
});

test("O5: money of another customer counts together, in one visit and over the day, whatever way it goes", async () => {
  const b = await bank("lasta_others", "bank", "2026-10-05");
  try {
    for (const [id, template] of [["ira", "ira-traditional"], ["trust", "lawyer-trust"]]) await ok(b, "boss", "product.make", { id, template });
    const ann = await customer(b, "Ann Payer"), bo = await customer(b, "Bo Gets", "person", { born: "1970-01-01" }), law = await customer(b, "Law Office", "business");
    const a = await open(b, ann, "checking", 2_000_000);
    await ok(b, "teller", "deposit.owner", { deposit: a, customer: bo, role: "joint" });
    const l = await loan(b, bo, { amount: 1_000_000, count: 12 });
    await papersDone(b, l); await ok(b, "lender", "loan.fund", { loan: l, to: await open(b, bo, "checking", 100_000) });
    const ira = (await ok<{ deposit: string }>(b, "teller", "ira.open", { customer: bo, product: "ira", amount: 10_000, taxYear: 2026 })).deposit;
    await ok(b, "teller", "trust.open", { customer: law, product: "trust", amount: 10_000, client: "Uma" });
    const client = (await one<{ id: number }>(b.pool, "select id::int id from trust_client order by id limit 1"))!.id;
    // Each command alone, above the limit of one day.
    const big = async (type: string, input: object): Promise<string> => { const o = await act(b, "teller", type, input); return o.status === "refused" ? `refused: ${o.error}` : o.status; };
    for (const [type, input] of [["ira.put", { deposit: ira, amount: 150_000, from: a, taxYear: 2026 }], ["trust.in", { client, amount: 150_000, from: a }], ["bankcheck.sell", { amount: 150_000, from: a, payee: "Somebody Else", buyer: ann }], ["visit.do", { customer: bo, steps: [{ type: "loan.pay", loan: l, amount: 60_000, from: a }, { type: "loan.pay", loan: l, amount: 60_000, from: a }] }]] as const)
      assert.equal(await big(type, input), "waiting", type);
    assert.equal(await big("bankcheck.sell", { amount: 150_000, from: a, payee: "Ann Payer", buyer: ann }), "done", "a check to the owner is the owner's money");
    // Parts over the day, of different kinds.
    assert.equal(await big("trust.in", { client, amount: 60_000, from: a }), "done");
    assert.equal(await big("ira.put", { deposit: ira, amount: 60_000, from: a, taxYear: 2026 }), "waiting", "600 and 600 pass 1,000");
    await clean(b);
  } finally { await b.pool.end(); }
});

test("O3: a typed reason belongs to one signed-in person, and every query of the change list runs", async () => {
  reasonsFor("bank/teller");
  keepReason("C-1", "At the window");
  reasonsFor("bank/teller");
  assert.equal(keptReason("C-1"), "At the window");
  reasonsFor("");
  reasonsFor("bank/teller");
  assert.equal(keptReason("C-1"), "", "dropped at sign-out");
  keepReason("C-1", "Again");
  reasonsFor("bank/lender");
  assert.equal(keptReason("C-1"), "", "dropped at a change of person");
  const b = await bank("lasta_watchsql", "bank", "2026-10-05");
  try {
    // Every entry reads the books with a made-up name of nothing, so a wrong table or column name shows here.
    const input = new Proxy({}, { get: () => "0" }) as Record<string, unknown>, c = { q: b.pool, bank: b, day: "2026-10-05", staff: "teller", command: null };
    for (const [type, w] of Object.entries(WATCHED)) {
      w.id(input);
      try { if (w.who) await w.who(c as never, input); if (w.read) await w.read(c as never, input); } catch (e) { assert.fail(`${type}: ${(e as Error).message}`); }
    }
  } finally { await b.pool.end(); }
});

/** Every page that a teller or a lender can open, sorted by a person. A new page that nobody sorted fails the walk.
 * A list hides the rows of colleagues (hideRows). A record page asks for a reason. The rest shows no customer's record, or is closed to them. */
const SORTED = {
  list: `today customers deposits loans shared entries approvals reports/:id window cash bank-checks boxes applications collateral hmda lines rates
    loancare/collect loancare/grades loancare/taken transfers transfer-returns companies wires instant bill-pay payments cards card-disputes checks checks-back
    checks-match checks-paid overdrawn sleeping letters statements disputes complaints bonds cash-plan rates-what-if loss-money spread access/loans unclear
    returns/community online messages cust/identity cust/blocks cust/insurance`,
  record: `customers/:id deposits/:id loans/:id entries/:id window/receipt/:id bank-checks/:number branch-of/:id loan-file/:id line-papers/:id lines/:id
    plans/loan/:id loancare/loan/:id loancare/line/:id loancare/bureau-files/:id hmda/file account-transfers/:id check-docs/:id account-more/:id letters/:id letter-prefs/:id
    statements/:id access/certificate/:id online/apply/:id online/apply-paper/:id messages/:id cust/customer/:id cust/account/:id cust/papers cust/paper/:id`,
  nobody: `me products staff rules books book-lines past closed reports branches kinds letter-setup house/building house/training house/suppliers my-findings
    board/paper/:id returns/home-place/:id large-cash/:id/xml cases cases/:id sars/:id sars/:id/xml requests/:id`,
};

test("O3: no list or page gives a teller or lender a colleague's name, numbers, words or amounts without a reason", async () => {
  const b = await bank("lasta_walk", "bank", "2026-10-05");
  const app = buildServer(new Map([[b.id, b]]));
  try {
    const col = await customer(b, "Quill Vantabar", "person", { phone: "303-555-0987", address: "88 Vantabar Lane, Vista Verde" }), other = await customer(b, "Ora Else", "person");
    const acct = await open(b, col, "checking", 9_876_543), plain = await open(b, other, "checking", 50_000);
    await b.pool.query("update staff set customer = $1 where id = 'office'", [col]);
    const card = (await ok<{ card: string }>(b, "teller", "card.issue", { deposit: acct })).card;
    await ok(b, "teller", "card.activate", { card });
    const auth = (await ok<{ auth: number }>(b, "teller", "card.pretend", { card, kind: "shop", merchant: "Vantabar Pharmacy", amount: 43_219 })).auth;
    await ok(b, "teller", "check.in", { deposit: acct, amount: 77_773, number: "4242" });
    const l = await loan(b, col, { amount: 1_234_567, count: 6 }), ol = await loan(b, other, { amount: 200_000, count: 6 });
    await ok(b, "lender", "loan.fund", { loan: l, to: acct });
    await ok(b, "lender", "loan.fund", { loan: ol, to: plain });
    const line = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: col, kind: "business", purpose: "pottery", limit: 654_321, rate: "9", months: 12 })).line;
    await ok(b, "boss", "line.decide", { line, yes: true }); await papersDone(b, line);
    await ok(b, "teller", "line.draw", { line, amount: 222_229, to: acct });
    const oline = (await ok<{ line: string }>(b, "lender", "line.ask", { customer: other, kind: "business", purpose: "pottery", limit: 100_000, rate: "9", months: 12 })).line;
    await ok(b, "boss", "line.decide", { line: oline, yes: true }); await papersDone(b, oline);
    await ok(b, "teller", "line.draw", { line: oline, amount: 10_000, to: plain });
    await ok(b, "teller", "check.in", { deposit: plain, amount: 1_100, number: "4343" });
    const ocard = (await ok<{ card: string }>(b, "teller", "card.issue", { deposit: plain })).card;
    await ok(b, "teller", "card.activate", { card: ocard });
    await ok(b, "teller", "card.pretend", { card: ocard, kind: "shop", merchant: "Corner Shop", amount: 1_200 });
    await ok(b, "teller", "complaint.add", { customer: col, how: "phone", about: "fee", what: "Vantabar says the fee was wrong.", fair: false });
    await ok(b, "office", "box.add", { branch: "BR-01", size: "medium", rent: 5_000 }).catch(async () => { await ok(b, "office", "branch.add", { name: "Main" }); await ok(b, "office", "box.add", { branch: "BR-01", size: "medium", rent: 5_000 }); });
    const box = (await one<{ id: string }>(b.pool, "select id::text id from box limit 1"))!.id;
    await ok(b, "teller", "box.rentout", { box, renters: [col] });
    await ok(b, "teller", "transfer.send", { deposit: acct, amount: 6_543, name: "Vantabar Landlord", routing: "091000019", account: "5550001", type: "checking" });
    // More than the insured limit, so the insurance report has a row.
    await open(b, col, "savings", 30_000_000);
    // A colleague is only the joint owner of this account, and takes part in a visit at the window.
    const joint = await open(b, other, "checking", 40_000);
    await ok(b, "teller", "deposit.owner", { deposit: joint, customer: col, role: "joint" });
    const receipt = (await ok<{ receipt: number }>(b, "teller", "cash.in", { deposit: joint, amount: 66_666 })).receipt;
    // A colleague's house stands behind the loan of another person. The colleague is off the application again, so
    // the file asks for no reason. A colleague's loan stands behind a borrowing.
    const theirs = (await ok<{ loan: string }>(b, "lender", "loan.ask", { customer: other, purpose: "Shop", amount: 300_000, rate: "6", count: 6, dueDay: 1 })).loan;
    await ok(b, "lender", "app.party.add", { loan: theirs, customer: col, role: "guarantor", share: 100 });
    await ok(b, "lender", "col.add", { loan: theirs, owner: col, kind: "house", what: "12 Vantabar Row", value: 30_303_000, valuedBy: "Pretend Appraisers", building: 20_000_000 });
    await ok(b, "lender", "app.party.remove", { loan: theirs, customer: col });
    const borrowLine = (await ok<{ line: string }>(b, "boss", "borrow.line", { lender: "FHLB", limit: 50_000_000, rate: "4.5", bondCut: 2, loanCut: 20 })).line;
    const borrowed = await act(b, "boss", "borrow.take", { line: borrowLine, amount: 100_000, loans: [l], matures: "2027-12-01" });
    if (borrowed.status === "waiting") assert.equal((await answer(b, "boss2", borrowed.key)).status, "done");
    else assert.equal(borrowed.status, "done", borrowed.error ?? "");
    // A government loan and a loan with new terms, for the two reports.
    const gov = await loan(b, col, { amount: 2_000_000, count: 24 });
    await ok(b, "lender", "loan.guarantee", { loan: gov, program: "sba", percent: "75", number: "1234567001" });
    await ok(b, "lender", "loan.fund", { loan: gov, to: acct });
    const hard = await loan(b, col, { amount: 800_000, count: 12 });
    await ok(b, "lender", "loan.fund", { loan: hard, to: acct });
    await ok(b, "lender", "help.terms", { loan: hard, extendMonths: 12 });
    await until(b, "2027-01-04");
    // A returned check makes a task with the amount and the account. A payment from another bank that fits nothing
    // waits as an unclear item with the name and the amount.
    const item = (await one<{ id: number }>(b.pool, "select id::int id from check_item where deposit = $1 and number = '4242'", [acct]))!.id;
    const back = (await ok<{ fee: number }>(b, "boss", "check.return", { check: item, reason: "Not enough money" }));
    // A move into a colleague's account that is done, after the month's statements: in the other person's own
    // statement it would be that person's own money.
    await ok(b, "teller", "move", { from: plain, to: acct, amount: 44_444 });
    const far = routing("99100001"), today = await dayOf(b);
    await ok(b, "office", "ach.receive", { content: writeAch({ to: b.cfg.routing, from: far, toName: "T", fromName: "F", day: today, modifier: "A", batches: [{ company: "Pay Co", companyId: "1", kind: "PPD", what: "PAY", effective: today, odfi: far.slice(0, 8), entries: [
      { code: 21, routing: b.cfg.routing, account: (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [acct]))!.number, amount: 88_888, id: "x", name: "Vantabar Payee", trace: `${far.slice(0, 8)}0000001`, returns: { reason: "R01", trace: `${far.slice(0, 8)}0000002` } },
    ] }] }) });
    assert.equal(await n(b, "unclear where memo ilike 'Vantabar Payee%' and whose = $1", [[acct]]), 1, "the item says whose it is");
    assert.ok((await n(b, "task where area = 'checks' and about = $1 and $2 = any(whose)", [`return-${item}`, acct])) === 1, "the task says whose it is");
    await ok(b, "boss", "card.return", { auth, amount: 3_333, why: "Vantabar brought the goods back" });
    await ok(b, "boss", "bureau.make", {});
    assert.equal((await act(b, "teller", "move", { from: acct, to: plain, amount: 150_001 })).status, "waiting");
    await ok(b, "teller", "collect.note", { loan: l, kind: "call", time: "10:00", note: "Vantabar will pay on Friday" });
    await ok(b, "teller", "collect.note", { loan: ol, kind: "call", time: "10:00", note: "Else will pay" });
    const paid = (await one<{ entry: number }>(b.pool, "select l.entry::int entry from line l join entry e on e.id = l.entry where l.acct = $1 and l.amount > 1111 and e.day = '2026-10-05' order by l.entry desc limit 1", [acct]))!.entry;
    await ok(b, "teller", "dispute.open", { deposit: acct, entry: paid, amount: 1_111, happened: "2026-10-05", what: "Vantabar did not do this" });
    assert.ok((await n(b, "letter where customer = $1 and kind = 'collect'", [col])) > 0, "the late loan has a late letter");

    const column = async (sql: string): Promise<string[]> => (await many<{ v: string }>(b.pool, sql, [col])).map((r) => r.v);
    const ids = [theirs, col, acct, l, line, box, card, String(auth), String(paid), ...(await column("select id v from complaint where customer = $1 union select id from dispute where customer = $1")),
      ...(await column("select id::text v from letter where customer = $1 order by id desc limit 4")), ...(await column("select id::text v from statement where customer = $1 limit 2")),
      ...(await column("select id::text v from check_item where customer = $1 union select id::text from document where about in ($1) limit 3")), "1", "2", "3", ol, oline, joint, String(receipt), String(paid + 1)];
    const number = (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [acct]))!.number;
    const balance = (await one<{ b: number }>(b.pool, "select (-balance)::int b from acct where id = $1", [acct]))!.b;
    const secret = new RegExp(`Vantabar|VANTABAR|Quill|303-555-0987|${number}|from account ${acct}(?![0-9])|(?<![0-9])(${balance}|9876543|1234567|654321|222229|77773|43219|150001|30000000|66666|44444|30303000)(?![0-9])|12,345\\.67|98,765\\.43|${((77_773 + back.fee) / 100).toFixed(2).replace(".", "\\.")}`);
    const sorted = Object.values(SORTED).join(" ").split(/\s+/);
    const unsorted = [...READS].filter(([path, jobs]) => (jobs === "all" || jobs.includes("teller") || jobs.includes("lender")) && sorted.filter((x) => x === path).length !== 1).map(([path]) => path);
    assert.deepEqual(unsorted, [], "a person sorts each new page into SORTED: does it list customers, is it one record, or does it show nobody?");
    const leaks = new Set<string>();
    let asked = 0;
    for (const role of ["teller", "lender"] as const) {
      const cookie = await signIn(app, b, role);
      for (const url of ROUTES) {
        const path = url.replace("/api/:bank/", ""), jobs = READS.get(path);
        if (OUTSIDE.some((x) => x.test(url)) || !jobs || (jobs !== "all" && !jobs.includes(role))) continue;
        let paths = [path];
        for (const p of path.match(/:\w+/g) ?? []) paths = paths.flatMap((x) => ids.map((id) => x.replace(p, encodeURIComponent(id))));
        if (path === "reports/:id") paths = Object.keys(Object.assign({}, REPORTS, ...AREAS.map((a) => a.reports ?? {}))).flatMap((id) => [`reports/${id}`, `reports/${id}?from=2026-01-01`]);
        if (!path.includes(":")) paths.push(`${path}?customer=${col}`, `${path}?deposit=${acct}`, `${path}?account=${acct}`, `${path}?about=${col}`, `${path}?loan=${l}`, `${path}?late=1`, `${path}?day=2026-10-05`, `${path}?skip=50`,
          ...["Quill", "Vantabar", "pottery", col, acct, number, number.slice(0, 6), l, line].map((f) => `${path}?find=${f}`), `${path}?customer=Quill`, `${path}?amount=${balance}`, `${path}?amount=150001`);
        for (const x of paths) {
          const r = await app.inject({ url: `/api/${b.id}/${x}`, headers: { ...HOST, cookie } });
          asked++;
          const found = r.statusCode === 200 ? secret.exec(r.body) : null;
          if (found) leaks.add(`${path}: ${r.body.slice(Math.max(0, found.index - 80), found.index + 40)}`);
        }
        if (path === "reports/:id") for (const x of paths) {
          const r = await app.inject({ url: `/api/${b.id}/${x}${x.includes("?") ? "&" : "?"}csv=1`, headers: { ...HOST, cookie } });
          if (r.statusCode === 200 && secret.test(r.body)) leaks.add(`${x} csv`);
        }
      }
    }
    assert.ok(asked > 500, String(asked));
    assert.deepEqual([...leaks].slice(0, 60), []);
    // A report that a teller or lender can open hides colleagues, or says why it shows no person.
    const unsafe: string[] = [];
    for (const [id, r] of Object.entries(Object.assign({}, REPORTS, ...AREAS.map((a) => a.reports ?? {})) as typeof REPORTS)) {
      if (r.who && !r.who.includes("teller") && !r.who.includes("lender")) continue;
      if (!r.nobody && !(await r.run(b.pool, b, "2026-01-01", "2027-12-31")).own) unsafe.push(id);
    }
    assert.deepEqual(unsafe, [], "give each of these `own`, or `nobody` with the reason");
    {
      const as = async (who: string, url: string): Promise<{ status: number; body: string }> => { const r = await app.inject({ url: `/api/${b.id}/${url}`, headers: { ...HOST, cookie: who } }); return { status: r.statusCode, body: r.body }; };
      const t = await signIn(app, b, "teller"), lender = await signIn(app, b, "lender");
      // The rows are there, so the walk really looked at them. Their words and amounts are not.
      const insured = (await as(t, "reports/insurance")).body, gone = (await as(lender, "reports/sba-1502?from=2026-01-01")).body, helped = (await as(lender, "reports/help-watch?from=2026-01-01")).body;
      assert.match(insured, new RegExp(`\\["${col}","Staff account",null,null`));
      assert.match(insured, /\["","Staff account",null,null,""\]/, "the total would be the colleague's amount alone");
      assert.match(gone, new RegExp(`"${gov}"`));
      assert.match(helped, new RegExp(`"${hard}"`));
      const moved = (await one<{ id: number }>(b.pool, "select e.id::int id from entry e join line x on x.entry = e.id where x.acct = $1 and x.amount = -44444", [acct]))!.id;
      assert.equal((await as(t, `entries/${moved}`)).status, 403);
      const move = (JSON.parse((await as(t, "entries")).body) as { rows: { id: number; memo: string; amount: number | null }[] }).rows.find((x) => x.id === moved)!;
      assert.deepEqual([move.memo, move.amount], ["Staff account", null], "money moved into a colleague's account");
      const sba = (JSON.parse(gone) as { rows: (string | number | null)[][] }).rows.find((x) => x[2] === gov)!;
      assert.deepEqual(sba.slice(3).filter((x) => x !== null && x !== "" && x !== "Staff account"), [], "nothing of the government loan but its numbers");
      assert.equal((await as(t, `window/receipt/${receipt}`)).status, 403, "the joint owner counts");
      const open_ = await as(t, `window/receipt/${receipt}?reason=Printing it again`);
      assert.equal(open_.status, 200);
      assert.match(open_.body, /66666/);
      const bonds = JSON.parse((await as(t, "bonds")).body) as { borrows: { capacity: number | null; collateral: { loans: { principal: number | null }[] } }[] };
      assert.deepEqual(bonds.borrows.map((x) => [x.capacity, x.collateral.loans.map((y) => y.principal)]), [[null, [null]]]);
      for (const url of [`loan-file/${theirs}`]) {
        const things = (JSON.parse((await as(lender, url)).body) as { things: { owner_name: string; value: number | null }[] }).things;
        assert.deepEqual(things.map((x) => [x.owner_name, x.value]), [["Staff account", null]], url);
      }
      const waits = (await one<{ id: string; entry: number }>(b.pool, "select u.id, l.entry::int entry from unclear u join line l on l.acct = u.id where u.memo ilike 'Vantabar Payee%' limit 1"))!;
      for (const url of ["unclear", "checks"]) {
        const all = JSON.parse((await as(t, url)).body) as { items?: { id: string; memo: string; amount: number | null }[]; unclear?: { id: string; memo: string; amount: number | null }[] };
        const item = (all.items ?? all.unclear)!.find((x) => x.id === waits.id)!;
        assert.deepEqual([item.memo, item.amount], ["Staff account", null], url);
      }
      const entry = (JSON.parse((await as(t, "entries")).body) as { rows: { id: number; memo: string; amount: number | null }[] }).rows.find((x) => x.id === waits.entry)!;
      assert.deepEqual([entry.memo, entry.amount], ["Staff account", null]);
      assert.equal((await as(t, `entries/${waits.entry}`)).status, 403);
      // The work of a hidden row can still be done: a manager sees it all.
      const boss = await signIn(app, b, "boss");
      assert.match((await as(boss, "checks-back")).body, new RegExp(`from account ${acct}`));
      assert.match((await as(boss, `loan-file/${theirs}`)).body, /12 Vantabar Row/);
    }
    // A hidden list stays a list, and a hidden day stays empty, so that no page breaks or shows "Invalid Date".
    const row = { customer: col, born: "1980-02-03", steps: [{ step: "notice" }], name: "Quill" };
    await hideRows(b.pool, [[[row], (x) => [x.customer], "born steps name"]]);
    assert.deepEqual([row.born, row.steps, row.name], [null, [], "Staff account"]);
    // A stored picture is opened through the page, which can ask for the reason. A bare link cannot.
    assert.doesNotMatch(readFileSync(new URL("../../web/src/areas/checks.tsx", import.meta.url), "utf8"), /<a href=\{`[^`]*check-docs/);
    // The collections page keeps the row, with the way to open it: the loan's number. With a reason it shows.
    const cookie = await signIn(app, b, "lender");
    const collect = (await app.inject({ url: `/api/${b.id}/loancare/collect`, headers: { ...HOST, cookie } })).body;
    assert.match(collect, new RegExp(`"${l}"`));
    assert.match(collect, /Staff account/);
    assert.match(collect, /Else will pay/, "other borrowers are as before");
    assert.match((await app.inject({ url: `/api/${b.id}/loancare/loan/${l}?reason=Calling the borrower`, headers: { ...HOST, cookie } })).body, /Vantabar/);
    // Searches: a name does not list a colleague. The exact number gives the row, without the name.
    const teller = await signIn(app, b, "teller"), rows = async (url: string): Promise<{ id: string; name?: string; holder?: string; balance?: number | null }[]> => (JSON.parse((await app.inject({ url: `/api/${b.id}/${url}`, headers: { ...HOST, cookie: teller } })).body) as { rows: never[] }).rows;
    for (const url of ["customers?find=Quill", "deposits?find=Quill", "loans?find=Quill", "lines?find=Quill", "letters?find=Quill", "complaints?find=Quill", "disputes?find=Quill"]) assert.deepEqual(await rows(url), [], url);
    assert.deepEqual((await rows(`customers?find=${col}`)).map((r) => [r.id, r.name]), [[col, "Staff account"]]);
    assert.deepEqual((await rows(`deposits?find=${number}`)).map((r) => [r.id, r.holder, r.balance]), [[acct, "Staff account", null]]);
    // The return of goods and the transfer out stay on their lists, without their amounts and names.
    const list = async (url: string): Promise<Record<string, { deposit?: string; amount?: number | null; name?: string }[]>> => JSON.parse((await app.inject({ url: `/api/${b.id}/${url}`, headers: { ...HOST, cookie: teller } })).body) as never;
    assert.deepEqual((await list("cards")).returns!.map((r) => [r.deposit, r.amount]), [[acct, null]]);
    assert.deepEqual((await list("transfers")).transfers!.map((r) => [r.deposit, r.amount, r.name]), [[acct, null, "Staff account"]]);
    // A customer with the same name as a colleague is not hidden.
    const twin = await customer(b, "Quill Vantabar", "person"), twins = await open(b, twin, "checking", 31_337);
    assert.deepEqual((await rows("customers?find=Quill")).map((r) => [r.id, r.name]), [[twin, "Quill Vantabar"]]);
    assert.deepEqual((await rows("deposits?find=Quill")).map((r) => [r.id, r.holder, r.balance]), [[twins, "Quill Vantabar", 31_337]]);
    // Who must say yes sees all of a colleague's command, and that look is logged. The one who typed it does not.
    const waiting = async (who: string): Promise<string> => (await app.inject({ url: `/api/${b.id}/approvals`, headers: { ...HOST, cookie: who } })).body;
    assert.doesNotMatch(await waiting(teller), /150001/);
    assert.match(await waiting(await signIn(app, b, "boss")), /150001/);
    assert.ok((await n(b, "log where staff = 'boss' and what = 'opened a staff account' and about like 'approval of move%'")) > 0);
    // The bureau file asks a lender for a reason, and gives it with one.
    const file = async (why: string): Promise<number> => (await app.inject({ url: `/api/${b.id}/loancare/bureau-files/1${why}`, headers: { ...HOST, cookie } })).statusCode;
    assert.equal(await file(""), 403);
    assert.equal(await file("?reason=Answering the bureau"), 200);
  } finally { await app.close(); await b.pool.end(); }
});

test("R7: stored files have a keep day with a source, and two people empty them after it", async () => {
  const b = await bank("lasta_files", "bank", "2026-10-05");
  try {
    const q = b.pool;
    await q.query("insert into ach_file (way, day, hash, content, items, debit, credit) values ('out', '2019-01-07', 'a', 'Nadia Payer 555123', 1, 0, 1), ('out', '2026-10-01', 'b', 'Nadia Payer 555123', 1, 0, 1)");
    await q.query("insert into check_file (way, day, hash, content, items, amount) values ('out', '2018-01-05', 'c', 'Nadia Payer', 1, 1)");
    await q.query("insert into bureau_file (day, month, content, items, status, sent) values ('2019-01-07', '2019-01', 'Nadia Payer', 1, 'sent', '2019-01-08'), ('2019-02-07', '2019-02', 'Nadia Payer', 1, 'made', null)");
    await q.query("insert into unclaimed_report (year, day, content, items, amount) values (2012, '2012-11-01', 'Nadia Payer', 1, 1)");
    await q.query("insert into cecl_paper (id, quarter, day, text, total, simple_total, reserve_now, signed, signed_by) values ('CE-1', '2019-Q1', '2019-04-01', 'Nadia Payer', 1, 1, 1, '2019-04-03', 'boss')");
    await q.query("insert into quarter_report (period, form, version, lines, checks, made_day, signed_by, signed_day) values ('2019-03-31', '051', 1, '[{\"code\": \"A\"}]', '[]', '2019-04-01', 'boss', '2019-04-02')");
    await q.query(`insert into parent_filed (form, period, day, paper) values ('Y-6', '2018-12-31', '2019-03-01', '{"title": "Paper", "rows": [{"name": "Nadia Payer"}], "draft": "x"}')`);
    const until_ = async (table: string): Promise<(string | null)[]> => (await many<{ k: string | null }>(q, `select keep_until k from ${table} order by 1`)).map((r) => r.k);
    assert.deepEqual(await until_("ach_file"), ["2024-01-07", "2031-10-01"]);
    assert.deepEqual(await until_("check_file"), ["2025-01-05"]);
    assert.deepEqual(await until_("unclaimed_report"), [null], "money still owed: no end yet");
    const keep = await many<{ source: string }>(q, "select source from house_keep where kind in ('Transfer files','Check files','Credit bureau files','Unclaimed property reports','Report files')");
    assert.equal(keep.length, 5);
    assert.ok(keep.every((k) => k.source.startsWith("Our setting")));
    const run = async (): Promise<number> => { const key = randomUUID(); assert.equal((await act(b, "boss", "records.purge", {}, key)).status, "waiting"); const o = await answer(b, "boss2", key); assert.equal(o.status, "done", o.error ?? ""); return (o.result as { files: number }).files; };
    assert.equal(await run(), 6);
    assert.equal(await run(), 0);
    assert.equal(await n(b, "ach_file where content = 'deleted'"), 1);
    assert.equal(await n(b, "bureau_file where content <> 'deleted'"), 1, "a file not yet sent stays");
    for (const table of ["check_file", "quarter_report", "parent_filed", "cecl_paper"]) assert.equal(await n(b, `${table} t where t::text like '%Nadia%' or t::text like '%code%'`), 0, table);
    // The emptied paper says so on its own page.
    const app = buildServer(new Map([[b.id, b]]));
    try {
      const page = await app.inject({ url: `/api/${b.id}/returns/parent?period=2018-12-31`, headers: { ...HOST, cookie: await session(b, "boss") } });
      assert.match(page.body, /Its words were deleted on 2026-10-05/, page.body.slice(0, 300));
    } finally { await app.close(); }
    await q.query("update unclaimed_report set paid = '2013-05-01'");
    assert.equal(await run(), 1);
    await assert.rejects(q.query("update quarter_report set version = 2"), /signed/);
  } finally { await b.pool.end(); }
});
