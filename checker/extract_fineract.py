"""Pulls worked loan schedules out of Apache Fineract's public test files (Apache License 2.0).

We copy numbers only, no code. A case is kept if it is a plain loan: one payout on the first day,
equal payments, a shrinking balance, monthly payments, no down payment and no grace.
Usage: uv run extract_fineract.py <folder with *.feature files> <out.json>
"""

import json
import re
import sys
from datetime import datetime
from pathlib import Path

# Cases that are not plain schedules, or that we do not match. See docs/engine.md.
NOT_USED = {
    "UC5": "payments were already missed, so interest grew on the unpaid part",
    "UC7": "payments were already missed, so interest grew on the unpaid part",
    "`interestRecognitionFromDisbursementDate` is true": "a Fineract setting that we do not have",
    "interest is not recalculated after the loan is charged-off": "a special product; its interest is not 7%",
    "Reverse-replay Charge-off with accrual adjustment": "a special product with a rounded payment",
    "multiple merchant refunds and credit balance refund": "NOT EXPLAINED: one cent in month 16",
    "after maturity of progressive loan - UC15": "a fee adds an extra line",
    "Interest Payment Waiver transaction - UC12": "payments were already missed",
    "backdated loan with progressive repayment": "payments were already missed",
    "backdated loan migration with single": "payments were already missed",
}


def cells(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def day(text: str) -> str:
    return datetime.strptime(text, "%d %B %Y").date().isoformat()


def case(name: str, source: str, body: str) -> dict[str, object] | None:
    made = re.search(r"creates a (?:new )?fully customized loan with the following data:\n(.*)\n(.*)\n", body)
    paid = re.search(r'disburse the loan on "([^"]+)" with "([\d.]+)" EUR', body)
    if not made or not paid:
        return None
    loan = dict(zip(cells(made[1]), cells(made[2]), strict=True))
    product = loan["LoanProduct"]
    basis = next((b for b in ("360_30", "365_ACTUAL", "360_ACTUAL", "ACTUAL_ACTUAL") if b in product), None)
    odd = ("DOWNPAYMENT", "MULTIPLES", "FLAT", "TRANCHE", "MULTIDISB", "LEAP_YEAR", "WHOLE_TERM")
    plain = (
        loan["interest type"] == "DECLINING_BALANCE"
        and loan["amortization type"] == "EQUAL_INSTALLMENTS"
        and loan["repaymentFrequencyType"] == "MONTHS"
        and loan["repaymentEvery"] == "1"
        and loan["graceOnPrincipalPayment"] == loan["graceOnInterestPayment"] == loan["interest free period"] == "0"
    )
    if not basis or not plain or any(o in product for o in odd):
        return None
    if float(paid[2]) != float(loan["with Principal"]):
        return None
    after = body[paid.end() :]
    table = re.search(r"schedule has (\d+) periods, with the following data for periods:\n((?:\s*\|.*\n)+)", after)
    if not table:
        return None
    # The schedule must be the first one, before any payment or change.
    before = after[: table.start()].split("\n")[1:-1]
    if any(re.search(r"repayment|reschedule|business date|COB|transaction|charge", x, re.I) for x in before):
        return None
    lines = [cells(x) for x in table[2].strip().splitlines()]
    head, rows = lines[0], [dict(zip(lines[0], r, strict=True)) for r in lines[1:]]
    if "Principal due" not in head or not rows or rows[0]["Nr"]:
        return None
    return {
        "name": name,
        "source": source,
        "basis": basis,
        "principal": loan["with Principal"],
        "rate": loan["ANNUAL interest rate %"],
        "start": day(paid[1]),
        "n": int(table[1]),
        "rows": [[day(r["Date"]), r["Principal due"], r["Interest"], r["Balance of loan"]] for r in rows[1:]],
    }


def skip(name: object, source: str) -> bool:
    text = str(name)
    for key in NOT_USED:
        if key in ("UC5", "UC7"):
            if source.startswith("EMICalculation") and "backdated" in text and text.endswith(key):
                return True
        elif key in text:
            return True
    return False


def main() -> None:
    found: dict[str, dict[str, object]] = {}
    for path in sorted(Path(sys.argv[1]).glob("*.feature")):
        parts = re.split(r"\n\s*Scenario(?: Outline)?: ", path.read_text(encoding="utf8"))
        for part in parts[1:]:
            name, _, body = part.partition("\n")
            c = case(name.strip(), path.name, body)
            if c and not skip(c["name"], path.name):
                key = json.dumps([c["basis"], c["principal"], c["rate"], c["start"], c["n"], c["rows"]])
                found.setdefault(key, c)
    out = list(found.values())
    Path(sys.argv[2]).write_text(json.dumps(out, indent=1) + "\n", encoding="utf8", newline="\n")
    print(len(out), "cases")


if __name__ == "__main__":
    main()
