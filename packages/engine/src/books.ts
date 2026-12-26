// The list of ledger accounts, and how a loan's changes become ledger lines.
// In a line, plus means debit and minus means credit. Every entry adds up to zero.
import { add, split } from "./money.ts";
import type { Cents } from "./money.ts";
import { interestDue } from "./loan.ts";
import type { LoanState, Sold } from "./loan.ts";
import { lineInterest } from "./lines.ts";
import type { LineState } from "./lines.ts";

export type Group = "asset" | "debt" | "equity" | "income" | "cost";
export interface GlAccount { code: string; name: string; group: Group; detail: boolean; byHand: boolean }
export const GL = {
  cash: "1000", cashOnWay: "1002", fed: "1005", checksOut: "1006", otherBanks: "1008", fromPartners: "1010", safeBonds: "1100", localBonds: "1110", bondInterest: "1120", bondPremium: "1125",
  loans: "1200", partsSold: "1205", partsBought: "1210", loanInterest: "1220", loanFees: "1230", lines: "1240", lineInterest: "1245", reserve: "1290",
  takenBack: "1300", buildings: "1310", wear: "1315", paidAhead: "1320", owedToUs: "1330", unclearOut: "1400",
  deposits: "2000", depositInterest: "2100", toPartners: "2200", partnerInterest: "2210", transfersOut: "2300",
  bankChecks: "2310", cardsToSettle: "2320", escrow: "2330", taxHeld: "2340", bills: "2350", billChecks: "2355", incomeTaxDue: "2360", toState: "2370", unclearIn: "2380", dividendsDue: "2390", owedToBorrower: "2395", borrowed: "2400", borrowedInterest: "2410",
  capital: "3000", kept: "3100", dividends: "3200",
  inLoans: "4000", inSafe: "4010", inLocal: "4020", inFees: "4100", inAccountFees: "4110", inCards: "4120", inRent: "4130", inGains: "4200", inOther: "4210",
  coDeposits: "5000", coBorrowed: "5010", coStaff: "5100", coTech: "5110", coOther: "5120", coBuildings: "5130", coCash: "5140", coFraud: "5150", coLoss: "5200", coLosses: "5210", coTax: "5300",
} as const;
/** `detail` means that single accounts, such as one loan or one drawer, stand below this line. `byHand` means that a manager may write in it by hand. */
const a = (code: string, name: string, group: Group, more: { detail?: true; byHand?: true } = {}): GlAccount => ({ code, name, group, detail: more.detail ?? false, byHand: more.byHand ?? false });
/** The first digit of a code says what kind of line it is. The database checks this too. */
export const groupOf = (code: string): Group => (({ 1: "asset", 2: "debt", 3: "equity", 4: "income", 5: "cost" }) as Record<string, Group>)[code[0]!]!;
/** Typical lines of a small bank below the main ones. Staff may write in them by hand. */
const MORE: readonly string[] = [
  "1331 Money owed to us by other banks", "1332 Fees earned, not yet received", "1333 Card network money to receive", "1334 Insurance claims to receive",
  "1335 Income tax paid too much", "1336 Advances to staff", "1337 Money paid out for borrowers", "1338 Legal costs to get back",
  "1339 Rent paid as a deposit", "1340 Stock of the Federal Reserve Bank", "1341 Stock of the Federal Home Loan Bank", "1342 Life insurance on key staff",
  "1343 Supplies on hand", "1344 Postage on hand", "1345 Software that we bought", "1346 Other assets",
  "2420 Accrued pay of staff", "2421 Accrued vacation of staff", "2422 Accrued bonus", "2423 Health plan to pay",
  "2424 Retirement plan to pay", "2425 Property tax to pay", "2426 Sales and use tax to pay", "2427 Audit fees to pay",
  "2428 Legal fees to pay", "2429 Examination fees to pay", "2430 Deposit insurance to pay", "2431 Card processing to pay",
  "2432 Utilities to pay", "2433 Rent to pay", "2434 Fees received ahead", "2435 Other money that we owe",
  "4220 Monthly account fees", "4221 Overdraft fees", "4222 Fees for returned items", "4223 Stop payment fees",
  "4224 Wire transfer fees", "4225 Bank check fees", "4226 Money order fees", "4227 Fees at cash machines, our customers",
  "4228 Fees at cash machines, other people", "4229 Debit card fees from stores", "4230 Credit card fees from stores", "4231 Card late fees",
  "4232 Loan application fees", "4233 Loan origination fees", "4234 Loan document fees", "4235 Loan servicing fees",
  "4236 Appraisal fees paid by borrowers", "4237 Escrow service fees", "4238 Check printing fees", "4239 Dormant account fees",
  "4240 Research and copy fees", "4241 Coin counting fees", "4242 Notary fees", "4243 Night deposit fees",
  "4244 Online bill payment fees", "4245 Direct deposit file fees", "4246 Fees from business cash services", "4247 Remote deposit fees",
  "4248 Merchant service fees", "4249 Dividends on Federal Reserve stock", "4250 Dividends on Home Loan Bank stock", "4251 Income from life insurance on key staff",
  "4252 Rent from space that we lease out", "4253 Sales of loans, gain", "4254 Grants and awards", "4255 Refunds received",
  "5400 Salaries of officers", "5401 Salaries of tellers", "5402 Salaries of lending staff", "5403 Salaries of operations staff",
  "5404 Overtime", "5405 Bonus and incentive pay", "5406 Temporary help", "5407 Payroll taxes, Social Security",
  "5408 Payroll taxes, unemployment", "5409 Health insurance of staff", "5410 Retirement plan of staff", "5411 Life and disability insurance of staff",
  "5412 Training and schools", "5413 Travel and lodging", "5414 Meals", "5415 Hiring costs",
  "5416 Staff events", "5417 Rent of branch space", "5418 Heat and light", "5419 Water and trash",
  "5420 Cleaning", "5421 Repairs of buildings", "5422 Snow removal and grounds", "5423 Property tax",
  "5424 Insurance of buildings", "5425 Security guards", "5426 Alarm and camera service", "5427 Repairs of equipment",
  "5428 Lease of equipment", "5429 Core processing service", "5430 Software licenses", "5431 Internet and phone lines",
  "5432 Telephone", "5433 Online banking service", "5434 Mobile banking service", "5435 Card processing",
  "5436 Cash machine service", "5437 Cyber security service", "5438 Backup and recovery", "5439 Computer repairs",
  "5440 Audit fees", "5441 Legal fees", "5442 Consulting fees", "5443 Examination fees",
  "5444 Deposit insurance premium", "5445 Bond and liability insurance", "5446 Directors fees", "5447 Directors meetings",
  "5448 Annual meeting", "5449 Owner or member notices", "5450 Advertising", "5451 Printed materials",
  "5452 Sponsorships", "5453 Gifts to local groups", "5454 Community events", "5455 Office supplies",
  "5456 Printing and forms", "5457 Postage", "5458 Courier and armored car", "5459 Federal Reserve service charges",
  "5460 Other bank service charges", "5461 Check clearing", "5462 ACH processing", "5463 Wire processing",
  "5464 Credit reports", "5465 Appraisals paid by the bank", "5466 Flood and title checks", "5467 Recording and filing fees",
  "5468 Collection costs", "5469 Costs of property that we took back", "5470 Memberships and dues", "5471 Books and subscriptions",
  "5472 Licenses and permits", "5473 Record storage", "5474 Cash over and short, other", "5475 Small losses and adjustments",
  "5476 Customer refunds", "5477 Other small costs",
];
export const CHART: readonly GlAccount[] = [
  a("1000", "Cash in the vault and the drawers", "asset", { detail: true }), a("1002", "Cash on the way", "asset"), a("1005", "Our account at the Federal Reserve", "asset", { byHand: true }), a("1006", "Checks on their way to other banks", "asset"), a("1008", "Our money at other banks", "asset", { detail: true, byHand: true }), a("1010", "Owed to us by partner lenders", "asset"),
  a("1125", "Bond premium and discount not yet counted", "asset"),
  a("1100", "US government bonds", "asset"), a("1110", "Local government bonds", "asset"), a("1120", "Bond interest earned, not yet received", "asset"),
  a("1200", "Loans", "asset", { detail: true }), a("1205", "Parts of our loans that partners own", "asset"), a("1210", "Our parts of partners' loans", "asset"),
  a("1220", "Loan interest earned, not yet paid", "asset"), a("1230", "Late fees not yet paid", "asset"), a("1240", "Credit lines, the part in use", "asset", { detail: true }), a("1245", "Credit line interest earned, not yet paid", "asset"), a("1290", "Set aside for bad loans", "asset", { byHand: true }),
  a("1300", "Property that we took back", "asset", { detail: true }), a("1310", "Buildings and equipment", "asset"), a("1315", "Wear of buildings and equipment", "asset"), a("1320", "Costs paid ahead", "asset", { byHand: true }), a("1330", "Other money owed to us", "asset", { byHand: true }), a("1400", "Unclear items, money out", "asset", { detail: true }),
  a("2000", "Deposits", "debt", { detail: true }), a("2100", "Deposit interest earned, not yet paid out", "debt"), a("2200", "Collected for partner lenders", "debt"), a("2210", "Partners' part of loan interest not yet paid", "debt"), a("2300", "Transfers on the way out", "debt"),
  a("2310", "Bank checks not cashed yet", "debt"), a("2320", "Card payments not settled yet", "debt"), a("2330", "Money held for borrowers' taxes and insurance", "debt", { detail: true }), a("2340", "Tax held back for the IRS", "debt"), a("2350", "Bills to pay", "debt"), a("2355", "Our checks for bills, not cashed yet", "debt"), a("2360", "Income tax to pay", "debt"), a("2370", "Money to send to the state", "debt"), a("2380", "Unclear items, money in", "debt", { detail: true }), a("2390", "Dividends to pay", "debt"), a("2395", "Money owed to borrowers", "debt"),
  a("2400", "Money that we borrowed", "debt", { detail: true }), a("2410", "Interest that we owe on borrowed money", "debt"),
  a("3000", "Owners' money put in", "equity", { byHand: true }), a("3100", "Results of earlier years", "equity"), a("3200", "Dividends of this year", "equity"),
  a("4000", "Interest from loans", "income"), a("4010", "Interest from US bonds", "income"), a("4020", "Interest from local bonds", "income"), a("4100", "Fees", "income", { byHand: true }), a("4110", "Account fees", "income"), a("4120", "Card income", "income"), a("4130", "Rent of safe boxes", "income"), a("4200", "Gains on bonds and property", "income"), a("4210", "Other income", "income", { byHand: true }),
  a("5000", "Interest paid on deposits", "cost"), a("5010", "Interest on borrowed money", "cost"), a("5100", "Staff", "cost", { byHand: true }), a("5110", "Computer systems", "cost", { byHand: true }), a("5120", "Other running costs", "cost", { byHand: true }), a("5130", "Buildings and wear", "cost", { byHand: true }), a("5140", "Cash short or over", "cost"), a("5150", "Losses from fraud and mistakes", "cost", { byHand: true }), a("5200", "Cost of bad loans", "cost", { byHand: true }), a("5210", "Losses on bonds and property", "cost"), a("5300", "Income tax", "cost"),
  ...MORE.map((x) => a(x.slice(0, 4), x.slice(5), groupOf(x), { byHand: true })),
];
/** Debts, owners' money and income normally have a credit balance. We show them as plus. */
export const sign = (g: Group): 1 | -1 => (g === "asset" || g === "cost" ? 1 : -1);

/** Where one loan stands, for each owner. Owner 0 is the lender that runs the loan. */
export interface Part { principal: Cents; income: Cents; interestPaid: Cents; collected: Cents; lost: Cents; extra?: Cents }
export function parts(s: LoanState, weights: readonly number[]): Part[] {
  const waiting = s.stopped || s.status !== "active" ? 0 : interestDue(s);
  if (s.sold) return soldParts(s, s.sold, waiting);
  const principal = split(s.principal, weights), lost = split(s.lost, weights), lent = split(s.lent, weights);
  const interestPaid = split(s.interestPaid, weights), income = split(s.interestPaid + waiting, weights), back = split(s.recovered, weights);
  return weights.map((_, i) => ({
    principal: principal[i]!, income: income[i]!, interestPaid: interestPaid[i]!, lost: lost[i]! - back[i]!,
    collected: lent[i]! - principal[i]! - lost[i]! + interestPaid[i]! + back[i]!,
  }));
}
/**
 * A part sold after the start. What happened before the sale stays with the lender. What is owed now, and
 * all that happens later, is shared. The buyer also pays for its part of the interest that was waiting.
 */
function soldParts(s: LoanState, x: Sold, waiting: Cents): Part[] {
  const principal = split(s.principal, x.w), wait = split(waiting, x.w), paid = split(s.interestPaid - x.interestPaid, x.w);
  const lost = split(s.lost - x.lost, x.w), back = split(s.recovered - x.recovered, x.w);
  const lender: Part = {
    principal: principal[0]!, income: x.interestPaid + paid[0]! + wait[0]! + x.accrued, interestPaid: x.interestPaid + paid[0]! + x.accrued,
    collected: s.lent - x.w[1] - principal[0]! - (x.lost + lost[0]!) + x.interestPaid + paid[0]! + x.recovered + back[0]!, lost: x.lost + lost[0]! - x.recovered - back[0]!,
  };
  const buyer: Part = {
    principal: principal[1]!, income: paid[1]! + wait[1]! - x.accrued, interestPaid: paid[1]! - x.accrued,
    collected: x.w[1] - principal[1]! - lost[1]! + paid[1]! + back[1]!, lost: lost[1]! - back[1]!, extra: x.accrued,
  };
  return [lender, buyer];
}
export type Posting = Map<string, Cents>;
export const put = (p: Posting, account: string, amount: Cents): void => { const v = (p.get(account) ?? 0) + amount; if (v === 0) p.delete(account); else p.set(account, v); };

/**
 * The ledger lines that move the books from one loan state to the next.
 * "loan" is the loan's own ledger account. `cash` is the account that paid or got the money.
 */
export function loanPosting(before: LoanState | null, after: LoanState, weights: readonly number[], cash: string): Posting {
  const p: Posting = new Map();
  const book = (s: LoanState, k: 1 | -1): void => {
    const own = parts(s, weights), [me, ...rest] = own as [Part, ...Part[]], waiting = s.stopped || s.status !== "active" ? 0 : interestDue(s);
    const sold = add(rest.map((r) => r.principal));
    put(p, "loan", k * s.principal);
    put(p, GL.partsSold, -k * sold);
    put(p, GL.loanInterest, k * waiting);
    put(p, GL.loanFees, k * s.fees);
    put(p, GL.partnerInterest, -k * add(rest.map((r) => r.income - r.interestPaid)));
    put(p, GL.toPartners, -k * add(rest.map((r) => r.collected)));
    put(p, GL.inLoans, -k * me.income);
    put(p, GL.inFees, -k * (s.feesPaid + s.fees));
    put(p, GL.reserve, k * me.lost);
    // Partners paid for their parts on the first day, so our cash went out only for our own part.
    // After a sale the split of what was lent does not move, so only the lender's own money shows here.
    const lentParts = split(s.lent, s.sold?.w ?? weights);
    put(p, cash, k * (s.principalPaid + s.interestPaid + s.feesPaid + s.recovered) - k * lentParts[0]!);
  };
  book(after, 1);
  if (before) book(before, -1);
  if (add([...p.values()]) !== 0) throw new Error("loan posting does not add up to zero");
  return p;
}
/** The ledger lines that move the books from one credit line state to the next. "line" is the line's own account. */
export function linePosting(before: LineState | null, after: LineState, cash: string): Posting {
  const p: Posting = new Map();
  const book = (s: LineState, k: 1 | -1): void => {
    const waiting = s.stopped || s.status !== "open" ? 0 : lineInterest(s);
    put(p, "line", k * s.principal); put(p, GL.lineInterest, k * waiting); put(p, GL.loanFees, k * s.fees);
    put(p, GL.inLoans, -k * (s.interestPaid + waiting)); put(p, GL.inFees, -k * (s.feesPaid + s.fees)); put(p, GL.reserve, k * (s.lost - s.recovered));
    put(p, cash, k * (s.principalPaid + s.interestPaid + s.feesPaid + s.recovered - s.drawn));
  };
  book(after, 1);
  if (before) book(before, -1);
  if (add([...p.values()]) !== 0) throw new Error("line posting does not add up to zero");
  return p;
}
/** The same for a lender that owns part of a partner's loan. It learns of changes from the partner's notices. */
export function partPosting(before: Part | null, after: Part, bought: Cents): Posting {
  const p: Posting = new Map();
  const book = (x: Part, k: 1 | -1): void => {
    put(p, GL.partsBought, k * x.principal); put(p, GL.loanInterest, k * (x.income - x.interestPaid));
    put(p, GL.fromPartners, k * x.collected); put(p, GL.inLoans, -k * x.income); put(p, GL.reserve, k * x.lost);
    put(p, GL.fed, -k * (bought + (x.extra ?? 0)));
  };
  book(after, 1);
  if (before) book(before, -1);
  if (add([...p.values()]) !== 0) throw new Error("part posting does not add up to zero");
  return p;
}
