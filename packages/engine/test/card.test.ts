import assert from "node:assert/strict";
import { test } from "node:test";
import { CARD_PREFIX, cardCheckDigit, cardNumber, cardOk } from "../src/index.ts";

test("card numbers start with 999999 and end with the right check digit", () => {
  for (const n of [1, 2, 42, 999_999_999]) {
    const x = cardNumber(n);
    assert.equal(x.length, 16); assert.ok(x.startsWith(CARD_PREFIX)); assert.ok(cardOk(x));
    assert.equal(cardCheckDigit(x.slice(0, 15)), x[15]);
    for (let i = 0; i < 16; i++) {
      const bad = x.slice(0, i) + String((Number(x[i]) + 1) % 10) + x.slice(i + 1);
      assert.ok(!cardOk(bad), "one changed digit must fail");
    }
  }
});
test("the Luhn check agrees with a known good number", () => {
  assert.ok(cardOk("4532015112830366")); assert.ok(!cardOk("4532015112830367"));
  assert.ok(!cardOk("123")); assert.ok(!cardOk("999999999999999a"));
  assert.throws(() => cardNumber(0)); assert.throws(() => cardNumber(1_000_000_000));
});
