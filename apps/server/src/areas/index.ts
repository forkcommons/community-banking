// All areas, in the order in which they work at night. A new area gets one line here and one in the list.
import { register } from "../registry.ts";
import access from "./access.ts";
import accounts from "./accounts.ts";
import lending from "./lending.ts";
import office from "./office.ts";
import payments from "./payments.ts";
import shared from "./shared.ts";
import transfers from "./transfers.ts";

register(shared, accounts, lending, transfers, office, access, payments);
