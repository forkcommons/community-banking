// Writes made-up loans and our answers to a file. checker/check_loans.py works them out a second way.
import { writeFileSync } from "node:fs";
import { interestDue } from "../src/index.ts";
import { story } from "./helpers.ts";
const count = Number(process.argv[3] ?? 1500);
const out = Array.from({ length: count }, (_, i) => {
  const s = story(100_000 + i);
  return { seed: 100_000 + i, terms: s.terms, events: s.events, states: s.states.map((x) => ({ day: x.day, status: x.status, principal: x.principal, interest: x.status === "active" ? interestDue(x) : 0, fees: x.fees, stopped: x.stopped, interestPaid: x.interestPaid, feesPaid: x.feesPaid, lost: x.lost, bills: x.owed.map((o) => [o.due, o.amount, o.paid]) })) };
});
writeFileSync(process.argv[2]!, JSON.stringify(out));
console.log(`${count} loans written`);
