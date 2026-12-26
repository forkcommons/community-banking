// All areas, in the order in which they work at night. A new area gets one line here and one in the list.
// `customers` stays last: the end of its practice data turns the identity rule on. `books` comes after all areas that move money.
import { register } from "../registry.ts";
import access from "./access.ts";
import accounts from "./accounts.ts";
import board from "./board.ts";
import books from "./books.ts";
import cards from "./cards/index.ts";
import cash from "./cash.ts";
import checks from "./checks.ts";
import crime from "./crime/index.ts";
import customers from "./customers.ts";
import house from "./house.ts";
import lending from "./lending.ts";
import letters from "./letters.ts";
import loancare from "./loancare/index.ts";
import office from "./office.ts";
import origination from "./origination.ts";
import payments from "./payments.ts";
import plans from "./plans.ts";
import products from "./products.ts";
import returns from "./returns.ts";
import risk from "./risk.ts";
import shared from "./shared.ts";
import transfers from "./transfers.ts";

// `cash` comes before areas whose practice start opens accounts with cash, so the drawers are open first.
register(shared, accounts, cash, crime, lending, origination, plans, loancare, transfers, payments, cards, checks, products, letters, office, house, board, risk, access, books, returns, customers);
