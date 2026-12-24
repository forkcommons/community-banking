# How often do banks lose money?

December 23, 2026. Source: [FDIC bank data](https://api.fdic.gov/banks/docs/), year-end reports 1992 to 2025, and the FDIC failure list. Scripts: `model/fetch_bank_history.py` and `model/bank_history.py`.

- **All banks:** 5.3% lost money in 2025, 30.7% in 2009, 3.1% in 2021.
- **Banks over 10 years old with less than $300 million:** 7.0% lost money in 2025, 21.1% in 2009.
- **Colorado banks, 2025:** 66 by head office. In 1995 there were 247. Of the 34 with loans and $100 to $400 million in assets, none lost money.

## New banks that started small (under $200 million)

| Opened | Banks | Lost money in the opening year | 1 year later | 2 | 3 | 5 | Failed within 10 years | Middle first year with a profit |
|---|---|---|---|---|---|---|---|---|
| 1993 to 2001 | 1,350 | 90% | 66% | 26% | 14% | 9% | 39 | 2 |
| 2002 to 2005 | 487 | 97% | 74% | 39% | 35% | 48% | 74 | 2 |
| 2006 to 2008 | 454 | 97% | 88% | 74% | 49% | 22% | 29 | 3 |
| 2017 to 2024 | 60 | 100% | 93% | 64% | 24% | 12% | 0 so far | 3 |

**Limits:** a bank that closed or was sold leaves the data, so later years look better than they should. The 2017 to 2024 group is small, and many have not reached year 5. The failure count uses the FDIC list of failures and assistance.
