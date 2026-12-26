# How to build one area

An area is one part of the work of a bank: cash, cards, crime checks, letters. Each area has its own files. So two people can build two areas at the same time.

## The files of an area called `cash`

| File | What is in it |
|---|---|
| `apps/server/src/areas/cash.ts` | Commands, reads, reports, night work, proof, practice data |
| `apps/server/src/schema/NN-cash.sql` | Its tables. The number sets the order of loading |
| `apps/server/test/cash.test.ts` | Its tests |
| `apps/web/src/areas/cash.tsx` | Its pages, words and forms |
| one line in `areas/index.ts` (server) and one in `areas/index.ts` (web) | So that the program finds it |

A large area can have more files in `areas/cash/`. Math without a database goes to `packages/engine/src`, with its own test.

Read these files first: `registry.ts` (every hook, with comments), `define.ts` (commands), `ledger.ts` (`post`), `shared.ts` (tasks, letters, papers, blocks), `work.ts`, `areas/accounts.ts` (an example), `close.ts`. For the screens: `apps/web/src/registry.ts`, `parts.tsx`, `pages.tsx`.

## Rules that keep the money right

1. **Money moves only through `post()`.** Plus is debit, minus is credit. The lines add up to zero. An `entry` or `line` never changes. A mistake gets a new entry with `undoes`.
2. **Amounts are whole cents** (`bigint` in the database, `Cents` in code). Never use a fraction of a cent, except where interest is counted. See `money.ts`.
3. **Every change is a command** in `commands`. It has a Zod input, the jobs in `who`, and `second` when one person alone could do harm. A refusal is a `RuleError` with a plain sentence that tells the person what to do. A command never changes data and then returns an error.
4. **The bank day is `c.day`.** Never use the clock of the computer for a bank date. `addBusinessDays` knows the holidays.
5. **Lines of the books** come from `GL` in `packages/engine/src/books.ts`. The chart has a line for each area already. If a line has accounts below it (one for each drawer, one for each loan), make an `acct` row with its own id and that `gl`. Then `proof` in your area must show that your own table and the `acct` balances agree.
6. **Paper money** is `await cashOf(c)`. It is the drawer of the person who works, or the vault. Money at the Fed is `GL.fed`. A check that is not collected yet is `GL.checksOut`.
7. **Money of a customer** moves with `getDeposit`, `mustHave`, and `post`. `post` asks every area first (`look`). Use `forced: true` only for a thing that the law or the network makes happen, such as a returned check.
   At night, ask `blockOn` first and skip a blocked account. A refusal at night stops the whole close.
8. **Every table** of the area is in `tables`, in an order where parents come first, and each sequence is in `sequences`. Then the full copy has it. A test checks this. A secret (card number, ID number) is stored with `hide()` and is listed in `secrets`. Show only the last four.
9. **Every page that shows a customer** uses `tools.read` with the right jobs, and `tools.log` when it opens one customer.
10. **Work with a clock** (30 days for a letter, 10 business days for an answer) uses `addTask` with `due`, and `finishTask` when it is done.
11. **A legal number** (limit, days, amount) is a row in `RULES` in `packages/engine/src/rules.ts`, with the law and a web address that you opened and read. Do not write a number from memory. If you cannot open the source, say so in your report.
12. **Outside companies** (card network, Fed, credit bureau, check printer) are pretend. Put them behind a small interface with one pretend version. The screen must say "pretend". Never call the internet.
13. **All data is made up.** Routing numbers start with 99. Tax numbers start with 9. No real person, bank or company.

## Practice data

`practice.start` runs once, `practice.day` each day before the close, `practice.end` after the last day. They make the area look alive at all four institutions (skip a kind that does not have it). Use `k.dice` and `k.act`, never `Math.random` or the clock, so that each run is the same. Make your own customers and accounts for special cases. Do not block, close or empty an account that you did not make. Leave one or two things open at the end, so that a visitor has something to do. Keep a day short: at most about 15 commands for each bank.

## Words

Readers do not know banking. Use short sentences and common words, in screens, errors, comments and letters. Explain a hard word when it comes first, in `explain().words`. No jokes, no sales words. Each page answers one question (`asks`) and says what to try (`go`).

## Code style

Look at the files around you and write the same way: TypeScript that Node runs directly (no `enum`, no parameter properties, import paths end in `.ts`), strict types, no new packages, small functions, long lines are fine. A comment says why, not what. Change files of other areas only where your brief says so, and as little as possible.

## Tests

Use `test/helpers.ts`. Test the money with exact cents, each refusal, the second person, the jobs that must not see or do it, the night work over some days, and `clean(b)` at the end. A test must fail when the rule is broken.
