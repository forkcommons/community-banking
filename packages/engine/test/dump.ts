// Writes made-up loans and our answers to a file. checker/check_loans.py works them out a second way.
import { writeFileSync } from "node:fs";
import { interestDue, lineInterest } from "../src/index.ts";
import { lineStory, planStory, story } from "./helpers.ts";
const count = Number(process.argv[3] ?? 1500);
const loanOut = (seed: number, s: ReturnType<typeof story>): object => ({ seed, terms: s.terms, events: s.events, states: s.states.map((x) => ({ day: x.day, status: x.status, principal: x.principal, interest: x.status === "active" ? interestDue(x) : 0, fees: x.fees, stopped: x.stopped, interestPaid: x.interestPaid, feesPaid: x.feesPaid, lost: x.lost, bills: x.owed.map((o) => [o.due, o.amount, o.paid]) })) });
const lineOut = (seed: number): object => { const s = lineStory(seed); return { seed, line: true, terms: s.terms, events: s.events, states: s.states.map((x) => ({ day: x.day, status: x.status, principal: x.principal, interest: x.status === "open" ? lineInterest(x) : 0, fees: x.fees, stopped: x.stopped, frozen: x.frozen, interestPaid: x.interestPaid, feesPaid: x.feesPaid, lost: x.lost, bills: x.owed.map((o) => [o.due, o.amount, o.paid]) })) }; };
const out = [
  ...Array.from({ length: count }, (_, i) => loanOut(100_000 + i, story(100_000 + i))),
  ...Array.from({ length: count }, (_, i) => loanOut(200_000 + i, planStory(200_000 + i))),
  ...Array.from({ length: Math.ceil(count / 3) }, (_, i) => lineOut(300_000 + i)),
];
writeFileSync(process.argv[2]!, JSON.stringify(out));
console.log(`${out.length} loans and lines written`);
