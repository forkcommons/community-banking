# Community banking mock-up

Software for **community banks, credit unions and banks owned by a nonprofit**. The plan is to make it open source. It can also support a city-owned bank. That is an extra, not the main purpose. See [docs/direction.md](docs/direction.md).

Today this repo holds a mock-up and research. The mock-up shows a community bank, a credit union and a nonprofit-owned bank. It also shows a city bank, as an extra. A start page and a nine-stop tour explain it to a person who has never seen it.

**All data is made up.** Vista Verde, Colorado is not a real city. Real banks and credit unions appear only in the cost comparison, with figures that they reported to the government.

This is not bank software. It holds no real money and connects to nothing.

## See it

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
| `docs/public-bank-plan.md` | Background research: the full plan for a public bank |
| `model/public-bank-model.xlsx` | The 10-year money model, with live formulas |
| `model/*.py` | Scripts that build and check the model, and get the FDIC data |
| `docs/research/` | The research papers behind the plan |
| `docs/legal-briefing.md` | The law, for Colorado and the US, ready for a lawyer |
| `docs/real-costs.md` | Where the cost numbers come from |
| `docs/us-pack-plan.md` | The older plan for real software on Apache Fineract |

## Not done yet

- The mock-up does not use Apache Fineract.
- The ten-year page is simple math. Interest rates stay the same. The [money model](model/public-bank-model.xlsx) is the detailed one.
- The city bank is a new bank for one city's money. The plan recommends a different kind of public bank.
- It fills only a small sample of one report.
- No bank, credit union, city or lawyer has looked at it.
- No license has been chosen.
