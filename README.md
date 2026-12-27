# Community banking

Software for **community banks, credit unions and banks owned by a nonprofit**. The plan is to make it open source. It can also support a city-owned bank. That is an extra, not the main purpose. See [docs/direction.md](docs/direction.md).

This repo holds three things:

1. **A working prototype of the software behind a bank.** It is our own, written from nothing. Start with [docs/prototype.md](docs/prototype.md). How the engine counts is in [docs/engine.md](docs/engine.md).
2. **A mock-up** that explains the idea to a person who has never seen it.
3. **The research** behind both.

The mock-up shows a community bank, a credit union and a nonprofit-owned bank. It also shows a city bank, as an extra. A start page and a nine-stop tour explain it to a person who has never seen it.

**All data is made up.** Vista Verde, Colorado is not a real city. Real banks and credit unions appear only in the cost comparison, with figures that they reported to the government.

None of this is ready for a real bank. It holds no real money and connects to no bank.

## The prototype

It needs Node 22.18 or newer, pnpm and PostgreSQL 18. The steps are in [docs/prototype.md](docs/prototype.md).

| Place | What |
|---|---|
| `packages/engine/` | The math and the rules: money, dates, loans, credit lines, deposits, cards, APR, legal limits, transfer files. No database. |
| `apps/server/` | The ledger, the bank day, sign-in, approvals, reports, the full copy, and the practice data |
| `apps/web/` | The screens |
| `checker/` | A second version of the math in Python. It must agree with the engine. |

### Stack

Scott said yes to this on December 25, 2026.

| | |
|---|---|
| **We use** | TypeScript for the engine, the server and the screens. PostgreSQL for the data. Python for a second version of the math. |
| **Why it fits** | One language from the math to the screen, so a small team can read all of it. PostgreSQL can refuse a wrong entry by itself. A second version in another language finds mistakes that tests miss. It found one. |
| **Best other choice** | Java with Apache Fineract. It does much more today. But it is not ours, and its design allows several versions of the same money. |
| **Rust** | Not now. The speed is not needed at this size. |
| **Libraries** | fastify, pg, zod, decimal.js, react, vite. Sign-in and transfer files are our own code. |

## The mock-up

Live page: https://quick-delta-tmk6.here.now/ (anyone with the link can open it). To update it, build, then publish `dist/` with the here-now skill and `--slug quick-delta-tmk6`.

Build it, then open `dist/index.html` in a browser. It works with no internet.

```
pnpm install
pnpm build
```

Node 22.18 or newer. To check it: `pnpm typecheck` and `pnpm test`.

## What is here

| Place | What |
|---|---|
| `src/model.ts` | Makes the data and keeps the books. The same seed gives the same data. |
| `src/institutions.ts` | The size and rates of the four institutions |
| `src/rules.ts` | The legal limits and the reports |
| `src/tools.ts` | The what-if math, the ten-year math and the files to take away |
| `src/guide.ts` | The words that explain it: the start page and the explainer on each page |
| `src/ui.ts` | The screens |
| `data/peers.json` | What real institutions cost to run in 2025 |
| `docs/direction.md` | **What we build, and for whom.** Start here |
| `docs/gap-report.md` | **What we have, and what a real bank still needs.** 151 needs, checked against the code, with the build steps |
| `docs/operations.md` | How to run it safely: database users, keys, backups |
| `docs/public-bank-plan.md` | Background research: the full plan for a public bank |
| `model/public-bank-model.xlsx` | The 10-year money model, with live formulas |
| `model/*.py` | Scripts that build and check the model, and get the FDIC data |
| `docs/research/` | The research papers behind the plan |
| `docs/legal-briefing.md` | The law, for Colorado and the US, ready for a lawyer |
| `docs/real-costs.md` | Where the cost numbers come from |
| `docs/us-pack-plan.md` | The older plan for real software on Apache Fineract. We build our own now. |

## Not done yet

- The prototype: see what is still open in [the gap report](docs/gap-report.md).
- The ten-year page is simple math. Interest rates stay the same. The [money model](model/public-bank-model.xlsx) is the detailed one.
- The city bank is a new bank for one city's money. The plan recommends a different kind of public bank.
- The mock-up fills only a small sample of one report. The prototype makes drafts of the whole quarterly reports.
- No lawyer has looked at it, and nobody from outside has tested its safety.

## License

[Apache License 2.0](LICENSE). See also [NOTICE](NOTICE).
