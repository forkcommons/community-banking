// A Universal Loan Identifier (ULI) and its check digit: 12 CFR part 1003, appendix C (ISO/IEC 7064, MOD 97-10).
// Letters count as 10 to 35 (A = 10, B = 11, ... Z = 35). The check digits make the whole number leave 1 when divided by 97.
const numeric = (s: string): string => [...s.toUpperCase()].map((c) => {
  if (c >= "A" && c <= "Z") return String(c.charCodeAt(0) - 55);
  if (c >= "0" && c <= "9") return c;
  throw new RangeError("A ULI has only letters and numbers.");
}).join("");

/** The two check digits for what comes before them: the bank's LEI and the bank's own loan number. */
export function uliCheckDigits(body: string): string {
  if (!body) throw new RangeError("A ULI needs an LEI and a loan number first.");
  const n = BigInt(numeric(body) + "00") % 97n;
  return String(98n - n).padStart(2, "0");
}
/** Adds the two check digits to the end. */
export const makeUli = (body: string): string => body + uliCheckDigits(body);
/** True when a ULI has its check digits right and has no other character. */
export function uliValid(uli: string): boolean {
  try { return BigInt(numeric(uli)) % 97n === 1n; } catch { return false; }
}
