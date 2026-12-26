// All areas with screens. A new area gets one line here and one in the list.
import type { WebArea } from "../registry.ts";
import access from "./access.tsx";
import board from "./board.tsx";
import books from "./books.tsx";
import cards from "./cards.tsx";
import cash from "./cash.tsx";
import checks from "./checks.tsx";
import crime from "./crime.tsx";
import customers from "./customers.tsx";
import house from "./house.tsx";
import letters from "./letters.tsx";
import loancare from "./loancare.tsx";
import online from "./online.tsx";
import origination from "./origination.tsx";
import payments from "./payments.tsx";
import plans from "./plans.tsx";
import products from "./products.tsx";
import returns from "./returns.tsx";
import risk from "./risk.tsx";
import transfers from "./transfers.tsx";

export const AREAS: WebArea[] = [crime, cash, origination, plans, loancare, transfers, payments, cards, checks, products, letters, house, board, risk, access, books, returns, online, customers];
