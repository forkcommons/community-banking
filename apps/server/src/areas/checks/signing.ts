// Who must sign for money that leaves an account. A paper check on such an account waits for staff to look at its signatures.
import { one } from "../../db.ts";
import type { Q } from "../../db.ts";

/** SQL: true when a check of this amount on this account needs more than one plain signature: the owners act together,
 *  it is above the limit of one of the signers, or it is above the amount from which two must sign. */
export const needsLookSql = (deposit: string, amount: string): string => `(exists (select 1 from cust_account x where x.deposit = ${deposit} and x.together)
  or exists (select 1 from signer s where s.deposit = ${deposit} and s.active and s.limit_amount < ${amount})
  or exists (select 1 from sign_rule r where r.deposit = ${deposit} and r.two_above < ${amount}))`;
export const needsLook = async (q: Q, deposit: string, amount: number): Promise<boolean> => (await one<{ look: boolean }>(q, `select ${needsLookSql("$1", "$2::bigint")} "look"`, [deposit, amount]))!.look;
export const SIGN_WAIT = "Look at the signatures on the picture";
export const SIGN_BOTH = `${SIGN_WAIT}, and there is not enough money`;
export const SIGN_BAD = "The signatures on the check were not accepted";
export const SIGN_LATE = "The signatures were not checked and accepted in time";
