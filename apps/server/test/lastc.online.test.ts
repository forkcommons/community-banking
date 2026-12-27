// Area lastc: the language of a signed-in person, the server's words in Spanish, and the words that a customer signs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { AchError, readCsv } from "@cb/engine";
import type { FastifyInstance } from "fastify";
import { one } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { known } from "../src/areas/online/es.ts";
import { sha256 } from "../src/secrets.ts";
import { buildServer } from "../src/server.ts";
import { bank, customer, ok, open } from "./helpers.ts";

let b: Bank, app: FastifyInstance, ann = "", acct = "", biz = "";
let U: { ann: string; owner: string; clerk: string };
const call = (method: "GET" | "POST", url: string, cookie: string, payload?: object): Promise<{ statusCode: number; body: string; json: () => any }> =>
  app.inject({ method, url: `/api/lastcon/my/${url}`, ...(payload ? { payload } : {}), headers: { host: "bank.test", origin: "http://bank.test", cookie } }) as never;
const session = async (user: string): Promise<string> => { const t = randomUUID(); await b.pool.query(`insert into online_session (token_hash, "user", expires) values ($1, $2, now() + interval '5 minutes')`, [sha256(t), user]); return `cbmy_lastcon=${t}`; };
const does = async (cookie: string, action: string, input: object): Promise<any> => (await call("POST", `do/${action}`, cookie, { key: randomUUID(), input })).json();
const letters = async (c: string): Promise<string | null> => (await one<{ language: string }>(b.pool, "select language from letter_pref where customer = $1", [c]))?.language ?? null;

before(async () => {
  b = await bank("lastcon", "bank", "2027-01-04");
  ann = await customer(b, "Ann Applegate", "person", { taxId: "900111111", born: "1980-02-03", address: "5 Elm Street", phone: "303-555-0111" });
  biz = await customer(b, "Gadget Works", "business", { taxId: "900444444", address: "9 Oak Street", phone: "303-555-0122" });
  acct = await open(b, ann, "checking", 500_000);
  app = buildServer(new Map([["lastcon", b]]), { web: "/nowhere" });
  const invite = async (c: string, who: object = {}): Promise<string> => (await ok<{ user: string }>(b, "teller", "online.invite", { customer: c, ...who })).user;
  U = { ann: await invite(ann), owner: await invite(biz, { name: "Olive Owner", born: "1970-01-01" }), clerk: "" };
  await b.pool.query("update online_user set status = 'active'");
  U.clerk = (await one<{ id: string }>(b.pool, `insert into online_user (id, customer, name, role, status, made, made_by) values ('U-90001', $1, 'Casey Clerk', 'member', 'active', '2027-01-04', 'online') returning id`, [biz]))!.id;
});
after(async () => { await app.close(); await b.pool.end(); });

test("the chosen language is the person's own; only the owner changes the letters of a business", async () => {
  const clerk = await session(U.clerk), owner = await session(U.owner), person = await session(U.ann);
  // Nobody chose yet: the screen keeps what was picked on the sign-in page.
  assert.equal((await call("GET", "home", person)).json().language, null);
  assert.equal((await does(clerk, "language.set", { language: "es" })).message, "Guardado.");
  assert.equal(await letters(biz), null, "a clerk changed the language of the business's letters");
  assert.equal((await call("GET", "home", clerk)).json().language, "es");
  assert.equal((await call("GET", "home", owner)).json().language, null, "the clerk's choice reached the owner's screen");
  await does(owner, "language.set", { language: "es" });
  assert.equal(await letters(biz), "es");
  await does(person, "language.set", { language: "es" });
  assert.equal(await letters(ann), "es");
  assert.equal((await call("GET", "home", person)).json().language, "es");
});

test("errors, codes and the words to sign are in Spanish for a Spanish screen, and the signed words keep their English", async () => {
  const none = await call("GET", "home", "cblang=es");
  assert.equal(none.statusCode, 401);
  assert.equal(none.json().error, known("es", "Please sign in."));
  const person = `${await session(U.ann)}; cblang=es`;
  assert.equal((await does(person, "transfer.person", { from: acct, number: "999999999", amount: 100 })).error, "No podemos enviar dinero a ese número de cuenta. Revíselo.");
  assert.doesNotMatch((await does(person, "transfer.own", { from: "A-nothing", to: acct, amount: 100 })).error, /account|There/);
  const terms = { kind: "loan", amount: 100_000, months: 12, purpose: "Truck", signName: "Ann Applegate" };
  const words = (await call("POST", "apply/text", person, terms)).json();
  assert.match(words.text, /^Yo, Ann Applegate, pido a /);
  const sent = await does(person, "apply", { ...terms, signSha: words.sha, papers: [] });
  assert.equal(sent.status, "done", JSON.stringify(sent));
  const row = (await one<{ sign_text: string; sign_text_en: string }>(b.pool, "select sign_text, sign_text_en from online_apply where id = $1", [sent.application]))!;
  assert.equal(row.sign_text, words.text);
  assert.match(row.sign_text_en, /^I, Ann Applegate, ask .* for a loan of \$1,000\.00 for Truck/);
  // The yes to electronic papers keeps what was read, in both languages.
  const read = await does(person, "consent.ask", {});
  assert.match(read.disclosure[0], /^Puede recibir/);
  assert.match((await one<{ shown: string }>(b.pool, "select shown from online_consent order by id desc limit 1"))!.shown, /^Puede recibir[\s\S]*--- In English ---[\s\S]*You may get your statements/);
  // An alert that the program wrote in English is read in Spanish.
  await b.pool.query(`insert into online_msg ("user", from_bank, kind, subject, text, day) values ($1, true, 'alert', 'A large payment', '$12.00 left your account ending 1234.', '2027-01-04')`, [U.ann]);
  const message = (await call("GET", "messages", person)).json().rows[0];
  assert.deepEqual([message.subject, message.text], ["Un pago grande", "Salieron $12.00 de su cuenta que termina en 1234."]);
});

// Every sentence that the online routes can say to a customer has Spanish. A new one without it fails here.
const ONLINE = join(import.meta.dirname, "../src/areas");
/** Sentences of these files that no customer reads: words for staff, and the Spanish halves of letters. */
const STAFF = [/online application|the application|an online account|loan application|loan list|needs a second person|Your job does not|This bank cannot|Check who|Open the account of|Asked in online banking|online \d+ for an answer|Ask an applicant|This application was|This is an? (loan|account)|There is no such online customer|The person may not pay from/,
  /^(Un |Este |Abra |No pudimos|Su código|Sobre su|Papel de prueba|Test paper|Guardado\.|Removed in online banking|\d+ of \d+ for)/, /^(This code is for|Open online banking|Your code for online|About your application|We could not open the account)/, /^7( 7| online| where)/];
function sentences(src: string): string[] {
  const out: string[] = [];
  for (const m of src.replace(/^\s*(\/\/|\/?\*).*$/gm, "").matchAll(/"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
    const t = (m[1] ?? m[2]!).replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, "7").replace(/\\"/g, '"');
    if (/^([A-Z7][a-z’']*|7)[ ,.][A-Za-z7]|^[A-Z][a-z]+\.$/.test(t)) out.push(t);
  }
  return out;
}
test("every error, status, alert and code of online banking has Spanish", () => {
  const missing: string[] = [];
  let seen = 0;
  for (const f of ["online.ts", "online/act.ts", "online/apply.ts", "online/auth.ts", "online/core.ts", "online/read.ts", "online/alerts.ts"]) {
    for (const t of sentences(readFileSync(join(ONLINE, f), "utf8"))) {
      if (STAFF.some((r) => r.test(t))) continue;
      seen++;
      // The parts that change are made with 7 here; "pay" or "collect" is one of them.
      if (known("es", t) === null && known("es", t.replace("let you 7 this", "let you pay this")) === null) missing.push(`${f}: ${t}`);
    }
  }
  assert.ok(seen > 100, `only ${seen} sentences seen`);
  assert.deepEqual(missing, []);
  // The bank's own limit messages that a customer may see (online/core.ts, PLAIN) are all there too.
  const plain = /const PLAIN: RegExp\[\] = \[([\s\S]*?)\n\];/.exec(readFileSync(join(ONLINE, "online/core.ts"), "utf8"))![1]!;
  const samples = [...plain.matchAll(/\/\^((?:[^/\\]|\\.)*)\//g)].flatMap((m) => {
    const base = m[1]!.replace(/\$$/, "").replaceAll("[\\d.]+", "5").replaceAll("\\.", ".").replaceAll("\\?", "?");
    const all = /\(([^)]*)\)/.exec(base);
    return all ? all[1]!.split("|").map((x) => base.replace(all[0], x)) : [base];
  });
  assert.ok(samples.length >= 20);
  // Some entries of the list are only the start of a sentence.
  const whole: Record<string, string> = { "Money in a certificate": "Money in a certificate must stay until it ends.", "The name, password or code": "The name, password or code is wrong. After five mistakes, wait 15 minutes.", "The time to answer ended at ": "The time to answer ended at 2 PM. Please call us.", "Your business lets you pay up to ": "Your business lets you pay up to $5 at one time." };
  assert.deepEqual(samples.map((s) => whole[s] ?? s).filter((s) => known("es", s) === null && known("es", `${s}.`) === null && known("es", `${s}5`) === null), []);
  // What can be wrong in a company's list comes from the engine.
  for (const bad of ["", "a,b", ",091000019,1,checking,1.00", "A,1,1,checking,1.00", "A,091000019,!,checking,1.00", "A,091000019,1,x,1.00", "A,091000019,1,checking,x"]) {
    assert.throws(() => readCsv(bad), (e: AchError) => { assert.ok(known("es", e.message) !== null && !/: [a-z]+ (the|five|that|write) /.test(known("es", e.message)!), e.message); return true; });
  }
});
