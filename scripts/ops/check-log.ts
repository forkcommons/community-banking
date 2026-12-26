// Checks the chain of a log that is kept outside the database.
// Usage: node scripts/ops/check-log.ts [--has <fingerprint>] <folder>/<bank>.log ...
// Write the last fingerprint down each day. Later, --has shows that the line with it is still there. Without it the log was cut.
import { readFileSync } from "node:fs";
import { brokenAt } from "../../apps/server/src/logfile.ts";
import { sha256 } from "../../apps/server/src/secrets.ts";

const args = process.argv.slice(2), has = args[0] === "--has" ? args.splice(0, 2)[1] : undefined;
for (const file of args) {
  const text = readFileSync(file, "utf8"), lines = text.split("\n").filter((l) => l !== ""), bad = brokenAt(text);
  if (bad !== null) process.exitCode = 1;
  console.log(bad === null ? `${file}: ${lines.length} lines, the chain is right. Last fingerprint ${lines.length ? sha256(lines.at(-1)!) : "none"}.` : `${file}: the chain is broken at line ${bad}. Someone changed or took out a line.`);
  const half = lines.filter((l) => { try { JSON.parse(l); return false; } catch { return true; } }).length, gaps = lines.filter((l) => l.includes('"kind":"lost"')).length;
  if (half || gaps) console.log(`${file}: ${half} half lines, ${gaps} notes of lines that could not be written.`);
  if (has) {
    const at = lines.findIndex((l) => sha256(l) === has);
    if (at < 0) process.exitCode = 1;
    console.log(at < 0 ? `${file}: the noted line is gone. The log was cut or changed.` : `${file}: the noted line is line ${at + 1}.`);
  }
}
