// Online banking: a customer must never see or move anything that is not theirs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { addDays, routing } from "@cb/engine";
import type { FastifyInstance } from "fastify";
import { createDatabase, many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { exportAll, importAll } from "../src/portable.ts";
import { sha256, show, totp } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { picture } from "../src/areas/online/practice.ts";
import { answer, bal, bank, clean, customer, dayOf, loan, ok, open, refused, until } from "./helpers.ts";

const FAR = routing("99000099"), DRAWN = routing("99000077");
let b: Bank, other: Bank, app: FastifyInstance;
let ann = "", bob = "", cy = "", biz = "", annAcct = "", annSave = "", bobAcct = "", jointAcct = "", bizAcct = "", bizSave = "", annLoan = "", annCard = "", bobCard = "";
let U: Record<"ann" | "bob" | "cy" | "owner" | "clerk", string>;
const HOST = { host: "bank.test", origin: "http://bank.test" };
type Res = { statusCode: number; body: string; json: () => any; headers: Record<string, any>; rawPayload: Buffer };
let from = 1;
const call = (method: "GET" | "POST", url: string, payload?: object, cookie = "", bankId = "online"): Promise<Res> =>
  app.inject({ method, url: `/api/${bankId}/${url}`, ...(payload ? { payload } : {}), headers: { ...HOST, cookie }, remoteAddress: `10.0.${Math.floor(from / 250)}.${from++ % 250}` }) as never;
const at = (address: string, url: string, payload: object, cookie = ""): Promise<Res> => app.inject({ method: "POST", url: `/api/online/${url}`, payload, headers: { ...HOST, cookie }, remoteAddress: address }) as never;
/** As if the next bank day came for a raised limit. */
const nextBankDayForLimits = (user: string): Promise<unknown> => b.pool.query("update online_user set limit_from = (select day from bank_day) where id = $1", [user]);
/** A session made directly, for tests of other things than sign-in. */
const session = async (user: string): Promise<string> => { const t = randomUUID(); await b.pool.query(`insert into online_session (token_hash, "user", expires) values ($1, $2, now() + interval '5 minutes')`, [sha256(t), user]); return `cbmy_online=${t}`; };
const staffSession = async (staff: string): Promise<string> => { const t = randomUUID(); await b.pool.query("insert into session (token_hash, staff, expires) values ($1, $2, now() + interval '5 minutes')", [sha256(t), staff]); return `cb_online=${t}`; };
const get = async (cookie: string, url: string): Promise<any> => { const r = await call("GET", `my/${url}`, undefined, cookie); assert.equal(r.statusCode, 200, `${url}: ${r.body}`); return r.json(); };
/** Does one thing as a customer. If the bank asks for the second step again, the code of the pretend phone is typed. */
async function does(cookie: string, action: string, input: object, key: string = randomUUID()): Promise<Res> {
  const r = await call("POST", `my/do/${action}`, { key, input }, cookie);
  if (r.statusCode !== 403 || !r.json().again) return r;
  return call("POST", `my/do/${action}`, { key, input, code: /\d{6}/.exec(r.json().phone)![0] }, cookie);
}
const done = async (cookie: string, action: string, input: object): Promise<any> => { const r = await does(cookie, action, input); assert.equal(r.statusCode, 200, `${action}: ${r.body}`); return r.json(); };
const no = async (cookie: string, action: string, input: object, code: number, why: RegExp): Promise<void> => { const r = await does(cookie, action, input); assert.equal(r.statusCode, code, `${action}: ${r.body}`); assert.match(r.json().error, why, action); };
const letterCode = async (user: string): Promise<string> => /: ([A-Z2-9]{10})/.exec((await one<{ body: string }>(b.pool, "select body from letter where kind = 'online-code' and about = $1 order by id desc limit 1", [user]))!.body)![1]!;
const check = async (customerId: string): Promise<void> => { await ok(b, "teller", "id.check", { customer: customerId, kind: "license", number: "D1234567", place: "Colorado", method: "saw the paper", result: "passed", expires: "2031-01-01" }); };
const invite = async (customerId: string, who: object = {}): Promise<string> => (await ok<{ user: string }>(b, "teller", "online.invite", { customer: customerId, ...who })).user;
const BORN = "1970-01-01";
const activate = async (user: string, login: string): Promise<void> => {
  const r = await call("POST", "my/signup", { code: await letterCode(user), login, password: "a long password", second: "text" });
  assert.equal(r.statusCode, 200, r.body);
};

before(async () => {
  b = await bank("online", "bank", "2027-01-04");
  other = await bank("online2", "bank", "2027-01-04");
  const person = (name: string, tax: string): Promise<string> => customer(b, name, "person", { taxId: tax, born: "1980-02-03", address: "5 Elm Street", phone: "303-555-0111" });
  ann = await person("Ann Applegate", "900111111"); bob = await person("Bob Brandywine", "900222222"); cy = await person("Cy Coppermine", "900333333");
  biz = await customer(b, "Gadget Works", "business", { taxId: "900444444", address: "9 Oak Street", phone: "303-555-0122" });
  annAcct = await open(b, ann, "checking", 5_000_000); annSave = await open(b, ann, "savings", 1_000_000); bobAcct = await open(b, bob, "checking", 2_000_000);
  jointAcct = await open(b, ann, "savings", 300_000); bizAcct = await open(b, biz, "checking", 8_000_000); bizSave = await open(b, biz, "savings", 1_000_000);
  await ok(b, "teller", "deposit.owner", { deposit: jointAcct, customer: cy, role: "joint" });
  for (const c of [ann, bob, cy]) await check(c);
  annLoan = await loan(b, ann); await ok(b, "lender", "loan.fund", { loan: annLoan, to: annAcct });
  annCard = (await ok<{ card: string }>(b, "teller", "card.issue", { deposit: annAcct })).card; await ok(b, "teller", "card.activate", { card: annCard });
  bobCard = (await ok<{ card: string }>(b, "teller", "card.issue", { deposit: bobAcct })).card; await ok(b, "teller", "card.activate", { card: bobCard });
  app = buildServer(new Map([["online", b], ["online2", other]]), { web: "/nowhere" });
  const annU = await invite(ann), bobU = await invite(bob), cyU = await invite(cy), ownerU = await invite(biz, { name: "Olive Owner", born: BORN });
  await activate(annU, "anna"); await activate(bobU, "bobby"); await activate(cyU, "cyrus"); await activate(ownerU, "olive");
  const owner = await session(ownerU);
  const clerkU = (await done(owner, "user.add", { name: "Casey Clerk", born: BORN })).user;
  await activate(clerkU, "casey");
  U = { ann: annU, bob: bobU, cy: cyU, owner: ownerU, clerk: clerkU };
});
after(async () => { await app.close(); await b.pool.end(); await other.pool.end(); });

test("first sign-up uses the letter code one time; sign-in takes the password and a second step", async () => {
  await refused(b, "teller", "online.invite", { customer: ann }, /online banking already/);
  const u = await invite(await customer(b, "Dee Dunmore", "person", { born: "1970-01-01" }).then(async (c) => { await check(c); return c; }));
  const word = await letterCode(u);
  assert.equal((await call("POST", "my/signup", { code: "AAAAAAAAAA", login: "dee1", password: "a long password", second: "app" })).statusCode, 403);
  assert.equal((await call("POST", "my/signup", { code: word, login: "dee1", password: "short", second: "app" })).statusCode, 400);
  assert.equal((await call("POST", "my/signup", { code: word, login: "anna", password: "a long password", second: "app" })).statusCode, 400);
  const made = await call("POST", "my/signup", { code: word, login: "dee1", password: "a long password", second: "app" });
  assert.equal(made.statusCode, 200, made.body);
  assert.match(String(made.headers["set-cookie"]), /cbmy_online=.*Path=\/api\/online\/my; HttpOnly; SameSite=Strict/);
  assert.equal((await call("POST", "my/signup", { code: word, login: "dee2", password: "a long password", second: "app" })).statusCode, 403);
  // The phone app: a code works one time.
  const secret = made.json().secret, code = totp(secret, Date.now());
  assert.deepEqual((await call("POST", "my/login", { user: "dee1", password: "a long password" })).json(), { step: "code" });
  const first = await call("POST", "my/login", { user: "dee1", password: "a long password", code });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal((await call("POST", "my/login", { user: "dee1", password: "a long password", code })).statusCode, 401);
  const stored = await one<{ password: string; totp: string }>(b.pool, "select password, totp from online_user where id = $1", [u]);
  assert.ok(!stored!.password.includes("long") && !stored!.totp.includes(secret));
  // A change of the secret key must lock this phone code again too.
  const old = process.env["CB_SECRET_KEY"]!, next = "cd".repeat(32);
  const rekey = (from: string, to: string): void => { execFileSync(process.execPath, [fileURLToPath(new URL("../../../scripts/ops/rekey.ts", import.meta.url)), `test_${b.id}`], { env: { ...process.env, CB_SECRET_KEY: from, CB_NEW_SECRET_KEY: to } }); };
  rekey(old, next);
  process.env["CB_SECRET_KEY"] = next;
  try { assert.equal(show((await one<{ totp: string }>(b.pool, "select totp from online_user where id = $1", [u]))!.totp), secret); }
  finally { process.env["CB_SECRET_KEY"] = old; rekey(next, old); }
});

test("the text message code, the warning for a new device, and the end after ten minutes", async () => {
  const before_ = (await one<{ n: number }>(b.pool, "select count(*) n from letter where kind = 'online-device' and customer = $1", [ann]))!.n;
  const step = await call("POST", "my/login", { user: "anna", password: "a long password" });
  assert.match(step.json().phone, /Pretend text message/);
  const code = /\d{6}/.exec(step.json().phone)![0], r = await call("POST", "my/login", { user: "anna", password: "a long password", code });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await call("POST", "my/login", { user: "anna", password: "a long password", code })).statusCode, 401, "a text code works once");
  // Ann signed up on another device in the setup, so this one is new.
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from letter where kind = 'online-device' and customer = $1", [ann]))!.n, before_ + 1);
  const cookies = (r.headers["set-cookie"] as string[]).map((x) => x.split(";")[0]).join("; ");
  const next = await call("POST", "my/login", { user: "anna", password: "a long password" });
  const again = await call("POST", "my/login", { user: "anna", password: "a long password", code: /\d{6}/.exec(next.json().phone)![0] }, cookies);
  assert.equal(again.statusCode, 200);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from letter where kind = 'online-device' and customer = $1", [ann]))!.n, before_ + 1, "a known device gives no warning");
  const me = (again.headers["set-cookie"] as string[])[0]!.split(";")[0]!;
  await get(me, "home");
  await b.pool.query(`update online_session set expires = now() - interval '1 second' where "user" = $1`, [U.ann]);
  assert.equal((await call("GET", "my/home", undefined, me)).statusCode, 401);
  const live = await session(U.ann);
  assert.equal((await call("POST", "my/logout", {}, live)).statusCode, 200);
  assert.equal((await call("GET", "my/home", undefined, live)).statusCode, 401);
});

test("five mistakes lock the name, the staff can lock it, and a changed password ends other sessions", async () => {
  for (let i = 0; i < 5; i++) assert.equal((await at("10.7.7.7", "my/login", { user: "bobby", password: "wrong" })).statusCode, 401);
  assert.equal((await at("10.7.7.7", "my/login", { user: "bobby", password: "a long password" })).statusCode, 401, "locked for a while at that place, even with the right one");
  const one_ = await session(U.bob), two = await session(U.bob);
  assert.equal((await call("POST", "my/password", { old: "a long password", password: "another long one" }, one_)).statusCode, 403, "asks for the second step");
  const ask = await call("POST", "my/code", {}, one_);
  assert.equal((await call("POST", "my/password", { old: "a long password", password: "another long one", code: /\d{6}/.exec(ask.json().phone)![0] }, one_)).statusCode, 200);
  assert.equal((await call("GET", "my/home", undefined, two)).statusCode, 401);
  await get(one_, "home");
  await ok(b, "teller", "online.lock", { user: U.bob, why: "Zebra reason of the staff" });
  assert.equal((await call("GET", "my/home", undefined, one_)).statusCode, 401);
  const tried = await call("POST", "my/login", { user: "bobby", password: "another long one" });
  assert.equal(tried.statusCode, 403);
  assert.doesNotMatch(tried.body, /Zebra/);
  await ok(b, "teller", "online.unlock", { user: U.bob });
  assert.equal((await call("POST", "my/login", { user: "bobby", password: "another long one" })).statusCode, 200);
});

test("too many sign-in tries from one place are stopped", async () => {
  let last = 0;
  for (let i = 0; i < 31; i++) last = (await app.inject({ method: "POST", url: "/api/online/my/login", payload: { user: "nobody", password: "x" }, headers: HOST, remoteAddress: "10.9.9.9" })).statusCode;
  assert.equal(last, 429);
});

test("every customer route refuses no session, another bank, a staff cookie; and staff routes refuse a customer", async () => {
  const gets = ["home", `accounts/${annAcct}`, "cards", "checks", "check-image/1/front", "bills", "papers", "letters/1", "statements/1", "consent/paper", "messages", "settings", "requests", "users"];
  const posts = ["code", "password", "do/transfer.own", "do/address", "do/user.add", "do/message.send"];
  const annCookie = await session(U.ann), otherBank = annCookie.replace("cbmy_online=", "cbmy_online2="), staff = await staffSession("boss");
  for (const [label, cookie, bankId] of [["none", "", "online"], ["staff", staff, "online"], ["staff renamed", staff.replace("cb_online=", "cbmy_online="), "online"], ["other bank", otherBank, "online2"], ["this session at another bank", annCookie.replace("cbmy_online", "cbmy_online2"), "online2"]] as const) {
    for (const p of gets) assert.equal((await call("GET", `my/${p}`, undefined, cookie, bankId)).statusCode, 401, `${label} GET ${p}`);
    for (const p of posts) assert.equal((await call("POST", `my/${p}`, { key: randomUUID(), input: {} }, cookie, bankId)).statusCode, 401, `${label} POST ${p}`);
  }
  const renamed = annCookie.replace("cbmy_online=", "cb_online=");
  for (const cookie of [annCookie, renamed]) {
    for (const p of ["me", "customers", `deposits/${annAcct}`, "online", "messages", `messages/${U.ann}`, "online/apply/1"]) assert.equal((await call("GET", p, undefined, cookie)).statusCode, 401, p);
    assert.equal((await call("POST", "commands", { key: randomUUID(), type: "move", input: { from: bobAcct, to: annAcct, amount: 1 } }, cookie)).statusCode, 401);
  }
  // Another website cannot use a signed-in browser.
  const x = await app.inject({ method: "POST", url: "/api/online/my/do/card.lock", payload: { key: randomUUID(), input: { card: annCard } }, headers: { host: "bank.test", origin: "http://evil.test", cookie: annCookie } });
  assert.equal(x.statusCode, 403);
  // Nobody signs in as the program's own staff row, and it is in no list.
  assert.equal((await call("POST", "login", { user: "online", password: "x", code: "000000" })).statusCode, 401);
  assert.doesNotMatch((await call("GET", "staff", undefined, staff)).body, /Online banking/);
});

test("nothing of another customer can be seen or moved", async () => {
  const a = await session(U.ann), B = await session(U.bob), c = await session(U.cy);
  const mineHome = await get(a, "home");
  assert.deepEqual(mineHome.accounts.map((x: any) => x.id).sort(), [annAcct, annSave, jointAcct].sort());
  assert.deepEqual((await get(c, "home")).accounts.map((x: any) => x.id), [jointAcct], "a joint owner sees the joint account only");
  for (const [cookie, id] of [[B, annAcct], [B, jointAcct], [c, annAcct], [a, bobAcct], [a, "A-99999"], [a, "1010"], [B, annLoan], [c, annLoan]] as const) assert.equal((await call("GET", `my/accounts/${id}`, undefined, cookie)).statusCode, 404, `${id}`);
  await get(c, `accounts/${jointAcct}`);
  const before_ = await bal(b, annAcct);
  await no(B, "transfer.own", { from: annAcct, to: bobAcct, amount: 100 }, 404, /no such account/);
  await no(B, "transfer.own", { from: bobAcct, to: annAcct, amount: 100 }, 404, /no such account/);
  await no(B, "transfer.bank", { from: annAcct, name: "X", routing: FAR, account: "123456", type: "checking", amount: 100 }, 404, /no such account/);
  await no(B, "loan.pay", { loan: annLoan, from: bobAcct, amount: 100 }, 404, /no such account/);
  await no(B, "loan.pay", { loan: annLoan, from: annAcct, amount: 100 }, 404, /no such account/);
  await no(B, "card.lock", { card: annCard }, 404, /no such card/);
  await no(c, "card.lock", { card: annCard }, 404, /no such card/);
  await no(B, "check.stop", { account: annAcct, check: "101", reason: "Lost" }, 404, /no such account/);
  await no(B, "checkbook", { account: annAcct }, 404, /no such account/);
  await no(B, "deposit.picture", { account: annAcct, amount: 100, routing: FAR, checkAccount: "1", number: "1", front: picture(200), back: picture(201) }, 404, /no such account/);
  await done(a, "payee.add", { name: "Water Works", address: "1 Spring Road", routing: FAR, account: "555123" });
  const payee = (await get(a, "bills")).payees[0].id;
  assert.deepEqual((await get(B, "bills")).payees, []);
  await no(B, "payee.stop", { payee }, 404, /no such payee/);
  await no(B, "bill.pay", { from: bobAcct, payee, amount: 100, way: "transfer", fraudOk: true }, 404, /no such payee/);
  await no(B, "user.rights", { user: U.clerk, account: bizAcct, see: true, may_pay: true, approve: true, top: 100 }, 403, /owner/);
  assert.equal(await bal(b, annAcct), before_);
  // Unknown things and bad input.
  assert.equal((await does(a, "no.such", {})).statusCode, 404);
  assert.equal((await does(a, "transfer.own", { from: annAcct, to: annSave, amount: -5 })).statusCode, 400);
  assert.equal((await does(a, "transfer.own", { from: annAcct, to: annSave, amount: 5, extra: 1 })).statusCode, 400);
});

test("a closed user can do nothing", async () => {
  const u = await invite(await customer(b, "Eli Elmwood", "person", { born: "1970-01-01" }).then(async (c) => { await check(c); return c; }));
  await activate(u, "elmo");
  const cookie = await session(u);
  await get(cookie, "home");
  await ok(b, "teller", "online.close", { user: u });
  assert.equal((await call("GET", "my/home", undefined, cookie)).statusCode, 401);
  assert.equal((await call("POST", "my/login", { user: "elmo", password: "a long password" })).statusCode, 401);
});

test("money moves with the bank's own commands, one time per key, inside the limits", async () => {
  const a = await session(U.ann);
  const [from_, to] = [await bal(b, annAcct), await bal(b, annSave)], key = randomUUID();
  for (let i = 0; i < 2; i++) assert.equal((await does(a, "transfer.own", { from: annAcct, to: annSave, amount: 1_234 }, key)).statusCode, 200);
  assert.equal(await bal(b, annAcct), from_ + 1_234); assert.equal(await bal(b, annSave), to - 1_234);
  const cmd = await one<{ made_by: string; input: any; type: string }>(b.pool, "select made_by, input, type from command where key = $1", [key]);
  assert.deepEqual([cmd!.made_by, cmd!.type, cmd!.input.online], ["online", "move", U.ann]);
  const number = (await one<{ number: string }>(b.pool, "select number from deposit where id = $1", [bobAcct]))!.number, bobBefore = await bal(b, bobAcct);
  await done(a, "transfer.person", { from: annAcct, number, amount: 2_000 });
  assert.equal(await bal(b, bobAcct), bobBefore - 2_000);
  await no(a, "transfer.person", { from: annAcct, number: "999999999999", amount: 100 }, 400, /cannot send money to that account number/);
  // A larger amount asks for the second step again.
  const ask = await call("POST", "my/do/transfer.bank", { key: randomUUID(), input: { from: annAcct, name: "Far Person", routing: FAR, account: "778899", type: "checking", amount: 150_000 } }, a);
  assert.equal(ask.statusCode, 403); assert.equal(ask.json().again, true);
  const wrong = await call("POST", "my/do/transfer.bank", { key: randomUUID(), input: { from: annAcct, name: "Far Person", routing: FAR, account: "778899", type: "checking", amount: 150_000 }, code: "000000x" }, a);
  assert.equal(wrong.statusCode, 403);
  assert.equal((await done(a, "transfer.bank", { from: annAcct, name: "Far Person", routing: FAR, account: "778899", type: "checking", amount: 150_000 })).status, "done");
  // The daily limit for money to others: $2,500.
  await no(a, "transfer.bank", { from: annAcct, name: "Far Person", routing: FAR, account: "778899", type: "checking", amount: 99_000 }, 400, /daily limit/);
  await no(a, "transfer.person", { from: annAcct, number, amount: 99_000 }, 400, /daily limit/);
  await done(a, "transfer.own", { from: annAcct, to: annSave, amount: 99_000 });
  // Raising the limit asks again; above the bank's top it is not allowed.
  assert.equal((await call("POST", "my/do/limit.set", { key: randomUUID(), input: { limit: 900_000 } }, a)).statusCode, 403);
  assert.equal((await does(a, "limit.set", { limit: 2_000_000 })).statusCode, 400);
  await done(a, "limit.set", { limit: 1_000_000 });
  await no(a, "transfer.bank", { from: annAcct, name: "Far Person", routing: FAR, account: "778899", type: "checking", amount: 99_000 }, 400, /daily limit/);
  await nextBankDayForLimits(U.ann);
  // Above the teller limit a second person of the staff must say yes: the same as at the window.
  const w = await done(a, "transfer.bank", { from: annAcct, name: "Far Person", routing: FAR, account: "778899", type: "checking", amount: 600_000 });
  assert.equal(w.status, "waiting");
  const key2 = (await one<{ key: string }>(b.pool, "select key from command where made_by = 'online' and status = 'waiting' order by made_at desc limit 1"))!.key;
  assert.equal((await answer(b, "boss", key2)).status, "done");
  await no(a, "transfer.bank", { from: annAcct, name: "Far Person", routing: FAR, account: "778899", type: "checking", amount: 400_000 }, 400, /daily limit/);
  await no(a, "transfer.own", { from: annSave, to: annAcct, amount: 900_000_000 }, 400, /Not enough money|This did not work/);
  await done(a, "loan.pay", { loan: annLoan, from: annAcct, amount: 5_000 });
  const found = await get(a, `accounts/${annAcct}?find=12.34`);
  assert.equal(found.rows.length, 1);
  await clean(b);
});

test("cards, stops and checkbooks; a card that the bank locked stays locked", async () => {
  const a = await session(U.ann);
  await done(a, "card.lock", { card: annCard });
  assert.equal((await get(a, "cards")).rows.find((x: any) => x.id === annCard).mine, true);
  await done(a, "card.unlock", { card: annCard });
  await ok(b, "teller", "card.lock", { card: annCard, why: "Zebra fraud suspicion" });
  const cards = await get(a, "cards");
  assert.doesNotMatch(JSON.stringify(cards), /Zebra/);
  assert.equal(cards.rows.find((x: any) => x.id === annCard).mine, false);
  await no(a, "card.unlock", { card: annCard }, 403, /call us/);
  await done(a, "check.stop", { account: annAcct, check: "207", reason: "Lost" });
  await done(a, "checkbook", { account: annAcct });
  const c = await get(a, "checks");
  assert.equal(c.stops.length, 1); assert.equal(c.books[0].first_no, 1001);
});

test("a picture deposit: limits, real pictures, the same check twice, and a staff look before the money is final", async () => {
  const a = await session(U.ann), B = await session(U.bob);
  const x = { account: annAcct, amount: 40_000, routing: DRAWN, checkAccount: "4400123", number: "5001", front: picture(230), back: picture(220) };
  await no(a, "deposit.picture", { ...x, front: { type: "image/png", data: Buffer.from("this is not a picture").toString("base64") } }, 400, /real JPEG or PNG/);
  await no(a, "deposit.picture", { ...x, amount: 100_001 }, 400, /at most/);
  const free = async (): Promise<number> => (await get(a, "home")).accounts.find((y: any) => y.id === annAcct).free;
  const before_ = await free();
  await done(a, "deposit.picture", x);
  assert.equal(await free(), before_, "nothing is free before a staff member looked");
  await no(a, "deposit.picture", x, 400, /deposited before/);
  await refused(b, "teller", "check.in", { deposit: annAcct, amount: 40_000, routing: DRAWN, account: "4400123", number: "5001" }, /deposited before/);
  await ok(b, "teller", "check.in", { deposit: bobAcct, amount: 7_000, routing: DRAWN, account: "4400999", number: "9001" });
  await no(a, "deposit.picture", { ...x, amount: 7_000, checkAccount: "4400999", number: "9001" }, 400, /deposited before/);
  for (const n of ["5002", "5003"]) await done(a, "deposit.picture", { ...x, amount: 100_000, number: n });
  await no(a, "deposit.picture", { ...x, amount: 70_000, number: "5004" }, 400, /a day/);
  const mineDeposits = (await get(a, "checks")).deposits, first = mineDeposits.at(-1);
  assert.equal(first.looked, false);
  const img = await call("GET", `my/check-image/${first.id}/front`, undefined, a);
  assert.equal(img.statusCode, 200); assert.equal(img.headers["content-type"], "image/png");
  assert.equal((await call("GET", `my/check-image/${first.id}/front`, undefined, B)).statusCode, 404);
  await ok(b, "teller", "check.review", { check: first.id });
  const holds = await many<{ why: string }>(b.pool, "select h.why from hold h join check_item i on i.entry = h.entry where i.id = $1", [first.id]);
  assert.ok(holds.length > 0 && holds.every((h) => !/looked at the pictures/.test(h.why)), "after the look, only the normal hold rules apply");
  await clean(b);
});

test("a business: rights for each account, limits, and two people for large payments", async () => {
  const o = await session(U.owner), k = await session(U.clerk);
  assert.deepEqual((await get(k, "home")).accounts, []);
  await no(k, "transfer.own", { from: bizAcct, to: bizSave, amount: 100 }, 404, /no such account/);
  await no(o, "user.rights", { user: U.clerk, account: annAcct, see: true, may_pay: true, approve: false, top: 100 }, 404, /no such account/);
  await no(o, "user.rights", { user: U.ann, account: bizAcct, see: true, may_pay: true, approve: false, top: 100 }, 404, /no such person/);
  await done(o, "user.rights", { user: U.clerk, account: bizAcct, see: true, may_pay: false, approve: false, top: 0 });
  await get(k, `accounts/${bizAcct}`);
  assert.equal((await call("GET", `my/accounts/${bizSave}`, undefined, k)).statusCode, 404);
  const pay = { from: bizAcct, name: "Parts Co", routing: FAR, account: "112233", type: "checking", amount: 50_000 };
  await no(k, "transfer.bank", pay, 403, /did not give you this right/);
  await no(k, "payee.add", { name: "P", address: "1 Road", routing: FAR, account: "555123" }, 403, /did not give you this right/);
  await done(o, "user.rights", { user: U.clerk, account: bizAcct, see: true, may_pay: true, approve: false, top: 200_000 });
  await done(o, "biz.two", { above: 100_000 });
  await no(k, "transfer.bank", { ...pay, amount: 200_001 }, 400, /up to/);
  await no(k, "address", { address: "1 New Road" }, 403, /owner/);
  await no(k, "user.add", { name: "Friend" }, 403, /owner/);
  await no(k, "consent.ask", {}, 403, /owner/);
  assert.equal((await call("GET", "my/users", undefined, k)).statusCode, 404);
  assert.equal((await done(k, "transfer.bank", pay)).status, "done");
  const before_ = await bal(b, bizAcct), key = randomUUID();
  for (let i = 0; i < 2; i++) assert.equal((await does(k, "transfer.bank", { ...pay, amount: 150_000 }, key)).json().status, "business");
  assert.equal(await bal(b, bizAcct), before_);
  const request = (await get(o, "requests")).rows[0];
  assert.equal(request.canYes, true);
  await no(k, "request.approve", { request: request.id }, 403, /Another person/);
  await no(await session(U.ann), "request.approve", { request: request.id }, 404, /no such request/);
  assert.equal((await done(o, "request.approve", { request: request.id })).status, "done");
  assert.equal(await bal(b, bizAcct), before_ + 150_000);
  await no(o, "request.approve", { request: request.id }, 404, /no such request/);
  // Removing the person ends their sessions.
  await done(o, "biz.two", { above: 100_000 });
  await done(o, "user.rights", { user: U.clerk, account: bizAcct, see: false, may_pay: false, approve: false, top: 0 });
  assert.equal((await call("GET", `my/accounts/${bizAcct}`, undefined, k)).statusCode, 404);
  await done(o, "user.close", { user: U.clerk });
  assert.equal((await call("GET", "my/home", undefined, k)).statusCode, 401);
  await clean(b);
});

test("a company list: one person of the business makes it, another says yes, then the bank looks", async () => {
  const company = (await ok<{ company: number }>(b, "office", "company.add", { customer: biz, deposit: bizAcct, name: "Gadget Works", pays: true, collects: true, fileLimit: 100_000, dayLimit: 200_000, agreement: "Signed company agreement" })).company;
  const o = await session(U.owner);
  const made = (await done(o, "user.add", { name: "Lee Lister", born: BORN })).user;
  await activate(made, "lister");
  const k = await session(made), x = { company, way: "pay", secc: "PPD", csv: `Ann Vale,${DRAWN},550010001,checking,400.00` };
  const batches = async (): Promise<number> => (await one<{ n: number }>(b.pool, "select count(*) n from ach_batch where company = $1", [company]))!.n;
  // Without the right to pay, and a person of another company.
  await done(o, "user.rights", { user: made, account: bizAcct, see: true, may_pay: false, approve: false, top: 0 });
  await no(k, "company.file", x, 403, /did not give you this right/);
  assert.deepEqual((await get(k, "requests")).companies, []);
  const otherFirm = await customer(b, "Other Firm", "business", { taxId: "900555555", address: "2 Birch Street" });
  await open(b, otherFirm, "checking", 100_000);
  const stranger = await invite(otherFirm, { name: "Stan Stranger", born: BORN });
  await activate(stranger, "stranger");
  const s = await session(stranger);
  await no(s, "company.file", x, 404, /no such company/);
  await no(await session(U.ann), "company.file", x, 404, /no such company/);
  await done(o, "user.rights", { user: made, account: bizAcct, see: true, may_pay: true, approve: true, top: 50_000 });
  await no(k, "company.file", { ...x, csv: `Ann Vale,${DRAWN},550010001,checking,600.00` }, 400, /up to/);
  await no(k, "company.file", { ...x, csv: "Ann,1,2" }, 400, /Line 1/);
  assert.equal((await done(k, "company.file", x)).status, "business");
  const request = (await get(o, "requests")).rows[0];
  assert.match(request.what, /Pay list of 1/);
  assert.equal((await get(k, "requests")).rows[0].canYes, false, "the maker is offered no yes");
  await no(k, "request.approve", { request: request.id }, 403, /Another person/);
  await no(s, "request.approve", { request: request.id }, 404, /no such request/);
  assert.equal(await batches(), 0);
  assert.equal((await done(o, "request.approve", { request: request.id })).status, "waiting");
  assert.equal(await batches(), 0, "nothing is made before the bank looks");
  const key = (await one<{ key: string }>(b.pool, "select key from command where type = 'my.batch' and status = 'waiting'"))!.key;
  const waiting = (await call("GET", "approvals", undefined, await staffSession("boss"))).json().waiting.find((w: any) => w.key === key);
  assert.match(waiting.detail, /Pay list of 1 for Gadget Works, \$400\.00 in all: Ann Vale, account ending 0001, \$400\.00\. Lee Lister made it and Olive Owner of the business said yes\./);
  assert.doesNotMatch(JSON.stringify(waiting.input), /550010001/);
  assert.equal((await answer(b, "boss", key)).status, "done");
  assert.equal((await one<{ status: string }>(b.pool, "select status from ach_batch where company = $1", [company]))!.status, "approved");
  await clean(b);
});

test("the customer sees no words that are only for staff", async () => {
  await b.pool.query("update staff set name = 'Zed Staffname ' || id where role <> 'system'");
  const a = await session(U.ann);
  await b.pool.query("insert into block (deposit, way, kind, why, from_day) values ($1, 'out', 'sanctions', 'Sanctions case Zebra 7', $2)", [annSave, await dayOf(b)]);
  const home = await get(a, "home");
  assert.match(home.accounts.find((x: any) => x.id === annSave).notice, /call us/);
  const stopped = await does(a, "transfer.own", { from: annSave, to: annAcct, amount: 100 });
  assert.equal(stopped.statusCode, 400);
  assert.equal(stopped.json().error, "This did not work. Please call us.");
  // Undo by staff: the reason stays inside the bank.
  const entry = (await ok<{ entry?: number }>(b, "teller", "cash.in", { deposit: annAcct, amount: 500 }), (await one<{ id: number }>(b.pool, "select max(id) id from entry where kind = 'cash-in'"))!.id);
  await ok(b, "teller", "entry.undo", { entry, why: "Zebra mistake" });
  await ok(b, "boss", "message.answer", { user: U.ann, subject: "Hello", text: "We can help." });
  for (const url of ["home", `accounts/${annAcct}`, `accounts/${annSave}`, `accounts/${annAcct}?find=Zebra`, "cards", "checks", "bills", "papers", "messages", "settings"]) {
    const body = JSON.stringify(await get(a, url));
    assert.doesNotMatch(body, /Zebra|Staffname|sanction|\brisk\b|boss2|teller/i, url);
  }
  assert.equal((await get(a, `accounts/${annAcct}?find=Zebra`)).rows.length, 0, "hidden words cannot be found by a search");
  await b.pool.query("update block set lifted = from_day where kind = 'sanctions' and why like '%Zebra%'");
});

test("messages go both ways; a new address waits for the bank", async () => {
  const a = await session(U.ann);
  await done(a, "message.send", { subject: "Question", text: "Where is my card?" });
  const staff = await staffSession("teller");
  const list = (await call("GET", "messages", undefined, staff)).json().rows;
  assert.equal(list.find((x: any) => x.user === U.ann).waiting, 1);
  await ok(b, "teller", "message.answer", { user: U.ann, subject: "Your card", text: "It is in the mail." });
  assert.ok((await get(a, "messages")).rows.some((x: any) => x.from_bank && x.text === "It is in the mail."));
  assert.equal((await call("GET", "messages", undefined, staff)).json().rows.find((x: any) => x.user === U.ann).waiting, 0);
  assert.equal((await done(a, "address", { address: "77 Pine Street" })).status, "waiting");
  const addr = async (): Promise<string> => (await one<{ address: string }>(b.pool, "select address from customer where id = $1", [ann]))!.address;
  assert.equal(await addr(), "5 Elm Street");
  assert.equal((await get(a, "settings")).changes[0].state, "Waiting for the bank");
  const key = (await one<{ key: string }>(b.pool, "select key from command where type = 'my.address' and status = 'waiting'"))!.key;
  assert.equal((await answer(b, "office", key)).status, "done");
  assert.equal(await addr(), "77 Pine Street");
  // Staff cannot run the commands that belong to the program.
  await assert.rejects(async () => ok(b, "boss", "my.address", { customer: ann, address: "x" }), /job/);
});

test("electronic papers: the yes with the test, delivery, and back to paper", async () => {
  const a = await session(U.ann);
  await no(a, "consent.yes", { code: "ABCDEF" }, 400, /not right/);
  assert.equal((await call("GET", "my/consent/paper", undefined, a)).statusCode, 400, "first read what you agree to");
  const ask = await done(a, "consent.ask", {});
  for (const words of [/do not have to/, /take your yes back/, /paper copy is free/, /You need/]) assert.match(ask.disclosure.join(" "), words);
  const paper = await call("GET", "my/consent/paper", undefined, a);
  assert.match(paper.headers["content-type"], /text\/html/);
  await no(a, "consent.yes", { code: "ABCDEF" }, 400, /not right/);
  await done(a, "consent.yes", { code: /<strong>([A-Z2-9]+)<\/strong>/.exec(paper.body)![1]! });
  await ok(b, "office", "letter.write", { customer: ann, title: "News", text: "The office closes early." });
  await ok(b, "office", "letter.write", { customer: bob, title: "News", text: "The office closes early." });
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  const sent = async (c: string): Promise<string | null> => (await one<{ way: string | null }>(b.pool, "select way from letter where customer = $1 and title = 'News'", [c]))!.way;
  assert.equal(await sent(ann), "online"); assert.equal(await sent(bob), null);
  const p = await get(a, "papers");
  assert.equal(p.electronic.on, true);
  const news = p.letters.find((x: any) => x.title === "News");
  assert.deepEqual((await get(a, `letters/${news.id}`)).body, ["The office closes early."]);
  assert.ok(!p.letters.some((x: any) => x.title === "Your code for online banking"), "the code letter is not shown");
  assert.equal((await call("GET", `my/letters/${news.id}`, undefined, await session(U.bob))).statusCode, 404);
  await done(a, "consent.no", {});
  await ok(b, "office", "letter.write", { customer: ann, title: "More news", text: "Hello." });
  await ok(b, "boss", "day.close", { day: await dayOf(b) });
  assert.equal((await one<{ way: string | null }>(b.pool, "select way from letter where customer = $1 and title = 'More news'", [ann]))!.way, null);
});

test("alerts that the customer chose", async () => {
  const a = await session(U.ann);
  await done(a, "alerts.set", { low: 100_000_000, large: 10_000, signin: true, card: false, late: true });
  await done(a, "messages.seen", {});
  await done(a, "transfer.own", { from: annAcct, to: annSave, amount: 20_000 });
  const rows = (await get(a, "messages")).rows.filter((x: any) => !x.seen);
  assert.ok(rows.some((x: any) => x.subject === "A large payment" && x.text.includes("$200.00")), JSON.stringify(rows));
  assert.ok(rows.some((x: any) => x.subject === "A low balance"));
  assert.equal((await get(a, "messages")).rows.filter((x: any) => !x.seen).length, rows.length, "each alert goes out once");
});

test("statements show only the accounts that the person may see", async () => {
  await until(b, "2027-02-01");
  const a = await session(U.ann), c = await session(U.cy), B = await session(U.bob);
  const all = (await get(a, "papers")).statements;
  assert.ok(all.length > 0);
  for (const s of (await get(c, "papers")).statements) assert.deepEqual(s.accounts.map((x: any) => x.id), [jointAcct]);
  const one_ = all.find((s: any) => s.accounts.some((x: any) => x.id === annAcct));
  await get(a, `statements/${one_.id}`);
  assert.equal((await call("GET", `my/statements/${one_.id}`, undefined, B)).statusCode, 404);
  await clean(b);
});

test("each statement line names its account: the kind and the last four digits", async () => {
  await until(b, "2027-02-01");
  const a = await session(U.ann);
  const all = (await get(a, "papers")).statements;
  assert.ok(all.some((s: any) => s.accounts.some((x: any) => x.id === annAcct)));
  for (const s of all) for (const x of s.accounts) {
    assert.ok(x.name.length > 0, "a kind of account");
    assert.match(x.number, /\d{4}$/, "the last four digits");
  }
  await clean(b);
});

test("a customer is offered, and may open online, only the kinds of account that the bank opens online for that kind", async () => {
  await ok(b, "boss", "product.make", { id: "club-online", template: "club" });
  await ok(b, "boss", "product.make", { id: "biz-online", template: "business" });
  await ok(b, "boss", "product.make", { id: "trust-online", template: "lawyer-trust" });
  const a = await session(U.ann), o = await session(U.owner);
  const idsOf = async (cookie: string): Promise<string[]> => (await get(cookie, "settings")).products.map((p: any) => p.id);
  const personIds = await idsOf(a), bizIds = await idsOf(o);
  assert.ok(personIds.includes("club-online") && !personIds.includes("biz-online") && !personIds.includes("trust-online"), personIds.join(", "));
  assert.ok(bizIds.includes("biz-online") && !bizIds.includes("club-online") && !bizIds.includes("trust-online"), bizIds.join(", "));
  const before = (await call("GET", "my/info")).json() as { products: { id: string }[] };
  assert.ok(!before.products.some((p) => p.id === "trust-online" || p.id === "biz-online"));
  for (const [cookie, product] of [[a, "biz-online"], [a, "trust-online"], [o, "club-online"], [o, "trust-online"]] as const) {
    const r = await call("POST", "my/apply/text", { kind: "account", product, amount: 100_000, signName: "Test Signer" }, cookie);
    assert.equal(r.statusCode, 400, r.body);
    assert.match(r.json().error, /cannot open that kind of account online/);
  }
  const good = await call("POST", "my/apply/text", { kind: "account", product: "club-online", amount: 100_000, signName: "Test Signer" }, a);
  assert.equal(good.statusCode, 200, good.body);
  await clean(b);
});

test("asking for an account or a loan online: staff decide, nothing opens by itself", async () => {
  const form = { kind: "loan" as const, amount: 800_000, months: 36, purpose: "A roof", signName: "Nia Newcomer" };
  const words = (await call("POST", "my/apply/text", form)).json();
  assert.match(words.text, /I, Nia Newcomer, ask Test online for a loan of \$8,000\.00/);
  const full = { ...form, name: "Nia Newcomer", born: "1990-04-04", address: "3 Fir Road", phone: "303-555-0133", taxId: "900-55-6666", signSha: words.sha, papers: [{ name: "licence", ...picture(100) }] };
  assert.equal((await call("POST", "my/apply", { ...full, amount: 900_000 })).statusCode, 400, "the signature is for the words that were shown");
  assert.equal((await call("POST", "my/apply", { ...full, taxId: "123-45-6789" })).statusCode, 400);
  const sent = (await call("POST", "my/apply", full)).json(), loansBefore = (await one<{ n: number }>(b.pool, "select count(*) n from loan"))!.n;
  assert.ok(sent.ticket);
  assert.equal((await call("POST", "my/apply/status", { ticket: "AAAAAAAAAA" })).statusCode, 404);
  await refused(b, "lender", "apply.loan", { apply: sent.application, rate: "7", count: 36, dueDay: 5 }, /Take up/);
  const taken = await ok<{ customer: string }>(b, "lender", "apply.take", { apply: sent.application });
  await refused(b, "lender", "apply.loan", { apply: sent.application, rate: "7", count: 36, dueDay: 5 }, /Check who/);
  await check(taken.customer);
  await refused(b, "teller", "apply.decline", { apply: sent.application, why: "No" }, /loan list/);
  const made = await ok<{ loan: string }>(b, "lender", "apply.loan", { apply: sent.application, rate: "7", count: 36, dueDay: 5 });
  assert.equal((await one<{ status: string }>(b.pool, "select status from loan where id = $1", [made.loan]))!.status, "asked");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from loan"))!.n, loansBefore + 1);
  assert.match((await call("POST", "my/apply/status", { ticket: sent.ticket })).json().state, /loan officer/);
  // A customer asks for a new account, paid from their own account.
  const a = await session(U.ann), acc = { kind: "account" as const, product: "savings", amount: 5_000, fromAccount: annAcct, signName: "Ann Applegate" };
  const w2 = (await call("POST", "my/apply/text", acc)).json();
  assert.equal((await does(a, "apply", { ...acc, fromAccount: bobAcct, signSha: (await call("POST", "my/apply/text", { ...acc, fromAccount: bobAcct })).json().sha })).statusCode, 404);
  const applied = await done(a, "apply", { ...acc, signSha: w2.sha });
  const count = async (): Promise<number> => (await one<{ n: number }>(b.pool, "select count(*) n from deposit where customer = $1", [ann]))!.n, had = await count();
  await ok(b, "teller", "apply.take", { apply: applied.application });
  await ok(b, "teller", "apply.more", { apply: applied.application, note: "Send a picture of your licence." });
  assert.equal((await get(a, "settings")).applications[0].note, "Send a picture of your licence.");
  assert.equal(await count(), had);
  await ok(b, "teller", "apply.account", { apply: applied.application });
  assert.equal(await count(), had + 1);
  const staff = await staffSession("boss");
  assert.equal((await call("GET", `online/apply/${sent.application}`, undefined, staff)).statusCode, 200);
  assert.equal((await call("GET", `online/apply-paper/1`, undefined, staff)).statusCode, 200);
  assert.equal((await call("GET", `online/apply/${sent.application}`, undefined, await staffSession("board"))).statusCode, 403);
  await clean(b);
});

test("the three demo entries sign in the made-up person behind each; a bank that is no demo has none", async () => {
  assert.equal((await call("POST", "my/demo", { who: "person" })).statusCode, 404);
  const people = [["person", "demo-person", U.ann], ["owner", "demo-owner", U.owner], ["clerk", "demo-clerk", U.cy]] as const;
  const had = await many<{ id: string; login: string }>(b.pool, "select id, login from online_user where id = any($1)", [people.map((p) => p[2])]);
  for (const [, login, id] of people) await b.pool.query("update online_user set login = $2 where id = $1", [id, login]);
  try {
    for (const [who, , id] of people) {
      const r = await call("POST", "my/demo", { who });
      assert.equal(r.statusCode, 200, r.body);
      const cookie = (r.headers["set-cookie"] as string[])[0]!.split(";")[0]!, me = await get(cookie, "home");
      assert.equal(me.name, (await one<{ name: string }>(b.pool, "select name from online_user where id = $1", [id]))!.name, who);
    }
    b.cfg.demo = false;
    assert.equal((await call("POST", "my/demo", { who: "person" })).statusCode, 403);
  } finally {
    b.cfg.demo = true;
    for (const h of had) await b.pool.query("update online_user set login = $2 where id = $1", [h.id, h.login]);
  }
  b.cfg.demo = false;
  try { assert.deepEqual((await call("POST", "my/login", { user: "anna", password: "a long password" })).json(), { step: "code" }, "no pretend phone outside a demo"); }
  finally { b.cfg.demo = true; }
});

test("the full copy holds online banking, without passwords, codes or sessions", async () => {
  const text = (await Array.fromAsync(exportAll(b.pool))).join("");
  const rows = text.split("\n").filter((l) => l.startsWith('{"table":"online_'));
  assert.ok(rows.some((l) => l.startsWith('{"table":"online_user"')), "the users are in the copy");
  assert.ok(!rows.some((l) => l.startsWith('{"table":"online_session"')), "sessions stay out");
  for (const l of rows.filter((r) => r.startsWith('{"table":"online_user"'))) assert.doesNotMatch(l, /"(password|totp|invite_hash|code_hash)"/);
  assert.ok(!text.includes("totp") && !text.includes("tax_secret"));
  const copy = await createDatabase("test_online_copy", true);
  try { assert.ok((await importAll(copy, Readable.from(text)))["online_user"]! >= 5); } finally { await copy.end(); }
});

// ----- the findings of the review -----
let made = 0;
const bankSaysYes = async (): Promise<void> => { for (const c of await many<{ key: string }>(b.pool, "select key from command where type = 'my.approver' and status = 'waiting'")) assert.equal((await answer(b, "boss", c.key)).status, "done"); };
/** A new person with an account and online banking. */
async function fresh(cents = 1_000_000): Promise<{ c: string; acct: string; user: string; login: string; cookie: string }> {
  const n = ++made, c = await customer(b, `Person Fresh${n}`, "person", { born: "1970-01-01", address: "1 Fresh Street" });
  await check(c);
  const acct = await open(b, c, "checking", cents), user = await invite(c), login = `fresh${n}`;
  await activate(user, login);
  return { c, acct, user, login, cookie: await session(user) };
}
/** A business with an owner, one more person who may pay and say yes, and a company agreement. */
async function firm(): Promise<{ biz: string; acct: string; owner: string; clerk: string; company: number; o: string; k: string }> {
  const n = ++made, c = await customer(b, `Firm Number${n}`, "business", { taxId: `90088${String(n).padStart(4, "0")}`, address: "2 Firm Road" });
  const acct = await open(b, c, "checking", 2_000_000), owner = await invite(c, { name: `Owner Number${n}`, born: BORN });
  await activate(owner, `own${n}`);
  const o = await session(owner);
  const clerk = (await done(o, "user.add", { name: `Clerk Number${n}`, born: BORN })).user;
  await done(o, "user.rights", { user: clerk, account: acct, see: true, may_pay: true, approve: true, top: 500_000 });
  const company = (await ok<{ company: number }>(b, "office", "company.add", { customer: c, deposit: acct, name: `Firm ${n}`, pays: true, collects: true, fileLimit: 500_000, dayLimit: 900_000, agreement: "Signed company agreement" })).company;
  // The clerk may say yes to others only after the bank said yes to the person.
  await bankSaysYes();
  await activate(clerk, `clerk${n}`);
  return { biz: c, acct, owner, clerk, company, o, k: await session(clerk) };
}
const list = (company: number, dollars: string): object => ({ company, way: "pay", secc: "PPD", csv: `Ann Vale,${DRAWN},550010001,checking,${dollars}` });
const waitingLists = async (): Promise<{ key: string; detail: string }[]> => (await call("GET", "approvals", undefined, await staffSession("boss"))).json().waiting.filter((w: any) => w.type === "my.batch");
const paperId = async (customerId: string): Promise<number> => (await ok<{ paper: number }>(b, "teller", "paper.add", { customer: customerId, name: "paper.txt", type: "text/plain", data: Buffer.from("a paper").toString("base64") })).paper;

test("finding 1: each waiting list shows its own lines and amount; a list that changed is not sent", async () => {
  const f = await firm();
  await done(f.k, "company.file", list(f.company, "900.00"));
  await done(f.k, "company.file", list(f.company, "5.00"));
  for (const r of (await get(f.o, "requests")).rows.filter((x: any) => x.canYes)) await done(f.o, "request.approve", { request: r.id });
  const two = (await waitingLists()).filter((w) => w.detail.includes(`Firm ${made}`));
  assert.deepEqual(two.map((w) => /\$([\d.,]+) in all/.exec(w.detail)![1]).sort(), ["5.00", "900.00"]);
  const big = two.find((w) => w.detail.includes("$900.00 in all"))!;
  assert.match(big.detail, /Ann Vale, account ending 0001, \$900\.00/);
  await b.pool.query(`update online_request set input = jsonb_set(input, '{csv}', to_jsonb(replace(input->>'csv', '900.00', '950.00'))) where customer = $1 and amount = 90000`, [f.biz]);
  assert.notEqual((await answer(b, "boss", big.key)).status, "done");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from ach_batch where company = $1", [f.company]))!.n, 0);
  for (const w of await waitingLists()) await answer(b, "boss", w.key, false);
});

test("finding 2: the same check is the same check, however its numbers are typed", async () => {
  const p = await fresh(), x = { account: p.acct, amount: 1_111, routing: DRAWN, checkAccount: "7700123", number: "31", front: picture(90), back: picture(91) };
  await done(p.cookie, "deposit.picture", x);
  for (const [account, number] of [["07700123", "31"], ["7700-123", "31"], ["7700 123", "031"]] as const) await no(p.cookie, "deposit.picture", { ...x, checkAccount: account, number }, 400, /deposited before/);
  await refused(b, "teller", "check.in", { deposit: p.acct, amount: 1_111, routing: DRAWN, account: "007700123", number: "31" }, /deposited before/);
  await no(p.cookie, "deposit.picture", { ...x, number: "32", routing: FAR }, 400, /printed on the check/);
  await no(p.cookie, "deposit.picture", { ...x, number: "33", checkAccount: "0000" }, 400, /printed on the check/);
});

test("finding 3: a stranger cannot keep a person out, and the right password at the last try works", async () => {
  const p = await fresh(), right = { user: p.login, password: "a long password" }, wrong = { user: p.login, password: "wrong" };
  const step = await at("10.6.0.1", "my/login", right), inn = await at("10.6.0.1", "my/login", { ...right, code: /\d{6}/.exec(step.json().phone)![0] });
  const device = (inn.headers["set-cookie"] as string[]).find((x) => x.startsWith("cbdev_"))!.split(";")[0]!;
  // Four mistakes, then the right password and the code.
  for (let i = 0; i < 4; i++) await at("10.6.0.2", "my/login", wrong);
  const last = await at("10.6.0.2", "my/login", right);
  assert.equal(last.statusCode, 200, last.body);
  assert.equal((await at("10.6.0.2", "my/login", { ...right, code: /\d{6}/.exec(last.json().phone)![0] })).statusCode, 200);
  // A stranger tries from one address, and then from many.
  for (let i = 0; i < 6; i++) await at("10.6.0.3", "my/login", wrong);
  assert.equal((await at("10.6.0.3", "my/login", right)).statusCode, 401);
  for (let i = 0; i < 40; i++) await at(`10.6.1.${i}`, "my/login", wrong);
  assert.equal((await at("10.6.0.3", "my/login", right, device)).statusCode, 200, "a known device still signs in");
  // The signed-in person's own codes are counted apart.
  const ask = await call("POST", "my/do/limit.set", { key: randomUUID(), input: { limit: 260_000 } }, p.cookie);
  assert.equal((await call("POST", "my/do/limit.set", { key: randomUUID(), input: { limit: 260_000 }, code: /\d{6}/.exec(ask.json().phone)![0] }, p.cookie)).statusCode, 200);
});

test("finding 4: only the card's own holder unlocks, and a lock of the bank wins", async () => {
  const main = await fresh(), joint = await fresh();
  await ok(b, "teller", "deposit.owner", { deposit: main.acct, customer: joint.c, role: "joint" });
  const card = (await ok<{ card: string }>(b, "teller", "card.issue", { deposit: main.acct })).card;
  await ok(b, "teller", "card.activate", { card });
  await done(main.cookie, "card.lock", { card });
  assert.equal((await get(joint.cookie, "cards")).rows.find((x: any) => x.id === card).mine, false);
  await no(joint.cookie, "card.unlock", { card }, 403, /main owner/);
  await ok(b, "teller", "card.lock", { card, why: "The bank keeps it locked" });
  await no(main.cookie, "card.unlock", { card }, 403, /call us/);
});

test("finding 5: owners who sign together, a representative payee or a conservator of a joint owner stop online payments; a slip is never used", async () => {
  const main = await fresh(), joint = await fresh(), helper = await fresh();
  await ok(b, "teller", "deposit.owner", { deposit: main.acct, customer: joint.c, role: "joint" });
  const bank_ = { from: main.acct, name: "X", routing: FAR, account: "123456", type: "checking", amount: 100 };
  for (const [who, role] of [[joint.c, "conservator"], [main.c, "payee"], [joint.c, "guardian"]] as const) {
    const actor = (await ok<{ actor: number }>(b, "teller", "actor.add", { customer: who, agent: helper.c, role, may: "money", paper: await paperId(who) })).actor;
    await no(main.cookie, "transfer.bank", bank_, 403, /cannot send money online/);
    await ok(b, "teller", "actor.end", { actor, why: "Ended for the test" });
  }
  await done(main.cookie, "transfer.bank", bank_);
  const f = await firm();
  await ok(b, "teller", "signer.add", { deposit: f.acct, name: "Dana", limit: 500_000 });
  await ok(b, "teller", "slip.sign", { deposit: f.acct, amount: 100, signer: (await one<{ id: number }>(b.pool, "select id from signer where deposit = $1", [f.acct]))!.id });
  await no(f.o, "transfer.bank", { ...bank_, from: f.acct }, 403, /come to us with all owners/);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from slip where deposit = $1 and used is null", [f.acct]))!.n, 1);
});

test("finding 6: of a yes and a no at the same moment only one wins", async () => {
  const f = await firm();
  await done(f.o, "biz.two", { above: 1_000 });
  for (let i = 0; i < 8; i++) {
    await done(f.k, "transfer.bank", { from: f.acct, name: "Parts", routing: FAR, account: "112233", type: "checking", amount: 2_000 + i });
    const r = (await get(f.o, "requests")).rows.find((x: any) => x.canYes);
    // The code of the yes is asked for first, so that the two answers start together. The no starts a little earlier or later each time.
    const key = randomUUID(), input = { request: r.id }, maker = await session(f.clerk);
    const code = /\d{6}/.exec((await call("POST", "my/do/request.approve", { key, input }, f.o)).json().phone)![0];
    const yes = call("POST", "my/do/request.approve", { key, input, code }, f.o), nay = new Promise((go) => setTimeout(go, i * 2)).then(() => does(maker, "request.decline", input));
    const [a, n] = await Promise.all([yes, nay]);
    assert.equal([a, n].filter((x) => x.statusCode === 200).length, 1, `${a.body} ${n.body}`);
    const state = (await one<{ state: string; command: string | null }>(b.pool, "select state, command from online_request where id = $1", [r.id]))!;
    assert.equal(state.state === "sent", a.statusCode === 200);
    assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from online_spent where id = (select spent from online_request where id = $1)", [r.id]))!.n, state.state === "sent" ? 1 : 0);
  }
  await clean(b);
});

test("finding 7: the public form checks its pictures, cannot undo an answer, and is limited for one address", async () => {
  const form = { kind: "loan" as const, amount: 100_000, months: 12, purpose: "A stove", signName: "Pat Public" };
  const words = (await call("POST", "my/apply/text", form)).json();
  const full = { ...form, name: "Pat Public", born: "1990-04-04", address: "3 Fir Road", phone: "303-555-0133", taxId: "900-55-7777", signSha: words.sha };
  const sent = (await at("10.5.0.1", "my/apply", full)).json();
  const more = async (): Promise<void> => { await ok(b, "lender", "apply.more", { apply: sent.application, note: "A picture please." }); };
  await more();
  const bad = await call("POST", "my/apply/status", { ticket: sent.ticket, papers: [{ name: "x", type: "image/png", data: Buffer.from("this is not a picture").toString("base64") }] });
  assert.equal(bad.statusCode, 400, bad.body);
  // An upload at the same moment as the loan officer's step: what staff did stays.
  await ok(b, "lender", "apply.take", { apply: sent.application });
  await more();
  const customerId = (await one<{ customer: string }>(b.pool, "select customer from online_apply where id = $1", [sent.application]))!.customer;
  await check(customerId);
  const [up, made_] = await Promise.all([call("POST", "my/apply/status", { ticket: sent.ticket, papers: [{ name: "x", ...picture(1) }] }), ok(b, "lender", "apply.loan", { apply: sent.application, rate: "7", count: 12, dueDay: 5 })]);
  assert.ok(up.statusCode === 200 || up.statusCode === 400, up.body);
  assert.ok(made_);
  assert.equal((await one<{ state: string }>(b.pool, "select state from online_apply where id = $1", [sent.application]))!.state, "loan");
  const codes: number[] = [];
  for (let i = 0; i < 5; i++) codes.push((await at("10.5.0.2", "my/apply", full)).statusCode);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
});

test("finding 8: a colleague's messages and application need a reason, and lists are written down", async () => {
  const p = await fresh();
  await done(p.cookie, "message.send", { subject: "Hi", text: "A question." });
  const acc = { kind: "account" as const, product: "savings", amount: 5_000, signName: "Person" }, w = (await call("POST", "my/apply/text", acc)).json();
  const applied = await done(p.cookie, "apply", { ...acc, signSha: w.sha, papers: [{ name: "x", ...picture(2) }] });
  const paper = (await one<{ id: number }>(b.pool, "select id from online_apply_paper where apply = $1", [applied.application]))!.id;
  await b.pool.query("update staff set customer = $1 where id = 'lender'", [p.c]);
  const teller = await staffSession("teller");
  for (const url of [`messages/${p.user}`, `online/apply/${applied.application}`, `online/apply-paper/${paper}`]) {
    assert.equal((await call("GET", url, undefined, teller)).statusCode, 403, url);
    assert.equal((await call("GET", `${url}?reason=The+customer+asked+me`, undefined, teller)).statusCode, 200, url);
  }
  // Someone who has not opened these lists yet: one line per person and list in ten minutes.
  const lists = async (): Promise<number> => (await one<{ n: number }>(b.pool, "select count(*) n from log where staff = 'boss2' and what = 'looked at a list' and about like '%online%'"))!.n, before_ = await lists(), manager = await staffSession("boss2");
  await call("GET", "online", undefined, manager); await call("GET", "messages", undefined, manager);
  assert.equal(await lists(), before_ + 2);
  await b.pool.query("update staff set customer = null where id = 'lender'");
});

test("finding 9: a full copy holds no sign-up code, and a used code is gone from its letter", async () => {
  const c = await customer(b, "Code Holder", "person", { born: "1970-01-01" });
  await check(c);
  const user = await invite(c), word = await letterCode(user);
  assert.ok(!(await Array.fromAsync(exportAll(b.pool))).join("").includes(word), "an unused code is not in the copy");
  await activate(user, "codeholder");
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from letter where body like '%' || $1 || '%'", [word]))!.n, 0);
});

test("finding 11: rights are looked at again at the bank's yes; a higher limit waits a day; the owner cannot add themselves; the online name is in no rights export", async () => {
  const f = await firm();
  await done(f.k, "company.file", list(f.company, "10.00"));
  await done(f.o, "request.approve", { request: (await get(f.o, "requests")).rows[0].id });
  const w = (await waitingLists()).at(-1)!;
  await done(f.o, "user.rights", { user: f.clerk, account: f.acct, see: true, may_pay: false, approve: false, top: 0 });
  assert.equal((await answer(b, "boss", w.key)).status, "declined");
  const p = await fresh(), far = { from: p.acct, name: "Far", routing: FAR, account: "778899", type: "checking", amount: 300_000 };
  await done(p.cookie, "limit.set", { limit: 400_000 });
  await no(p.cookie, "transfer.bank", far, 400, /daily limit/);
  await nextBankDayForLimits(p.user);
  await done(p.cookie, "transfer.bank", far);
  const g = await firm();
  await no(g.o, "user.add", { name: ` owner number${made} `, born: BORN }, 400, /has a sign-in already/);
  const rights = await ok<{ audit: number }>(b, "auditor", "audit.make", { purpose: "Test", from: "2027-01-01", to: await dayOf(b), seed: 7 });
  const file = (await call("GET", `audit/${rights.audit}/rights`, undefined, await staffSession("auditor"))).body;
  assert.doesNotMatch(file, /Online banking/);
  for (const x of await waitingLists()) await answer(b, "boss", x.key, false);
});

test("a person who died and an account closed after sign-in", async () => {
  const p = await fresh(5_000), q = await fresh();
  await ok(b, "teller", "cash.out", { deposit: p.acct, amount: 5_000 });
  await ok(b, "teller", "deposit.close", { deposit: p.acct });
  await no(p.cookie, "transfer.own", { from: p.acct, to: p.acct, amount: 1 }, 403, /closed/);
  assert.ok(!(await get(p.cookie, "home")).accounts.some((x: any) => x.id === p.acct));
  await ok(b, "teller", "death.report", { customer: q.c, died: await dayOf(b) });
  assert.equal((await call("GET", "my/home", undefined, q.cookie)).statusCode, 401);
});

test("finding 10: the picture hold does not end by itself, and an old one makes a task", async () => {
  const p = await fresh();
  await done(p.cookie, "deposit.picture", { account: p.acct, amount: 2_222, routing: DRAWN, checkAccount: "880011", number: "77", front: picture(3), back: picture(4) });
  const id = (await one<{ id: number }>(b.pool, "select id from check_item where deposit = $1", [p.acct]))!.id;
  assert.equal((await one<{ until: string }>(b.pool, "select until from hold where id = (select hold from online_deposit where check_item = $1)", [id]))!.until, "2999-12-31");
  const before_ = (await get(await session(p.user), "home")).accounts[0];
  assert.equal(before_.holds[0].until, null);
  const day = new Date(`${await dayOf(b)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 90);
  await until(b, day.toISOString().slice(0, 10));
  assert.ok(await one(b.pool, "select 1 from task where area = 'online' and about = $1 and done is null", [`picture-${id}`]));
  assert.equal((await get(await session(p.user), "home")).accounts[0].free, before_.free);
  await ok(b, "teller", "check.review", { check: id });
  assert.equal(await one(b.pool, "select 1 from task where area = 'online' and about = $1 and done is null", [`picture-${id}`]), undefined);
  await clean(b);
});

// ----- the second review -----
test("round 3, 1: a payee can be removed", async () => {
  const p = await fresh();
  await done(p.cookie, "payee.add", { name: "Coal Co", address: "1 Pit Road", routing: FAR, account: "555999" });
  const payee = (await get(p.cookie, "bills")).payees[0].id;
  await done(p.cookie, "payee.stop", { payee });
  assert.deepEqual((await get(p.cookie, "bills")).payees, []);
});

test("round 3, 2: one person is one link, whatever the browser; a new person who may say yes waits for the bank", async () => {
  await refused(b, "teller", "online.invite", { customer: await customer(b, "No Person Firm", "business", { taxId: "900880999", address: "1 Road" }) }, /day of birth or the customer number/);
  const f = await firm(), me = await fresh();
  const name = (await one<{ name: string }>(b.pool, "select name from customer where id = $1", [me.c]))!.name;
  // By customer number and by name and day of birth it is the same person.
  const added = (await done(f.o, "user.add", { name, customer: me.c })).user;
  await no(f.o, "user.add", { name, born: "1970-01-01" }, 400, /has a sign-in already/);
  await no(f.o, "user.add", { name: "Someone Else", customer: me.c }, 400, /day of birth|customer number/);
  await done(f.o, "user.rights", { user: added, account: f.acct, see: true, may_pay: true, approve: true, top: 500_000 });
  await activate(added, `added${made}`);
  const a = await session(added);
  await done(f.o, "biz.two", { above: 1_000 });
  const pay = { from: f.acct, name: "Parts", routing: FAR, account: "112233", type: "checking", amount: 2_000 };
  await done(f.o, "transfer.bank", pay);
  const request = (await get(a, "requests")).rows[0];
  assert.equal(request.canYes, false);
  await no(a, "request.approve", { request: request.id }, 403, /bank has not said yes/);
  await bankSaysYes();
  // Both used one browser: they are still two people.
  await b.pool.query(`insert into online_device ("user", hash, day) select u, 'one-browser', '2027-01-04' from unnest($1::text[]) u`, [[f.owner, added]]);
  assert.equal((await done(a, "request.approve", { request: request.id })).status, "done");
  // Two sign-ins of one person, however they came to be, cannot say yes to each other.
  await b.pool.query("update online_user set person = (select person from online_user where id = $2) where id = $1", [added, f.owner]);
  await done(f.o, "transfer.bank", { ...pay, amount: 2_001 });
  await no(a, "request.approve", { request: (await get(a, "requests")).rows[0].id }, 403, /one person/);
});

test("round 3, 3: staff cannot say yes to their own application or review their own picture", async () => {
  const p = await fresh(), acc = { kind: "account" as const, product: "savings", amount: 5_000, fromAccount: p.acct, signName: "Person" };
  const applied = await done(p.cookie, "apply", { ...acc, signSha: (await call("POST", "my/apply/text", acc)).json().sha });
  await done(p.cookie, "deposit.picture", { account: p.acct, amount: 3_333, routing: DRAWN, checkAccount: "660011", number: "8", front: picture(5), back: picture(6) });
  const check_ = (await one<{ id: number }>(b.pool, "select id from check_item where deposit = $1", [p.acct]))!.id;
  await b.pool.query("update staff set customer = $1 where id = 'teller'", [p.c]);
  try {
    await refused(b, "teller", "check.review", { check: check_ }, /your own money/);
    // The application is the teller's own too: a colleague takes it up.
    await refused(b, "teller", "apply.take", { apply: applied.application }, /your own money/);
    await ok(b, "boss", "apply.take", { apply: applied.application });
    await refused(b, "teller", "apply.account", { apply: applied.application }, /your own money/);
  } finally { await b.pool.query("update staff set customer = null where id = 'teller'"); }
});

test("round 3, 4: a joint owner pays a bill from the joint account", async () => {
  const main = await fresh(), joint = await fresh();
  await ok(b, "teller", "deposit.owner", { deposit: main.acct, customer: joint.c, role: "joint" });
  await done(joint.cookie, "payee.add", { name: "Joint Water", address: "1 Spring Road", routing: FAR, account: "555777" });
  const payee = (await get(joint.cookie, "bills")).payees[0].id, before_ = await bal(b, main.acct);
  await done(joint.cookie, "bill.pay", { from: main.acct, payee, amount: 1_500, way: "transfer", fraudOk: true });
  assert.equal(await bal(b, main.acct), before_ + 1_500);
  await ok(b, "teller", "plan.add", { deposit: main.acct, payee, amount: 1_500, way: "transfer", first: addDays(await dayOf(b), 5) });
});

test("round 3, 5: money for a new account is asked for only with the right to pay, and looked at again at the yes", async () => {
  const p = await fresh(), helper = await fresh(), acc = { kind: "account" as const, product: "savings", amount: 5_000, fromAccount: p.acct, signName: "Person" };
  const signSha = (await call("POST", "my/apply/text", acc)).json().sha, paper = await paperId(p.c);
  const actor = async (): Promise<number> => (await ok<{ actor: number }>(b, "teller", "actor.add", { customer: p.c, agent: helper.c, role: "payee", may: "money", paper })).actor;
  const first = await actor();
  await no(p.cookie, "apply", { ...acc, signSha }, 403, /cannot send money online/);
  await ok(b, "teller", "actor.end", { actor: first, why: "Ended for the test" });
  const applied = await done(p.cookie, "apply", { ...acc, signSha });
  await actor();
  await ok(b, "teller", "apply.take", { apply: applied.application });
  await refused(b, "teller", "apply.account", { apply: applied.application }, /may not pay from that account/);
});

test("round 3, 6: stops and new checks stay; money needs a signer, up to the signer's limit, and two signers above the rule", async () => {
  const p = await fresh(), helper = await fresh();
  await ok(b, "teller", "actor.add", { customer: p.c, agent: helper.c, role: "payee", may: "money", paper: await paperId(p.c) });
  await done(p.cookie, "check.stop", { account: p.acct, check: "55", reason: "Lost" });
  await done(p.cookie, "checkbook", { account: p.acct });
  await no(p.cookie, "transfer.bank", { from: p.acct, name: "X", routing: FAR, account: "123456", type: "checking", amount: 100 }, 403, /cannot send money online/);
  const f = await firm(), n = made, sign = async (name: string, limit: number): Promise<void> => { await ok(b, "teller", "signer.add", { deposit: f.acct, name, limit }); };
  await sign(`Clerk Number${n}`, 5_000);
  const pay = { from: f.acct, name: "Parts", routing: FAR, account: "112233", type: "checking", amount: 4_000 };
  await done(f.o, "check.stop", { account: f.acct, check: "56", reason: "Lost" });
  await no(f.o, "transfer.bank", pay, 403, /come to us with all owners/);
  const before_ = await bal(b, f.acct);
  assert.equal((await done(f.k, "transfer.bank", pay)).status, "done");
  assert.equal(await bal(b, f.acct), before_ + 4_000);
  await no(f.k, "transfer.bank", { ...pay, amount: 5_001 }, 400, /up to/);
  // Above the two-signature rule, the other person must be a signer too.
  await sign(`Owner Number${n}`, 100_000);
  await ok(b, "teller", "signer.two", { deposit: f.acct, above: 1_000 });
  assert.equal((await done(f.k, "transfer.bank", { ...pay, amount: 4_001 })).status, "business");
  assert.equal((await done(f.o, "request.approve", { request: (await get(f.o, "requests")).rows[0].id })).status, "done");
  assert.equal((await one<{ signers: string }>(b.pool, "select signers from slip where deposit = $1 and amount = 4001", [f.acct]))!.signers, `Clerk Number${n} and Owner Number${n} (online banking)`);
  await clean(b);
});

test("round 3, 7: one key gives one result and counts once, also at the same moment", async () => {
  const p = await fresh();
  const spent = async (user: string): Promise<number> => (await one<{ n: number }>(b.pool, 'select coalesce(sum(amount), 0)::int n from online_spent where "user" = $1', [user]))!.n;
  const acc = { kind: "account" as const, product: "savings", amount: 5_000, fromAccount: p.acct, signName: "Person" }, signSha = (await call("POST", "my/apply/text", acc)).json().sha;
  const key = randomUUID(), forms = async (): Promise<number> => (await one<{ n: number }>(b.pool, "select count(*) n from online_apply where customer = $1", [p.c]))!.n;
  const one_ = await done(p.cookie, "apply", { ...acc, signSha });
  const first = await does(p.cookie, "apply", { ...acc, signSha }, key), again = await does(p.cookie, "apply", { ...acc, signSha }, key);
  assert.equal(again.json().application, first.json().application);
  assert.notEqual(one_.application, first.json().application);
  assert.equal(await forms(), 2);
  assert.equal((await does(p.cookie, "message.send", { subject: "a", text: "b" }, key)).statusCode, 409, "one key, one order");
  const f = await firm();
  await done(f.o, "biz.two", { above: 1_000 });
  const before_ = await spent(f.clerk), answers = await (async () => {
    const k = randomUUID(), input = { from: f.acct, name: "Parts", routing: FAR, account: "112233", type: "checking", amount: 2_000 };
    return Promise.all([does(f.k, "transfer.bank", input, k), does(f.k, "transfer.bank", input, k)]);
  })();
  assert.deepEqual(answers.map((r) => r.statusCode), [200, 200], answers.map((r) => r.body).join(" "));
  assert.equal(await spent(f.clerk), before_ + 2_000);
  assert.equal((await one<{ n: number }>(b.pool, "select count(*) n from online_request where customer = $1", [f.biz]))!.n, 1);
  const k2 = randomUUID(), input = { from: p.acct, name: "Far", routing: FAR, account: "998877", type: "checking", amount: 700 };
  const pays = await Promise.all([does(p.cookie, "transfer.bank", input, k2), does(p.cookie, "transfer.bank", input, k2)]);
  assert.deepEqual(pays.map((r) => r.statusCode), [200, 200], pays.map((r) => r.body).join(" "));
  assert.equal(await spent(p.user), 700);
  // A double click sends the same key and the same code.
  const person = { name: "Twice Added", born: "1980-01-01" }, k3 = randomUUID(), ask = await call("POST", "my/do/user.add", { key: k3, input: person }, f.o);
  const click = { key: k3, input: person, code: ask.json().again ? /\d{6}/.exec(ask.json().phone)![0] : undefined };
  const adds = await Promise.all([call("POST", "my/do/user.add", click, f.o), call("POST", "my/do/user.add", click, f.o)]);
  assert.deepEqual(adds.map((r) => r.statusCode), [200, 200], adds.map((r) => r.body).join(" "));
  assert.equal(adds[0]!.json().user, adds[1]!.json().user);
});
