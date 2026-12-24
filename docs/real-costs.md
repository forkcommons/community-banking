# What it really costs to run a small bank or credit union

December 23, 2026. This replaces an earlier guess of "$1.5 to $2.5 million a year". That guess had no source.

**Warning about the mock-up.** Its city bank pays 2.03% on city money. The city can earn about 4.3% in a state pool today. So part of that bank's income is money that the city would lose. The mock-up also shows only one year. The [plan](public-bank-plan.md) and its money model fix both points. The mock-up does not yet.

## Short answer

| Kind | Size | Number studied | Middle yearly cost | Middle half | Middle staff | Lost money |
|---|---|---|---|---|---|---|
| Bank, open before 2021 | $40 to $60 million | 131 | $1.40 million | $1.11 to $1.77 million | 8 | 18 |
| **New bank**, opened 2021 to 2024 | $30 to $110 million | 11 | **$3.88 million** | $3.00 to $4.99 million | 16 | **10** |
| New bank, opened 2021 to 2024 | $30 to $200 million | 18 | $5.22 million | $3.86 to $6.75 million | 23.5 | 14 |
| Bank | $170 to $190 million | 136 | $4.85 million | $4.16 to $5.73 million | 29 | Not counted |
| Credit union | $45 to $55 million | 154 | $1.73 million | $1.31 to $2.20 million | 10 | 12 |
| Colorado bank | $100 to $300 million | 25 | $4.90 million | $3.69 to $6.23 million | 26 | 0 |

All numbers are for the full year 2025. "Cost" means everything except interest and bad loans.

## What this means

1. **A city bank would be a new bank.** Compare it with new banks, not old ones. Each year, the 11 smaller new banks cost about 4.7% of what they own. The older banks cost about 2.8%. Most of the new banks lost money in 2025.
2. **This is also a legal point.** To get a Colorado charter, the applicant must prove that profitable operation "may be reasonably projected": C.R.S. 11-103-304(3)(a)(II).
3. **A city bank may cost less than these banks.** It has one depositor and no branches. Nobody has proved that with a real example of this size. We found none.
4. **Staff is the biggest cost.** It is a little over half of the cost at small banks. Free software removes only a part of the total cost.

## How we worked it out

- **Banks:** [FDIC bank data](https://api.fdic.gov/banks/docs/), report date December 31, 2025. The cost field is `NONIX`. Staff is `NUMEMP`. Total owned is `ASSET`. The opening date is `ESTYMD`.
- **New banks:** opened in 2021 to 2024, with at least one employee. We left out trust companies, because they do not work like normal banks. We found them by the words "trust" or "tr" in the name. This can also remove a normal bank with "trust" in its name.
- **Credit unions:** [NCUA Call Report data](https://ncua.gov/analysis/credit-union-corporate-call-report-data/quarterly-data), December 31, 2025. The cost field is `ACCT_671`. Total owned is `ACCT_010`. Two part-time workers count as one.
- "Middle" is the median. "Middle half" goes from the lowest quarter to the highest quarter.
- The banks and credit unions behind the charts are in [`data/peers.json`](../data/peers.json).

## What we chose for the mock-up

| Item | City bank | Community bank | Credit union |
|---|---|---|---|
| Total owned | $101 million | $180 million | $51 million |
| Running cost | $3.0 million | $4.85 million | $1.73 million |
| Why this cost | Lowest quarter of new banks up to $110 million, because it has no branches | The middle bank of this size | The middle credit union of this size |
| Result for the year | Lost $0.36 million | Earned $1.12 million | Earned $0.34 million |

- **City bank rates:** 4.45% on safe bonds and 2.03% on deposits come from our math on the [Bank of North Dakota 2025 report](https://bnd.nd.gov/wp-content/uploads/2025-BND-Annual-Report.pdf). Its loans earned 5.3%. We used 5.5%, because small loans often cost more. That last step is our choice.
- **Community bank and credit union rates:** we set them so that income, deposit cost and profit come out near the middle institution of that size. The rates themselves are our choice. So are the fees, the loan losses and the starting owners' money. The full list is in `src/institutions.ts`.
- **Our own choices, with no source:** how costs split between staff, computers and other; the number of loans; loan sizes; how city money goes up and down in a year; 4% on local bonds; 1% loan losses at the city bank.
- **City bank size:** supporters talk about $20 to $30 million in deposits. We used $75 million. At $25 million, the income cannot pay the cost of a new bank.

## What core software costs

- Government data has no separate line for core software.
- One seller, CU*Answers, publishes [prices for 2026](https://www.cuanswers.com/wp-content/uploads/2026_Online_Pricing_Guide.pdf). It asks about $0.56 to $0.80 for each member each month, with a $2,000 monthly minimum. For 3,651 members, that is about $24,500 to $35,000 a year for the base core only. Cards, online banking and statements cost extra. A helper agent read this. We did not check it a second time.
- This is one seller's list price. It is not a market average.
