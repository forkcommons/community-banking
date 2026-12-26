// All areas with screens. A new area gets one line here and one in the list.
import type { WebArea } from "../registry.ts";

import access from "./access.tsx";
import transfers from "./transfers.tsx";

export const AREAS: WebArea[] = [access, transfers];
