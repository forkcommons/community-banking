// Online banking: a customer must never see or move anything that is not theirs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { routing } from "@cb/engine";
import type { FastifyInstance } from "fastify";
import { createDatabase, many, one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { exportAll, importAll } from "../src/portable.ts";
import { sha256, totp } from "../src/secrets.ts";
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
const invite = async (customerId: string): Promise<string> => (await ok<{ user: string }>(b, "teller", "online.invite", { customer: customerId })).user;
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
  const annU = await invite(ann), bobU = await invite(bob), cyU = await invite(cy), ownerU = await invite(biz);
  await activate(annU, "anna"); await activate(bobU, "bobby"); await activate(cyU, "cyrus"); await activate(ownerU, "olive");
  const owner = await session(ownerU);
  const clerkU = (await done(owner, "user.add", { name: "Casey Clerk" })).user;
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
  for (let i = 0; i < 5; i++) assert.equal((await call("POST", "my/login", { user: "bobby", password: "wrong" })).statusCode, 401);
  assert.equal((await call("POST", "my/login", { user: "bobby", password: "a long password" })).statusCode, 401, "locked for a while, even with the right one");
  await b.pool.query("update online_user set locked_until = null, failed = 0 where id = $1", [U.bob]);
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
  const made = (await done(o, "user.add", { name: "Lee Lister" })).user;
  await activate(made, "lister");
  const k = await session(made), x = { company, way: "pay", secc: "PPD", csv: `Ann Vale,${DRAWN},550010001,checking,400.00` };
  const batches = async (): Promise<number> => (await one<{ n: number }>(b.pool, "select count(*) n from ach_batch where company = $1", [company]))!.n;
  // Without the right to pay, and a person of another company.
  await done(o, "user.rights", { user: made, account: bizAcct, see: true, may_pay: false, approve: false, top: 0 });
  await no(k, "company.file", x, 403, /did not give you this right/);
  assert.deepEqual((await get(k, "requests")).companies, []);
  const otherFirm = await customer(b, "Other Firm", "business", { taxId: "900555555", address: "2 Birch Street" });
  await open(b, otherFirm, "checking", 100_000);
  const stranger = await invite(otherFirm);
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
  assert.match(waiting.detail, /Pay list of 1 for Gadget Works, \$400\.00/);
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
  for (const s of (await get(c, "papers")).statements) assert.deepEqual(s.accounts, [jointAcct]);
  const one_ = all.find((s: any) => s.accounts.includes(annAcct));
  await get(a, `statements/${one_.id}`);
  assert.equal((await call("GET", `my/statements/${one_.id}`, undefined, B)).statusCode, 404);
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

test("a demo has three made-up people to enter as; a bank that is no demo has none", async () => {
  assert.equal((await call("POST", "my/demo", { who: "person" })).statusCode, 404);
  b.cfg.demo = false;
  try {
    assert.equal((await call("POST", "my/demo", { who: "person" })).statusCode, 403);
    const step = await call("POST", "my/login", { user: "anna", password: "a long password" });
    assert.deepEqual(step.json(), { step: "code" }, "no pretend phone outside a demo");
  } finally { b.cfg.demo = true; }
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
