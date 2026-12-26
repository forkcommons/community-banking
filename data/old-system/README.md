# An old system's export files (made up)

These files are a common export set from an old core system. All names and numbers are made up.
Money is in dollars with two decimals. Rates are percent numbers. Days are `YYYY-MM-DD`.

| File | Columns | What it holds |
|---|---|---|
| `customers.csv` | `id,name,kind,address,tax_last4,since` | One row for each customer. `kind` is `person`, `business`, `nonprofit` or `government`. |
| `accounts.csv` | `account_id,customer_id,product,opened` | One row for each deposit account. `product` is `checking`, `savings` or `cd12`. |
| `balances.csv` | `account_id,balance,accrued_interest,as_of` | The balance and unpaid accrued interest on the day of the move. |
| `loans.csv` | `loan_id,customer_id,purpose,principal,rate,payments_left,next_due,due_day,autopay_account` | One row for each loan as it stands on the move day. |
| `holds.csv` | `account_id,amount,until,why` | Money on hold in an account. |
| `history.csv` | `account_id,day,amount,memo` | One year of account movements. The load keeps these rows for the record. It does not post them again, because the balances already include them. |
| `daily.csv` | `account_id,day,balance,accrued_interest` | One month of end-of-day balances and unpaid interest from the old system, for the compare by day. |

A person can change the name of any column on the Moving page. The map is old name to our name.

## Mistakes in this sample set

This set has mistakes on purpose. The load report names each one:

1. `customers.csv`: row with id `C-90003` has no name.
2. `customers.csv`: `C-90002` appears twice.
3. `accounts.csv`: account `A-90003` belongs to customer `C-90999`, who is not in the file.
4. `accounts.csv`: account `A-90002` appears twice.
5. `balances.csv`: account `A-90004` has a negative balance.
6. `loans.csv`: loan `L-90002` belongs to customer `C-90998`, who is not in the file.
7. `loans.csv`: loan `L-90003` has a principal that is not a valid amount.
8. `holds.csv`: hold for account `A-90003` names an account that did not load.
9. `history.csv`: row for `A-90001` is more than one year before the move day.

Fix these rows, then run the load again with `--replace` into a new empty database.

## How to run

```
node apps/server/src/bring.ts moving data/old-system --replace --day 2026-10-01
node apps/server/src/bring.ts moving data/old-system --replace --day 2026-10-01 --compare data/old-system/daily.csv
```

`--map-from bank` reads the column map that a person set on the Moving page of the `bank` institution.
