// A date is text such as "2026-12-25". There is no time and no time zone, because a bank day is not a clock.
export type Day = string;

const MS = 86_400_000;
export const num = (d: Day): number => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) / MS;
export const fromNum = (n: number): Day => new Date(n * MS).toISOString().slice(0, 10);
export function day(x: unknown, name = "date"): Day {
  if (typeof x !== "string" || !/^\d{4}-\d\d-\d\d$/.test(x) || fromNum(num(x)) !== x) throw new RangeError(`${name} must be a real date such as 2026-12-25`);
  return x;
}
export const addDays = (d: Day, n: number): Day => fromNum(num(d) + n);
export const daysBetween = (a: Day, b: Day): number => num(b) - num(a);
export const yearOf = (d: Day): number => Number(d.slice(0, 4));
export const dayOfMonth = (d: Day): number => Number(d.slice(8, 10));
export const daysInMonth = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate();
export const daysInYear = (y: number): number => (daysInMonth(y, 2) === 29 ? 366 : 365);
export const isMonthEnd = (d: Day): boolean => addDays(d, 1).slice(8) === "01";
export const monthStart = (d: Day): Day => `${d.slice(0, 8)}01`;
export const weekday = (d: Day): number => (((num(d) + 4) % 7) + 7) % 7; // 0 = Sunday

/** The same day of the month, n months later. The 31st becomes the last day of a short month. */
export function addMonths(d: Day, n: number, dueDay = dayOfMonth(d)): Day {
  const all = yearOf(d) * 12 + Number(d.slice(5, 7)) - 1 + n, y = Math.floor(all / 12), m = (all % 12) + 1;
  return `${y}-${String(m).padStart(2, "0")}-${String(Math.min(dueDay, daysInMonth(y, m))).padStart(2, "0")}`;
}

const nth = (y: number, m: number, wd: number, n: number): Day => {
  const first = `${y}-${String(m).padStart(2, "0")}-01`;
  return addDays(first, ((wd - weekday(first) + 7) % 7) + 7 * (n - 1));
};
const last = (y: number, m: number, wd: number): Day => {
  const end = `${y}-${String(m).padStart(2, "0")}-${daysInMonth(y, m)}`;
  return addDays(end, -((weekday(end) - wd + 7) % 7));
};
/** Days when the Federal Reserve Banks are closed. A holiday on Sunday moves to Monday. One on Saturday does not move. */
export function holidays(y: number): Day[] {
  const fixed = ["01-01", "06-19", "07-04", "11-11", "12-25"].map((x) => `${y}-${x}`).map((d) => (weekday(d) === 0 ? addDays(d, 1) : d));
  return [...fixed, nth(y, 1, 1, 3), nth(y, 2, 1, 3), last(y, 5, 1), nth(y, 9, 1, 1), nth(y, 10, 1, 2), nth(y, 11, 4, 4)].sort();
}
export const isBusinessDay = (d: Day): boolean => weekday(d) !== 0 && weekday(d) !== 6 && !holidays(yearOf(d)).includes(d);
export function addBusinessDays(d: Day, n: number): Day {
  let at = d;
  for (let left = n; left > 0; ) { at = addDays(at, 1); if (isBusinessDay(at)) left--; }
  return at;
}
export const nextBusinessDay = (d: Day): Day => (isBusinessDay(d) ? d : addBusinessDays(d, 1));
