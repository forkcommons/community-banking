# Community banking mock-up

A mock-up of open source software for three kinds of local lender: a city-owned bank, a community bank and a credit union.

**All data is made up.** Vista Verde, Colorado is not a real city. Real banks and credit unions appear only in the cost comparison, with figures that they reported to the government.

This is not bank software. It holds no real money and connects to nothing.

## See it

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
| `src/institutions.ts` | The size and rates of the three institutions |
| `src/rules.ts` | The legal limits and the reports |
| `src/ui.ts` | The screens |
| `data/peers.json` | What real institutions cost to run in 2025 |
| `docs/legal-briefing.md` | The law, for Colorado and the US, ready for a lawyer |
| `docs/real-costs.md` | Where the cost numbers come from |
| `docs/us-pack-plan.md` | The older plan for real software on Apache Fineract |

## Not done yet

- The mock-up does not use Apache Fineract.
- It fills only a small sample of one report.
- No bank, credit union, city or lawyer has looked at it.
- No license has been chosen.
