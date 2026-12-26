// The words of the letters and the cost papers. All of them are practice drafts, not the official forms.
import { addBusinessDays, schedule } from "@cb/engine";
import type { Cents } from "@cb/engine";
import type { Ctx } from "../../ledger.ts";
import type { LoanRow } from "../../loans.ts";
import { addLetter, addTask } from "../../shared.ts";
import { aprOf, usd } from "../../work.ts";
import { AREA, consumer, paymentOf, rule, scoreBlock } from "./core.ts";
import type { AppFile, Borrower } from "./core.ts";
import { isHome, specificDays } from "./math.ts";

const DRAFT = "PRACTICE DRAFT. All names and numbers are made up. This is not the official form.";
const AGENCY = (kind: string): string => (kind === "cu" ? "National Credit Union Administration, Office of Consumer Financial Protection, 1775 Duke Street, Alexandria, VA 22314" : "Federal Deposit Insurance Corporation, National Center for Consumer and Depositor Assistance, 1100 Walnut Street, Box #11, Kansas City, MO 64106");
const creditor = (c: Ctx): string => `${c.bank.cfg.name}, 1 Main Street, Vista Verde (made up)`;
const equal = (c: Ctx): string => `The federal Equal Credit Opportunity Act bars lenders from treating an applicant worse because of race, color, religion, national origin, sex, marital status or age (if the applicant can sign a contract), because income comes from public assistance, or because the applicant used a right under the Consumer Credit Protection Act. The federal agency that watches this lender: ${AGENCY(c.bank.cfg.kind)}.`;
const terms = (l: LoanRow): string => `${usd(l.terms.principal)} at ${Number(l.terms.rate).toFixed(2)}% for ${l.terms.count} months, for: ${l.purpose}`;

export const noLetter = (c: Ctx, l: LoanRow, b: Borrower, f: AppFile, reasons: string[]): string[] => [
  `To ${b.name}. From ${creditor(c)}.`,
  `We are not able to make the loan that you asked for: ${terms(l)}. Application ${l.id}.`,
  `The main reasons:\n${reasons.map((r, i) => `${i + 1}. ${r}`).join("\n")}`,
  ...scoreBlock(f), equal(c),
];
export const counterLetter = (c: Ctx, l: LoanRow, b: Borrower, f: AppFile, offer: { amount: Cents; rate: string; count: number }, reasons: string[]): string[] => [
  `To ${b.name}. From ${creditor(c)}.`,
  `We cannot give the loan on the terms that you asked for: ${terms(l)}.`,
  `We can offer: ${usd(offer.amount)} at ${Number(offer.rate).toFixed(2)}% for ${offer.count} months. Tell us if you accept.`,
  `The main reasons:\n${reasons.map((r, i) => `${i + 1}. ${r}`).join("\n")}`,
  ...scoreBlock(f), equal(c),
];

/** The numbers in the words of 12 CFR 1026.18. */
export function tila(l: LoanRow): { apr: string; financeCharge: Cents; amountFinanced: Cents; total: Cents; plan: string } {
  const rows = schedule(l.terms).rows, total = rows.reduce((t, r) => t + r.principal + r.interest, 0), financed = l.terms.principal - l.fee, last = rows.at(-1)!;
  return { apr: aprOf(l.terms, l.fee), financeCharge: total - financed, amountFinanced: financed, total, plan: `${rows.length - 1} payments of ${usd(paymentOf(l))} each month from ${rows[0]!.due}, then one payment of ${usd(last.principal + last.interest)} on ${last.due}.` };
}
const boxes = (l: LoanRow): string => { const t = tila(l); return `ANNUAL PERCENTAGE RATE (the cost of your credit as a yearly rate): ${Number(t.apr).toFixed(3)}%\nFINANCE CHARGE (the dollar amount the credit will cost you): ${usd(t.financeCharge)}\nAmount Financed (the amount of credit provided to you or on your behalf): ${usd(t.amountFinanced)}\nTotal of Payments (the amount you will have paid when you have made all scheduled payments): ${usd(t.total)}`; };

export const truthPaper = (c: Ctx, l: LoanRow, b: Borrower): string[] => [DRAFT, `To ${b.name}. From ${creditor(c)}.`, boxes(l), `Payment schedule: ${tila(l).plan}`,
  `Late charge: ${usd(l.terms.lateFee)} if a payment is ${l.terms.graceDays} days late. Paying early: there is no penalty. Fee taken from the loan: ${usd(l.fee)}.`,
  "Look at the note for what happens if you do not pay."];

export const estimate = (c: Ctx, l: LoanRow, b: Borrower, f: AppFile): string[] => [DRAFT, `LOAN ESTIMATE (main sections of 12 CFR 1026.37). ${creditor(c)} to ${b.name}. Date ${c.day}.`,
  `Loan Terms: amount ${usd(l.terms.principal)}; interest rate ${Number(l.terms.rate).toFixed(3)}%; monthly principal and interest ${usd(paymentOf(l))}; prepayment penalty: no; balloon payment: no.`,
  `Projected Payments: ${usd(paymentOf(l))} a month in all years. Taxes and insurance are not in this draft.`,
  `Costs at Closing: loan costs ${usd(l.fee)}; other costs ${usd(f.add_ons)}. Estimated cash to close: ${usd(l.fee + f.add_ons)}.`,
  `Comparisons: in 5 years you will have paid ${usd(paymentOf(l) * Math.min(60, l.terms.count) + l.fee)}. Annual Percentage Rate ${Number(aprOf(l.terms, l.fee)).toFixed(3)}%. Total Interest Percentage ${((100 * (tila(l).total - l.terms.principal)) / l.terms.principal).toFixed(2)}%.`,
  "Other Considerations: we may order an appraisal. A late payment has a fee. You do not have to accept this loan because you received this estimate."];

export const disclosure = (c: Ctx, l: LoanRow, b: Borrower, f: AppFile): string[] => [DRAFT, `CLOSING DISCLOSURE (main sections of 12 CFR 1026.38). ${creditor(c)} to ${b.name}. Date ${c.day}.`,
  `Loan Terms: amount ${usd(l.terms.principal)}; interest rate ${Number(l.terms.rate).toFixed(3)}%; monthly principal and interest ${usd(paymentOf(l))}; prepayment penalty: no; balloon payment: no.`,
  `Closing Cost Details: origination charge ${usd(l.fee)}; other costs ${usd(f.add_ons)}; total ${usd(l.fee + f.add_ons)}.`,
  `Summaries of Transactions: loan ${usd(l.terms.principal)}; less costs ${usd(l.fee + f.add_ons)}.`,
  `Loan Calculations:\n${boxes(l)}`, `Payment schedule: ${tila(l).plan}`];

export const cancelNotice = (c: Ctx, l: LoanRow, b: Borrower, days: number): string[] => [DRAFT, `NOTICE OF YOUR RIGHT TO CANCEL. ${creditor(c)} to ${b.name}. Loan ${l.id}.`,
  "This loan puts a claim on your home. You have a legal right to cancel it, at no cost to you.",
  `You may cancel until midnight of business day ${days} after the latest of: the day you sign, the day you get this notice, and the day you get your cost papers. A business day here is any day but Sundays and federal holidays.`,
  `To cancel, tell us in writing at ${creditor(c)}. If you cancel, the claim on your home ends and you owe no charge.`,
  "I CANCEL.  Signature: ______________  Date: ________"];

export const note = (c: Ctx, l: LoanRow, b: Borrower, others: { name: string; role: string }[]): string[] => [DRAFT, `PROMISSORY NOTE (promise to pay). Loan ${l.id}.`,
  `For value received, ${[b.name, ...others.filter((o) => o.role === "co").map((o) => o.name)].join(" and ")} promises to pay ${creditor(c)} ${usd(l.terms.principal)} with interest at ${Number(l.terms.rate).toFixed(3)}% a year.`,
  `Payments: ${tila(l).plan} A payment more than ${l.terms.graceDays} days late has a fee of ${usd(l.terms.lateFee)}. You may pay early at no cost.`,
  "If payments are not made, the lender may ask for all that is owed and use what protects the loan, as the law allows.",
  ...others.filter((o) => o.role === "guarantor").map((o) => `Guarantee: ${o.name} promises to pay if the borrower does not. Signature: ______________`),
  "Borrower: ______________  Date: ________"];

/** The papers that go out at the yes. */
export async function costPapers(c: Ctx, l: LoanRow, f: AppFile, b: Borrower): Promise<void> {
  const add = (kind: string, title: string, body: string[]): Promise<number> => addLetter(c, { customer: l.customer, about: l.id, kind, title, body });
  const person = b.kind === "person", others = (await c.q.query<{ name: string; role: string }>("select c.name, p.role from app_party p join customer c on c.id = p.customer where p.loan = $1 order by c.name", [l.id])).rows;
  if (consumer(person, f.use)) {
    if (isHome(f.use)) {
      await add("closing-disclosure", "Closing Disclosure", disclosure(c, l, b, f));
      await addTask(c, { area: AREA, text: "Give the Closing Disclosure before signing", who: "lender", page: "loans", about: `cd-${l.id}` });
      if (f.use !== "buy-home") await add("right-to-cancel", "Your right to cancel", cancelNotice(c, l, b, await rule(c, "cancel-days")));
    } else await add("truth-in-lending", "What this loan costs", truthPaper(c, l, b));
  }
  await add("note", "Note to sign", note(c, l, b, others));
}
/** A home loan estimate goes out in the first business days after the application. */
export async function homeEstimate(c: Ctx, l: LoanRow, f: AppFile, b: Borrower): Promise<void> {
  if ((await c.q.query("select 1 from letter where about = $1 and kind = 'loan-estimate'", [l.id])).rowCount) return;
  await addLetter(c, { customer: l.customer, about: l.id, kind: "loan-estimate", title: "Loan Estimate", body: estimate(c, l, b, f) });
  await addTask(c, { area: AREA, text: "Give the Loan Estimate", due: addBusinessDays(f.asked, await rule(c, "estimate-days")), who: "lender", page: "loans", about: `le-${l.id}` });
}
export { specificDays };
