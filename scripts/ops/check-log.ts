// Checks the chain of a log that is kept outside the database. Usage: node scripts/ops/check-log.ts <folder>/<bank>.log ...
// Keep the last fingerprint somewhere else. A log that was cut off at the end has a good chain, but another last fingerprint.
import { readFileSync } from "node:fs";
import { brokenAt } from "../../apps/server/src/logfile.ts";
import { sha256 } from "../../apps/server/src/secrets.ts";

for (const file of process.argv.slice(2)) {
  const text = readFileSync(file, "utf8"), lines = text.split("\n").filter((l) => l !== ""), bad = brokenAt(text);
  if (bad !== null) process.exitCode = 1;
  console.log(bad === null ? `${file}: ${lines.length} lines, the chain is right. Last fingerprint ${lines.length ? sha256(lines.at(-1)!) : "none"}.` : `${file}: the chain is broken at line ${bad}. Someone changed or took out a line.`);
}
