// The words that explain the mock-up to a person who has never seen it: the start page, and a short explainer for each page.
import type { Kind } from "./model.ts";

export type Page = "start" | "today" | "people" | "loans" | "books" | "rules" | "whatif" | "ten" | "reports" | "leave";
/** The order of the menu and of the tour. `asks` is the question that the page answers. */
export const PAGES: { id: Page; name: string; asks: string }[] = [
  { id: "start", name: "Start here", asks: "What is this?" },
  { id: "today", name: "Today", asks: "Is everything OK this morning?" },
  { id: "people", name: "Accounts", asks: "Whose money is here?" },
  { id: "loans", name: "Loans", asks: "Who borrowed money, and do they pay it back?" },
  { id: "books", name: "The books", asks: "Where does each dollar come from, and where does it go?" },
  { id: "rules", name: "Rule checks", asks: "Does it stay inside the law?" },
  { id: "whatif", name: "What if", asks: "What if costs go up, or loans go bad?" },
  { id: "ten", name: "Ten years", asks: "Can it last?" },
  { id: "reports", name: "Reports", asks: "What must it tell the government?" },
  { id: "leave", name: "Take your data", asks: "What if it wants to leave this software?" },
];

export interface Explainer { what: string; why: string; go: string; words: [string, string][] }
const DEPOSIT: [string, string] = ["Deposit", "Money that people put in. It is still their money, so the lender owes it back."];
const OWNERS: [string, string] = ["Owners' money", "What is left after it pays everything it owes. It takes the first loss when loans go bad. Bankers call it capital."];
const BOND: [string, string] = ["Bond", "A loan to a government. It pays interest, and it is paid back on a set date."];
const RESULT: [string, string] = ["Result", "Money earned less money spent. A plus is a profit. A minus is a loss."];

export function explain(page: Exclude<Page, "start">, kind: Kind): Explainer {
  const cu = kind === "cu", it = cu ? "credit union" : "bank", people = cu ? "members" : kind === "city" ? "city" : "customers";
  switch (page) {
    case "today": return {
      what: `The first screen that the person who runs the ${it} sees each morning. The big numbers show its size and its result for the year.${kind === "city" ? " This bank loses money. It makes few loans and pays the city a high rate, so its income does not cover its costs." : ""}`,
      why: "A small team cannot check everything by hand. The software checks, then shows what is fine (✓) and what needs a person (!).",
      go: "Look at the list “Needs a person”. Choose a link in it to see the facts behind that line.",
      words: [DEPOSIT, ["Loan", `Money that it lends out. The borrower pays it back with interest. ${kind === "city" ? "This bank earns more from bonds than from loans." : "This is how it earns most of its money."}`], RESULT] };
    case "people": return {
      what: kind === "city" ? "A list of the accounts that hold the city's money." : `A list of every account that its ${people} have.`,
      why: "This list must always be right. Each account is a promise to pay that money back.",
      go: "Choose an account number. For each month you will see the money put in, less the money taken out, and the interest.",
      words: [DEPOSIT, ["Interest", `Money that the ${it} pays for the use of a deposit.`], ...(cu ? [["Share account", "A credit union's name for a deposit account. A share draft account is a checking account."] as [string, string]] : []), ...(kind === "city" ? [] : [[cu ? "Share certificate" : "Certificate", "Money that stays in for a set time, at a set rate."] as [string, string]])] };
    case "loans": return {
      what: `The money that the ${it} lent out, who owes it, and who is late.`,
      why: "A small lender often cannot make a big loan alone. If local lenders share one loan, the money and the decision can stay local.",
      go: "Choose the name of a shared loan. You will see which lender holds each part.",
      words: [["Shared loan", "One loan that two or more lenders pay for together. Bankers call it a participation."], ["Rate", "The interest that the borrower pays for one year."], ["Late", "The borrower missed a payment. A very late loan can become a loss."]] };
    case "books": return {
      what: `The full record of the ${it}'s money: what it owns, what it owes, what it earned and what it spent.`,
      why: "The big totals on the other pages come from here. No line is a mystery, because you can open it and see each entry.",
      go: "Choose “Loans”. You will see every entry that makes up that total.",
      words: [["Entry", "One line in the record. It says what happened, when, and how much."], [OWNERS[0], `${OWNERS[1]} Here, this year's result is on its own line.`], ["Set aside for bad loans", "The part of the loans that it expects not to get back. It is taken off what it owns, so it has a minus."], BOND] };
    case "rules": return {
      what: `The main legal limits for this kind of ${it}, next to this made-up ${it}'s own numbers.`,
      why: `Each kind of lender has different rules. The software knows which rules apply here, so the ${it} can see a problem before an examiner does.`,
      go: kind === "city" ? "Switch between the law today and the draft bill. Watch the checks change." : "Read one check. Then choose the link below it to read the law itself.",
      words: [["OK", "The number is inside the limit."], ["Look at this", "It is close to a limit, or a person must confirm something."], ["Examiner", "A government worker who checks banks and credit unions."], ...(kind === "city" ? [BOND] : [])] };
    case "whatif": return {
      what: "A tool to change three things about the past year and see the new result at once.",
      why: "A board can test an idea before it spends real money. The dots below compare the running cost with real institutions.",
      go: "Move “Loans that are never paid back” to the right. Watch the owners' money get smaller.",
      words: [["Running cost", "Staff, computers, buildings and everything else it needs to stay open. It does not count interest or bad loans."], OWNERS, RESULT] };
    case "ten": return {
      what: "The past year, repeated ten times, with growth that you choose.",
      why: "One year proves little. This page shows if it can grow, and if it can live through a hard time.",
      go: kind === "city" ? "Move “Loans that are never paid back each year” to 5%. Watch how soon the owners' money is gone." : "Check the box “Add a hard time”. Look at years 4, 5 and 6 in the chart.",
      words: [["Safety level", "The owners' money as a part of everything it owns. If it falls too low, the government steps in."], OWNERS] };
    case "reports": return {
      what: `The main reports that this kind of ${it} must send, who gets them, and when.`,
      why: "The numbers for the main report are already in the books. Nobody should have to type them again.",
      go: "Look at the draft at the bottom. Each line comes straight from the books.",
      words: [["Call Report", `The main report on a ${it}'s money. It goes to the government four times a year.`], BOND] };
    case "leave": return {
      what: `Buttons that save the ${it}'s records as plain files.`,
      why: "This is the point of the whole project. If it is easy to leave, the software must earn its place. The files are open, so any other system can read them.",
      go: "Save one file. Open it in a spreadsheet. The records are made up, so they are safe to share.",
      words: [["Must add up to", "The right total for that file. If the next system gets a different total, something went wrong. The journal adds up to zero, because each entry has two sides that cancel out."]] };
  }
}

/** One line for the screens that open when a person chooses an account, a loan or a line in the books. */
export const DETAIL: Partial<Record<Page, string>> = {
  people: "This is one account. Each row is one month. The last column is what the account held at the end of that month.",
  loans: "This is one loan. Each row is one month. “Paid off” makes the loan smaller. “Interest” is what the lender earns.",
  books: "This is one line of the books, opened up. Each row is one thing that happened. The last column adds them up as it goes.",
};

export const PROBLEM: { big: string; text: string; source: string; url: string }[] = [
  { big: "3 companies", text: "ran the main software at more than 70% of US banks in a 2022 survey.", source: "Federal Reserve Bank of Kansas City, 2024", url: "https://www.kansascityfed.org/research/payments-system-research-briefings/market-structure-of-core-banking-services-providers/" },
  { big: "61%", text: "of banks had used the same company for more than 10 years. Changing is costly.", source: "Same report", url: "https://www.kansascityfed.org/research/payments-system-research-briefings/market-structure-of-core-banking-services-providers/" },
  { big: "A warning", text: "from three federal agencies in 2026. They listed unclear prices and unclear fees to leave as things that make it hard for a small bank to change.", source: "Federal Reserve, FDIC and OCC, September 11, 2026", url: "https://www.federalreserve.gov/newsevents/pressreleases/files/bcreg20260911a3.pdf" },
];
export const IDEA: [string, string][] = [
  ["You can always leave.", "Every record comes out in open files, at any time, for free."],
  ["You can check every number.", "Each line in the books opens up to show the entries behind it."],
  ["It knows the rules.", "It compares the books with the legal limits for each kind of lender."],
  ["Small lenders can team up.", "Several lenders can share one loan that is too big for one of them."],
];
export const WHO: Record<Kind, { owner: string; profit: string; note: string }> = {
  bank: { owner: "People who bought a share of it", profit: "Goes to those owners, or stays in the bank", note: "Anyone can be a customer." },
  cu: { owner: "Its members, with one vote each", profit: "Stays inside, or goes back to the members", note: "A person must qualify to join." },
  npo: { owner: "A nonprofit group", profit: "Stays in the bank, or goes to the nonprofit's work", note: "It is a normal bank that pays tax. Anyone can be a customer." },
  city: { owner: "A city", profit: "Stays in the bank, or goes to the city", note: "This is an extra, not the main purpose. It is not settled that Colorado law allows one today." },
};
