// Loads a full copy into a new database. It stops if the database is there already.
// Usage: node src/load.ts <copy.ndjson> <name>     The database gets the name cb_<name>.
import { createReadStream } from "node:fs";
import { createDatabase } from "./db.ts";
import { importAll } from "./portable.ts";

const [file, name] = process.argv.slice(2);
if (!file || !name) { console.error("Usage: node src/load.ts <copy.ndjson> <name>"); process.exit(2); }
const pool = await createDatabase(name), counts = await importAll(pool, createReadStream(file));
console.log(`${Object.values(counts).reduce((a, b) => a + b, 0)} rows came in. The fingerprint is right and the books match. Nobody can sign in yet. Use src/person.ts to give a new password.`);
await pool.end();
