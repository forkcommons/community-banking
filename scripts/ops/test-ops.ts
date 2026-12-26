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
import { one, openBank, openPool, ownsTables } from "../../apps/server/src/db.ts";
import { writeLog } from "../../apps/server/src/logfile.ts";
import { show } from "../../apps/server/src/secrets.ts";

const here = fileURLToPath(new URL(".", import.meta.url)), prefix = process.env["CB_PREFIX"] ?? "cb_", work = mkdtempSync(join(tmpdir(), "cb-ops-"));
const db = `${prefix}test_ops`, owner = `${prefix}owner`, app = `${prefix}app`, password = randomBytes(12).toString("hex");
const keyFile = join(work, "backup.key"), backups = join(work, "backups");
writeFileSync(keyFile, randomBytes(32).toString("base64"), { mode: 0o600 });
const env = { ...process.env, CB_BACKUP_DIR: backups, CB_BACKUP_KEY_FILE: keyFile, CB_BACKUP_DBS: db, CB_OWNER: owner, CB_APP: app };
const sh = (script: string, args: string[] = [], more: object = {}): string => execFileSync("bash", [join(here, script), ...args], { env: { ...env, ...more }, encoding: "utf8" });
const sql = (database: string, text: string): string => execFileSync("psql", ["-v", "ON_ERROR_STOP=1", "-Atq", "-d", database, "-c", text], { encoding: "utf8" });
const done = (x: string): void => console.log(`ok: ${x}`);
try {
  const b = await bank("ops", "bank", "2026-10-01");
  const c = await customer(b, "Otto Example", "person", { taxId: "900112233" }); await open(b, c, "savings", 100_000); await b.pool.end();

  sh("backup.sh");
  const file = join(backups, readdirSync(backups).find((f) => f.endsWith(".gpg"))!);
  assert.ok(!readFileSync(file).includes("Otto Example")); done("an encrypted backup");
  assert.match(sh("verify.sh", [file]), /The books match/); done("the backup loads into a new database and the books match");
  writeFileSync(join(work, "other.key"), "not the key");
  assert.notEqual(spawnSync("bash", [join(here, "verify.sh"), file], { env: { ...env, CB_BACKUP_KEY_FILE: join(work, "other.key") } }).status, 0); done("another key does not open it");
  const far = `${userInfo().username}@localhost:${join(work, "second")}`;
  if (spawnSync("ssh", ["-o", "BatchMode=yes", `${userInfo().username}@localhost`, "true"]).status === 0) { assert.match(sh("copy.sh", [file], { CB_COPY_TO: far }), /copied/); done("the copy over ssh (to this machine itself)"); }
  else {
    // Stand-ins for ssh and scp that work on this machine. They try the steps of copy.sh, not the network.
    writeFileSync(join(work, "ssh"), '#!/usr/bin/env bash\nshift 3; bash -c "$*"\n', { mode: 0o755 });
    writeFileSync(join(work, "scp"), '#!/usr/bin/env bash\nshift 3; n=$#; to=${!n}; cp "${@:1:n-1}" "${to#*:}"\n', { mode: 0o755 });
    assert.match(sh("copy.sh", [file], { CB_COPY_TO: far, PATH: `${work}:${process.env["PATH"]}` }), /copied/); done("the steps of the copy, with stand-ins for ssh and scp");
    console.log(`NOT TESTED: copy.sh over a real network. ${hostname()} does not take ssh from itself.`);
  }
  assert.notEqual(spawnSync("bash", [join(here, "copy.sh"), file], { env: { ...env, CB_COPY_TO: join(work, "same") } }).status, 0); done("a folder on the same machine is not accepted as a second machine");

  sh("roles.sh", [db]);
  sql(db, `alter role ${app} password '${password}'`);
  const appUrl = `postgresql://${app}:${password}@localhost/{db}`, asApp = openPool("test_ops", appUrl);
  assert.equal(await ownsTables(asApp), false);
  await asApp.query("insert into log (staff, what) values (null, 'the app user writes')");
  for (const bad of ["alter table entry disable trigger all", "drop table line", "truncate log", "delete from log", "update entry set memo = 'x'", "create table mine (x int)"]) await assert.rejects(asApp.query(bad), /permission denied|must be owner/, bad);
  await asApp.end(); done("the app user writes rows, but cannot switch off a trigger, drop, truncate or create");

  sql(db, "update setting set value = jsonb_set(value, '{demo}', 'false') where key = 'config'");
  await assert.rejects(openBank("test_ops"), /owns the tables/);
  const start = (url: string): string => execFileSync("node", ["--input-type=module", "-e", `const { openBank } = await import(${JSON.stringify(join(here, "../../apps/server/src/db.ts"))}); const b = await openBank("test_ops"); console.log("opened"); await b.pool.end();`], { env: { ...env, CB_DATABASE_URL: url }, encoding: "utf8" });
  assert.match(start(appUrl), /opened/); done("outside the demo the program starts only as a user that owns nothing");

  const old = process.env["CB_SECRET_KEY"]!, next = "cd".repeat(32), read = async (): Promise<string> => { const p = openPool("test_ops"); try { return (await one<{ s: string }>(p, "select tax_secret s from customer"))!.s; } finally { await p.end(); } };
  execFileSync("node", [join(here, "rekey.ts"), "test_ops"], { env: { ...env, CB_NEW_SECRET_KEY: next } });
  const locked = await read();
  assert.throws(() => show(locked)); process.env["CB_SECRET_KEY"] = next; assert.equal(show(locked), "900112233"); done("a new secret key");
  assert.notEqual(spawnSync("node", [join(here, "rekey.ts"), "test_ops"], { env: { ...env, CB_SECRET_KEY: old, CB_NEW_SECRET_KEY: "ef".repeat(32) } }).status, 0);
  assert.equal(await read(), locked); done("with a wrong old key nothing changes");

  process.env["CB_LOG_DIR"] = work;
  for (const n of [1, 2, 3]) writeLog("test_ops", { kind: "look", staff: "teller", what: `look ${n}` });
  const log = join(work, "test_ops.log"), check = (): number => spawnSync("node", [join(here, "check-log.ts"), log]).status!;
  assert.equal(check(), 0); writeFileSync(log, readFileSync(log, "utf8").replace("look 2", "look 9")); assert.equal(check(), 1); done("the chain of the log finds a changed line");
  console.log("All scripts work.");
} finally {
  sql("postgres", `drop database if exists ${db} with (force)`);
  for (const role of [app, owner]) sql("postgres", `drop role if exists ${role}`);
  rmSync(work, { recursive: true, force: true });
}
