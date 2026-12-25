import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { one, tx } from "../src/db.ts";
import type { Bank } from "../src/db.ts";
import { act, answer, bal, bank, clean, customer, ok, open, refused } from "./helpers.ts";

let b: Bank, ann = "", acct = "", other = "";
before(async () => { b = await bank("ledger", "bank", "2026-10-01"); ann = await customer(b, "Ann"); acct = await open(b, ann, "checking", 100_000); other = await open(b, ann, "checking", 100_000); });
after(async () => { await clean(b); await b.pool.end(); });

test("the database itself refuses to break the books", async () => {
  const no = (sql: string, why: RegExp): Promise<void> => assert.rejects(tx(b.pool, (q) => q.query(sql)), why);
  await no("update line set amount = amount + 1", /cannot be changed/);
  await no("delete from line", /cannot be changed/);
  await no("update entry set memo = 'x'", /cannot be changed/);
  await no("truncate line, entry cascade", /cannot be changed/);
  await no("insert into line values (1, '2100', 5)", /closed/);
  await no("insert into entry (day, kind, memo) values ('2026-10-01', 'x', 'empty')", /does not add up/);
  await no("with e as (insert into entry (day, kind, memo) values ('2026-10-01', 'x', 'one side') returning id) select id from e; ", /does not add up/);
});
test("a button that is pressed 20 times moves the money once", async () => {
  const key = randomUUID(), before = await bal(b, acct);
  const all = await Promise.all(Array.from({ length: 20 }, () => act(b, "teller", "cash.in", { deposit: acct, amount: 700 }, key)));
  assert.equal(await bal(b, acct), before - 700);
  assert.equal(new Set(all.map((o) => JSON.stringify(o))).size, 1);
  await assert.rejects(act(b, "teller", "cash.in", { deposit: acct, amount: 701 }, key), /something else/);
  await assert.rejects(act(b, "boss", "cash.in", { deposit: acct, amount: 700 }, key), /something else/);
});
test("many people at once: no money is lost, and no account goes below zero", async () => {
  const total = (await bal(b, acct)) + (await bal(b, other));
  const got = await Promise.all(Array.from({ length: 60 }, (_, i) => act(b, "teller", "move", { from: i % 2 ? acct : other, to: i % 2 ? other : acct, amount: 30_000 + i })));
  assert.ok(got.every((o) => ["done", "refused"].includes(o.status)));
  assert.equal((await bal(b, acct)) + (await bal(b, other)), total);
  assert.ok((await bal(b, acct)) <= 0 && (await bal(b, other)) <= 0);
});
test("a big action waits for a second person", async () => {
  await ok(b, "teller", "cash.in", { deposit: acct, amount: 2_000_000 });
  const start = await bal(b, acct), o = await act(b, "boss", "cash.out", { deposit: acct, amount: 600_000 });
  assert.equal(o.status, "waiting"); assert.equal(await bal(b, acct), start);
  await assert.rejects(answer(b, "boss", o.key), /second person/);
  await assert.rejects(answer(b, "teller", o.key), /job/);
  const both = await Promise.allSettled([answer(b, "boss2", o.key), answer(b, "admin", o.key)]);
  assert.equal(both.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(await bal(b, acct), start + 600_000);
  const two = await act(b, "boss", "cash.out", { deposit: acct, amount: 600_000 });
  assert.equal((await answer(b, "boss2", two.key, false)).status, "declined"); assert.equal(await bal(b, acct), start + 600_000);
  const three = await act(b, "boss", "cash.out", { deposit: acct, amount: 1_000_000 }), four = await act(b, "boss", "cash.out", { deposit: acct, amount: 1_000_000 });
  await answer(b, "boss2", three.key);
  assert.equal((await answer(b, "boss2", four.key)).status, "refused", "the money is gone when the second yes comes");
});
test("each job has its own actions, and a refused action is written down", async () => {
  await assert.rejects(act(b, "auditor", "cash.in", { deposit: acct, amount: 1 }), /job/);
  await assert.rejects(act(b, "teller", "day.close", { day: "2026-10-01" }), /job/);
  for (const amount of [0, -5, 1.5, 1e15, "7", null]) await assert.rejects(act(b, "teller", "cash.in", { deposit: acct, amount }));
  await assert.rejects(act(b, "teller", "constructor", {}), /no such command/);
  await refused(b, "teller", "cash.out", { deposit: other, amount: 499_999 }, /Not enough/);
  assert.ok((await one<{ n: number }>(b.pool, "select count(*) n from command where status = 'refused'"))!.n > 0);
});
