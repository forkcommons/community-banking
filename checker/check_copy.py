"""Checks a full copy of an institution, without any of the bank's own code.

It adds up every ledger line, plays every loan again from its first day, and works out the interest of
every deposit account for every night. Then it compares all of it with what the bank says.
It does not work out bonds, transfers or the parts of shared loans again.
Usage: uv run check_copy.py <full-copy.ndjson> [more copies]
"""

import hashlib
import json
import sys
from collections import defaultdict
from datetime import date, timedelta
from fractions import Fraction
from typing import Any

from check_loans import Line, Loan, cents

Row = dict[str, Any]
ONE = timedelta(days=1)
# Money that the close of a day moves after it counted that night's interest.
AFTER_INTEREST = {"sweep", "club-payout", "fee", "charge-off", "ira-out"}
YEAR = 36500 * 10_000  # a rate has at most four decimals, so interest is a whole number of these small parts


def read(path: str) -> tuple[dict[str, list[Row]], list[str]]:
    tables: dict[str, list[Row]] = defaultdict(list)
    bad: list[str] = []
    digest = hashlib.sha256()
    end: Row | None = None
    with open(path, "rb") as f:
        for raw in f:
            row = json.loads(raw)
            if row.get("end"):
                end = row
                break
            digest.update(raw)
            if "table" in row:
                tables[row["table"]].append(row["row"])
    if end is None:
        return tables, ["the copy is cut off"]
    if end["sha256"] != digest.hexdigest():
        bad.append("the fingerprint is wrong")
    bad += [f"{t}: {len(tables[t])} rows, not {n}" for t, n in end["counts"].items() if len(tables[t]) != n]
    return tables, bad


def check_ledger(t: dict[str, list[Row]]) -> tuple[list[str], int]:
    bad: list[str] = []
    day_of = {e["id"]: e["day"] for e in t["entry"]}
    gl_of = {a["id"]: a["gl"] for a in t["acct"]}
    entry_sum: dict[int, int] = defaultdict(int)
    balance: dict[str, int] = defaultdict(int)
    moved: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    for line in t["line"]:
        entry_sum[line["entry"]] += line["amount"]
        balance[line["acct"]] += line["amount"]
        moved[day_of[line["entry"]]][gl_of[line["acct"]]] += line["amount"]
    bad += [f"entry {e} adds up to {v}" for e, v in entry_sum.items() if v]
    bad += [f"entry {e} has no lines" for e in day_of if e not in entry_sum]
    bad += [f"account {a['id']}: {a['balance']}, not {balance[a['id']]}" for a in t["acct"] if a["balance"] != balance[a["id"]]]
    said = {(d["day"], d["gl"]): d["balance"] for d in t["day_balance"]}
    total: dict[str, int] = defaultdict(int)
    days = 0
    closed = sorted({d["day"] for d in t["day_balance"]})
    for day in sorted(set(moved) | set(closed)):
        for gl, v in moved[day].items():
            total[gl] += v
        if day in closed:
            days += 1
            for gl in {*total, *(g for d, g in said if d == day)}:
                if said.get((day, gl), 0) != total[gl]:
                    bad.append(f"{day} line {gl}: {said.get((day, gl))}, not {total[gl]}")
    return bad, days


def check_loans(t: dict[str, list[Row]]) -> tuple[list[str], int]:
    bad: list[str] = []
    events: dict[str, list[Row]] = defaultdict(list)
    undone = {(e["loan"], e["undoes"]) for e in t["loan_event"] if e["undoes"]}
    for e in t["loan_event"]:
        if e["type"] != "undo" and (e["loan"], e["n"]) not in undone:
            events[e["loan"]].append(e)
    booked = {a["id"]: a["balance"] for a in t["acct"]}
    n = 0
    for row in t["loan"]:
        s = row["state"]
        if s is None:
            continue
        n += 1
        loan = Loan(row["terms"])
        for e in sorted(events[row["id"]], key=lambda e: e["n"]):
            while loan.today < date.fromisoformat(e["day"]):
                loan.close_day()
            loan.event({"type": e["type"], **e["data"]})
        while loan.today < date.fromisoformat(s["day"]):
            loan.close_day()
        got = {**loan.answer(), "recovered": loan.recovered}
        want = {
            "day": s["day"], "status": s["status"], "principal": s["principal"], "fees": s["fees"], "stopped": s["stopped"],
            "interest": cents(Fraction(s["accrued"])) if s["status"] == "active" else 0, "interestPaid": s["interestPaid"],
            "feesPaid": s["feesPaid"], "lost": s["lost"], "recovered": s["recovered"], "bills": [[b["due"], b["amount"], b["paid"]] for b in row["owed"]],
        }  # fmt: skip
        if got != want or booked[row["id"]] != loan.principal:
            bad.append(f"loan {row['id']}: { ({k: (got[k], want[k]) for k in want if got[k] != want[k]}) }")
    return bad, n


def check_lines(t: dict[str, list[Row]]) -> tuple[list[str], int]:
    """Plays each credit line again from its first day."""
    bad: list[str] = []
    events: dict[str, list[Row]] = defaultdict(list)
    for e in t["line_event"]:
        events[e["line"]].append(e)
    booked = {a["id"]: a["balance"] for a in t["acct"]}
    n = 0
    for row in t["credit_line"]:
        s = row["state"]
        if s is None:
            continue
        n += 1
        line = Line(row["terms"])
        for e in sorted(events[row["id"]], key=lambda e: e["n"]):
            while line.today < date.fromisoformat(e["day"]):
                line.close_day()
            line.event({"type": e["type"], **e["data"]})
        while line.today < date.fromisoformat(s["day"]):
            line.close_day()
        got = {**line.answer(), "recovered": line.recovered}
        keys = "day status principal fees stopped frozen interestPaid feesPaid lost recovered"
        want = {k: s[k] for k in keys.split()}
        want["interest"] = cents(Fraction(s["accrued"])) if s["status"] == "open" else 0
        want["bills"] = [[b["due"], b["amount"], b["paid"]] for b in s["owed"]]
        if got != want or booked[row["id"]] != line.principal:
            bad.append(f"line {row['id']}: { ({k: (got[k], want[k]) for k in want if got[k] != want[k]}) }")
    return bad, n


Step = tuple[int, int]  # the lowest balance of a step, and its rate times 10,000


def by_balance(held: int, steps: list[Step], way: str) -> int:
    """One night with rates by balance: the whole balance at one rate, or each part at its own."""
    if way == "whole":
        return held * max((s for s in steps if s[0] <= held), default=(0, 0))[1]
    tops = [floor for floor, _ in steps[1:]] + [held]
    return sum(max(0, min(held, top) - floor) * rate for (floor, rate), top in zip(steps, tops, strict=True))


def to_cents(parts: int) -> int:
    return round(Fraction(parts, YEAR))


def check_interest(t: dict[str, list[Row]]) -> tuple[list[str], int]:
    """Works out each night's interest again, from the balance at the end of that day."""
    bad: list[str] = []
    entries = {e["id"]: e for e in t["entry"]}
    lines: dict[str, dict[str, list[tuple[Row, int]]]] = defaultdict(lambda: defaultdict(list))
    for x in t["line"]:
        e = entries[x["entry"]]
        lines[x["acct"]][e["day"]].append((e, -x["amount"]))
    paid_at_close = {x["entry"]: x["amount"] for x in t["line"] if x["acct"] == "2100" and entries[x["entry"]]["kind"] == "close"}
    paid_at_close = defaultdict(int, paid_at_close)
    rates: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for r in t["product_rate"]:
        rates[r["product"]].append((r["from_day"], int(Fraction(str(r["rate"])) * 10_000)))
    terms: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for r in t["deposit_term"]:
        terms[r["deposit"]].append((r["from_day"], int(Fraction(str(r["rate"])) * 10_000)))
    today = date.fromisoformat(t["bank_day"][0]["day"])
    steps_of: dict[str, dict[str, list[Step]]] = defaultdict(lambda: defaultdict(list))
    way: dict[tuple[str, str], str] = {}
    for r in t.get("rate_tier", []):
        steps_of[r["product"]][r["from_day"]].append((r["floor"], int(Fraction(str(r["rate"])) * 10_000)))
        way[r["product"], r["from_day"]] = r["way"]
    # Interest on a lawyer trust account goes to the state bar foundation, not into the account.
    away = {(r["deposit"], r["day"]): r["amount"] for r in t.get("coltaf_interest", [])}
    closing = {c["key"] for c in t["command"] if c["type"] == "day.close"}
    # What a close books after this entry came after the count of that night.
    counted = {e["command"]: e["id"] for e in t["entry"] if e["kind"] == "deposit-interest" and e["command"] in closing}
    nights = 0
    for d in t["deposit"]:
        own = lines[d["id"]]
        day, balance, earned = date.fromisoformat(min(own)), 0, 0
        end = today if d["status"] == "open" else date.fromisoformat(d["closed"])
        tiered = d["rate"] is None
        steps = rates[d["product"]] if tiered else terms[d["id"]]
        tiers = steps_of[d["product"]] if tiered else {}
        seen: dict[str, int] = {}  # the balance that each night earned on

        def night(on: str, held: int, steps: list[tuple[str, int]] = steps, tiers: dict[str, list[Step]] = tiers, product: str = d["product"]) -> int:
            flat = max((r for r in steps if r[0] <= on), default=("", 0))
            since = max((f for f in tiers if f <= on), default="")
            if since and since >= flat[0]:
                return by_balance(max(0, held), sorted(tiers[since]), way[product, since])
            return max(0, held) * flat[1]

        while day < end:
            iso, paid, later = day.isoformat(), 0, 0
            for e, amount in own.get(iso, []):
                if e["kind"] == "interest":
                    paid += amount
                    continue
                if e["command"] in closing and (e["id"] > counted[e["command"]] if e["command"] in counted else e["kind"] in AFTER_INTEREST):
                    later += amount
                    continue
                balance += amount
                if e["undoes"]:  # the wrong money earned interest since it came; that goes back too
                    n = date.fromisoformat(entries[e["undoes"]]["day"])
                    while n < day:
                        was = seen.get(n.isoformat(), 0)
                        earned += night(n.isoformat(), was + amount) - night(n.isoformat(), was)
                        seen[n.isoformat()] = was + amount
                        n += ONE
            seen[iso] = balance
            earned += night(iso, balance)
            nights += 1
            if (day + ONE).day == 1:
                due = max(0, to_cents(earned))
                got = away.get((d["id"], iso), paid)
                if due != got:
                    bad.append(f"account {d['id']}, {iso}: {got} was paid, not {due}")
                if due:
                    earned = 0
            elif paid:
                bad.append(f"account {d['id']}, {iso}: interest on a wrong day")
            balance += paid + later
            day += ONE
        if d["status"] == "closed":
            said = sum(paid_at_close[e["id"]] for e, _ in own.get(d["closed"], []) if e["kind"] == "close")
            if max(0, to_cents(earned)) != said:
                bad.append(f"account {d['id']}: {said} was paid at the close, not {to_cents(earned)}")
            continue
        if to_cents(earned) != cents(Fraction(str(d["accrued"]))):
            bad.append(f"account {d['id']}: {d['accrued']} is waiting, not {to_cents(earned)}")
    return bad, nights


def main() -> int:
    wrong = 0
    for path in sys.argv[1:]:
        tables, bad = read(path)
        ledger, days = check_ledger(tables)
        loans, n = check_loans(tables)
        interest, nights = check_interest(tables)
        lines, m = check_lines(tables)
        bad += ledger + loans + lines + interest
        wrong += len(bad)
        name = tables["setting"][0]["value"]["name"]
        print(f"{name}: {len(tables['line'])} ledger lines, {days} closed days, {n} loans, {m} credit lines,", end=" ")
        print(f"{nights} nights of deposit interest, {len(bad)} mistakes")
        for b in bad[:8]:
            print("  ", b)
    return 1 if wrong or len(sys.argv) < 2 else 0


if __name__ == "__main__":
    raise SystemExit(main())
