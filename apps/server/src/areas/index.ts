// All areas, in the order in which they work at night. A new area gets one line here and one in the list.
import { register } from "../registry.ts";
import accounts from "./accounts.ts";
import crime from "./crime/index.ts";
import lending from "./lending.ts";
import office from "./office.ts";
import shared from "./shared.ts";
import transfers from "./transfers.ts";

register(shared, accounts, crime, lending, transfers, office);
