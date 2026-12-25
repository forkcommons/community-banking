# What we are building, and for whom

Decided December 23, 2026. If another page in this repo says something different, this page is right.

## Who it is for

1. **Community banks**
2. **Credit unions**
3. **Banks owned by a nonprofit**

All three can use this software under the law as it is. See the [legal briefing](legal-briefing.md).

## How we build it

Decided December 25, 2026. It is our own program, written from nothing. TypeScript, PostgreSQL and Python. No Java and no Fineract code. We take ideas and test numbers from Apache Fineract. See [the prototype](prototype.md).

## City and other public banks

The software **can also** support them. That is not its main purpose, and we do not lead with it. We build the hooks from the start, so that nobody must rebuild the software later.

| Hook | What it does | Who else uses it |
|---|---|---|
| Owner type is a setting | Shareholders, members, a nonprofit or a government | All three groups |
| Limits and rules are settings with dates | A law can change without new code | All three groups |
| Government customers | Marks an account as public money and checks that it is protected | Community banks and nonprofit-owned banks that hold public money |
| Shared loans | Records each owner's part of one loan | All three groups |
| More than one report view from the same books | Bank or credit union rules now. Government accounting rules can be added later | All three groups |
| Record of insider contacts and loans | Shows who asked for what, and who decided | All three groups |

**The test for a hook:** the main groups can use it, or it is only a setting. Work that only a public bank needs waits until a real one asks.

## What stays as research

The [public bank plan](public-bank-plan.md) and its money model stay in the repo. They are background, not the product plan.
