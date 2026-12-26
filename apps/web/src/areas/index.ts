// All areas with screens. A new area gets one line here and one in the list.
import type { WebArea } from "../registry.ts";
import access from "./access.tsx";
import board from "./board.tsx";
import books from "./books.tsx";
import cards from "./cards.tsx";
import cash from "./cash.tsx";
import checks from "./checks.tsx";
import customers from "./customers.tsx";
import house from "./house.tsx";
import plans from "./plans.tsx";

export const AREAS: WebArea[] = [cash, cards, checks, house, board, access, books, customers, plans];
