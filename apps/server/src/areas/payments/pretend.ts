// Outside companies are pretend. Each one is behind a small interface, with one pretend version. No internet is used.
import { routingOk, usd } from "@cb/engine";
import type { Cents, Day } from "@cb/engine";

export const WIRE_CUTOFF = "16:00";
export const WIRE_FEE: Cents = 2500;
/** Our own limits. They are not legal numbers. */
export const INSTANT_MAX: Cents = 1_000_000;
export const INSTANT_DAY_MAX: Cents = 2_500_000;
export const PAY_MAX: Cents = 1_000_000;
export const PAY_DAY_MAX: Cents = 2_500_000;
/** A bank setting, not a legal number: the most one person can pay a payee added today without a second person. */
export const NEW_PAYEE_MAX: Cents = 50_000;

/** Pretend Fedwire. It sends nothing. It makes a draft pacs.008 XML message with the main fields only. */
export interface PacsInput {
  msgId: string; created: Day; settleDay: Day; amount: Cents; currency?: string;
  debtorName: string; debtorAddress?: string | null; debtorAccount: string; debtorRouting: string;
  creditorName: string; creditorAddress?: string | null; creditorAccount: string; creditorBank: string; creditorRouting: string; reason: string;
}
const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
export function pacs008(p: PacsInput): string {
  const addr = (a: string | null | undefined): string => (a ? `<PstlAdr><AdrLine>${esc(a)}</AdrLine></PstlAdr>` : "");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- DRAFT. Pretend Fedwire pacs.008 message. Main fields only. Not a real payment message. -->
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pacs.008.001.08">
  <FIToFICstmrCdtTrf>
    <GrpHdr>
      <MsgId>${esc(p.msgId)}</MsgId>
      <CreDtTm>${p.created}T12:00:00Z</CreDtTm>
      <NbOfTxs>1</NbOfTxs>
      <SttlmInf><SttlmMtd>CLRG</SttlmMtd></SttlmInf>
    </GrpHdr>
    <CdtTrfTxInf>
      <PmtId><EndToEndId>${esc(p.msgId)}</EndToEndId><TxId>${esc(p.msgId)}</TxId></PmtId>
      <IntrBkSttlmAmt Ccy="${esc(p.currency ?? "USD")}">${(p.amount / 100).toFixed(2)}</IntrBkSttlmAmt>
      <IntrBkSttlmDt>${p.settleDay}</IntrBkSttlmDt>
      <ChrgBr>SLEV</ChrgBr>
      <Dbtr><Nm>${esc(p.debtorName)}</Nm>${addr(p.debtorAddress)}</Dbtr>
      <DbtrAcct><Id><Othr><Id>${esc(p.debtorAccount)}</Id></Othr></Id></DbtrAcct>
      <DbtrAgt><FinInstnId><ClrSysMmbId><MmbId>${esc(p.debtorRouting)}</MmbId></ClrSysMmbId></FinInstnId></DbtrAgt>
      <CdtrAgt><FinInstnId><Nm>${esc(p.creditorBank)}</Nm><ClrSysMmbId><MmbId>${esc(p.creditorRouting)}</MmbId></ClrSysMmbId></FinInstnId></CdtrAgt>
      <Cdtr><Nm>${esc(p.creditorName)}</Nm>${addr(p.creditorAddress)}</Cdtr>
      <CdtrAcct><Id><Othr><Id>${esc(p.creditorAccount)}</Id></Othr></Id></CdtrAcct>
      <RmtInf><Ustrd>${esc(p.reason)}</Ustrd></RmtInf>
    </CdtTrfTxInf>
  </FIToFICstmrCdtTrf>
</Document>`;
}
export const fedwire = { pacs008 };

/** Pretend blocked list. All names are made up. */
export const SANCTIONS_NAMES = ["Red Mesa Arms", "Cinder Ridge Trading", "Frostglass Shipping"] as const;
export function sanctionsMatch(...names: (string | null | undefined)[]): string | null {
  const have = names.filter((x): x is string => !!x).map((x) => x.toLowerCase());
  return SANCTIONS_NAMES.find((b) => have.some((h) => h.includes(b.toLowerCase()))) ?? null;
}
export const sanctionsText = (...names: (string | null | undefined)[]): string => { const hit = sanctionsMatch(...names); return hit ? `Match: ${hit}` : "No match on the pretend list."; };

/** Pretend name check for a new payee. It checks the form of the name and the routing number. No outside company is called. */
export function payeeNameCheck(name: string, routing: string, account: string): { ok: boolean; text: string } {
  if (!routingOk(routing)) return { ok: false, text: "That routing number is not good." };
  if (!/^[A-Za-z0-9 .&'-]{2,80}$/.test(name)) return { ok: false, text: "That name has letters we cannot check. Use plain letters and spaces." };
  if (!/^[0-9A-Za-z-]{1,17}$/.test(account)) return { ok: false, text: "That account number is not right." };
  return { ok: true, text: "Name and routing number match (pretend check)." };
}

/** Pretend FedNow network. The person at the screen picks the other bank's reply. Nothing leaves this computer. */
export const fedNow = { reply: (picked: "yes" | "no" | "none"): "yes" | "no" | "none" => picked };

/** A pretend bank check that would go in the mail. It is not a real check. */
export function pretendCheck(bank: string, checkNo: string, payee: string, address: string, amount: Cents): string {
  return [bank, `BANK CHECK ${checkNo} (PRETEND. Not a real check.)`, `PAY TO THE ORDER OF: ${payee}`, `AMOUNT: ${usd(amount)}`, `MAIL TO: ${address}`, "MEMO: Bill payment"].join("\n");
}
