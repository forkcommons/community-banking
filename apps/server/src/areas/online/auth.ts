// Sign-in for customers: password, a second step by phone app or pretend text message, known devices, sessions.
import { randomBytes } from "node:crypto";
import { addDays, RuleError } from "@cb/engine";
import type { FastifyReply, FastifyRequest } from "fastify";
import { one, tx } from "../../db.ts";
import type { Bank } from "../../db.ts";
import { BadRequest } from "../../define.ts";
import { hashPassword, hide, newTotpSecret, passwordOk, sha256, show, totpStep } from "../../secrets.ts";
import { langOf, wordsOf, write } from "../letters/core.ts";
import type { Words } from "../letters/core.ts";
import { note, notify, system, today } from "./core.ts";
import type { User } from "./core.ts";

const IDLE = "10 minutes", LONGEST = "2 hours", CODE_MINUTES = "10 minutes", INVITE_DAYS = 30;
const ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const code = (n: number): string => [...randomBytes(n)].map((b) => ABC[b % ABC.length]).join("");
const digits = (): string => String(randomBytes(4).readUInt32BE() % 1_000_000).padStart(6, "0");
const dummy = hashPassword("no one has this password");
const WRONG = "The name, password or code is wrong. After five mistakes, wait 15 minutes.";

/** The bank asks for the second step again, or for the first time. `phone` is the pretend phone of a demo. */
export class Again extends BadRequest { extra: object; constructor(message: string, extra: object = {}, status = 403) { super(message, status); this.extra = { again: true, ...extra }; } }

const tries = new Map<string, number[]>();
/** A limit on tries from one place, for the pages that need no sign-in. */
export function limited(key: string, most: number, now = Date.now()): void {
  const recent = (tries.get(key) ?? []).filter((t) => t > now - 60_000);
  if (tries.size > 10_000) tries.clear();
  if (recent.length >= most) throw new BadRequest("Too many tries. Wait a minute and try again.", 429);
  tries.set(key, [...recent, now]);
}

const cookies = (r: FastifyRequest, name: string): string | undefined => r.headers.cookie?.split(";").map((x) => x.trim().split("=")).find(([k]) => k === name)?.[1];
const cookie = (b: Bank, name: string, value: string, age: number, secure: boolean): string => `${name}=${value}; Path=/api/${b.id}/my; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? "; Secure" : ""}`;
export const token = (r: FastifyRequest, b: Bank): string | undefined => cookies(r, `cbmy_${b.id}`);
export const deviceOf = (r: FastifyRequest, b: Bank): string | undefined => cookies(r, `cbdev_${b.id}`);

/** The signed-in customer of this request. Each use moves the end of the ten minutes. */
export async function signedIn(r: FastifyRequest, b: Bank): Promise<User> {
  const t = token(r, b);
  const u = t && await one<User>(b.pool, `update online_session s set expires = now() + interval '${IDLE}' from online_user u where s.token_hash = $1 and s.expires > now() and s.made > now() - interval '${LONGEST}' and u.id = s."user" and u.status = 'active' and u.locked is null and not exists (select 1 from cust_death d where d.customer = u.customer) returning u.*`, [sha256(t)]);
  if (!u) throw new BadRequest("Please sign in.", 401);
  const raised = await one<User>(b.pool, "update online_user set day_limit = limit_next, limit_next = null, limit_from = null where id = $1 and limit_from <= (select day from bank_day) returning *", [u.id]);
  return raised ?? u;
}
export async function signOut(b: Bank, r: FastifyRequest, reply: FastifyReply, secure: boolean): Promise<void> {
  const t = token(r, b);
  if (t) await b.pool.query("delete from online_session where token_hash = $1", [sha256(t)]);
  reply.header("set-cookie", cookie(b, `cbmy_${b.id}`, "", 0, secure));
}

/** Makes a session. A device that the program has not seen gets a warning by message and by letter. */
export async function enter(b: Bank, r: FastifyRequest, reply: FastifyReply, u: User, secure: boolean): Promise<void> {
  const t = randomBytes(32).toString("base64url");
  await b.pool.query("delete from online_session where expires < now()");
  await b.pool.query(`insert into online_session (token_hash, "user", expires) values ($1, $2, now() + interval '${IDLE}')`, [sha256(t), u.id]);
  const old = cookies(r, `cbdev_${b.id}`), known = old && await one(b.pool, 'select 1 from online_device where "user" = $1 and hash = $2', [u.id, sha256(old)]);
  const device = known ? old! : randomBytes(24).toString("base64url");
  const set = [cookie(b, `cbmy_${b.id}`, t, 7200, secure), cookie(b, `cbdev_${b.id}`, device, 31_536_000, secure)];
  reply.header("set-cookie", set);
  const first = !(await one(b.pool, 'select 1 from online_device where "user" = $1', [u.id]));
  if (!known) await system(b, async (c) => {
    await c.q.query('insert into online_device ("user", hash, day) values ($1, $2, $3)', [u.id, sha256(device), c.day]);
    if (first) return;
    const lang = await langOf(c.q, u.customer);
    const T = (en: string, es: string): string => (lang === "es" ? es : en);
    const said = ({ T }: Words): string => T(`A new phone or computer signed in to online banking as ${u.name} on ${c.day}. If that was not you, call us at once.`, `Un teléfono o computadora nueva entró a la banca en línea como ${u.name} el ${c.day}. Si no fue usted, llámenos de inmediato.`);
    await notify(c.q, u.id, T("A new device signed in", "Entró un dispositivo nuevo"), said(wordsOf(lang)));
    await write(c, ({ T }) => ({ customer: u.customer, kind: "online-device", title: T("A new device signed in", "Entró un dispositivo nuevo"), about: u.id, body: [said({ T } as Words)] }), lang);
  });
  if (await one(b.pool, 'select 1 from online_alert where "user" = $1 and signin', [u.id])) await notify(b.pool, u.id, "You signed in", `Someone signed in as ${u.name}. If that was not you, call us.`);
  await note(b, u.id, "signed in online");
}

/** Sends a pretend text message with a code. Only a demo shows it, on the pretend phone. */
export async function textCode(b: Bank, u: User): Promise<{ phone?: string }> {
  const c = digits();
  await b.pool.query(`update online_user set code_hash = $2, code_until = now() + interval '${CODE_MINUTES}' where id = $1`, [u.id, sha256(c)]);
  return b.cfg.demo ? { phone: `Pretend text message: your code is ${c}. It works for 10 minutes.` } : {};
}
/** One code works one time. A wrong code counts as a mistake. */
async function codeOk(b: Bank, u: User, given: string): Promise<boolean> {
  if (u.second === "text") return (await b.pool.query("update online_user set code_hash = null, code_until = null where id = $1 and code_hash = $2 and code_until > now()", [u.id, sha256(given)])).rowCount === 1;
  const step = u.totp ? totpStep(show(u.totp), given) : null;
  return step !== null && (await b.pool.query("update online_user set totp_step = $2 where id = $1 and totp_step < $2", [u.id, step])).rowCount === 1;
}
/**
 * Counts a try before it is checked, so that many tries at one moment cannot pass the limit. False while the lock holds.
 * The lock ends by itself after 15 minutes, and tries during it do not make it longer.
 */
const take = async (b: Bank, key: string, most: number): Promise<boolean> => !!(await one(b.pool, `insert into online_try as t (key, n, until) values ($1, 1, now() + interval '15 minutes')
  on conflict (key) do update set n = case when t.until < now() then 1 else t.n + 1 end, until = case when t.until < now() or t.n + 1 = $2 then now() + interval '15 minutes' else t.until end
  where t.until < now() or t.n < $2 returning 1 x`, [key, most]));
const giveBack = (b: Bank, key: string): Promise<unknown> => b.pool.query("update online_try set n = greatest(n - 1, 0) where key = $1", [key]);
const forget = (b: Bank, key: string): Promise<unknown> => b.pool.query("delete from online_try where key = $1", [key]);
/** Ends the short locks of a person, when the bank opens the way again. */
export const clearTries = (q: import("../../db.ts").Q, u: { id: string; login: string | null }): Promise<unknown> => q.query("delete from online_try where starts_with(key, $1) or starts_with(key, $2)", [`${u.id}|`, `${u.login ?? u.id}|`]);
const alive = async (b: Bank, u: User): Promise<boolean> => !(await one(b.pool, "select 1 from cust_death where customer = $1", [u.customer]));

/**
 * Name and password, then the second step. The answer is the same for every kind of mistake.
 * Mistakes count for the name and the place, so a stranger cannot lock a person out of a device that the program knows.
 */
export async function login(b: Bank, x: { user: string; password: string; code?: string | undefined }, from: { device: string | undefined; address: string }): Promise<{ user: User } | { step: "code"; phone?: string }> {
  const u = await one<User>(b.pool, "select * from online_user where login = $1 and status = 'active'", [x.user]);
  const known = !!u && !!from.device && !!(await one(b.pool, 'select 1 from online_device where "user" = $1 and hash = $2', [u.id, sha256(from.device)]));
  const place = `${x.user}|${known ? `d|${sha256(from.device!)}` : `a|${sha256(from.address)}`}`, all = `${x.user}|*`;
  // All unknown places together have a limit too, against guessing from many addresses.
  const free = await take(b, place, 5) && (known || await take(b, all, 30));
  const right = await passwordOk(x.password, u?.password ?? dummy);
  if (!free || !u || !right || !(await alive(b, u))) { await note(b, u?.id ?? "-", "online sign-in failed"); throw new BadRequest(WRONG, 401); }
  if (u.locked) throw new BadRequest("Online banking is locked for you. Please call us.", 403);
  if (!x.code) {
    await giveBack(b, place); if (!known) await giveBack(b, all);
    return { step: "code", ...(u.second === "text" ? await textCode(b, u) : {}) };
  }
  if (!(await codeOk(b, u, x.code))) { await note(b, u.id, "online sign-in failed"); throw new BadRequest(WRONG, 401); }
  await forget(b, place); if (!known) await giveBack(b, all);
  return { user: u };
}
/** For a risky thing: a new code, typed now. Without a code, one is sent and the request stops. It has its own count. */
export async function stepUp(b: Bank, u: User, given: string | undefined): Promise<void> {
  if (!given) throw new Again("For your safety, give the code from your phone.", u.second === "text" ? await textCode(b, u) : {});
  if (!(await take(b, `${u.id}|step`, 5))) throw new BadRequest("Too many wrong codes. Wait 15 minutes.", 403);
  if (!(await codeOk(b, (await one<User>(b.pool, "select * from online_user where id = $1", [u.id]))!, given))) throw new Again("That code is not right.");
  await forget(b, `${u.id}|step`);
}

/** A first sign-up with the code from a letter of the bank. */
export async function signUp(b: Bank, x: { code: string; login: string; password: string; second: "app" | "text" }): Promise<{ user: User; secret?: string }> {
  const d = await today(b.pool), secret = x.second === "app" ? newTotpSecret() : null;
  if (x.password.length < 12) throw new BadRequest("Use at least 12 letters for the password.");
  return tx(b.pool, async (q) => {
    const u = await one<User>(q, "select * from online_user where invite_hash = $1 and status = 'invited' and invite_until >= $2 and locked is null for update", [sha256(x.code.trim().toUpperCase()), d]);
    if (!u) throw new BadRequest("That code does not work. Ask the bank for a new one.", 403);
    if (await one(q, "select 1 from online_user where login = $1", [x.login])) throw new BadRequest("That name is taken. Choose another one.");
    const row = await one<User>(q, "update online_user set status = 'active', login = $2, password = $3, second = $4, totp = $5, totp_step = 0, invite_hash = null, invite_until = null where id = $1 returning *", [u.id, x.login, hashPassword(x.password), x.second, secret && hide(secret)]);
    await dropCode(q, u.id);
    await clearTries(q, row!);
    return { user: row!, ...(secret ? { secret } : {}) };
  });
}
export async function changePassword(b: Bank, u: User, x: { old: string; password: string }, keep: string): Promise<void> {
  const free = await take(b, `${u.id}|old`, 5), row = await one<User>(b.pool, "select * from online_user where id = $1", [u.id]);
  if (!(await passwordOk(x.old, row?.password ?? dummy)) || !free) throw new BadRequest("The old password is not right.", 403);
  await forget(b, `${u.id}|old`);
  if (x.password.length < 12) throw new BadRequest("Use at least 12 letters for the password.");
  if (x.password === x.old) throw new BadRequest("Choose a new password. It must not be the old one.");
  await b.pool.query("update online_user set password = $2 where id = $1", [u.id, hashPassword(x.password)]);
  await b.pool.query('delete from online_session where "user" = $1 and token_hash <> $2', [u.id, sha256(keep)]);
  await notify(b.pool, u.id, "Your password changed", "Your password changed. If that was not you, call us at once.");
  await note(b, u.id, "changed the online password");
}

/** The code stays in its letter only until it is used or replaced. */
export const dropCode = async (q: import("../../db.ts").Q, user: string): Promise<void> => {
  await q.query("update letter_info set en_body = 'The code in this letter was used or replaced.' where en_body is not null and letter in (select id from letter where kind = 'online-code' and about = $1)", [user]);
  await q.query("update letter set body = 'The code in this letter was used or replaced.' where kind = 'online-code' and about = $1", [user]);
};

/** A letter with a new code for the first sign-up, or after a lost password. */
export async function sendCode(c: import("../../ledger.ts").Ctx, user: string): Promise<void> {
  const u = await one<User>(c.q, "select * from online_user where id = $1", [user]);
  if (!u) throw new RuleError("There is no such online customer.");
  const secret = code(10), until = addDays(c.day, INVITE_DAYS);
  await c.q.query("update online_user set status = 'invited', invite_hash = $2, invite_until = $3, password = null, totp = null, login = null where id = $1", [u.id, sha256(secret), until]);
  await dropCode(c.q, u.id);
  await clearTries(c.q, u);
  await c.q.query('delete from online_session where "user" = $1', [u.id]);
  await c.q.query('delete from online_device where "user" = $1', [u.id]);
  const lang = await langOf(c.q, u.customer);
  await write(c, ({ T, es }) => ({ customer: u.customer, kind: "online-code", title: T("Your code for online banking", "Su código para la banca en línea"), about: u.id, body: [T(`This code is for ${u.name}: ${secret}`, `Este código es para ${u.name}: ${secret}`), T(`Open online banking and choose "First time here". The code works one time, until ${until}. Do not give it to anyone. We never ask for it on the phone.`, `Abra la banca en línea y elija "Primera vez aquí". El código funciona una sola vez, hasta el ${until}. No se lo dé a nadie. Nunca le pedimos este código por teléfono.`)] }), lang);
}
