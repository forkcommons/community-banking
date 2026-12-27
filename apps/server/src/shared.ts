// Services that every area can use. Each one takes the open work (Ctx), so it is kept or lost together with the rest of the command.
import { RuleError } from "@cb/engine";
import type { Day } from "@cb/engine";
import { one } from "./db.ts";
import type { Role } from "./define.ts";
import type { Ctx } from "./ledger.ts";
import { sha256 } from "./secrets.ts";

const by = (c: Ctx): string | null => (c.staff === "system" ? null : c.staff);

/** The record numbers of an item: the ones given, and each number like A-00012 that stands in its words. */
export const whose = (given: unknown[], ...words: (string | null | undefined)[]): string[] =>
  [...new Set([...given.filter((x) => x !== null && x !== undefined && x !== "").map(String), ...words.flatMap((w) => w?.match(/(?<![A-Za-z0-9])[A-Z]{1,3}-\d+/g) ?? [])])];
/** For an insert: the numbers in $n, with the number of an account turned into its record number. */
export const WHOSE_SQL = (n: number): string => `coalesce((select array_agg(distinct coalesce(d.id, x.n)) from unnest($${n}::text[]) x(n) left join deposit d on d.number = x.n), '{}')`;

export interface Task { area: string; text: string; due?: Day | null; who: Role; page: string; about?: string | null; /** Records that the words are about and do not name. */ whose?: unknown[] }
/** Work with a clock. It shows on the first page of that job until `finishTask`. The same area and `about` never has two open tasks with one text. */
export async function addTask(c: Ctx, t: Task): Promise<void> {
  await c.q.query(`insert into task (area, text, due, who, page, about, made, whose) select $1,$2,$3,$4,$5,$6,$7,${WHOSE_SQL(8)} where not exists (select 1 from task where area = $1 and text = $2 and about is not distinct from $6 and done is null)`, [t.area, t.text, t.due ?? null, t.who, t.page, t.about ?? null, c.day, whose(t.whose ?? [], t.text, t.about)]);
}
export async function finishTask(c: Ctx, area: string, about: string): Promise<number> { return (await c.q.query("update task set done = $3, done_by = $4 where area = $1 and about = $2 and done is null", [area, about, c.day, by(c)])).rowCount ?? 0; }

export interface Letter { customer: string | null; kind: string; title: string; about?: string | null; /** Each text is one paragraph. */ body: string[] }
/** Writes a letter. It waits on the Letters page until a person sends it. Gives its number. */
export async function addLetter(c: Ctx, l: Letter): Promise<number> {
  return (await one<{ id: number }>(c.q, "insert into letter (customer, about, kind, title, body, day, made_by) values ($1,$2,$3,$4,$5,$6,$7) returning id", [l.customer, l.about ?? null, l.kind, l.title, l.body.join("\n\n"), c.day, by(c)]))!.id;
}
export async function sendLetter(c: Ctx, id: number, way: "mail" | "online" | "window"): Promise<void> {
  if (!(await c.q.query("update letter set sent = $2, way = $3 where id = $1 and sent is null", [id, c.day, way])).rowCount) throw new RuleError("There is no such letter, or it went out already.");
}

const TYPES = ["application/pdf", "image/png", "image/jpeg", "text/plain"];
/** Keeps a paper or a picture. `data` is base64. Gives its number. */
export async function addDocument(c: Ctx, d: { customer: string | null; about?: string | null; name: string; type: string; data: string; keepUntil?: Day | null }): Promise<number> {
  if (!TYPES.includes(d.type)) throw new RuleError("Only PDF, PNG, JPEG and plain text can be kept.");
  const data = Buffer.from(d.data, "base64");
  if (!data.length || data.length > 4_000_000) throw new RuleError("The file is empty, or larger than 4 MB.");
  return (await one<{ id: number }>(c.q, "insert into document (customer, about, name, type, size, sha256, data, day, keep_until, made_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id", [d.customer, d.about ?? null, d.name, d.type, data.length, sha256(data), data, c.day, d.keepUntil ?? null, by(c)]))!.id;
}

export interface Block { deposit: string; way: "in" | "out" | "both"; kind: string; why: string; until?: Day | null }
export async function addBlock(c: Ctx, b: Block): Promise<number> { return (await one<{ id: number }>(c.q, "insert into block (deposit, way, kind, why, from_day, until, made_by) values ($1,$2,$3,$4,$5,$6,$7) returning id", [b.deposit, b.way, b.kind, b.why, c.day, b.until ?? null, by(c)]))!.id; }
export async function liftBlock(c: Ctx, id: number): Promise<void> { if (!(await c.q.query("update block set lifted = $2, lifted_by = $3 where id = $1 and lifted is null", [id, c.day, by(c)])).rowCount) throw new RuleError("There is no such block, or it was lifted already."); }
// Only the compliance officer and the auditor may know that there is a sanctions case.
/** Why a block stops this money, or null. Work at night must ask this first, because a refusal there stops the whole close. */
export async function blockOn(c: Ctx, deposit: string, way: "in" | "out"): Promise<string | null> {
  return (await one<{ why: string }>(c.q, "select case when kind = 'sanctions' then 'Ask the compliance officer.' else why end why from block where deposit = $1 and lifted is null and (until is null or until >= $2) and way in ('both', $3) order by id limit 1", [deposit, c.day, way]))?.why ?? null;
}
/** Stops money that a block does not allow. Work of the program with `forced` does not come here. */
export async function notBlocked(c: Ctx, deposit: string, way: "in" | "out"): Promise<void> {
  const why = await blockOn(c, deposit, way);
  if (why !== null) throw new RuleError(`Account ${deposit} is blocked. ${why}`);
}
/** For practice work: only accounts without special rules or a block. The query names the account d and its product p. */
export const NORMAL = " and not exists (select 1 from product_info i where i.product = p.id and (i.ira is not null or i.trust or i.payout is not null or i.template = 'hsa')) and not exists (select 1 from block k where k.deposit = d.id and k.lifted is null) and not exists (select 1 from cust_account t where t.deposit = d.id and t.together)";
