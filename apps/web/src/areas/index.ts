// All areas with screens. A new area gets one line here and one in the list.
import type { WebArea } from "../registry.ts";
import cards from "./cards.tsx";
import checks from "./checks.tsx";
import customers from "./customers.tsx";
import house from "./house.tsx";
import letters from "./letters.tsx";

export const AREAS: WebArea[] = [cards, checks, house, customers, letters];
