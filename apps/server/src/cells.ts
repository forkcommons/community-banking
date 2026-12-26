// Text that goes into a data file. A typed line break or pipe sign would add a row or a field; a text that starts like a formula would run in a spreadsheet.
/** For a file whose fields are split by "|". */
export const pipeCell = (v: unknown): string => String(v ?? "").replace(/\s*[|\t\r\n\u2028\u2029][\s|]*/g, " ").trim();
/** For a CSV file: no line breaks, no formula, quoted when needed. A plain number may start with a minus sign. */
export function csvCell(v: unknown): string {
  let s = String(v ?? "").replace(/[\t\r\n\u2028\u2029]+/g, " ");
  if (typeof v === "string" && /^[=+@-]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
export const csvRow = (row: unknown[]): string => row.map(csvCell).join(",");
