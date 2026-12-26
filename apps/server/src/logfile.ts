// A second copy of the action log and the look log, outside the database. Each line holds the fingerprint of the line before it,
// so a line that someone changes or takes out is found. The folder comes from CB_LOG_DIR. Without it, nothing is written.
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./secrets.ts";

const TAIL = 65_536;
function lastLine(file: string): string {
  let fd: number;
  try { fd = openSync(file, "r"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return ""; throw e; }
  try {
    const size = fstatSync(fd).size, n = Math.min(size, TAIL), b = Buffer.alloc(n);
    readSync(fd, b, 0, n, size - n);
    return b.toString("utf8").trimEnd().split("\n").at(-1) ?? "";
  } finally { closeSync(fd); }
}
/** Never throws: the work is done already. A failure is shown on the server, and the chain stays whole. */
export function writeLog(bank: string, entry: { kind: "action" | "look"; staff: string | null; what: string; about?: unknown; status?: string; key?: string }): void {
  const dir = process.env["CB_LOG_DIR"];
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${bank}.log`), last = lastLine(file), text = JSON.stringify(entry.about ?? null);
    // A very long input keeps only its fingerprint, so that each line stays short.
    const about = text.length > 4000 ? { sha256: sha256(text) } : entry.about ?? null;
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry, about, prev: last ? sha256(last) : "" })}\n`);
  } catch (e) { console.error(`The log outside the database could not be written. ${(e as Error).message}`); }
}
/** Gives the number of the first line that does not fit, or null when the whole chain is right. */
export function brokenAt(text: string): number | null {
  let prev = "";
  const lines = text.split("\n").filter((l) => l !== "");
  for (const [i, line] of lines.entries()) {
    let had: unknown;
    try { had = (JSON.parse(line) as { prev?: unknown }).prev; } catch { return i + 1; }
    if (had !== prev) return i + 1;
    prev = sha256(line);
  }
  return null;
}
