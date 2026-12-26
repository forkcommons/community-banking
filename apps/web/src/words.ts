// The words that explain each page to a person who has never seen it.
export type Kind = "bank" | "cu" | "npo" | "city";
/** A page of an area has its own name, so any text can be a page. */
export type Page = CorePage | (string & {});
export type CorePage = "today" | "people" | "loans" | "shared" | "transfers" | "books" | "rules" | "approvals" | "close" | "whatif" | "ten" | "reports" | "leave" | "staff";
export const KIND_LABEL: Record<Kind, string> = { bank: "Community bank", cu: "Credit union", npo: "Nonprofit-owned bank", city: "Extra: city bank" };
/** The parts of the list at the left, in order. */
export const GROUPS = ["Every day", "Customers", "Lending", "Money that moves", "Books", "Safety and rules", "Reports and board", "House"] as const;
export type Group = (typeof GROUPS)[number];
export const PAGES: { id: CorePage; group: Group; name: string; asks: string }[] = [
  { id: "today", group: "Every day", name: "Today", asks: "Is everything OK this morning?" },
  { id: "people", group: "Customers", name: "Accounts", asks: "Whose money is here?" },
  { id: "loans", group: "Lending", name: "Loans", asks: "Who borrowed money, and do they pay it back?" },
  { id: "shared", group: "Lending", name: "Shared loans", asks: "Which loans do we share with other lenders?" },
  { id: "transfers", group: "Money that moves", name: "Transfers", asks: "What money goes to other banks, or comes from them?" },
  { id: "approvals", group: "Every day", name: "Second person", asks: "What needs a second person to say yes?" },
  { id: "close", group: "Every day", name: "Close the day", asks: "Do the books match tonight?" },
  { id: "books", group: "Books", name: "The books", asks: "Where does each dollar come from, and where does it go?" },
  { id: "rules", group: "Safety and rules", name: "Rule checks", asks: "Does it stay inside the law?" },
  { id: "whatif", group: "Reports and board", name: "What if", asks: "What if costs go up, or loans go bad?" },
  { id: "ten", group: "Reports and board", name: "Ten years", asks: "Can it last?" },
  { id: "reports", group: "Reports and board", name: "Reports", asks: "What must it tell the government?" },
  { id: "leave", group: "House", name: "Take your data", asks: "What if it wants to leave this software?" },
  { id: "staff", group: "House", name: "Staff", asks: "Who can do what?" },
];
export interface Explainer { what: string; why: string; go: string; words: [string, string][] }
const OWNERS: [string, string] = ["Owners' money", "What is left after it pays everything it owes. It takes the first loss when loans go bad. Bankers call it capital."];
const RESULT: [string, string] = ["Result", "Money earned less money spent. A plus is a profit. A minus is a loss."];
const DEPOSIT: [string, string] = ["Deposit", "Money that people put in. It is still their money, so the lender owes it back."];
export function explain(page: CorePage, kind: Kind): Explainer {
  const cu = kind === "cu", it = cu ? "credit union" : "bank";
  const all: Record<CorePage, Explainer> = {
    today: { what: `The first screen that the person who runs the ${it} sees each morning.`, why: "A small team cannot check everything by hand. The software checks, then shows what is fine (✓) and what needs a person (!).", go: "Look at the list “Needs a person”. Choose a link in it to see the facts.", words: [DEPOSIT, ["Loan", "Money that it lends out. The borrower pays it back with interest."], RESULT] },
    people: { what: "Every account, and the people who own them.", why: "This list must always be right. Each account is a promise to pay that money back.", go: "Enter as a teller. Open an account and put cash in. The balance changes at once.", words: [DEPOSIT, ["On hold", "Money from a check that the customer cannot use yet. The law sets the longest wait."], [cu ? "Share certificate" : "Certificate", "Money that stays in for a set time, at a set rate."]] },
    loans: { what: `The money that the ${it} lent out, who owes it, and who is late.`, why: "The program works out each loan again every night. A payment that was a mistake can be undone. The loan is then the same as if the payment never came.", go: "Open a loan. Look at “What the rest looks like”.", words: [["Rate", "The interest that the borrower pays for one year."], ["APR", "The rate with the loan's fees counted in. The law says that a borrower must see it."], ["Late", "The borrower missed a payment. After 90 days, the interest no longer counts as income."]] },
    shared: { what: "Loans that are too big for one lender. Two or more lenders each pay a part.", why: "Each lender here has its own separate books. They send each other notices, like real lenders do. Every night both sides must have the same numbers.", go: "Look inside the credit union as a manager. A partner's offer waits for an answer there.", words: [["Lead", "The lender that talks to the borrower and collects the payments."], ["Partner", "A lender that owns a part. Bankers call this a participation."]] },
    transfers: { what: "Money that goes to other banks and money that comes from them.", why: "Banks send each other files with many transfers in them. The program checks each file, and it never uses the same file twice.", go: "Save a file and open it. This is the real form that banks use.", words: [["ACH", "The network that carries most pay checks and bills in the United States."], ["Sent back", "A transfer that could not be used, for example because the account number was wrong."]] },
    approvals: { what: "Big or risky actions wait here until a second person says yes.", why: "One person alone cannot take money or make a loan. This stops both mistakes and theft.", go: "Enter as a manager and say yes to something. Then try to approve a thing that you asked for yourself.", words: [["Teller", "The person who helps customers at the counter."], ["Manager", "The person who approves."]] },
    close: { what: `At the end of each day, the ${it} closes its books. The program adds interest, collects loan payments and sends transfers.`, why: "All of it happens, or none of it. If one cent does not match, the day cannot close.", go: "Enter as a manager. Close the day. It takes a few seconds.", words: [["Bank day", "The date that the bank works on. It moves only when the day closes."]] },
    books: { what: `The full record of the ${it}'s money: what it owns, what it owes, what it earned and what it spent.`, why: "Every balance on every page comes from here. Nobody can change or erase an entry. A mistake gets a new entry that undoes it.", go: "Choose “Loans”. Then open one entry. Its lines add up to zero.", words: [["Entry", "One thing that happened. It has two sides or more, and they add up to zero."], OWNERS, ["Set aside for bad loans", "The part of the loans that it expects not to get back. It has a minus."]] },
    rules: { what: `The main legal limits for this kind of ${it}, next to its own numbers.`, why: "These limits are not only for show. A loan that breaks one cannot be approved.", go: "Read one check. Then choose the link below it to read the law itself.", words: [["OK", "The number is inside the limit."], ["Look at this", "It is close to a limit."], ["From", "The day that this program starts to use the number. A new number can start on a later day."]] },
    whatif: { what: "A tool to change three things and see a new yearly result at once.", why: "A board can test an idea before it spends real money.", go: "Move “Loans that are never paid back” to the right. Watch the owners' money get smaller.", words: [["Running cost", "Staff, computers, buildings and everything else it needs to stay open."], OWNERS, RESULT] },
    ten: { what: "One year, repeated ten times, with growth that you choose.", why: "One year proves little. This page shows if it can live through a hard time.", go: "Check the box “Add a hard time”. Look at years 4, 5 and 6.", words: [["Safety level", "The owners' money as a part of everything it owns. If it falls too low, the government steps in."], OWNERS] },
    reports: { what: "Reports that the program fills from the books.", why: "Nobody should have to type the same numbers again.", go: "Open “Large cash”. The law says that a bank must report people who use more than $10,000 in cash in one day.", words: [["Call Report", "The main report on a bank's money. It goes to the government four times a year."]] },
    leave: { what: `One file with everything that the ${it} has.`, why: "This is the point of the whole project. If it is easy to leave, the software must earn its place.", go: "Enter as an admin and ask for a copy. Then enter as a manager and say yes. Then enter as the admin again and save it.", words: [["Fingerprint", "A short code made from the whole file. If one letter changes, the code changes too."]] },
    staff: { what: "The people who work here, and the job that each one has.", why: "A person can do only what the job needs. A thief who gets one password still cannot do much.", go: "Enter as an admin and add a teller. Then change to manager and let the new person start. Only the manager can see the code for the person's phone.", words: [["Phone code", "An app on the phone shows a new six-digit number every 30 seconds. A password alone is not enough."]] },
  };
  return all[page];
}
/** The jobs. In the demo, `id` picks one person when two people have the same job. */
export const ROLES: { role: string; id?: string; name: string; does: string; more?: boolean }[] = [
  { role: "teller", name: "Teller", does: "Takes cash and checks, opens accounts, sends transfers." },
  { role: "lender", name: "Lender", does: "Writes loan applications and pays out loans." },
  { role: "manager", name: "Manager", does: "Says yes or no, and closes the day." },
  { role: "manager", id: "demo-manager2", name: "Second manager", does: "Says yes or no to what the first manager asks for." },
  // For the loan committee, which needs two managers besides the one who decides. Not on the first page.
  { role: "manager", id: "demo-manager3", name: "Third manager", does: "Votes in the loan committee.", more: true },
  { role: "operations", name: "Back office", does: "Watches money that moves between banks, returned items and the daily match with the Fed." },
  { role: "compliance", name: "Rules officer", does: "Checks alerts about crime, and that the bank follows the law." },
  { role: "board", name: "Board member", does: "Reads the board papers and votes. Sees no customer names." },
  { role: "admin", name: "Admin", does: "Adds staff, changes limits, takes a full copy." },
  { role: "auditor", name: "Auditor", does: "Sees everything and can change nothing." },
];
export const ACTION: Record<string, string> = {
  "customer.add": "Add a customer", "deposit.open": "Open an account", "deposit.owner": "Add an owner", "deposit.close": "Close an account", "cash.in": "Cash deposit", "cash.out": "Cash withdrawal", "check.in": "Check deposit", move: "Move money", "entry.undo": "Undo an entry", "transfer.send": "Send money to another bank", "ach.receive": "Load a transfer file",
  "loan.ask": "Loan application", "loan.decide": "Decide a loan", "loan.cancel": "Cancel a loan", "loan.fund": "Pay out a loan", "loan.pay": "Loan payment", "loan.undo": "Undo a loan payment", "loan.rate": "Change a loan's rate", "loan.waive": "Take off a late fee", "loan.resume": "Count interest again", "loan.lose": "Write off a loan", "loan.autopay": "Set automatic payments", "part.answer": "Answer a partner's offer",
  "books.journal": "Write in the books by hand", "product.rate": "Set a deposit rate", "rule.set": "Change a legal limit", "staff.add": "Add a staff member", "staff.start": "Let a new staff member start", "export.make": "Take a full copy", "day.close": "Close the day",
};
