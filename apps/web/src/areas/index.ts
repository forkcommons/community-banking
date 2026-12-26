// All areas with screens. A new area gets one line here and one in the list.
import type { WebArea } from "../registry.ts";
import customers from "./customers.tsx";
import house from "./house.tsx";

import products from "./products.tsx";

export const AREAS: WebArea[] = [house, customers, products];
