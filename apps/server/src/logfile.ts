// A second copy of the action log and the look log, outside the database. Each line holds the fingerprint of the line before it,
// so a line that someone changes or takes out in the middle is found. The folder comes from CB_LOG_DIR. Without it, nothing is written.
// Names, addresses and words that people type stay out: the database has them. Numbers of customers, accounts and amounts are in.
import { appendFileSync, chmodSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./secrets.ts";

const TAIL = 65_536, KEPT_OUT = /^(name|holder|borrower|address|phone|email|born|why|memo|note|title|body|content|data|password|old|values)$/;
/** Fields where people type, in which a name or an address can stand. A number of a record or a short code in them stays. */
const TYPED = /^(text|subject|summary|reason|answer|what|executor|payee|lawyer|calledBy|people|narrative|who|with|visitor|lender|by|insuredBy|valuedBy|propertyStreet|propertyCity|propertyZip|toldTo|happened|earlier|fairWhy|exitPlan)$/;
const CODE = /^([A-Z]{1,3}-\d+|R\d\d|\d+(\.\d+)?)$/;
const scrub = (x: unknown): unknown => Array.isArray(x) ? x.map(scrub) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, KEPT_OUT.test(k) && v !== null || TYPED.test(k) && typeof v === "string" && v !== "" && !CODE.test(v) ? "(kept out)" : scrub(v)]))
  // A reason for a look is typed by hand and may name a person. Only the number before it stays.
  : typeof x === "string" ? x.replace(/^((?:[A-Z]-\d+|(?:entry|certificate) \S+)): .*$/s, "$1") : x;
const parses = (line: string): { prev?: unknown; after_half?: boolean } | null => { try { return JSON.parse(line) as { prev?: unknown }; } catch { return null; } };
/** The last whole line, and whether the file ends in the middle of a line. */
function end(file: string): { last: string; half: boolean; open: boolean; mode: number } {
  let fd: number;
  try { fd = openSync(file, "r"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return { last: "", half: false, open: false, mode: 0o600 }; throw e; }
  try {
    const s = fstatSync(fd), n = Math.min(s.size, TAIL), b = Buffer.alloc(n);
    readSync(fd, b, 0, n, s.size - n);
    const text = b.toString("utf8"), lines = text.split("\n").filter((l) => l !== ""), open = text !== "" && !text.endsWith("\n"), good = lines.findLast((l) => parses(l));
    return { last: good ?? "", half: lines.length > 0 && good !== lines.at(-1), open, mode: s.mode & 0o777 };
  } finally { closeSync(fd); }
}
const lost = new Map<string, number>();
type Entry = { kind: "action" | "look" | "lost"; staff: string | null; what: string; about?: unknown; status?: string; key?: string };
function write(file: string, entry: Entry): void {
  const tail = end(file), clean = scrub(entry.about ?? null), text = JSON.stringify(clean);
  // A very long input keeps only its fingerprint, so that each line stays short.
  const about = text.length > 4000 ? { sha256: sha256(text) } : clean;
  if (tail.mode !== 0o600) chmodSync(file, 0o600);
  // A half line from a crash stays as it is. The new line starts below it and links to the last whole line.
  appendFileSync(file, `${tail.open ? "\n" : ""}${JSON.stringify({ at: new Date().toISOString(), ...entry, about, ...(tail.half ? { after_half: true } : {}), prev: tail.last ? sha256(tail.last) : "" })}\n`, { mode: 0o600 });
}
/** Never throws: the work is done already. A failure is shown on the server, and counted in the log once it works again. */
export function writeLog(bank: string, entry: Entry): void {
  const dir = process.env["CB_LOG_DIR"];
  if (!dir) return;
  const file = join(dir, `${bank}.log`), missed = lost.get(file) ?? 0;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (missed) { write(file, { kind: "lost", staff: null, what: `write failed, ${missed} lines lost` }); lost.delete(file); }
    write(file, entry);
  } catch (e) { lost.set(file, (lost.get(file) ?? 0) + 1); console.error(`The log outside the database could not be written. ${(e as Error).message}`); }
}
/** Gives the number of the first line that does not fit, or null when the whole chain is right. */
export function brokenAt(text: string): number | null {
  let prev = "";
  const lines = text.split("\n").filter((l) => l !== "");
  for (const [i, line] of lines.entries()) {
    const x = parses(line);
    if (!x) {
      // A half line is passed over only when the next line says so and links to the line before the half one.
      const next = parses(lines[i + 1] ?? "");
      if (next?.after_half && next.prev === prev) continue;
      return i + 1;
    }
    if (x.prev !== prev) return i + 1;
    prev = sha256(line);
  }
  return null;
}
