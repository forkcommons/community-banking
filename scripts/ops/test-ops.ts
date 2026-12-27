// Tries every script in this folder on made-up test databases, on a test machine where this user is a database superuser.
// Usage: node scripts/ops/test-ops.ts      It makes and drops its own databases and database users. Never run it where real data is.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bank, customer, open } from "../../apps/server/test/helpers.ts";
import { createDatabase, one, openBank, openPool, ownsTables } from "../../apps/server/src/db.ts";
import { act } from "../../apps/server/test/helpers.ts";
import { writeLog } from "../../apps/server/src/logfile.ts";
import { hide, sha256, show } from "../../apps/server/src/secrets.ts";

const here = fileURLToPath(new URL(".", import.meta.url)), prefix = process.env["CB_PREFIX"] ?? "cb_", work = mkdtempSync(join(tmpdir(), "cb-ops-"));
const db = `${prefix}test_ops`, db2 = `${prefix}test_ops2`, made = `${prefix}test_ops_made`, owner = `${prefix}opstest_owner`, app = `${prefix}opstest_app`, password = randomBytes(12).toString("hex");
const keyFile = join(work, "backup.key"), backups = join(work, "backups");
writeFileSync(keyFile, randomBytes(32).toString("base64"), { mode: 0o600 });
const env = { ...process.env, CB_BACKUP_DIR: backups, CB_BACKUP_KEY_FILE: keyFile, CB_BACKUP_DBS: db, CB_OWNER: owner, CB_APP: app };
const sh = (script: string, args: string[] = [], more: object = {}): string => execFileSync("bash", [join(here, script), ...args], { env: { ...env, ...more }, encoding: "utf8" });
const sql = (database: string, text: string): string => execFileSync("psql", ["-v", "ON_ERROR_STOP=1", "-Atq", "-d", database, "-c", text], { encoding: "utf8" });
const done = (x: string): void => console.log(`ok: ${x}`);
const run = (script: string, args: string[], more: object = {}): { status: number | null; out: string } => { const r = spawnSync("bash", [join(here, script), ...args], { env: { ...env, ...more }, encoding: "utf8" }); return { status: r.status, out: r.stdout + r.stderr }; };
// The users of this test have their own names. It never takes over one that is there.
if (sql("postgres", `select count(*) from pg_roles where rolname in ('${owner}','${app}')`).trim() !== "0") { console.error(`The users ${owner} or ${app} are there already. Remove them by hand if they are left from an old test.`); process.exit(2); }
try {
  const b = await bank("ops", "bank", "2026-10-01");
  const c = await customer(b, "Otto Example", "person", { taxId: "900112233" }); await open(b, c, "savings", 100_000); await b.pool.end();

  sh("backup.sh");
  assert.equal(sql(db, "select count(*) from house_backup where kind = 'backup' and ok").trim(), "1"); done("the backup writes down that it worked");
  const file = join(backups, readdirSync(backups).find((f) => f.endsWith(".gpg"))!);
  assert.ok(!readFileSync(file).includes("Otto Example")); done("an encrypted backup");
  assert.match(sh("verify.sh", [file]), /The books match/); done("the backup loads into a new database and the books match");
  const half = run("backup.sh", [], { CB_BACKUP_DBS: `${prefix}no_such_db ${db}` });
  assert.equal(half.status, 1); assert.match(half.out, /FAILED: \S*no_such_db/); assert.match(half.out, new RegExp(`/${db}-.*gpg`)); done("a database that fails does not stop the next one");
  const unreachable = run("backup.sh", [], { CB_COPY_TO: "nobody-such@localhost:/nowhere" });
  assert.equal(unreachable.status, 1); assert.match(unreachable.out, /second machine/); done("a second machine that cannot be reached is an error, and the backup stays");
  assert.match(sh("verify.sh"), /The books match/); assert.equal(run("verify.sh", [], { CB_BACKUP_DBS: `${db} ${prefix}no_such_db`, CB_VERIFY_DAY: "1" }).status, 1); done("the daily check takes each database in turn");
  assert.equal(sql(db, "select count(*) from house_backup where kind = 'load test' and ok").trim(), "1"); done("the daily load test writes down that it worked");
  assert.equal(sql(db, "select count(*) from house_backup where kind = 'backup' and not ok and what like '%second machine%'").trim(), "1"); done("a failed copy is written down as a failed backup");
  sql("postgres", `create database ${db2}`);
  const schema = execFileSync("pg_dump", ["--schema-only", "--no-owner", "-d", db], { encoding: "utf8" });
  execFileSync("psql", ["-v", "ON_ERROR_STOP=1", "-q", "-d", db2], { input: schema, stdio: ["pipe", "ignore", "pipe"] });
  const emptyProof = spawnSync("node", [join(here, "prove.ts"), db2], { env: { ...env, CB_PREFIX: "" }, encoding: "utf8" });
  assert.equal(emptyProof.status, 1); assert.match(emptyProof.stdout, /empty/); done("an empty copy does not pass");
  writeFileSync(join(work, "other.key"), "not the key");
  assert.notEqual(spawnSync("bash", [join(here, "verify.sh"), file], { env: { ...env, CB_BACKUP_KEY_FILE: join(work, "other.key") } }).status, 0); done("another key does not open it");
  const far = `${userInfo().username}@localhost:${join(work, "second")}`;
  if (spawnSync("ssh", ["-o", "BatchMode=yes", `${userInfo().username}@localhost`, "true"]).status === 0) { assert.match(sh("copy.sh", [file], { CB_COPY_TO: far }), /copied/); done("the copy over ssh (to this machine itself)"); }
  else {
    // Stand-ins for ssh and scp that work on this machine. They try the steps of copy.sh, not the network.
    writeFileSync(join(work, "ssh"), '#!/usr/bin/env bash\nwhile [ "$1" = -o ]; do shift 2; done; shift; bash -c "$*"\n', { mode: 0o755 });
    writeFileSync(join(work, "scp"), '#!/usr/bin/env bash\nwhile [ "$1" = -q ] || [ "$1" = -o ]; do if [ "$1" = -q ]; then shift; else shift 2; fi; done; n=$#; to=${!n}; cp "${@:1:n-1}" "${to#*:}"\n', { mode: 0o755 });
    assert.match(sh("copy.sh", [file], { CB_COPY_TO: far, PATH: `${work}:${process.env["PATH"]}` }), /copied/); done("the steps of the copy, with stand-ins for ssh and scp");
    console.log(`NOT TESTED: copy.sh over a real network. ${hostname()} does not take ssh from itself.`);
  }
  assert.notEqual(spawnSync("bash", [join(here, "copy.sh"), file], { env: { ...env, CB_COPY_TO: join(work, "same") } }).status, 0); done("a folder on the same machine is not accepted as a second machine");

  sh("roles.sh", [db]);
  sql(db, `alter role ${app} password '${password}'`);
  const appUrl = `postgresql://${app}:${password}@localhost/{db}`, asApp = openPool("test_ops", appUrl);
  assert.equal(await ownsTables(asApp), false);
  await asApp.query("insert into log (staff, what) values (null, 'the app user writes')");
  for (const bad of ["alter table entry disable trigger all", "drop table line", "truncate log", "delete from log", "delete from command", "update entry set memo = 'x'", "create table mine (x int)"]) await assert.rejects(asApp.query(bad), /permission denied|must be owner/, bad);
  await asApp.end(); done("the app user writes rows, but cannot switch off a trigger, drop, truncate or create");

  sql(db, "update setting set value = jsonb_set(value, '{demo}', 'false') where key = 'config'");
  await assert.rejects(openBank("test_ops"), /owns the tables/);
  const start = (url: string): string => execFileSync("node", ["--input-type=module", "-e", `const { openBank } = await import(${JSON.stringify(join(here, "../../apps/server/src/db.ts"))}); const b = await openBank("test_ops"); console.log("opened"); await b.pool.end();`], { env: { ...env, CB_DATABASE_URL: url }, encoding: "utf8" });
  assert.match(start(appUrl), /opened/); done("outside the demo the program starts only as a user that owns nothing");

  // Making a new database later, with an owner who may not create databases.
  sql("postgres", `alter role ${owner} password '${password}'`);
  process.env["CB_OWNER_URL"] = `postgresql://${owner}:${password}@localhost/{db}`;
  await (await createDatabase("test_ops_made")).end();
  delete process.env["CB_OWNER_URL"];
  assert.equal(sql(made, "select tableowner from pg_tables where tablename = 'entry'").trim(), owner); done("a new database is made with the admin and filled by the owner");

  const old = process.env["CB_SECRET_KEY"]!, next = "cd".repeat(32);
  const b2 = await bank("ops", "bank", "2026-10-01"), who = await customer(b2, "Otto Example", "person", { taxId: "900112233" });
  await b2.pool.query("update staff set totp = $1 where id = 'teller'", [hide("PHONECODE")]);
  assert.equal((await act(b2, "teller", "customer.change", { customer: who, taxId: "900445566" })).status, "waiting"); await b2.pool.end();
  sql("postgres", `drop database ${db2}`); sql("postgres", `create database ${db2} template ${db}`);
  const read = async (id: string): Promise<string[]> => { const p = openPool(id); try { const x = await one<{ a: string; b: string; c: string }>(p, "select (select tax_secret from customer) a, (select totp from staff where id = 'teller') b, (select secret from command where secret is not null) c"); return [x!.a, x!.b, x!.c]; } finally { await p.end(); } };
  const rekey = (ids: string[], more: object = {}): { status: number | null; out: string } => { const x = spawnSync("node", [join(here, "rekey.ts"), ...ids], { env: { ...env, CB_NEW_SECRET_KEY: next, ...more }, encoding: "utf8" }); return { status: x.status, out: x.stdout + x.stderr }; };
  const before = await read("test_ops");
  assert.notEqual(rekey(["test_ops"], { CB_SECRET_KEY: "ef".repeat(32) }).status, 0); assert.deepEqual(await read("test_ops"), before); done("with a wrong old key nothing changes");
  const stopped = rekey(["test_ops", "test_no_such", "test_ops2"]);
  assert.equal(stopped.status, 1); assert.match(stopped.out, /On the new key: test_ops\. Not changed: test_no_such, test_ops2\./);
  assert.equal(rekey(["test_ops", "test_ops2"]).status, 0); done("a key change that stopped half way goes on");
  for (const id of ["test_ops", "test_ops2"]) {
    const [tax, totp, input] = await read(id);
    process.env["CB_SECRET_KEY"] = next; assert.equal(show(tax!), "900112233"); assert.equal(show(totp!), "PHONECODE"); assert.match(show(input!), /900445566/);
    process.env["CB_SECRET_KEY"] = old; for (const v of [tax!, totp!, input!]) assert.throws(() => show(v));
  }
  done("tax numbers, phone codes and waiting requests are on the new key in both databases");

  process.env["CB_LOG_DIR"] = work;
  for (const n of [1, 2, 3]) writeLog("test_ops", { kind: "look", staff: "teller", what: `look ${n}` });
  const log = join(work, "test_ops.log"), check = (...args: string[]): number => spawnSync("node", [join(here, "check-log.ts"), ...args, log]).status!;
  const whole = readFileSync(log, "utf8"), last = sha256(whole.trimEnd().split("\n").at(-1)!);
  assert.equal(check("--has", last), 0);
  writeFileSync(log, `${whole.split("\n").slice(0, 2).join("\n")}\n`); assert.equal(check(), 0); assert.equal(check("--has", last), 1); done("a log that was cut at the end is found with the noted fingerprint");
  writeFileSync(log, whole.replace("look 2", "look 9")); assert.equal(check(), 1); done("the chain of the log finds a changed line");
  console.log("All scripts work.");
} finally {
  for (const name of [db, db2, made]) sql("postgres", `drop database if exists ${name} with (force)`);
  for (const role of [app, owner]) sql("postgres", `drop role if exists ${role}`);
  rmSync(work, { recursive: true, force: true });
}
