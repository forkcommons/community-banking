// The books, the limits, the staff, the full copy and the end of the day.
import { RuleError } from "@cb/engine";
import type { Day } from "@cb/engine";
import { z } from "zod";
import { ADMIN, BOSSES, date, def, text } from "../define.ts";
import { post } from "../ledger.ts";
import { many, one } from "../db.ts";
import { closeDay } from "../close.ts";
import { hashPassword, hide, newTotpSecret } from "../secrets.ts";
import { area } from "../registry.ts";
import { noteChange } from "../limits.ts";

export default area({ id: "office", commands: {
  "books.journal": def({
    title: "Write in the books by hand", who: BOSSES, input: z.strictObject({ memo: text, lines: z.array(z.strictObject({ account: z.string(), amount: z.number().int().min(-100_000_000_000).max(100_000_000_000) })).min(2).max(20) }), second: () => "An entry by hand needs a second person.",
    run: async (c, x) => {
      for (const l of x.lines) { const g = await one<{ name: string; by_hand: boolean; active: boolean }>(c.q, "select name, by_hand, active from gl where code = $1", [l.account]); if (!g?.by_hand || !g.active) throw new RuleError(`${g?.name ?? l.account} cannot be changed by hand.`); }
      if (x.lines.reduce((t, l) => t + l.amount, 0) !== 0) throw new RuleError("The two sides do not add up to zero.");
      if (x.lines.some((l) => l.amount === 0)) throw new RuleError("An amount must not be zero.");
      if (new Set(x.lines.map((l) => l.account)).size !== x.lines.length) throw new RuleError("Use each line of the books once.");
      return { entry: await post(c, { kind: "journal", memo: x.memo }, x.lines.map((l) => [l.account, l.amount])) };
    },
  }),
  "rule.set": def({
    title: "Change a legal limit from a date", who: ADMIN, input: z.strictObject({ id: text, value: z.string().regex(/^\d{1,12}(\.\d{1,4})?$/), from: date, cite: text, url: z.url({ protocol: /^https$/ }) }), second: () => "A new legal limit needs a second person.",
    run: async (c, x) => {
      if (x.from <= c.day) throw new RuleError("A new limit must start after today. The past does not change.");
      const old = await one<{ from_day: Day; to_day: Day | null }>(c.q, "select from_day, to_day from rule where id = $1 and from_day <= $2 and (to_day is null or to_day >= $2) order by from_day desc limit 1", [x.id, x.from]);
      if (!old) throw new RuleError("There is no such limit.");
      if (old.from_day === x.from) throw new RuleError("A limit starts on that date already.");
      await c.q.query("insert into rule select id, $2::date, to_day, $3, name, plain, unit, $4, $5 from rule where id = $1 and from_day = $6", [x.id, x.from, x.value, x.cite, x.url, old.from_day]);
      await c.q.query("update rule set to_day = $2::date - 1 where id = $1 and from_day = $3", [x.id, x.from, old.from_day]);
      await noteChange(c, "legal limit", x.id, `from ${x.from}`, (await one<{ value: string }>(c.q, "select value from rule where id = $1 and from_day = $2", [x.id, old.from_day]))!.value, x.value);
      return { rule: x.id };
    },
  }),
  "staff.add": def({
    title: "Add a staff member", who: ADMIN, hide: (x) => ({ ...x, password: "(hidden)" }), input: z.strictObject({ id: z.string().regex(/^[a-z][a-z0-9.-]{1,30}$/), name: text, role: z.enum(["teller", "lender", "manager", "operations", "compliance", "auditor", "board", "admin"]), password: z.string().min(12, "Use at least 12 letters.").max(200), branch: z.string().max(10).optional() }),
    run: async (c, x) => {
      const secret = newTotpSecret();
      const r = await c.q.query("insert into staff (id, name, role, password, totp, active, must_change) values ($1,$2,$3,$4,$5,false,true) on conflict do nothing", [x.id, x.name, x.role, hashPassword(x.password), hide(secret)]);
      if (!r.rowCount) throw new RuleError("That name is taken.");
      await noteChange(c, "staff", x.id, "added as", null, x.role);
      // Every new person has a branch. With one branch there is nothing to choose. A bank that has no branch yet leaves it empty, and the staff page lists them.
      const all = (await many<{ id: string }>(c.q, "select id from branch order by id")).map((b) => b.id);
      if (x.branch && !all.includes(x.branch)) throw new RuleError("There is no branch with that number.");
      const branch = x.branch ?? (all.length === 1 ? all[0] : undefined);
      if (!branch && all.length) throw new RuleError("Choose a branch for this person.");
      if (branch) {
        await c.q.query("insert into staff_branch (staff, branch) values ($1,$2)", [x.id, branch]);
        await noteChange(c, "branch of a staff member", x.id, "branch", null, branch);
      }
      return { staff: x.id };
    },
  }),
  // One person sets the password. Another person starts the account and gets the phone code. So nobody can sign in as a person that they made up.
  "staff.start": def({
    title: "Let a new staff member start", who: ["manager", "admin"], input: z.strictObject({ staff: text }),
    run: async (c, x) => {
      const maker = await one<{ made_by: string }>(c.q, "select made_by from command where type = 'staff.add' and status = 'done' and input->>'id' = $1", [x.staff]);
      if (!maker) throw new RuleError("There is no new staff member with that name.");
      if (maker.made_by === c.staff) throw new RuleError("A second person must do this. You added this person.");
      if (!(await c.q.query("update staff set active = true, code_for = $2 where id = $1 and not active and totp_step = 0 and off is null", [x.staff, c.staff])).rowCount) throw new RuleError("This person can sign in already, or was turned off.");
      await noteChange(c, "staff", x.staff, "can sign in", "no", "yes");
      return { staff: x.staff };
    },
  }),
  "export.make": def({
    title: "Take a full copy of all data", who: ADMIN, input: z.strictObject({ why: text }), second: () => "The copy holds every tax number. It needs a second person.",
    run: async (c) => ({ ready: c.command }),
  }),
  "day.close": def({ title: "Close the day", who: BOSSES, input: z.strictObject({ day: date }), run: async (c, x) => { if (x.day !== c.day) throw new RuleError(`The bank's day is ${c.day}. It was closed already, or you have an old page.`); return closeDay(c); } }),
} });
