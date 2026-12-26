// Card numbers for the prototype. The first six digits are made up, and the last digit is a check digit.
// Luhn's rule catches a mistyped digit before the number goes anywhere.
export const CARD_PREFIX = "999999";
const DIGITS = /^\d{12,19}$/;

/** True when the last digit is the right check digit for the others. */
export function cardOk(number: string): boolean {
  if (!DIGITS.test(number)) return false;
  let sum = 0;
  for (let i = 0; i < number.length; i++) {
    let d = Number(number[number.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

/** The one digit that makes the whole number pass the check. */
export function cardCheckDigit(body: string): string {
  if (!/^\d+$/.test(body)) throw new RangeError("a card body has digits only");
  for (let c = 0; c <= 9; c++) if (cardOk(body + c)) return String(c);
  throw new Error("There is no check digit.");
}

/** A made-up 16-digit card number: 999999, nine serial digits, and the check digit. */
export function cardNumber(serial: number): string {
  if (!Number.isInteger(serial) || serial < 1 || serial > 999_999_999) throw new RangeError("card serial is out of range");
  const body = CARD_PREFIX + String(serial).padStart(9, "0");
  return body + cardCheckDigit(body);
}
