// Gives a staff member a new password and phone code, for the first admin of a new bank or after a full copy was loaded.
// Only a person with access to the server can run this. The action log shows it.
// Usage: node src/person.ts <bank> <sign-in name> [<job> <name>]     The job and the name are for a new person.
import { randomBytes } from "node:crypto";
import { openBank } from "./db.ts";
import { hashPassword, hide, newTotpSecret } from "./secrets.ts";
import { writeLog } from "./logfile.ts";

const [bank, id, role, ...name] = process.argv.slice(2);
if (!bank || !id || (role && !name.length)) { console.error("Usage: node src/person.ts <bank> <sign-in name> [<job> <name>]"); process.exit(2); }
const { pool } = await openBank(bank), password = randomBytes(12).toString("base64url"), code = newTotpSecret();
if (role) await pool.query("insert into staff (id, name, role) values ($1, $2, $3)", [id, name.join(" "), role]);
const { rowCount } = await pool.query("update staff set password = $2, totp = $3, totp_step = 0, failed = 0, locked_until = null, active = true, off = null, lock_from = null, lock_to = null, code_for = null, must_change = true where id = $1 and role <> 'system'", [id, hashPassword(password), hide(code)]);
if (rowCount) {
  await pool.query("delete from session where staff = $1", [id]);
  await pool.query("insert into log (staff, what, about) values (null, 'new password from the server', $1)", [id]);
  writeLog(bank, { kind: "look", staff: null, what: "new password from the server", about: id });
  console.log(`Name: ${id}\nPassword: ${password}\nPhone code: ${code}\nWrite these down now. The program does not show them again.`);
} else { console.error(`There is no staff member ${id}.`); process.exitCode = 1; }
await pool.end();
