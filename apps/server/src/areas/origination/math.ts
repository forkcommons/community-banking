// Small rules and pretend outside answers for lending. No database here.
import { addDays, holidays, weekday, yearOf } from "@cb/engine";
import type { Day } from "@cb/engine";
import { sha256 } from "../../secrets.ts";

/** Our own policy, not the law. An application outside it needs a written exception. */
export const POLICY = { score: 620, dti: 43, dscr: 1.25, ltv: { house: 80, land: 65, car: 100, machine: 80, stock: 50, deposit: 100 } };
export type Breach = "score" | "debt" | "cash" | "value";
export const BREACH: Record<Breach, string> = { score: `The credit score is below ${POLICY.score}`, debt: `Monthly debts are more than ${POLICY.dti}% of income`, cash: `The business cash flow is less than ${POLICY.dscr} times the payments`, value: "The loan is too large for what protects it" };
export type Use = "buy-home" | "refinance-home" | "home-equity" | "car" | "personal" | "business";
export const USES = ["buy-home", "refinance-home", "home-equity", "car", "personal", "business"] as const;
export const isHome = (u: string | null | undefined): boolean => u === "buy-home" || u === "refinance-home" || u === "home-equity";
export const PAPERS: Record<string, string> = { id: "Proof of who the borrower is", income: "Proof of income", debts: "A list of other debts", statements: "Business statements for two years", tax: "Business tax returns", appraisal: "A value report for the house", title: "Ownership papers for the thing bought" };
export const needed = (use: string, person: boolean): string[] => (person ? ["id", "income", "debts", ...(isHome(use) ? ["appraisal"] : [])] : ["id", "statements", "tax"]);

const byte = (s: string): number => parseInt(sha256(s).slice(0, 2), 16);
/** Pretend credit bureau: a fixed rule on the made-up tax number. */
export const scoreOf = (tax: string): number => 540 + (parseInt(sha256(`score${tax}`).slice(0, 8), 16) % 311);
export const FACTORS = ["Short credit history", "High balances compared to limits", "A late payment in the past", "Many recent requests for credit"];
/** The main things that lowered a made-up score. Four sets, picked by the score, so not every letter says the same. */
const FACTOR_SETS: string[][] = [
  ["Length of credit history", "Few credit accounts", "A recent request for credit", "High balances compared to limits"],
  ["High balances compared to limits", "Length of credit history", "A recent request for credit", "Many recent requests for credit"],
  ["A late payment in the past", "High balances compared to limits", "Short credit history", "Many recent requests for credit"],
  ["A collection or court judgment", "A late payment in the past", "High balances compared to limits", "Many recent requests for credit"],
];
export const factorsFor = (score: number): string[] => (score >= 760 ? FACTOR_SETS[0] : score >= 700 ? FACTOR_SETS[1] : score >= 640 ? FACTOR_SETS[2] : FACTOR_SETS[3])!;
export const BUREAU = "Pretend Credit Bureau, 1 Example Road, Vista Verde, 800-555-0100 (made up)";
/** Pretend military list: a fixed rule on the made-up tax number. About one in twenty is on it. */
export const militaryOf = (tax: string): boolean => byte(`military${tax}`) < 13;
/** Pretend flood map: a fixed rule on the words for the building. AE is a high-risk zone, X is not. */
export const floodZone = (what: string): "AE" | "X" => (byte(`flood${what.toLowerCase()}`) < 64 ? "AE" : "X");

/** The nth day after, counting all days but Sundays and federal holidays (12 CFR 1026.2(a)(6), second meaning). */
export function specificDays(d: Day, n: number): Day {
  let at = d;
  for (let left = n; left > 0; ) { at = addDays(at, 1); if (weekday(at) !== 0 && !holidays(yearOf(at)).includes(at)) left--; }
  return at;
}

// The list of main reasons on the model form (12 CFR 1002, appendix C, form C-1).
export const REASONS: Record<string, string> = {
  incomplete: "Credit application incomplete", "few-refs": "Not enough credit references", "bad-refs": "Type of credit references not accepted", "refs-unknown": "Could not check the credit references",
  "job-irregular": "Temporary or irregular work", "job-unknown": "Could not check employment", "job-short": "Length of employment", "income-low": "Income too low for the amount asked",
  "debts-high": "Debts too high for the income", "income-unknown": "Could not check income", "home-short": "Length of residence", "home-temporary": "Temporary residence", "home-unknown": "Could not check residence",
  "no-file": "No credit file", "history-short": "Little credit experience", "bad-with-us": "Poor payment record with us", "late-others": "Late on debts to others, now or before", collection: "Collection or court judgment",
  garnish: "Wages or property taken by a court", foreclosure: "Foreclosure or repossession", bankruptcy: "Bankruptcy", inquiries: "Many recent requests on the credit report", collateral: "Value or type of what protects the loan is not enough", other: "Other",
};

/** The same reasons and score factors in Spanish, for a customer who chose Spanish. Same keys, same order. */
export const REASONS_ES: Record<string, string> = {
  incomplete: "Solicitud de crédito incompleta", "few-refs": "No hay suficientes referencias de crédito", "bad-refs": "Tipo de referencias de crédito no aceptado", "refs-unknown": "No pudimos verificar las referencias de crédito",
  "job-irregular": "Trabajo temporal o irregular", "job-unknown": "No pudimos verificar el empleo", "job-short": "Tiempo en el empleo", "income-low": "Ingreso demasiado bajo para la cantidad pedida",
  "debts-high": "Deudas demasiado altas para el ingreso", "income-unknown": "No pudimos verificar el ingreso", "home-short": "Tiempo de residencia", "home-temporary": "Residencia temporal", "home-unknown": "No pudimos verificar la residencia",
  "no-file": "No hay expediente de crédito", "history-short": "Poca experiencia de crédito", "bad-with-us": "Historial de pagos malo con nosotros", "late-others": "Atrasos en deudas con otros, ahora o antes", collection: "Cobro o sentencia judicial",
  garnish: "Salarios o propiedad embargados por un tribunal", foreclosure: "Ejecución hipotecaria o recuperación de garantía", bankruptcy: "Bancarrota", inquiries: "Muchas consultas recientes en el informe de crédito", collateral: "El valor o tipo de lo que garantiza el préstamo no es suficiente", other: "Otra",
};
const FACTOR_ES: Record<string, string> = {
  "Length of credit history": "Largo del historial de crédito", "Few credit accounts": "Pocas cuentas de crédito", "A recent request for credit": "Una solicitud de crédito reciente", "High balances compared to limits": "Saldos altos comparados con los límites",
  "Many recent requests for credit": "Muchas solicitudes de crédito recientes", "A late payment in the past": "Un pago atrasado en el pasado", "Short credit history": "Historial de crédito corto", "A collection or court judgment": "Un cobro o una sentencia judicial",
};
export const PAPERS_ES: Record<string, string> = { id: "prueba de quién es el deudor", income: "prueba de ingreso", debts: "lista de otras deudas", statements: "estados de negocio de dos años", tax: "declaraciones de impuestos del negocio", appraisal: "informe de valor de la casa", title: "papeles de propiedad de lo que se compra" };
export const factorsForEs = (score: number): string[] => factorsFor(score).map((x) => FACTOR_ES[x] ?? x);
