// A rate that follows a public rate: the index plus a margin, held back by caps and a floor.
import { dec, Decimal } from "./money.ts";

export interface Follow {
  margin: string;
  capEach?: string | undefined; // the most that one change can move the rate
  capLife?: string | undefined; // the most that the rate can ever go above where it started
  floor: string;
  round: string; // the step that the rate is rounded to, such as "0.125". "0" means no rounding.
  start: string; // the rate on the first day
}
/** The new rate. It is rounded first, then held between the caps and the floor. */
export function movedRate(index: string, f: Follow, current: string): string {
  let r = dec(index).plus(f.margin);
  if (Number(f.round) > 0) r = r.div(f.round).toDecimalPlaces(0).times(f.round);
  if (f.capEach !== undefined) r = Decimal.max(dec(current).minus(f.capEach), Decimal.min(r, dec(current).plus(f.capEach)));
  if (f.capLife !== undefined) r = Decimal.min(r, dec(f.start).plus(f.capLife));
  r = Decimal.max(r, f.floor, 0);
  return r.toDecimalPlaces(4).toString();
}
