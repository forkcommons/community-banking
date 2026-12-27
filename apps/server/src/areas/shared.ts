// The tables and the first-page lines behind shared.ts.
import { many } from "../db.ts";
import type { Role } from "../define.ts";
import { area } from "../registry.ts";
import { notBlocked } from "../shared.ts";

export default area({
  id: "shared",
  tables: [["task", "id"], ["letter", "id"], ["document", "id"], ["block", "id"]],
  sequences: ["task_id_seq", "letter_id_seq", "document_id_seq", "block_id_seq"],
  look: async (c, x) => { if (x.what === "in" || x.what === "out") await notBlocked(c, x.deposit.id, x.what); },
  // One line for each kind of open work, with the first due day.
  todo: async (q, day) => (await many<{ text: string; page: string; about: string | null; of: string[]; who: Role; due: string | null; n: number }>(q, "select text, page, who, min(about) about, array_remove(array_agg(about) || array_agg(array_to_string(whose, ' ')), null) \"of\", min(due) due, count(*) n from task where done is null group by text, page, who order by min(due) nulls last, text"))
    .map((t) => ({ text: `${t.text}${t.n > 1 ? ` (${t.n})` : ""}${t.due ? `. Due ${t.due}${t.due < day ? ", late" : ""}` : ""}`, page: t.page, ...(t.n === 1 && t.about ? { id: t.about } : {}), bad: !!t.due && t.due < day, of: t.of.flatMap((x) => x.split(" ")), who: (t.page === "cases" ? [t.who] : [t.who, "auditor"]) as Role[] })),
});
