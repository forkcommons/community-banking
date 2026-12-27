// Online banking: the customer's own side, and the staff pages that belong to it.
// Every customer route is under /api/:bank/my. The rights test is `mine` in online/core.ts.
import { RuleError } from "@cb/engine";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { many, one } from "../db.ts";
import type { Bank } from "../db.ts";
import { BadRequest, TELLERS } from "../define.ts";
import type { Role } from "../define.ts";
import { area } from "../registry.ts";
import type { Tools } from "../registry.ts";
import { ACTIONS } from "./online/act.ts";
import type { Action } from "./online/act.ts";
import { consentPaper, deliverPapers, scan } from "./online/alerts.ts";
import { addPapers, applyFor, applyInput, kindOf, onlineProducts, signWords, statusRow, textInput } from "./online/apply.ts";
import type { CustomerKind } from "./online/apply.ts";
import { Again, changePassword, deviceOf, enter, limited, login, signedIn, signOut, signUp, stepUp, textCode, token } from "./online/auth.ts";
import { plain } from "./online/core.ts";
import { sayError, translate } from "./online/es.ts";
import type { Lang } from "./online/es.ts";
import type { User } from "./online/core.ts";
import * as practice from "./online/practice.ts";
import * as show from "./online/read.ts";
import { listWords, personWords, pictureTasks, staffCommands } from "./online/staff.ts";
import { sha256 } from "../secrets.ts";

const SEE: Role[] = ["teller", "lender", "manager", "operations", "compliance", "auditor"];
const DEMO: Record<string, string> = { person: "demo-person", owner: "demo-owner", clerk: "demo-clerk" };
const bytes = z.string().max(2_800_000);
/** The language the screen is in. The screen says it in a cookie; else the signed-in person's choice counts. */
const langFrom = (r: FastifyRequest): Lang | null => (/(?:^|;\s*)cblang=(en|es)(?:;|$)/.exec(r.headers.cookie ?? "")?.[1] as Lang | undefined) ?? null;

/** Orders with one key run one after another, and each gets the first answer. */
const busy = new Map<string, Promise<unknown>>();
/** The kind of a signed-in customer; a person when nobody is signed in. The bank checks the kind again when the form is sent. */
async function kindFromSession(b: Bank, r: FastifyRequest): Promise<CustomerKind> {
  try { return await kindOf(b, await signedIn(r, b)); } catch { return "person"; }
}
async function once(b: Bank, u: User, key: string, hash: string, work: () => Promise<unknown>): Promise<unknown> {
  const name = `${b.id}|${u.id}|${key}`, before = busy.get(name) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(async () => {
    const old = await one<{ hash: string; result: unknown }>(b.pool, 'select hash, result from online_key where "user" = $1 and key = $2', [u.id, key]);
    if (old) { if (old.hash !== hash) throw new BadRequest("That key was used for something else.", 409); return old.result; }
    const result = await work();
    await b.pool.query('insert into online_key ("user", key, hash, result) values ($1,$2,$3,$4) on conflict do nothing', [u.id, key, hash, JSON.stringify(result)]);
    return result;
  });
  busy.set(name, mine);
  try { return await mine; } finally { if (busy.get(name) === mine) busy.delete(name); }
}

function routes(app: FastifyInstance, banks: ReadonlyMap<string, Bank>, t: Tools): void {
  const bankOf = (r: FastifyRequest): Bank => { const b = banks.get((r.params as { bank: string }).bank); if (!b) throw new BadRequest("There is no such bank.", 404); return b; };
  const parse = <T>(schema: z.ZodType<T>, raw: unknown): T => { const p = schema.safeParse(raw ?? {}); if (!p.success) throw new BadRequest(p.error.issues.map((i) => i.message).join(" ")); return p.data; };
  /** Refusals and the call for a second step get their own answers. A staff message never reaches a customer. */
  // Every answer and every refusal goes out in the reader's language.
  const answer = async (b: Bank, reply: FastifyReply, who: string, lang: Lang, work: () => Promise<unknown>): Promise<unknown> => {
    try { const out = await work(); return out === reply || Buffer.isBuffer(out) ? out : translate(lang, out); } catch (e) {
      if (e instanceof Again) return reply.code(e.code).send(translate(lang, { error: e.message, ...e.extra }));
      if (e instanceof RuleError) return reply.code(400).send({ error: sayError(lang, plain(b, e.message, who)) });
      if (e instanceof BadRequest) return reply.code(e.code).send({ error: sayError(lang, e.message) });
      throw e;
    }
  };
  const open = (method: "get" | "post", path: string, work: (b: Bank, r: FastifyRequest, reply: FastifyReply) => Promise<unknown>): void => {
    app[method](`/api/:bank/my/${path}`, async (r, reply) => { const b = bankOf(r); return answer(b, reply, "visitor", langFrom(r) ?? "en", () => work(b, r, reply)); });
  };
  const own = (method: "get" | "post", path: string, work: (b: Bank, u: User, r: FastifyRequest, reply: FastifyReply) => Promise<unknown>): void => {
    app[method](`/api/:bank/my/${path}`, async (r, reply) => { const b = bankOf(r);
      let u: User;
      try { u = await signedIn(r, b); } catch (e) { if (e instanceof BadRequest) return reply.code(e.code).send({ error: sayError(langFrom(r) ?? "en", e.message) }); throw e; }
      return answer(b, reply, u.id, langFrom(r) ?? await show.languageOf(b, u) ?? "en", () => work(b, u, r, reply)); });
  };
  const param = (r: FastifyRequest, name: string): string => (r.params as Record<string, string>)[name] ?? "";

  // ----- before sign-in -----
  open("get", "info", async (b) => ({ name: b.cfg.name, kind: b.cfg.kind, demo: b.cfg.demo, products: await onlineProducts(b, "person") }));
  open("post", "login", async (b, r, reply) => {
    limited(`login:${b.id}:${r.ip}`, 30);
    const x = parse(z.strictObject({ user: z.string().max(50), password: z.string().max(200), code: z.string().max(10).optional() }), r.body);
    const out = await login(b, x, { device: deviceOf(r, b), address: r.ip });
    if (!("user" in out)) return out;
    await enter(b, r, reply, out.user, t.secure);
    return { name: out.user.name };
  });
  open("post", "signup", async (b, r, reply) => {
    limited(`signup:${b.id}:${r.ip}`, 10);
    const x = parse(z.strictObject({ code: z.string().max(20), login: z.string().trim().min(4).max(50).regex(/^[A-Za-z0-9._@-]+$/, "Use letters and digits for the name."), password: z.string().max(200), second: z.enum(["app", "text"]) }), r.body);
    const out = await signUp(b, x);
    await enter(b, r, reply, out.user, t.secure);
    return { name: out.user.name, ...(out.secret ? { secret: out.secret } : {}) };
  });
  open("post", "demo", async (b, r, reply) => {
    if (!b.cfg.demo) throw new BadRequest("This is not a demo.", 403);
    limited(`demo:${b.id}:${r.ip}`, 30);
    const who = parse(z.strictObject({ who: z.enum(["person", "owner", "clerk"]) }), r.body).who;
    const u = await one<User>(b.pool, "select * from online_user where login = $1 and status = 'active' and locked is null", [DEMO[who]]);
    if (!u) throw new BadRequest("There is no such made-up person yet.", 404);
    await enter(b, r, reply, u, t.secure);
    return { name: u.name };
  });
  open("post", "apply/text", async (b, r) => { limited(`text:${b.id}:${r.ip}`, 60); const w = await signWords(b, parse(textInput, r.body), await kindFromSession(b, r), langFrom(r) ?? "en"); return { text: w.text, sha: w.sha }; });
  open("post", "apply", async (b, r) => { limited(`apply:${b.id}:${r.ip}`, 10); return applyFor(b, parse(applyInput, r.body), null, r.ip); });
  // The applicant looks at their own form with the code that they got. More pictures go along when staff ask.
  open("post", "apply/status", async (b, r) => {
    limited(`status:${b.id}:${r.ip}`, 20);
    const x = parse(z.strictObject({ ticket: z.string().max(20), papers: z.array(z.strictObject({ name: z.string().max(200), type: z.enum(["image/png", "image/jpeg"]), data: bytes })).max(2).default([]) }), r.body);
    const row = await one<{ id: number; kind: string; day: string; state: string; note: string | null; amount: number }>(b.pool, "select id, kind, day, state, note, amount from online_apply where ticket_hash = $1", [sha256(x.ticket.trim().toUpperCase())]);
    if (!row) throw new BadRequest("That code does not work.", 404);
    if (x.papers.length) {
      await addPapers(b, row.id, x.papers);
      return statusRow({ ...row, state: "sent" });
    }
    return statusRow(row);
  });

  // ----- signed in -----
  app.post("/api/:bank/my/logout", async (r, reply) => { await signOut(bankOf(r), r, reply, t.secure); return { ok: true }; });
  own("get", "home", (b, u) => show.home(b, u));
  own("get", "accounts/:id", (b, u, r) => { const q = r.query as Record<string, string | undefined>; return show.account(b, u, param(r, "id"), (q["find"] ?? "").slice(0, 100), t.skip(q["skip"])); });
  own("get", "cards", (b, u) => show.cards(b, u));
  own("get", "checks", (b, u) => show.checks(b, u));
  own("get", "check-image/:id/:side", async (b, u, r, reply) => { const d = await show.checkImage(b, u, Number(param(r, "id")), param(r, "side")); return reply.type(d.type).send(d.data); });
  own("get", "bills", (b, u) => show.bills(b, u));
  own("get", "papers", (b, u) => show.papers(b, u));
  own("get", "letters/:id", (b, u, r) => show.letter(b, u, Number(param(r, "id"))));
  own("get", "statements/:id", (b, u, r) => show.statement(b, u, Number(param(r, "id"))));
  own("get", "messages", (b, u) => show.messages(b, u));
  own("get", "settings", (b, u) => show.settings(b, u));
  own("get", "requests", (b, u) => show.requests(b, u));
  own("get", "users", (b, u) => show.users(b, u));
  // The test paper for electronic statements, in the same form as the real papers: a page of this site.
  own("get", "consent/paper", async (b, u, _r, reply) => {
    if (u.role === "member") throw new BadRequest("Only the owner of the business can do this.", 403);
    const word = await consentPaper(b, u), lang = langFrom(_r) ?? await show.languageOf(b, u) ?? "en";
    const T = (en: string, es: string): string => (lang === "es" ? es : en), title = T("Test paper", "Papel de prueba");
    return reply.type("text/html; charset=utf-8").send(`<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><body><h1>${title}</h1><p>${T("You can read the papers that we send here.", "Puede leer los papeles que enviamos aquí.")}</p><p>${T("Type this code on the page before:", "Escriba este código en la página anterior:")} <strong>${word}</strong></p></body></html>`);
  });
  own("post", "code", async (b, u) => (u.second === "text" ? textCode(b, u) : {}));
  own("post", "password", async (b, u, r) => {
    const x = parse(z.strictObject({ old: z.string().max(200), password: z.string().max(200), code: z.string().max(10).optional() }), r.body);
    await stepUp(b, u, x.code);
    await changePassword(b, u, x, token(r, b)!);
    return { ok: true };
  });
  own("post", "do/:action", async (b, u, r) => {
    const name = param(r, "action"), a = Object.hasOwn(ACTIONS, name) ? ACTIONS[name as keyof typeof ACTIONS] as unknown as Action<unknown> : undefined;
    if (!a) throw new BadRequest("There is no such thing to do.", 404);
    const x = parse(z.strictObject({ key: z.string().uuid(), input: z.unknown(), code: z.string().max(10).optional() }), r.body);
    const input = parse(a.input, x.input), env = { b, u, key: x.key, lang: langFrom(r) ?? await show.languageOf(b, u) ?? "en" };
    return once(b, u, x.key, sha256(JSON.stringify([name, input])), async () => {
      if (await a.risky?.(env, input)) await stepUp(b, u, x.code);
      return a.run(env, input);
    });
  });

  // ----- staff pages -----
  // Lists are written down, and one record of a colleague needs a reason, as on the other customer pages.
  const listed = (b: Bank, w: { id: string }, what: string): Promise<unknown> => t.log(b, w.id, "looked at a list", what);
  t.read("online", SEE, async (b, w) => {
      const out = (await listed(b, w, "online banking"), {
    users: await many(b.pool, "select u.id, u.customer, c.name customer_name, u.name, u.role, u.status, u.login, u.locked, u.lock_why from online_user u join customer c on c.id = u.customer order by u.status = 'closed', u.id limit 200"),
    applications: await many(b.pool, "select id, kind, name, customer, amount, state, day, loan, deposit from online_apply order by state in ('approved','declined','loan'), id desc limit 100"),
  });
      await t.hide(b, w, [out.users, (x) => [x.id, x.customer], "customer_name name login lock_why"], [out.applications, (x) => [x.customer, x.deposit, x.loan], "name amount"]);
      return out;
    });
  t.read("online/apply/:id", SEE, async (b, w, { params, query }) => {
    const a = t.need(await one<{ customer: string | null }>(b.pool, "select id, kind, customer, name, born, address, phone, email, tax_last4, product, amount, months, purpose, from_account, sign_name, sign_day, sign_text, sign_text_en, sign_sha, state, note, loan, deposit, day, decided_by, decided from online_apply where id = $1", [t.skip(params["id"])]), "application");
    if (a.customer) await t.staffGate(b, w, [a.customer], query, `online application ${params["id"]}`);
    await t.log(b, w.id, "opened an online application", a.customer);
    return { ...a, papers: await many(b.pool, "select id, name, type from online_apply_paper where apply = $1 order by id", [t.skip(params["id"])]) };
  });
  t.read("online/apply-paper/:id", SEE, async (b, w, { params, query }, reply) => {
    const p = t.need(await one<{ type: string; data: Buffer; customer: string | null }>(b.pool, "select p.type, p.data, a.customer from online_apply_paper p join online_apply a on a.id = p.apply where p.id = $1", [t.skip(params["id"])]), "picture");
    if (p.customer) await t.staffGate(b, w, [p.customer], query, `picture of an online application`);
    await t.log(b, w.id, "opened a picture of an online application", p.customer);
    return reply.type(p.type).send(p.data);
  });
  t.read("messages", SEE, async (b, w) => {
      const out = (await listed(b, w, "messages of online customers"), { rows: await many(b.pool, `select u.id "user", u.name, c.id customer, c.name customer_name, m.subject, m.day, count(*) filter (where not m.from_bank and m.staff is null) over (partition by u.id) waiting
    from online_user u join customer c on c.id = u.customer join lateral (select * from online_msg x where x."user" = u.id and x.kind = 'message' order by x.id desc limit 1) m on true order by waiting desc, m.id desc limit 100`) });
      await t.hide(b, w, [out.rows, (x) => [x.user, x.customer], "name customer_name subject"]);
      return out;
    });
  t.read("messages/:id", SEE, async (b, w, { params, query }) => {
    const u = t.need(await one<{ id: string; name: string; customer: string }>(b.pool, "select id, name, customer from online_user where id = $1", [params["id"]]), "online customer");
    await t.staffGate(b, w, [u.customer], query, `messages of ${u.id}`);
    await t.log(b, w.id, "read messages", u.customer);
    return { ...u, rows: await many(b.pool, `select m.id, m.from_bank, m.kind, m.subject, m.text, m.day, s.name staff from online_msg m left join staff s on s.id = m.staff where m."user" = $1 and m.kind = 'message' order by m.id desc limit 100`, [u.id]) };
  });
}

export default area({
  id: "online",
  commands: staffCommands,
  tables: [["online_person", "id"], ["online_user", "id"], ["online_key", "\"user\", key"], ["online_session", "token_hash"], ["online_device", "\"user\", hash"], ["online_right", "\"user\", account"], ["online_business", "customer"], ["online_request", "id"], ["online_spent", "id"], ["online_deposit", "check_item"],
    ["online_msg", "id"], ["online_alert", "\"user\""], ["online_told", "key"], ["online_consent", "id"], ["online_apply", "id"], ["online_apply_paper", "id"], ["online_try", "key"]],
  sequences: ["online_person_id_seq", "online_user_no", "online_request_id_seq", "online_spent_id_seq", "online_msg_id_seq", "online_consent_id_seq", "online_apply_id_seq", "online_apply_paper_id_seq"],
  secrets: { online_apply: { tax_secret: "applicant_tax_number" } },
  // Nobody can sign in as this name: it has no password, and the sign-in of staff does not take its role.
  seed: async (q) => { await q.query("insert into staff (id, name, role) values ('online', 'Online banking', 'system') on conflict (id) do nothing"); },
  routes,
  approval: async (q, type, input) => {
    const user = input["online"];
    if (typeof user !== "string") return null;
    const u = await one<{ name: string }>(q, "select name from online_user where id = $1", [user]);
    let words = `Asked in online banking by ${u?.name ?? "a customer"} (${user}).`;
    if (type === "my.approver") words = `${await personWords(q, String(input["user"]))} ${words}`;
    if (type === "my.batch") words = `${await listWords(q, Number(input["request"]), String(input["sha"]))} ${words}`;
    return words;
  },
  night: async (c, n) => {
    const papers = await deliverPapers(c);
    await scan(c.q, n.next);
    await c.q.query("delete from online_session where expires < now()");
    await c.q.query("delete from online_try where until < now()");
    await c.q.query("delete from online_key where at < now() - interval '7 days'");
    await pictureTasks(c, n.next);
    return { onlinePapers: papers };
  },
  todo: async (q) => {
    const a = (await one<{ n: number }>(q, "select count(*) n from online_apply where state in ('sent','identity','more')"))!.n;
    const m = (await one<{ n: number }>(q, 'select count(distinct "user") n from online_msg where not from_bank and staff is null'))!.n;
    return [
      ...(a ? [{ text: `${a} online ${a === 1 ? "application waits" : "applications wait"}`, page: "online", who: [...TELLERS] }] : []),
      ...(m ? [{ text: `${m} online ${m === 1 ? "customer waits" : "customers wait"} for an answer`, page: "messages", who: [...TELLERS, "operations" as const] }] : []),
    ];
  },
  practice: { start: practice.start, day: practice.day },
});

