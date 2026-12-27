// The daily list of changed details, for settings that a command changes without writing the list itself.
// Before the command runs we read what is there. After it works we read again, and write each difference.
// So a new setting command needs one entry here, or a reason in the test for why it needs none.
import { usd } from "@cb/engine";
import { REVIEW_LIMIT_KEY } from "./areas/loancare/common.ts";
import { one } from "./db.ts";
import type { Q } from "./db.ts";
import type { Ctx } from "./ledger.ts";
import { noteChange } from "./limits.ts";

type Input = Record<string, unknown>;
type Row = Record<string, unknown>;
interface Watch {
  what: string;
  /** Whose setting it is: an account, a card, a kind of account. */
  id: (x: Input) => string;
  /** The same, for a command that names a row and not the account or customer it belongs to. */
  who?: (c: Ctx, x: Input) => Promise<string>;
  /** Reads the setting now, as one JSON object in a column `r`. */
  read?: (c: Ctx, x: Input) => Promise<Row | null>;
  /** For a change that does not show in the tables yet, such as one for a later day: the lines to write when the command works. */
  plan?: (c: Ctx, x: Input) => Promise<[field: string, old: unknown, next: unknown][]>;
}

const row = async (c: Ctx, sql: string, ...p: unknown[]): Promise<Row | null> => (await one<{ r: Row | null }>(c.q, sql, p))?.r ?? null;
/** Fields that are cents. */
const MONEY = new Set(["atm", "shop", "online", "od_limit", "stop_fee", "return_fee", "checkbook_fee", "picture_limit_day", "picture_limit_item", "target", "two_above", "limit_atm", "limit_shop", "limit_online", "vault_limit", "over_short_sign", "drawer_limit", "new_payee_limit", "loan review limit", "limit", "amount", "minOpen", "minKeep", "file limit", "day limit", "signer limit", "min_balance", "min_open", "value last year"]);
const SKIP = new Set(["id", "key", "one", "deposit", "product", "loan", "line", "customer", "day", "set_day", "made_by", "paper_by", "paper_day", "student_by", "student_day", "start_rate", "next_change", "told_first", "pending", "card"]);
const show = (field: string, v: unknown): string | null => {
  if (v === null || v === undefined || v === "") return null;
  if (MONEY.has(field) && !Number.isNaN(Number(v))) return usd(Number(v));
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (field === "tin") return `ends in ${String(v).slice(-4)}`;
  return (typeof v === "object" ? JSON.stringify(v) : String(v)).slice(0, 500);
};
const words = (k: string): string => k.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();

const settingValue = (key: string, label: string): Watch["read"] => (c) => row(c, "select jsonb_build_object($2::text, value) r from setting where key = $1", key, label);
const assumption = (name: string): Watch => ({ what: "assumption", id: () => name, read: (c) => row(c, "select value r from risk_assumption where name = $1 order by id desc limit 1", name) });
const lineState = (what: string): Watch => ({ what, id: (x) => String(x["line"]), read: (c, x) => row(c, "select jsonb_build_object('limit', state->'limit', 'rate', state->'rate', 'frozen', state->'frozen', 'status', status) r from credit_line where id = $1", x["line"]) });
const loanRate = async (c: Ctx, loan: unknown): Promise<Row | null> => row(c, "select jsonb_build_object('rate', state->>'rate') r from loan where id = $1 union all select jsonb_build_object('rate', state->>'rate') from credit_line where id = $1", loan);

// Who may act for a customer, or open, or decide. Each reader gives one line of text, so the list shows old and new.
const list = (what: string, field: string, id: (x: Input) => string, sql: string, key: string): Watch => ({ what, id, read: (c, x) => row(c, `select jsonb_build_object('${field}', (${sql})) r`, x[key]) });
const OWNERS = "select string_agg(customer || ' ' || role, ', ' order by customer) from deposit_owner where deposit = $1";
const ownersOf = list("owners of an account", "owners", (x) => String(x["deposit"]), OWNERS, "deposit");
const SIGNERS = "select string_agg(name || ' up to ' || to_char(limit_amount / 100.0, 'FM999999999990.00'), ', ' order by id) from signer where active and deposit = ";
const ACTORS = "select string_agg(agent || ' as ' || role || ', may ' || may, ', ' order by id) from cust_actor where ended is null and customer = ";
const actors: Watch = list("people who act for a customer", "who may act", (x) => String(x["customer"]), `${ACTORS}$1`, "customer");
const onlineUser: Watch = list("may act online", "online banking", (x) => String(x["user"]), "select case when status = 'closed' then 'closed' when locked is not null then 'locked' else status end from online_user where id = $1", "user");

const escrowBill: Watch = { what: "escrow bill", id: (x) => `bill ${String(x["item"])}`, read: (c, x) => row(c, "select jsonb_build_object('what', what, 'payee', payee, 'amount', amount, 'due', due, 'on', active) r from escrow_item where id = $1", x["item"]) };
const exempt: Watch = { what: "excused from large cash reports", id: (x) => String(x["customer"]), read: (c, x) => row(c, "select jsonb_build_object('excused', active) r from exempt where customer = $1", x["customer"]) };

export const WATCHED: Record<string, Watch> = {
  "alert.settings": { what: "alert rule", id: (x) => String(x["rule"]), read: (c, x) => row(c, "select coalesce(settings, '{}') || jsonb_build_object('on', on_off) r from alert_rule where id = $1", x["rule"]) },
  "sanctions.threshold": { what: "name match score", id: () => "bank", read: (c) => row(c, "select jsonb_build_object('score', value) r from crime_setting where key = 'sanctions_threshold'") },
  // The late fee of the safe boxes is written by the command itself.
  "cash.setting": { what: "cash limit", id: () => "bank", read: (c, x) => (x["name"] === "box_late_fee" ? Promise.resolve(null) : row(c, "select jsonb_build_object(name, cents) r from cash_setting where name = $1", x["name"])) },
  "card.limits": { what: "card limit", id: (x) => String(x["card"]), read: (c, x) => row(c, "select jsonb_build_object('limit_atm', limit_atm, 'limit_shop', limit_shop, 'limit_online', limit_online) r from card where id = $1", x["card"]) },
  "card.top": { what: "card limit top", id: () => "bank", read: (c) => row(c, "select value r from setting where key = 'card_top'") },
  // The three fees are written by the command itself.
  "check.setting": { what: "check setting", id: () => "checks", read: (c) => row(c, "select jsonb_build_object('match_hour', match_hour, 'picture_limit_day', picture_limit_day, 'picture_limit_item', picture_limit_item) r from check_setting where one") },
  "product.make": { what: "account kind", id: (x) => String(x["id"]), read: (c, x) => row(c, "select to_jsonb(p) - 'id' r from product p where id = $1", x["id"]) },
  "product.change": {
    what: "account kind", id: (x) => String(x["product"]),
    plan: async (c, x) => {
      const old = await row(c, `select jsonb_build_object('name', p.name, 'minOpen', p.min_open, 'minKeep', p.min_balance, 'penaltyDays', p.penalty_days, 'months', p.months, 'active', p.active, 'who', i.who, 'ageUnder', i.age_under) r
        from product p left join product_info i on i.product = p.id where p.id = $1`, x["product"]);
      return Object.entries(x).filter(([k, v]) => k !== "product" && k !== "from" && v !== undefined).map(([k, v]) => [`${k}, from ${String(x["from"])}`, show(k, old?.[k]), show(k, v)]);
    },
  },
  "product.tiers": {
    what: "rate steps by balance", id: (x) => String(x["product"]),
    plan: async (c, x) => {
      const steps = (way: unknown, t: { floor: number; rate: string }[]): string => `${String(way)}: ${t.map((s) => `${usd(s.floor)} ${Number(s.rate)}%`).join(", ")}`;
      const old = await row(c, `select jsonb_build_object('way', min(way), 'tiers', jsonb_agg(jsonb_build_object('floor', floor, 'rate', rate::text) order by floor)) r from rate_tier
        where product = $1 and from_day = (select max(from_day) from rate_tier where product = $1) having count(*) > 0`, x["product"]);
      return [[`steps, from ${String(x["from"])}`, old ? steps(old["way"], old["tiers"] as { floor: number; rate: string }[]) : null, steps(x["way"], x["tiers"] as { floor: number; rate: string }[])]];
    },
  },
  "overdraft.set": { what: "overdraft limit", id: (x) => String(x["deposit"]), read: (c, x) => row(c, "select jsonb_build_object('od_limit', od_limit) r from deposit where id = $1", x["deposit"]) },
  "pay.setting": { what: "payment limit", id: () => "bank", read: (c, x) => row(c, "select jsonb_build_object(key, cents) r from pay_setting where key = $1", x["key"]) },
  "company.add": { what: "company that sends files", id: (x) => `${String(x["name"])}, account ${String(x["deposit"])}`, plan: async (_c, x) => [["file limit", null, show("file limit", x["fileLimit"])], ["day limit", null, show("day limit", x["dayLimit"])], ["may pay", null, show("", x["pays"])], ["may collect", null, show("", x["collects"])]] },
  "company.stop": { what: "company that sends files", id: (x) => `company ${String(x["company"])}`, read: (c, x) => row(c, "select jsonb_build_object('stopped', stopped) r from ach_company where id = $1", x["company"]) },
  "account.flag": { what: "account setting", id: (x) => String(x["deposit"]), read: (c, x) => row(c, "select jsonb_build_object('paper statements', paper, 'student', student) r from account_flag where deposit = $1", x["deposit"]) },
  "signer.two": { what: "when two must sign", id: (x) => String(x["deposit"]), read: (c, x) => row(c, "select jsonb_build_object('two_above', two_above) r from sign_rule where deposit = $1", x["deposit"]) },
  "signer.add": list("signers of an account", "signers", (x) => String(x["deposit"]), `${SIGNERS}$1`, "deposit"),
  "signer.remove": {
    ...list("signers of an account", "signers", (x) => `signer ${String(x["signer"])}`, `${SIGNERS}(select deposit from signer where id = $1)`, "signer"),
    who: async (c, x) => (await one<{ deposit: string }>(c.q, "select deposit from signer where id = $1", [x["signer"]]))?.deposit ?? `signer ${String(x["signer"])}`,
  },
  "deposit.owner": ownersOf, "owner.remove": ownersOf,
  "death.joint": list("owners of an account", "owner and other names", (x) => String(x["deposit"]), `select d.customer || ' first' || coalesce(', ' || (${OWNERS}), '') from deposit d where d.id = $1`, "deposit"),
  "death.estate": list("owners of an account", "accounts held", (x) => String(x["customer"]), "select string_agg(id, ', ' order by id) from deposit where customer = $1", "customer"),
  "actor.add": actors, "death.report": actors, "death.wrong": actors,
  "actor.end": {
    ...list("people who act for a customer", "who may act", (x) => `actor ${String(x["actor"])}`, `${ACTORS}(select customer from cust_actor where id = $1)`, "actor"),
    who: async (c, x) => (await one<{ customer: string }>(c.q, "select customer from cust_actor where id = $1", [x["actor"]]))?.customer ?? `actor ${String(x["actor"])}`,
  },
  "account.card": list("signature card", "paper number", (x) => String(x["deposit"]), "select card::text from cust_account where deposit = $1", "deposit"),
  "company.owners": list("owners of a company", "owners and control person", (x) => String(x["customer"]), "select string_agg(o.name || ' ' || o.percent || '%' || case when o.control then ', runs it' else '' end, '; ' order by o.n) from cust_owner o where o.cert = (select max(id) from cust_cert where customer = $1)", "customer"),
  "box.rentout": list("safe box", "who may open", (x) => String(x["box"]), "select string_agg(customer, ', ' order by customer) from box_renter where box = $1", "box"),
  "online.invite": { what: "may act online", id: (x) => String(x["customer"]), plan: async (_c, x) => [["online banking given to", null, x["name"] ?? "the customer"]] },
  "online.lock": onlineUser, "online.unlock": onlineUser, "online.close": onlineUser,
  "key.give": { what: "keys and codes", id: (x) => String(x["holder"]), plan: async (_c, x) => [[`${String(x["kind"])} ${String(x["name"])}`, null, "given"]] },
  "key.back": { what: "keys and codes", id: (x) => `key ${String(x["id"])}`, read: (c, x) => row(c, "select jsonb_build_object(kind || ' ' || name, case when returned is null then 'held by ' || holder else 'given back' end) r from house_key where id = $1", x["id"]) },
  "member.add": { what: "board or committee", id: (x) => String(x["body"]), plan: async (_c, x) => [["member", null, x["staff"] ?? x["name"]]] },
  "volunteer.add": { what: "volunteer", id: (x) => String(x["name"]), plan: async (_c, x) => [["role", null, x["role"]]] },
  "volunteer.end": { what: "volunteer", id: (x) => `volunteer ${String(x["volunteer"])}`, plan: async (_c, x) => [["last day", null, x["until"]]] },
  "sweep.set": { what: "nightly move", id: (x) => String(x["deposit"]), read: (c, x) => row(c, "select to_jsonb(s) r from sweep s where deposit = $1", x["deposit"]) },
  "sweep.off": { what: "nightly move", id: (x) => String(x["deposit"]), read: (c, x) => row(c, "select to_jsonb(s) r from sweep s where deposit = $1", x["deposit"]) },
  "club.target": { what: "club account payout", id: (x) => String(x["deposit"]), read: (c, x) => row(c, "select to_jsonb(l) r from club_link l where deposit = $1", x["deposit"]) },
  "ira.setup": { what: "retirement account", id: (x) => String(x["deposit"]), read: (c, x) => row(c, "select jsonb_build_object('tax held percent', withhold, 'paid to', payout_to, 'value last year', prior_value) r from ira where deposit = $1", x["deposit"]) },
  "account.rights": { what: "how owners may act", id: (x) => String(x["deposit"]), read: (c, x) => row(c, "select jsonb_build_object('together', together) r from cust_account where deposit = $1", x["deposit"]) },
  "account.retirement": { what: "retirement mark", id: (x) => String(x["deposit"]), read: (c, x) => row(c, "select jsonb_build_object('retirement', retirement) r from cust_account where deposit = $1", x["deposit"]) },
  "match.choice": { what: "standing choice for a check not on a business list", id: (x) => String(x["deposit"]), read: (c, x) => row(c, "select jsonb_build_object('choice', choice) r from check_choice where deposit = $1", x["deposit"]) },
  "line.limit": lineState("credit line"), "line.rate": lineState("credit line"), "line.freeze": lineState("credit line"), "line.cancel": lineState("credit line"),
  "loan.service-rate": { what: "loan rate", id: (x) => String(x["loan"]), read: (c, x) => loanRate(c, x["loan"]) },
  "part.rate.answer": { what: "loan rate", id: (x) => `wish ${String(x["offer"])}`, read: (c, x) => row(c, "select jsonb_build_object('rate', l.state->>'rate') r from rate_offer o join loan l on l.id = o.loan where o.id = $1", x["offer"]) },
  "loan.float": { what: "rate that follows a public rate", id: (x) => String(x["loan"]), read: (c, x) => row(c, "select to_jsonb(f) r from loan_float f where loan = $1", x["loan"]) },
  "loan.autopay": { what: "automatic payment", id: (x) => String(x["loan"]), read: (c, x) => row(c, "select jsonb_build_object('from account', autopay) r from loan where id = $1", x["loan"]) },
  "bill.set": { what: "loan bill", id: (x) => String(x["loan"]), read: (c, x) => row(c, "select jsonb_build_object('days before', bill_days) r from loan_opt where loan = $1", x["loan"]) },
  "grade.limit": { what: "loan review", id: () => "bank", read: settingValue(REVIEW_LIMIT_KEY, "loan review limit") },
  "risk.limits": assumption("limits"), "rate.assume": assumption("rate"), "cash.assume": assumption("cash"), "cecl.assume": assumption("cecl"), "cecl.draw": assumption("draw"),
  "cecl.group": { what: "bad-loan group", id: (x) => String(x["id"]), read: (c, x) => row(c, "select to_jsonb(g) - 'reason' r from cecl_group g where id = $1", x["id"]) },
  "cecl.method": { what: "bad-loan method", id: () => "bank", read: settingValue("reserve.method", "method") },
  "safety.set": { what: "safety watch", id: () => "bank", read: (c, x) => row(c, "select jsonb_build_object(key, value) r from house_set where key = $1", x["key"]) },
  "hmda.setup": { what: "home loan data file", id: () => "bank", read: (c) => row(c, "select jsonb_object_agg(substr(key, 6), value) r from setting where key like 'hmda.%'") },
  "shares.total": { what: "owners' shares", id: () => "bank", read: (c) => row(c, "select jsonb_build_object('total', total) r from share_total where one") },
  "membership.set": { what: "field of membership", id: () => "bank", read: (c) => row(c, "select jsonb_build_object('words', text) r from membership where one") },
  "budget.set": { what: "budget", id: (x) => `line ${String(x["line"])}`, plan: async (c, x) => [[`${String(x["month"])}, ${String(x["months"])} month(s)`, show("amount", (await one<{ amount: number }>(c.q, "select amount from budget where line = $1 and month = $2", [x["line"], x["month"]]))?.amount), show("amount", x["amount"])]] },
  "line.set": { what: "line of the books", id: (x) => String(x["code"]), read: (c, x) => row(c, "select jsonb_build_object('on', active) r from gl where code = $1", x["code"]) },
  "home.place": { what: "place of a home loan", id: (x) => String(x["loan"]), read: (c, x) => row(c, "select jsonb_build_object('place', case place when 1 then 'first' else 'junior' end) r from home_place where id = $1", x["loan"]) },
  "moving.map": { what: "old system column", id: (x) => String(x["file"]), plan: async (c, x) => [[String(x["ours"]), (await one<{ theirs: string }>(c.q, "select theirs from moving_map where file = $1 and ours = $2", [x["file"], x["ours"]]))?.theirs, x["theirs"]]] },
  "letter.settings": { what: "letter setting", id: () => "bank", read: (c, x) => row(c, "select jsonb_object_agg(key, value) r from letter_setting where key = any($1)", Object.keys(x)) },
  "letter.template": { what: "letter lines", id: (x) => `${String(x["kind"])} (${String(x["lang"])})`, read: (c, x) => row(c, "select jsonb_build_object('opening', opening, 'closing', closing) r from letter_template where kind = $1 and lang = $2 order by version desc limit 1", x["kind"], x["lang"]) },
  "app.require": { what: "rule of the house", id: () => "loans", read: settingValue("underwriting", "numbers before a yes") },
  "escrow.item": { what: "escrow bill", id: (x) => String(x["escrow"]), plan: async (_c, x) => [["what", null, x["what"]], ["payee", null, x["payee"]], ["amount", null, show("amount", x["amount"])], ["due", null, x["due"]]] },
  "escrow.item.edit": escrowBill, "escrow.item.end": escrowBill,
  "branch.head": { what: "head office", id: () => "bank", read: (c) => row(c, "select jsonb_build_object('branch', head_office()) r") },
  "branch.staff": { what: "branch of a staff member", id: (x) => String(x["staff"]), read: (c, x) => row(c, "select jsonb_build_object('branch', branch) r from staff_branch where staff = $1", x["staff"]) },
  "branch.customer": { what: "home branch", id: (x) => String(x["customer"]), read: (c, x) => row(c, "select jsonb_build_object('branch', branch) r from customer_branch where customer = $1", x["customer"]) },
  "branch.account": { what: "home branch", id: (x) => String(x["deposit"]), read: (c, x) => row(c, "select jsonb_build_object('branch', branch) r from deposit_branch where deposit = $1", x["deposit"]) },
  "branch.loan": { what: "home branch", id: (x) => String(x["loan"]), read: (c, x) => row(c, "select jsonb_build_object('branch', branch) r from loan_branch where acct = $1", x["loan"]) },
  "customer.link": { what: "customers counted together", id: (x) => String(x["customer"]), read: (c, x) => row(c, "select jsonb_build_object('counted with', linked_to) r from customer where id = $1", x["customer"]) },
  "customer.unlink": { what: "customers counted together", id: (x) => String(x["customer"]), read: (c, x) => row(c, "select jsonb_build_object('counted with', linked_to) r from customer where id = $1", x["customer"]) },
  "my.approver": { what: "may say yes online", id: (x) => String(x["user"]), read: (c, x) => row(c, "select jsonb_build_object('checked by the bank', checked) r from online_user where id = $1", x["user"]) },
  "community.income": { what: "borrower income level", id: (x) => String(x["customer"]), read: (c, x) => row(c, "select jsonb_build_object('income level', income, 'yearly sales', revenue) r from community_income where customer = $1", x["customer"]) },
  "exempt.add": exempt, "exempt.review": exempt,
  // Staff pay is kept from the log, so the amount is not written here either.
  "payroll.person.ok": {
    what: "staff pay", id: (x) => `change ${String(x["request"])}`,
    plan: async (c, x) => {
      const r = await one<{ job: string; title: string; yearly: number; held: string; old_title: string | null; old_yearly: number | null; old_held: string | null }>(c.q, "select r.job, r.title, r.yearly, r.held_percent::text held, p.title old_title, p.yearly old_yearly, p.held_percent::text old_held from pay_request r left join payee_staff p on p.id = r.job where r.id = $1", [x["request"]]);
      if (!r) return [];
      return [[`${r.job} job`, r.old_title, r.title], [`${r.job} yearly pay`, r.old_yearly === null ? null : "(hidden)", r.old_yearly === r.yearly ? "(hidden)" : "new amount (hidden)"], [`${r.job} held percent`, r.old_held, r.held]];
    },
  },
  "letter.prefs": { what: "letter choice", id: (x) => String(x["customer"]), read: (c, x) => row(c, "select to_jsonb(p) r from letter_pref p where customer = $1", x["customer"]) },
};

/** A limit or a language that a customer changes in online banking, without a bank command. Nobody at the bank did it, so no names. */
export const onlineChange = async (q: Q, id: string, field: string, old: string | null, next: string | null, what = "online limit"): Promise<void> => {
  if (old !== next) await q.query("insert into change (what, id, field, old, new, day) values ($5, $1, $2, $3, $4, (select day from bank_day))", [id, field, old, next, what]);
};

/** Call before the command runs. What it gives back is called after the command worked. */
export async function watch(c: Ctx, type: string, input: object): Promise<() => Promise<void>> {
  const w = Object.hasOwn(WATCHED, type) ? WATCHED[type]! : null;
  if (!w) return async () => {};
  const x = input as Input, id = w.who ? await w.who(c, x) : w.id(x);
  if (w.plan) { const lines = await w.plan(c, x); return async () => { for (const [field, old, next] of lines) await noteChange(c, w.what, id, field, old, next); }; }
  const before = await w.read!(c, x);
  return async () => {
    const after = await w.read!(c, x);
    for (const k of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) if (!SKIP.has(k)) await noteChange(c, w.what, id, words(k), show(k, before?.[k]), show(k, after?.[k]));
  };
}
