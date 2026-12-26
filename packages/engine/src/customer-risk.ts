// Risk level of a customer. Points come from five things that the rules officer can see.
export interface RiskInput { kind: string; country: string; cashUse: string; businessType: string; ageYears: number }
export interface RiskReason { text: string; points: number }
export interface RiskResult { points: number; level: "low" | "medium" | "high"; reasons: RiskReason[]; reviewMonths: number; extraDays: number | null }

const COUNTRIES: Record<string, number> = { "united states": 0, us: 0, usa: 0, "low-risk country": 5, "other country": 15, "high-risk country": 40 };
const CASH: Record<string, number> = { low: 0, medium: 10, high: 25 };
const BUSINESS: Record<string, number> = { none: 0, other: 0, ordinary: 0, "cash business": 20, "money services": 35, nonprofit: 5 };

/** Low under 25 points, medium under 50, high at 50 or more. */
export function riskOf(x: RiskInput): RiskResult {
  const reasons: RiskReason[] = [];
  const add = (points: number, text: string): void => { if (points) reasons.push({ text, points }); };
  const kind = x.kind.toLowerCase();
  add(kind === "business" ? 10 : kind === "nonprofit" ? 5 : 0, kind === "business" ? "A business or company" : kind === "nonprofit" ? "A nonprofit" : "A person");
  const country = (x.country || "united states").trim().toLowerCase();
  add(COUNTRIES[country] ?? 15, country === "high-risk country" ? "A high-risk country" : country === "low-risk country" ? "A low-risk country outside the United States" : (COUNTRIES[country] ?? 15) ? "Another country" : "The United States");
  const cash = x.cashUse.toLowerCase();
  add(CASH[cash] ?? 0, cash === "high" ? "Uses a lot of cash" : cash === "medium" ? "Uses some cash" : "Little cash use");
  const biz = (x.businessType || "none").toLowerCase();
  add(BUSINESS[biz] ?? 10, biz === "money services" ? "A money services business" : biz === "cash business" ? "A cash-heavy business" : biz === "nonprofit" ? "A nonprofit business" : "An ordinary business");
  const age = x.ageYears;
  add(age < 1 ? 15 : age < 3 ? 8 : 0, age < 1 ? "A customer for less than a year" : age < 3 ? "A customer for one to three years" : "A customer for over three years");
  const points = reasons.reduce((t, r) => t + r.points, 0);
  const level = points >= 50 ? "high" : points >= 25 ? "medium" : "low";
  return { points, level, reasons, reviewMonths: level === "high" ? 12 : level === "medium" ? 24 : 36, extraDays: level === "high" ? 30 : null };
}
