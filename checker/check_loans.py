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
from math import ceil
from typing import Any, cast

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
    io: bool = False  # asks only for the interest earned; the amount is set on the due day


def level(principal: int, grow: list[Fraction]) -> tuple[int, list[int]]:
    """Equal payments: the present value of all payments is the amount lent."""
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
        if len(grow) < 2 or abs(gap) <= len(grow) // 2:
            break
        other = payment + cents(Fraction(gap, len(grow)))
        tried = walk(other)
        if other == payment or abs(tried[-1] - other) >= abs(gap):
            break
        payment, lines = other, tried
    return payment, lines


def amounts(
    principal: int,
    rate: Fraction,
    basis: str,
    start: date,
    dues: list[date],
    wanted: int,
    io: int = 0,
    over: int = 0,
) -> list[int]:
    """What each payment asks for. `io` payments are interest only. `over` is for a balloon."""

    def growth(days: list[date]) -> list[Fraction]:
        edges = [start, *days]
        return [1 + rate / 100 * span(basis, a, b, wanted) for a, b in zip(edges, edges[1:], strict=False)]

    if over > len(dues):
        more = [months_later(dues[-1], k, wanted) for k in range(1, over - len(dues) + 1)]
        payment = level(principal, growth([*dues, *more]))[0]
        left, out = principal, list[int]()
        for i, g in enumerate(growth(dues)):
            interest = cents(left * (g - 1))
            part = left if i == len(dues) - 1 else max(0, min(left, payment - interest))
            left -= part
            out.append(part + interest)
        return out
    grow = growth(dues)
    if io == 0:
        return level(principal, grow)[1]
    first = [cents(principal * (g - 1)) for g in grow[:io]]
    return first if io == len(dues) else first + level(principal, grow[io:])[1]


def plan_dates(t: dict[str, Any], first: date, wanted: int) -> list[date]:
    p, count = cast("dict[str, Any]", t.get("plan") or {}), int(t["count"])
    if p.get("kind") == "every":
        return [months_later(first, k * p["months"], wanted) for k in range(count)]
    if p.get("kind") == "seasons":
        out, k = list[date](), 0
        while len(out) < count:
            d = months_later(first, k, wanted)
            if d.month in p["months"]:
                out.append(d)
            k += 1
        return out
    return [months_later(first, k, wanted) for k in range(count)]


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
    lent: int = 0
    plan: dict[str, Any] = field(init=False)

    def __post_init__(self) -> None:
        t = self.t
        self.today, self.principal = date.fromisoformat(t["start"]), int(t["principal"])
        self.rate, self.wanted, self.basis = Fraction(t["rate"]), int(t["dueDay"]), str(t["basis"])
        first = date.fromisoformat(t["firstDue"])
        dues = plan_dates(t, first, self.wanted)
        self.plan = cast("dict[str, Any]", t.get("plan") or {})
        io = int(self.plan["months"]) if self.plan.get("kind") in ("interest-only", "build") else 0
        over = int(self.plan.get("over", 0))
        due = amounts(self.principal, self.rate, self.basis, self.today, dues, self.wanted, io, over)
        self.bills = [Bill(d, a, io=i < io) for i, (d, a) in enumerate(zip(dues, due, strict=True))]
        if self.plan.get("kind") == "build":
            self.principal = 0
        self.lent = self.principal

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
            if b.io and b.due == self.today:
                if b.paid == 0:
                    older = sum(x.amount - x.paid for x in self.bills[:i])
                    b.amount = max(0, cents(self.interest) - older)
                if self.plan.get("kind") == "build" and i + 1 == self.plan["months"]:
                    self.replan()
                    if self.principal == 0 and cents(self.interest) == 0 and self.fees == 0:
                        self.status, self.interest, self.stopped = "paid", Fraction(0), False
                        for x in self.bills:
                            x.amount = x.paid
            elif not b.io and (b.due == self.today or (final and self.today > b.due)):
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
            near = [b for b in self.bills if b.due <= self.today + timedelta(days=BILL_DAYS) and not (b.io and b.due > self.today)]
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
        self.replan()

    def replan(self) -> None:
        """Works out again the payments that are not due yet."""
        behind = sum(b.amount - b.paid for b in self.bills if b.due <= self.today and not b.io)
        ahead = [b for b in self.bills if b.due > self.today and b.paid == 0]
        if not ahead:
            return
        money = self.principal - behind
        if money <= 0 and self.plan:
            for b in ahead:
                b.amount = 0
            return
        dues = [b.due for b in ahead]
        if not self.plan:
            dues = [months_later(ahead[0].due, k, self.wanted) for k in range(len(ahead))]
        over = 0
        if self.plan.get("kind") == "balloon":
            over = self.plan["over"] - self.bills.index(ahead[0])
        io = sum(b.io for b in ahead)
        new = amounts(max(1, money), self.rate, self.basis, self.today, dues, self.wanted, io, over)
        for b, a in zip(ahead, new, strict=True):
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
            case "draw":
                self.principal += e["amount"]
                self.lent += e["amount"]
            case "sell":
                pass  # who owns the loan changes; what the borrower owes does not
            case "resume":
                self.stopped = False
            case "lose":
                self.status, self.lost, self.principal = "lost", self.principal, 0
                self.interest, self.fees, self.stopped = Fraction(0), 0, False
            case "new-terms":
                # A new loan pays this one off. Interest that never counted as income does not become income now.
                was_stopped, earned = self.stopped, cents(self.interest)
                self.pay(e["amount"], False)
                if was_stopped:
                    self.interest_paid -= earned
                    self.stopped = True
            case other:
                raise ValueError(other)

    def answer(self) -> dict[str, Any]:
        return {
            "day": self.today.isoformat(), "status": self.status, "principal": self.principal,
            "interest": cents(self.interest) if self.status == "active" else 0, "fees": self.fees,
            "stopped": self.stopped, "interestPaid": self.interest_paid, "feesPaid": self.fees_paid,
            "lost": self.lost, "bills": [[b.due.isoformat(), b.amount, b.paid] for b in self.bills],
        }  # fmt: skip


@dataclass
class Line:
    """A credit line: money is taken, paid back and taken again."""

    t: dict[str, Any]
    today: date = field(init=False)
    bills: list[Bill] = field(init=False)
    status: str = "open"
    frozen: bool = False
    principal: int = 0
    interest: Fraction = Fraction(0)
    fees: int = 0
    stopped: bool = False
    interest_paid: int = 0
    fees_paid: int = 0
    lost: int = 0
    recovered: int = 0

    def __post_init__(self) -> None:
        self.today, self.limit = date.fromisoformat(self.t["start"]), int(self.t["limit"])
        self.rate, self.bills = Fraction(self.t["rate"]), []
        self.billed_fees: list[int] = []  # for each bill: the fees in it that are not paid

    def payoff(self) -> int:
        return self.principal + cents(self.interest) + self.fees

    def close_day(self) -> None:
        if self.status == "open":
            for b in self.bills:
                late = (self.today - b.due).days > self.t["graceDays"]
                if b.paid < b.amount and not b.fee_done and late:
                    b.fee_done = True
                    self.fees += self.t["lateFee"]
            old = next((b.due for b in self.bills if b.paid < b.amount), None)
            if old and (self.today - old).days >= STOP_DAYS:
                self.stopped = True
            self.interest += self.principal * self.rate / 36500
        self.today += ONE
        if self.status == "open" and self.today.day == 1:
            self.bill()

    def bill(self) -> None:
        ends = date.fromisoformat(self.t["ends"])
        months = (ends.year - self.today.year) * 12 + ends.month - self.today.month + 1
        everything = need = self.payoff()
        if months > 1:
            if self.today >= date.fromisoformat(self.t["drawUntil"]):
                part = ceil(Fraction(self.principal, months))
            else:
                part = ceil(self.principal * Fraction(self.t["minPercent"]) / 100)
            small = max(self.t["minAmount"], cents(self.interest) + self.fees + part)
            need = min(everything, small)
        new = need - sum(b.amount - b.paid for b in self.bills)
        if new > 0:
            # Fees that no older bill asks for are in this bill.
            fees = max(0, self.fees - sum(self.billed_fees))
            self.bills.append(Bill(self.today.replace(day=self.t["dueDay"]), new))
            self.billed_fees.append(min(new, fees))

    def pay(self, money: int) -> None:
        if self.status == "lost":
            self.recovered += money
            return
        owed = cents(self.interest)
        interest = min(money, owed)
        self.interest = Fraction(0) if interest == owed else self.interest - interest
        self.interest_paid += interest
        fees = min(money - interest, self.fees)
        self.fees -= fees
        self.fees_paid += fees
        self.principal -= money - interest - fees
        for b in self.bills:
            x = min(money, b.amount - b.paid)
            b.paid, money = b.paid + x, money - x
        self.fees_leave(fees)
        self.settle()

    def fees_leave(self, money: int) -> None:
        """Paid fees are no longer in the bills, oldest first. A bill never holds more fees than it still asks for."""
        for i, b in enumerate(self.bills):
            gone = min(money, self.billed_fees[i])
            money -= gone
            self.billed_fees[i] = min(self.billed_fees[i] - gone, b.amount - b.paid)

    def fees_given_back(self, money: int) -> None:
        """The bills ask for less, oldest first, so that nobody is late because of a fee that was given back."""
        self.fees -= money
        for i, b in enumerate(self.bills):
            less = min(money, self.billed_fees[i], b.amount - b.paid)
            b.amount, self.billed_fees[i], money = b.amount - less, self.billed_fees[i] - less, money - less

    def settle(self) -> None:
        if self.principal == 0 and cents(self.interest) == 0 and self.fees == 0:
            self.interest, self.stopped = Fraction(0), False
            for b in self.bills:
                b.amount = b.paid
            self.billed_fees = [0] * len(self.bills)

    def event(self, e: dict[str, Any]) -> None:
        match e["type"]:
            case "pay":
                self.pay(e["amount"])
            case "draw":
                self.principal += e["amount"]
            case "rate":
                self.rate = Fraction(e["rate"])
            case "limit":
                self.limit = e["limit"]
            case "freeze":
                self.frozen = e["on"]
            case "waive":
                self.fees_given_back(e["amount"])
                self.settle()
            case "close":
                self.status = "closed"
            case "lose":
                self.status, self.lost, self.principal = "lost", self.principal, 0
                self.interest, self.fees, self.stopped = Fraction(0), 0, False
            case "resume":
                self.stopped = False
            case other:
                raise ValueError(other)

    def answer(self) -> dict[str, Any]:
        return {
            "day": self.today.isoformat(), "status": self.status, "principal": self.principal,
            "interest": cents(self.interest) if self.status == "open" else 0, "fees": self.fees,
            "stopped": self.stopped, "frozen": self.frozen, "interestPaid": self.interest_paid,
            "feesPaid": self.fees_paid, "lost": self.lost,
            "bills": [[b.due.isoformat(), b.amount, b.paid] for b in self.bills],
        }  # fmt: skip


def main() -> int:
    with open(sys.argv[1], encoding="utf8") as f:
        stories = json.load(f)
    checked = wrong = 0
    for s in stories:
        loan = Line(s["terms"]) if s.get("line") else Loan(s["terms"])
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
    print(f"{len(stories)} loans and lines, {checked} states compared, {wrong} different")
    return 1 if wrong or not checked else 0


if __name__ == "__main__":
    raise SystemExit(main())
