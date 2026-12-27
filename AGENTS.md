# Take over this project

For a person or an AI agent who starts with nothing but this repository.

## What it is
Open source core banking for community banks, credit unions and banks owned by a nonprofit. City banks are an extra that the code supports and the project does not promote. Apache 2.0. Version 0.0.1, a prototype with made-up data only.

Website: https://forkcommons.github.io/community-banking/ (from `website/`, published by `.github/workflows/pages.yml`). The mock-up under `/demo/` is built from `src/`.

## Read in this order
1. [README.md](README.md)
2. [docs/architecture.md](docs/architecture.md)
3. [docs/gap-report.md](docs/gap-report.md): what a small bank needs, what is done, what is open
4. [docs/building-areas.md](docs/building-areas.md), [docs/engine.md](docs/engine.md)
5. [docs/manual/technical-guide.md](docs/manual/technical-guide.md), [docs/operations.md](docs/operations.md)
6. [docs/direction.md](docs/direction.md): why the project is shaped this way

Maintainers also have a private repository, `forkcommons/community-banking-private`, branch `notes`: decisions, test machines and history. You do not need it to build or test.

## Set up and test
Linux, Node 22.18+, pnpm 10, PostgreSQL 18 with a role that can create databases, and [uv](https://docs.astral.sh/uv/) for the Python checker.

```bash
pnpm install
pnpm typecheck
pnpm test                                        # engine and mock-up, no database
pnpm test:server                                 # server, needs PostgreSQL, the long one
node --test apps/server/test/cash.test.ts        # one area
node scripts/action-names.ts                     # every action has a plain name
export CB_SECRET_KEY=$(openssl rand -hex 32)
CB_PREFIX=try_ pnpm practice 8                   # ERASES and fills try_bank, try_cu, try_npo, try_city
pnpm build:web && CB_PREFIX=try_ pnpm start      # http://127.0.0.1:4170/
```

Without `CB_PREFIX`, the databases are `cb_*`. CI (`.github/workflows/ci.yml`) also runs the Python checker on made-up loans and on eight practice days. It skips changes that are only documents or website.

## Rules of the work
- Money moves only through the ledger. Amounts are whole cents.
- A legal limit or a number needs a source that was read. Mark your own choices as your own.
- Made-up data only. The town is Vista Verde. Made-up routing numbers start with 99.
- Do not copy code from another core banking program.
- Change TypeScript math and `checker/` together. They must agree.
- Screen words are plain and short. Every new action gets a plain name.
- After a change of screens, run `node scripts/manual-pages.ts` (writes `docs/manual/every-page.md`) and see whether `docs/manual/` and the website pictures (`scripts/pictures.mjs`) are still true.
- The version is in the `package.json` files, `checker/pyproject.toml` and `website/index.html`.
- There is no upgrade path yet: a new schema needs new databases ([docs/prototype.md](docs/prototype.md)).
- Do not add your email address or machine names to commits or files. Use a GitHub no-reply address.

## Known open items
- The 7 needs that are partly met in the gap report need people, machines or files from outside.
- The manual's screen words were checked against the code. Nobody has clicked through every step.
- Behind a web proxy, all online customers share one "too many tries" limit: the server does not read forwarded addresses.
- ID-number fingerprints of cash buyers of bank checks are not made again when the secret key changes.
- Small screen faults, reported and not repaired: the stop-payment form offers "by phone" where the server refuses it for paper checks; a large over or short says a manager signs, and Back office may too; the collector form asks for a sign-in name where a list exists; "Write in the books by hand" has two forms with different jobs.
- The Spanish has not been checked by a translator. There is no narrated video.
