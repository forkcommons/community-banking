// The way out. One file holds everything, in a form that any programmer can read.
// The last line counts the rows of each table and has a fingerprint, so a lost row is found.
import { createHash } from "node:crypto";
import type pg from "pg";
import { many, one, tx } from "./db.ts";
import type { Q } from "./db.ts";
import { proof } from "./close.ts";
import "./areas/index.ts";
import { AREAS } from "./registry.ts";
import { hide, show } from "./secrets.ts";

export const FORMAT = "forkcommons-bank-copy/1";
/** Parents come before children. Sign-in sessions stay out. */
const TABLES: [string, string][] = [
  ["setting", "key"], ["staff", "id"], ["command", "made_at, key"], ["log", "id"], ["bank_day", "day"], ["close_log", "day"], ["gl", "code"], ["acct", "id"], ["entry", "id"], ["line", "entry, acct"], ["day_balance", "day, gl"],
  ["customer", "linked_to nulls first, id"], ["product", "id"], ["product_rate", "product, from_day"], ["deposit", "id"], ["deposit_term", "deposit, from_day"], ["interest_paid", "deposit, year"], ["deposit_owner", "deposit, customer"], ["hold", "id"], ["loan", "id"], ["loan_event", "loan, n"], ["loan_part", "loan, n"],
  ["bought", "id"], ["bought_history", "id"], ["notice_out", "seq"], ["notice_in", "at, id"], ["bond", "id"], ["ach_file", "id"], ["ach_item", "file, n"], ["transfer", "id"], ["rule", "id, from_day"],
  ...AREAS.flatMap((a) => a.tables ?? []),
];
/** Secret columns, and the names that they have as open text in a copy. */
export const SECRETS: Record<string, Record<string, string>> = { customer: { tax_secret: "tax_number" }, command: { secret: "open_input" } };
for (const a of AREAS) for (const [t, s] of Object.entries(a.secrets ?? {})) SECRETS[t] = { ...SECRETS[t], ...s };
const FIXED = ["entry", "line", "loan_event", ...AREAS.flatMap((a) => a.fixed ?? [])];
/** Renames each secret column and opens or hides its value. */
const turn = (table: string, row: string, out: boolean): string => {
  const s = SECRETS[table]; if (!s) return row;
  const x = JSON.parse(row) as Record<string, string | null>;
  for (const [secret, open] of Object.entries(s)) { const [from, to] = out ? [secret, open] : [open, secret], v = x[from] ?? null; delete x[from]; x[to] = v === null ? null : out ? show(v) : hide(v); }
  return JSON.stringify(x);
};
const SEQUENCES = ["customer_no", "deposit_no", "loan_no", "bought_no", "bought_history_id_seq", "entry_id_seq", "log_id_seq", "hold_id_seq", "transfer_id_seq", "ach_file_id_seq", "notice_out_seq_seq", ...AREAS.flatMap((a) => a.sequences ?? [])];
/** `tx` belongs to one database only. Passwords do not leave. */
const columns = async (q: Q, table: string): Promise<string[]> => (await many<{ c: string }>(q, "select column_name c from information_schema.columns where table_schema = 'public' and table_name = $1 and not (table_name = 'entry' and column_name = 'tx') and not (table_name = 'staff' and column_name in ('password','totp','totp_step','failed','locked_until')) and not (table_name = 'online_user' and column_name in ('password','totp','totp_step','invite_hash','invite_until','code_hash','code_until')) order by ordinal_position", [table])).map((r) => r.c);

export async function* exportAll(pool: pg.Pool): AsyncGenerator<string> {
  const q = await pool.connect();
  try {
    await q.query("begin isolation level repeatable read read only"); // one moment in time, while others work
    const hash = createHash("sha256"), counts: Record<string, number> = {};
    const out = (line: string): string => { hash.update(line + "\n"); return line + "\n"; };
    yield out(JSON.stringify({ format: FORMAT, day: (await one<{ day: string }>(q, "select day from bank_day"))!.day, money: "whole cents", ledger: "plus is debit, minus is credit" }));
    for (const [table, order] of TABLES) {
      // A letter with a sign-up code that is not used yet leaves without its words.
      const cols = (await columns(q, table)).map((c) => (table === "letter" && c === "body" ? `case when kind = 'online-code' then 'The code is not in a copy.' else body end as body`
        // The same code is in the English words of a letter in another language.
        : table === "letter_info" && (c === "en_title" || c === "en_body") ? `case when exists (select 1 from letter l where l.id = letter_info.letter and l.kind = 'online-code') and ${c} is not null then 'The code is not in a copy.' else ${c} end as ${c}` : `"${c}"`)).join(",");
      // Sign-in sessions of customers stay out, like those of staff.
      await q.query(`declare rows no scroll cursor for select row_to_json(x)::text r from (select ${cols} from ${table} ${table === "online_session" ? "where false " : ""}order by ${order}) x`);
      counts[table] = 0;
      for (;;) {
        const rows = await many<{ r: string }>(q, `fetch ${table === "document" ? 10 : 2000} from rows`);
        if (!rows.length) break;
        counts[table] += rows.length;
        let chunk = "";
        for (const { r } of rows) {
          chunk += out(`{"table":"${table}","row":${turn(table, r, true)}}`);
        }
        yield chunk;
      }
      await q.query("close rows");
    }
    const seq: Record<string, number> = {};
    for (const s of SEQUENCES) seq[s] = (await one<{ n: number }>(q, `select case when is_called then last_value else 0 end n from ${s}`))!.n;
    yield JSON.stringify({ end: true, counts, next: seq, sha256: hash.digest("hex") }) + "\n";
    await q.query("commit");
  } finally { q.release(true); }
}

async function* split(chunks: AsyncIterable<string | Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let rest = "";
  for await (const c of chunks) { const parts = (rest + (typeof c === "string" ? c : decoder.decode(c, { stream: true }))).split("\n"); rest = parts.pop()!; yield* parts; }
  yield rest + decoder.decode();
}
type End = { end?: true; counts: Record<string, number>; next: Record<string, number>; sha256: string };
/** Loads a copy into a new, empty database. It checks the fingerprint, the counts and the books before it keeps anything. */
export async function importAll(pool: pg.Pool, copy: AsyncIterable<string | Uint8Array>): Promise<Record<string, number>> {
  return tx(pool, async (q) => {
    if ((await one<{ n: number }>(q, "select (select count(*) from gl) + (select count(*) from setting) n"))!.n > 0) throw new Error("This database is not empty.");
    for (const t of FIXED) await q.query(`alter table ${t} disable trigger user`);
    const hash = createHash("sha256"), counts: Record<string, number> = {}, cols = new Map<string, string>();
    let last = "", table = "", batch: string[] = [], size = 0, end: End | null = null;
    const flush = async (): Promise<void> => {
      if (!batch.length) return;
      const c = cols.get(table)!;
      await q.query(`insert into public.${table} (${c}) overriding system value select ${c} from json_populate_recordset(null::public.${table}, $1::json)`, [`[${batch.join(",")}]`]);
      batch = []; size = 0;
    };
    for await (const line of split(copy)) {
      if (line === "") continue;
      if (end) throw new Error("There is something after the end of the copy.");
      if (last === "") { if ((JSON.parse(line) as { format?: string }).format !== FORMAT) throw new Error("This is not a copy that we can read."); last = "head"; hash.update(line + "\n"); continue; }
      const m = /^\{"table":"([a-z_]+)","row":(.*)\}$/s.exec(line);
      if (!m) { const e = JSON.parse(line) as End; if (!e.end) throw new Error("There is a line that we do not know."); end = e; continue; }
      hash.update(line + "\n");
      const name = m[1]!; let row = m[2]!;
      if (name !== table) { await flush(); table = name; if (!TABLES.some(([t]) => t === name)) throw new Error(`There is no table ${name}.`); if (!cols.has(name)) cols.set(name, (await columns(q, name)).map((c) => `"${c}"`).join(",")); }
      row = turn(name, row, false);
      counts[name] = (counts[name] ?? 0) + 1;
      size += row.length;
      if (batch.push(row) === 1000 || size > 20_000_000) await flush();
    }
    await flush();
    if (!end) throw new Error("The copy is cut off.");
    if (hash.digest("hex") !== end.sha256) throw new Error("The copy was changed or damaged.");
    for (const [t, n] of Object.entries(end.counts)) if ((counts[t] ?? 0) !== n) throw new Error(`${t}: ${counts[t] ?? 0} rows came in, but the copy says ${n}.`);
    for (const s of SEQUENCES) { const n = end.next[s] ?? 0; if (n > 0) await q.query("select setval($1::regclass, $2)", [s, n]); }
    for (const t of FIXED) await q.query(`alter table ${t} enable trigger user`);
    const wrong = await proof(q, true);
    if (wrong.length) throw new Error(`The books in the copy do not match. ${wrong.join(" ")}`);
    return counts;
  });
}
