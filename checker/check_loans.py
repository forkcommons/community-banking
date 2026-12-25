"""A second, separate version of the loan rules. It reads made-up loans and our TypeScript answers, and compares.

It uses exact fractions, so it has no rounding until a whole cent is needed. It was written from the
rules in docs/engine.md. It does not share code with the TypeScript engine.
Usage: uv run check_loans.py <loans.json>
"""

import json
import sys
from calendar import isleap, monthrange
from dataclasses import dataclass, field
from datetime import date, timedelta
from fractions import Fraction
from typing import Any

BILL_DAYS = 21
STOP_DAYS = 90
ONE = timedelta(days=1)


def cents(x: Fraction) -> int:
    return round(x)  # Python rounds a half to the even number


def months_later(first: date, k: int, wanted: int) -> date:
    y, m = divmod(first.year * 12 + first.month - 1 + k, 12)
    return date(y, m + 1, min(wanted, monthrange(y, m + 1)[1]))


def night(basis: str, d: date, wanted: int) -> Fraction:
    """The part of a year for the one night that starts on d."""
    after = d + ONE
    if basis == "actual/365":
        return Fraction(1, 365)
    if basis == "actual/360":
        return Fraction(1, 360)
    if basis == "actual/actual":
        return Fraction(1, 366 if isleap(after.year) else 365)

    def place(x: date) -> int:
        last = wanted > 28 and (x + ONE).day == 1
        return x.year * 360 + x.month * 30 + (30 if last else min(x.day, 30))

    return Fraction(place(after) - place(d), 360)


def span(basis: str, a: date, b: date, wanted: int) -> Fraction:
    total, d = Fraction(0), a
    while d < b:
        total += night(basis, d, wanted)
        d += ONE
    return total


@dataclass
class Bill:
    due: date
    amount: int
    paid: int = 0
    fee_done: bool = False


def plan(principal: int, rate: Fraction, basis: str, start: date, dues: list[date], wanted: int) -> list[int]:
    """Equal payments: the present value of all payments is the amount lent."""
    edges = [start, *dues]
    grow = [1 + rate / 100 * span(basis, a, b, wanted) for a, b in zip(edges, edges[1:], strict=False)]
    worth, factor = Fraction(0), Fraction(1)
    for g in grow:
        factor /= g
        worth += factor

    def walk(p: int) -> list[int]:
        left, out = principal, list[int]()
        for i, g in enumerate(grow):
            interest = cents(left * (g - 1))
            part = left if i == len(grow) - 1 else max(0, min(left, p - interest))
            left -= part
            out.append(part + interest)
        return out

    payment = cents(principal / worth)
    lines = walk(payment)
    for _ in range(3):
        gap = lines[-1] - payment
        if len(dues) < 2 or abs(gap) <= len(dues) // 2:
            break
        other = payment + cents(Fraction(gap, len(dues)))
        tried = walk(other)
        if other == payment or abs(tried[-1] - other) >= abs(gap):
            break
        payment, lines = other, tried
    return lines


@dataclass
class Loan:
    t: dict[str, Any]
    today: date = field(init=False)
    bills: list[Bill] = field(init=False)
    status: str = "active"
    interest: Fraction = Fraction(0)
    fees: int = 0
    stopped: bool = False
    interest_paid: int = 0
    fees_paid: int = 0
    lost: int = 0
    recovered: int = 0

    def __post_init__(self) -> None:
        t = self.t
        self.today, self.principal = date.fromisoformat(t["start"]), int(t["principal"])
        self.rate, self.wanted, self.basis = Fraction(t["rate"]), int(t["dueDay"]), str(t["basis"])
        first = date.fromisoformat(t["firstDue"])
        dues = [months_later(first, k, self.wanted) for k in range(t["count"])]
        amounts = plan(self.principal, self.rate, self.basis, self.today, dues, self.wanted)
        self.bills = [Bill(d, a) for d, a in zip(dues, amounts, strict=True)]

    def oldest(self) -> date | None:
        return next((b.due for b in self.bills if b.paid < b.amount), None)

    def close_day(self) -> None:
        if self.status == "active":
            for b in self.bills:
                if b.paid < b.amount and not b.fee_done and (self.today - b.due).days > self.t["graceDays"]:
                    b.fee_done = True
                    self.fees += self.t["lateFee"]
            old = self.oldest()
            if old and (self.today - old).days >= STOP_DAYS:
                self.stopped = True
            self.interest += self.principal * self.rate / 100 * night(self.basis, self.today, self.wanted)
        self.today += ONE
        if self.status != "active":
            return
        for i, b in enumerate(self.bills):
            final = i == len(self.bills) - 1
            if b.due == self.today or (final and self.today > b.due):
                room = max(0, self.principal + cents(self.interest) - sum(x.amount - x.paid for x in self.bills[:i]))
                if final or b.amount - b.paid > room:
                    b.amount = b.paid + room

    def pay(self, money: int, principal_only: bool) -> None:
        if self.status == "lost":
            self.recovered += money
            return

        def interest(limit: int) -> int:
            owed = cents(self.interest)
            x = min(limit, owed)
            self.interest = Fraction(0) if x == owed else self.interest - x
            self.interest_paid += x
            return x

        def principal(limit: int) -> int:
            x = min(limit, self.principal)
            self.principal -= x
            return x

        def fees(limit: int) -> int:
            x = min(limit, self.fees)
            self.fees -= x
            self.fees_paid += x
            return x

        if principal_only:
            money -= principal(money)
        else:
            near = [b for b in self.bills if b.due <= self.today + timedelta(days=BILL_DAYS)]
            for_bills = min(sum(b.amount - b.paid for b in near), self.principal + cents(self.interest))
            used = 0
            for step in self.t["order"]:
                if step == "fees":
                    money -= fees(money)
                else:
                    x = (interest if step == "interest" else principal)(min(money, for_bills - used))
                    money, used = money - x, used + x
            for b in near:
                x = min(used, b.amount - b.paid)
                b.paid, used = b.paid + x, used - x
            money -= interest(money)
            money -= fees(money)
            money -= principal(money)
        assert money == 0
        if self.principal == 0 and cents(self.interest) == 0:
            self.interest, self.stopped = Fraction(0), False
            for b in self.bills:
                b.amount = b.paid
            if self.fees == 0:
                self.status = "paid"

    def new_rate(self, rate: str) -> None:
        self.rate = Fraction(rate)
        behind = sum(b.amount - b.paid for b in self.bills if b.due <= self.today)
        ahead = [b for b in self.bills if b.due > self.today and b.paid == 0]
        if ahead:
            dues = [months_later(ahead[0].due, k, self.wanted) for k in range(len(ahead))]
            money = max(1, self.principal - behind)
            for b, a in zip(ahead, plan(money, self.rate, self.basis, self.today, dues, self.wanted), strict=True):
                b.amount = a

    def event(self, e: dict[str, Any]) -> None:
        match e["type"]:
            case "pay":
                self.pay(e["amount"], bool(e.get("principalOnly")))
            case "rate":
                self.new_rate(e["rate"])
            case "waive":
                self.fees -= e["amount"]
                if self.fees == 0 and self.principal == 0 and cents(self.interest) == 0:
                    self.status = "paid"
            case "resume":
                self.stopped = False
            case "lose":
                self.status, self.lost, self.principal = "lost", self.principal, 0
                self.interest, self.fees, self.stopped = Fraction(0), 0, False
            case other:
                raise ValueError(other)

    def answer(self) -> dict[str, Any]:
        return {
            "day": self.today.isoformat(), "status": self.status, "principal": self.principal,
            "interest": cents(self.interest) if self.status == "active" else 0, "fees": self.fees,
            "stopped": self.stopped, "interestPaid": self.interest_paid, "feesPaid": self.fees_paid,
            "lost": self.lost, "bills": [[b.due.isoformat(), b.amount, b.paid] for b in self.bills],
        }  # fmt: skip


def main() -> int:
    with open(sys.argv[1], encoding="utf8") as f:
        stories = json.load(f)
    checked = wrong = 0
    for s in stories:
        loan = Loan(s["terms"])
        steps: list[dict[str, Any] | None] = [*s["events"], None]
        for e, want in zip(steps, s["states"], strict=True):
            until = date.fromisoformat(e["day"] if e else want["day"])
            while loan.today < until:
                loan.close_day()
            if e:
                loan.event(e)
            checked += 1
            got = loan.answer()
            if got != want:
                wrong += 1
                if wrong <= 5:
                    print("DIFFERENT", s["seed"], e, {k: (got[k], want[k]) for k in got if got[k] != want[k]})
                break
    print(f"{len(stories)} loans, {checked} states compared, {wrong} loans different")
    return 1 if wrong or not checked else 0


if __name__ == "__main__":
    raise SystemExit(main())
