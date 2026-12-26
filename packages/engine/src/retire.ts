// Forced payouts from a traditional retirement account.
// Divisors: the Uniform Lifetime Table, 26 CFR 1.401(a)(9)-9(c). Ages: 26 U.S.C. 401(a)(9)(C)(v). Read on December 26, 2026.
import { dec } from "./money.ts";
import type { Cents } from "./money.ts";
import { yearOf } from "./dates.ts";
import type { Day } from "./dates.ts";

const UNIFORM = [27.4, 26.5, 25.5, 24.6, 23.7, 22.9, 22.0, 21.1, 20.2, 19.4, 18.5, 17.7, 16.8, 16.0, 15.2, 14.4, 13.7, 12.9, 12.2, 11.5, 10.8, 10.1, 9.5, 8.9, 8.4, 7.8, 7.3, 6.8, 6.4, 6.0, 5.6, 5.2, 4.9, 4.6, 4.3, 4.1, 3.9, 3.7, 3.5, 3.4, 3.3, 3.1, 3.0, 2.9, 2.8, 2.7, 2.5, 2.3, 2.0]; // ages 72 to 120
/** The age at the end of a year. */
export const ageAtEnd = (born: Day, year: number): number => year - yearOf(born);
export const ageOn = (born: Day, day: Day): number => yearOf(day) - yearOf(born) - (day.slice(5) < born.slice(5) ? 1 : 0);
/** The age from which the law forces payouts. People born before 1951 were older than these rules; we use 72 for them. */
export const payoutAge = (born: Day): number => (yearOf(born) <= 1950 ? 72 : yearOf(born) <= 1959 ? 73 : 75);
export const divisor = (age: number): number => UNIFORM[Math.min(120, Math.max(72, age)) - 72]!;
/** The least that must be paid out in a year, from the value at the end of the year before. Zero while the owner is younger. A part of a cent counts as a cent. */
export function forcedPayout(born: Day, year: number, valueBefore: Cents): Cents {
  const age = ageAtEnd(born, year);
  return age < payoutAge(born) || valueBefore <= 0 ? 0 : dec(valueBefore).div(divisor(age)).ceil().toNumber();
}
