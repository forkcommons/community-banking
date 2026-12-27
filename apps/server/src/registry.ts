// An area is one part of the work of a bank, such as cards or crime checks. Each area has its own files.
// The core does not know what the areas do. It only calls them at fixed moments.
import type { Hide } from "./limits.ts";
import type { Cents, Day, Finding } from "@cb/engine";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Bank, Q } from "./db.ts";
import type { Commands, Role } from "./define.ts";
import type { Ctx, DepositRow } from "./ledger.ts";
import type { Report } from "./reports.ts";

export interface Who { id: string; name: string; role: Role }
/** Before something happens, each area may look at it. An area stops it with a RuleError. */
export type Look =
  | { what: "customer"; name: string; customer: string; kind?: string; born?: string | null; address?: string | null } // a new customer, or a new name
  | { what: "open"; customer: string; product: string }            // a new account or loan
  | { what: "in" | "out"; deposit: DepositRow; amount: Cents; kind: string; cash?: boolean; customer?: string | null } // money comes into, or leaves, a customer's account
  | { what: "loan"; loan: string }                                   // money moves on a loan
  | { what: "cash"; acct: string; amount: Cents; way: "in" | "out"; kind: string } // paper money moves into, or out of, a cash account
  | { what: "payee"; name: string; amount: Cents; kind: string; customer: string | null; routing?: string; account?: string }; // someone outside gets or sends money
export interface Night { next: Day; monthEnd: boolean; yearEnd: boolean; businessDay: boolean }
/** What a loan or line asks for, for the legal tests. A new loan gives its own amount and fees; a new line gives `line`. */
export interface LoanLook { customer: string; ownPart: Cents; rate: string; id?: string; count?: number; amount?: Cents; fee?: Cents; lateFee?: Cents; rateOnly?: boolean; line?: { kind: string; months: number; lateFee: Cents } }
export interface Ask { params: Record<string, string>; query: Record<string, string | undefined> }
/** What a read handler can use. `log` writes in the record of looks: every page that shows customers must use it. */
export interface Tools {
  read: (path: string, who: Role[] | "all", work: (b: Bank, w: Who, r: Ask, reply: FastifyReply) => Promise<unknown>) => void;
  log: (b: Bank, staff: string | null, what: string, about?: string | null) => Promise<unknown>;
  today: (b: Bank) => Promise<Day>;
  need: <T>(x: T | undefined, what: string) => T;
  like: (s: string | undefined) => string;
  skip: (s: string | undefined) => number;
  dates: (b: Bank, x: Record<string, string | undefined>) => Promise<[Day, Day]>;
  PAGE: number;
  /** Cookies go only over a protected line. */
  secure: boolean;
  /** Stops a teller or a lender who opens a record of a colleague without a reason. The reason is kept. */
  staffGate: (b: Bank, w: Who, customers: string[], query: Record<string, string | undefined>, what: string) => Promise<void>;
  /** For a teller or lender, replaces the named fields in the rows of colleagues. Every list read calls it. */
  hide: (b: Bank, w: Who, ...lists: Hide[]) => Promise<void>;
  /** The customer records that a search must not find for this person: the colleagues', for a teller or lender. */
  hidden: (b: Bank, w: Who) => Promise<string[]>;
}
export interface PracticeKit {
  b: Bank; day: Day;
  dice: { next: () => number; pick: <T>(xs: readonly T[]) => T; int: (a: number, b: number) => number };
  /** Someone asks. If it needs a second person, a manager says yes. With `must` false, a refusal gives null. */
  act: (who: string, type: string, input: object, must?: boolean) => Promise<Record<string, unknown> | null>;
  /** The same, but nobody answers, so that it waits. */
  ask: (who: string, type: string, input: object) => Promise<void>;
}
export interface Area {
  id: string;
  commands?: Commands;
  /** Tables for the full copy, parents before children, with the order of their rows. Tables are in schema/NN-<id>.sql. */
  tables?: [table: string, order: string][];
  sequences?: string[];
  /** Columns that hold a secret made with hide(). In a copy they are open text with the new name. */
  secrets?: Record<string, Record<string, string>>;
  /** Tables with triggers that must rest while a copy comes in. */
  fixed?: string[];
  reads?: (t: Tools) => void;
  /** Web addresses that are not simple reads, such as sign-in for customers. */
  routes?: (app: FastifyInstance, banks: ReadonlyMap<string, Bank>, t: Tools) => void;
  /** A report that a teller or lender can open hides colleagues (`own` in what it gives), or says in `nobody` why it shows no person. */
  reports?: Record<string, { title: string; who?: Role[]; nobody?: string; run: (q: Q, bank: Bank, from: Day, to: Day) => Promise<Report> }>;
  look?: (c: Ctx, x: Look) => Promise<void>;
  /** Runs after a refusal that carried a Hold, outside the rolled-back part of the action. */
  held?: (c: Ctx, data: unknown) => Promise<void>;
  /** More tests of a loan before anyone can approve it. */
  loanChecks?: (c: Ctx, x: LoanLook) => Promise<Finding[]>;
  /** Runs after an application is written, before anyone decides. A RuleError refuses the application. */
  loanAsked?: (c: Ctx, loanId: string) => Promise<void>;
  /** Runs at the yes (before the loan is approved) and at a no. */
  loanDecided?: (c: Ctx, loanId: string, d: { yes: boolean; why?: string | undefined; reasons?: string[] | undefined; cancel?: { by: "bank" | "customer"; signed: boolean } | undefined }) => Promise<void>;
  /** Runs before the money of a loan goes out. It may give back extra charges to take from the loan. */
  loanFunding?: (c: Ctx, loanId: string) => Promise<Cents | void>;
  /** The ledger account for paper money that this staff member uses now, if the area knows it. */
  cash?: (c: Ctx) => Promise<string | null>;
  /** Runs when the day closes: `early` before interest is counted, `night` after it. What `night` gives back goes into the facts of the day. */
  early?: (c: Ctx, n: Night) => Promise<void>;
  night?: (c: Ctx, n: Night) => Promise<Record<string, number> | void>;
  /** Tests that the area's own lists agree with the books. An empty list means that all is well. */
  proof?: (q: Q) => Promise<string[]>;
  /** Details that the second person sees before saying yes, such as who and how much. */
  approval?: (q: Q, type: string, input: Record<string, unknown>) => Promise<string | null>;
  /** The money to set aside for bad loans at month end, if this area has a method that the bank chose. Null means use the simple percent. */
  reserve?: (c: Ctx) => Promise<Cents | null>;
  /** Things that wait for a person, for the first page. `page` is the page to open. */
  /** `of` names the records a line is about, so that a colleague's can be hidden. */
  todo?: (q: Q, day: Day) => Promise<{ text: string; page: string; id?: string; bad?: boolean; who?: Role[]; of?: string | string[] }[]>;
  /** Rows that a new institution starts with, such as the table of legal keep times. Runs inside the setup transaction. */
  seed?: (q: Q) => Promise<void>;
  /** What happens in this area at a practice institution. */
  practice?: { start?: (k: PracticeKit) => Promise<void>; open?: (k: PracticeKit) => Promise<void>; day?: (k: PracticeKit) => Promise<void>; end?: (k: PracticeKit) => Promise<void> };
}
export const area = (a: Area): Area => a;
export const AREAS: Area[] = [];
/** Adds the areas. Two areas can never use the same name, or one would hide the other without a word. */
export function register(...xs: Area[]): void {
  const names = (a: Area): string[] => [`area ${a.id}`, ...Object.keys(a.commands ?? {}).map((x) => `action ${x}`), ...Object.keys(a.reports ?? {}).map((x) => `report ${x}`), ...(a.tables ?? []).map(([x]) => `table ${x}`), ...(a.sequences ?? []).map((x) => `sequence ${x}`)];
  for (const x of xs) {
    const used = new Set(AREAS.flatMap(names)), twice = names(x).find((n) => used.has(n));
    if (twice) throw new Error(`${twice} is there twice. The second one is in the area ${x.id}.`);
    AREAS.push(x);
  }
}
export async function guard(c: Ctx, x: Look): Promise<void> { for (const a of AREAS) await a.look?.(c, x); }
