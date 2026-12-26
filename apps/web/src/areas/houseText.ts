// Pure words for the house screens: insurance signs and the law that fits the kind of institution.
import type { Kind } from "../words.ts";

export interface SignLine { text: string; italic?: boolean }
export interface SignText { aria: string; top: string; agency: string; lines: SignLine[]; pretend: boolean }

export function insuranceSign(kind: Kind, demo = false, where: "screen" | "window" = "screen"): SignText | null {
  if (kind === "city") return null;
  if (kind === "cu") return {
    aria: "Share insurance sign", top: "Official NCUA sign", agency: "NCUA",
    lines: [
      { text: "Your savings federally insured to at least $250,000 and backed by the full faith and credit of the United States Government." },
      { text: "National Credit Union Administration, a U.S. Government Agency." },
    ],
    pretend: demo,
  };
  return {
    aria: "Deposit insurance sign", top: "Official FDIC sign", agency: "FDIC",
    lines: where === "window"
      ? [
          { text: "Each depositor insured to at least $250,000." },
          { text: "Federal Deposit Insurance Corporation, www.fdic.gov" },
          { text: "Backed by the full faith and credit of the United States Government." },
        ]
      : [{ text: "FDIC-Insured—Backed by the full faith and credit of the U.S. Government.", italic: true }],
    pretend: demo,
  };
}

export const securityLaw = (kind: Kind): string => kind === "cu"
  ? "12 CFR 748.1 and 748.2 ask for a written security program, steps for opening and closing, training, and a report to the board each year."
  : "12 CFR 21 subpart A and 12 CFR 326 subpart A ask for a written security program, steps for opening and closing, training, and a report to the board each year.";
export const securityExplain = (kind: Kind): string => kind === "cu"
  ? "12 CFR 748.1 and 748.2 ask for written security steps. Two people and a time for each step make a record that an examiner can read."
  : "12 CFR 21 subpart A and 12 CFR 326 subpart A ask for written security steps. Two people and a time for each step make a record that an examiner can read.";
export const fileLaw = (kind: Kind): string => kind === "cu"
  ? "12 USC 1785(d) says a person convicted of a crime of dishonesty may not work at an insured credit union without the NCUA's written consent."
  : "12 USC 1829 says a person convicted of a crime of dishonesty may not work at an insured bank without the FDIC's written consent.";
export const fileShort = (kind: Kind): string => kind === "cu"
  ? "The day the credit union checked that a person may work here under 12 USC 1785(d). The program keeps the date only, never the private record."
  : "The day the bank checked that a person may work here under 12 USC 1829. The program keeps the date only, never the private record.";
export const consentLabel = (kind: Kind): string => kind === "cu" ? "Needs NCUA consent" : "Needs FDIC consent";
export const fileResult = (result: string, kind: Kind): string => result === "needs consent" ? consentLabel(kind) : result === "clear" ? "Clear" : result === "waiting" ? "Waiting" : result;
