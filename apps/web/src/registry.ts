// An area adds its own pages, words and forms here, so that no area changes the files of another.
import type { ReactNode } from "react";
import type { Explainer, Group, Kind } from "./words.ts";

export interface AreaPage {
  id: string; group: Group; name: string;
  /** The question that this page answers, in plain words. */
  asks: string;
  explain: (kind: Kind) => Explainer;
  view: (p: { id: string }) => ReactNode;
  /** Only these jobs can open it. Leave it out when every job can. */
  who?: string[];
  /** Only these kinds of institution have it. */
  kinds?: Kind[];
}
export interface WebArea {
  id: string;
  pages?: AreaPage[];
  /** Plain names of this area's actions, for the lists of what waits and what was done. */
  actions?: Record<string, string>;
  /** Extra parts at the end of another page. `id` is the customer, the account or the loan. */
  customer?: (p: { id: string }) => ReactNode;
  account?: (p: { id: string }) => ReactNode;
  loan?: (p: { id: string }) => ReactNode;
  /** A page for people outside the staff, such as customers, at #/<bank>/<outside.id>. It has its own sign-in. */
  outside?: { id: string; name: string; view: (p: { bank: string; name: string; rest: string }) => ReactNode };
}
export const webArea = (a: WebArea): WebArea => a;
