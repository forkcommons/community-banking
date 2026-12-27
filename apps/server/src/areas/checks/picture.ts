// The copy of each check that we paid from an account (UCC 4-406(b)). The real picture of a check comes from the
// other bank, so for a check from the daily file we draw a made-up one from its facts, as a one-page PDF.
import { usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";
import { many } from "../../db.ts";
import type { Ctx } from "../../ledger.ts";
import { addDocument } from "../../shared.ts";

/** A one-page PDF with a frame and lines of text, in the standard Helvetica font. */
export function onePage(lines: [x: number, y: number, size: number, text: string][]): Buffer {
  // Only plain letters can be written this way, so other marks become a question mark.
  const safe = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\x20-\x7e]/g, "?").replace(/[\\()]/g, "\\$&").slice(0, 90);
  const draw = ["1 w 12 12 408 192 re S", ...lines.map(([x, y, size, text]) => `BT /F1 ${size} Tf ${x} ${y} Td (${safe(text)}) Tj ET`)].join("\n");
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 432 216] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let out = "%PDF-1.4\n";
  const at: number[] = [];
  for (const [i, o] of objects.entries()) { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; }
  const table = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

interface Paid { id: number; check_no: string; amount: Cents; payee: string; written: Day | null; day: Day; customer: string; holder: string; deposit: string; number: string; front_doc: number | null }
const PAID = `select o.id, o.check_no, o.amount, o.payee, o.written, o.day, d.customer, x.name holder, d.id deposit, d.number, i.front_doc
    from on_us o join deposit d on d.id = o.deposit join customer x on x.id = d.customer left join check_item i on i.id = o.check_item where o.doc is null`;
/** Keeps the picture of one check: the real one of a picture deposit, else a drawn one that says it is made up. */
async function keep(c: Ctx, r: Paid, state: string): Promise<void> {
  const doc = r.front_doc ?? await addDocument(c, { customer: r.customer, about: `check-paid-${r.id}`, name: `Check ${r.check_no}.pdf`, type: "application/pdf", data: onePage([
    [24, 182, 12, r.holder], [330, 182, 12, `No. ${r.check_no}`], [280, 160, 11, `Date: ${r.written ?? r.day}`],
    [24, 130, 11, `Pay to the order of: ${r.payee || "(no name in the file)"}`], [320, 130, 13, usd(r.amount)],
    [250, 90, 11, "Signed: (made-up signature)"],
    [24, 80, 11, `${c.bank.cfg.name} (made up)`], [24, 48, 11, `Routing ${c.bank.cfg.routing}   Account ${r.number}   Check ${r.check_no}`],
    [24, 24, 9, `Picture of a check, made up for practice. ${state} from account ${r.deposit}.`],
  ]).toString("base64") });
  await c.q.query("update on_us set doc = $2 where id = $1", [r.id, doc]);
}
/** A check that waits for a look at its signatures needs a picture to look at. */
export async function keepWaitingPicture(c: Ctx, onUs: number): Promise<void> {
  for (const r of await many<Paid>(c.q, `${PAID} and o.id = $1`, [onUs])) await keep(c, r, `Came on ${r.day}`);
}
/** Gives each paid check without a copy its copy. */
export async function keepPaidCopies(c: Ctx): Promise<void> {
  for (const r of await many<Paid>(c.q, `${PAID} and o.state = 'paid' order by o.id`)) await keep(c, r, `Paid ${r.day}`);
}
