// Draft XML for a large cash report (CTR) and a suspicious activity report (SAR).
// The element order and codes follow FinCEN's public XML schemas and user guides.
// These files are drafts only. They are made from practice data and must be checked before any real filing.
import type { Cents, Day } from "@cb/engine";

const esc = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;").replaceAll("'", "&apos;");
const ymd = (d: Day): string => d.replaceAll("-", "");
const digits = (s: string): string => s.replace(/\D/g, "");
const dollars = (c: Cents): string => (c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2));
const COMMENT = "<!-- DRAFT ONLY. Made-up practice data. Check every field against FinCEN's current rules before any real filing. -->";
interface Seq { n: () => number }
const counter = (): Seq => { let i = 0; return { n: () => ++i }; };
interface Addr { street?: string | null; city?: string | null; state?: string | null; zip?: string | null; country?: string | null }
const BANK_ADDR: Addr = { street: "100 Bank Street", city: "Vista Verde", state: "CO", zip: "99999", country: "US" };

const address = (s: Seq, a: Addr): string => {
  let x = `<fc2:Address SeqNum="${s.n()}">`;
  if (a.city) x += `<fc2:RawCityText>${esc(a.city)}</fc2:RawCityText>`;
  x += `<fc2:RawCountryCodeText>${esc(a.country ?? "US")}</fc2:RawCountryCodeText>`;
  if (a.state) x += `<fc2:RawStateCodeText>${esc(a.state)}</fc2:RawStateCodeText>`;
  if (a.street) x += `<fc2:RawStreetAddress1Text>${esc(a.street)}</fc2:RawStreetAddress1Text>`;
  if (a.zip) x += `<fc2:RawZIPCode>${esc(a.zip)}</fc2:RawZIPCode>`;
  return x + "</fc2:Address>";
};
const phone = (s: Seq, p: string | null | undefined): string => {
  const d = digits(p ?? "").slice(0, 16);
  return d ? `<fc2:PhoneNumber SeqNum="${s.n()}"><fc2:PhoneNumberText>${d}</fc2:PhoneNumberText></fc2:PhoneNumber>` : "";
};
const ident = (s: Seq, number: string | null | undefined, type: string): string => {
  if (!number) return "";
  return `<fc2:PartyIdentification SeqNum="${s.n()}"><fc2:PartyIdentificationNumberText>${esc(number.slice(0, 25))}</fc2:PartyIdentificationNumberText><fc2:PartyIdentificationTypeCode>${esc(type)}</fc2:PartyIdentificationTypeCode></fc2:PartyIdentification>`;
};
const splitName = (name: string): { first: string; middle: string; last: string } => {
  const w = name.trim().split(/\s+/).filter(Boolean), first = w[0] ?? "", last = w.length > 1 ? w[w.length - 1]! : "", middle = w.slice(1, -1).join(" ");
  return { first, middle, last };
};
const partyName = (s: Seq, name: string, person: boolean): string => {
  let x = `<fc2:PartyName SeqNum="${s.n()}"><fc2:PartyNameTypeCode>L</fc2:PartyNameTypeCode>`;
  if (person) {
    const n = splitName(name);
    if (n.last) x += `<fc2:RawEntityIndividualLastName>${esc(n.last)}</fc2:RawEntityIndividualLastName>`;
    if (n.first) x += `<fc2:RawIndividualFirstName>${esc(n.first)}</fc2:RawIndividualFirstName>`;
    if (n.middle) x += `<fc2:RawIndividualMiddleName>${esc(n.middle)}</fc2:RawIndividualMiddleName>`;
  } else x += `<fc2:RawPartyFullName>${esc(name.slice(0, 150))}</fc2:RawPartyFullName>`;
  return x + "</fc2:PartyName>";
};

export interface CtrDraft {
  bank: { name: string; routing: string };
  filingDay: Day;
  day: Day;
  ownerName: string; ownerAddress?: string | null;
  conductorName: string; conductorIdType?: string | null; conductorIdNumber?: string | null;
  onBehalfName?: string | null; onBehalfAddress?: string | null;
  accountNumber?: string | null;
  cashIn: Cents; cashOut: Cents;
  transactions: { way: "in" | "out"; amount: Cents; kind?: string | undefined }[];
}
const ID_CODE: Record<string, string> = { "driver's license": "5", "state id": "5", "passport": "6", "alien registration": "7", "other": "999" };

interface PartyOpts { name: string; person?: boolean; address?: Addr | null; phone?: string | null; ids?: { number: string; type: string }[]; account?: string | null; assoc?: string | null; extra?: string }
function party(s: Seq, code: string, x: PartyOpts): string {
  let out = `<fc2:Party SeqNum="${s.n()}"><fc2:ActivityPartyTypeCode>${code}</fc2:ActivityPartyTypeCode>`;
  if (x.extra) out += x.extra;
  out += partyName(s, x.name, x.person ?? false);
  if (x.address) out += address(s, x.address);
  if (x.phone) out += phone(s, x.phone);
  for (const i of x.ids ?? []) out += ident(s, i.number, i.type);
  if (x.account) {
    out += `<fc2:Account SeqNum="${s.n()}"><fc2:AccountNumberText>${esc(x.account.slice(0, 40))}</fc2:AccountNumberText>`;
    if (x.assoc) out += `<fc2:PartyAccountAssociation SeqNum="${s.n()}"><fc2:PartyAccountAssociationTypeCode>${x.assoc}</fc2:PartyAccountAssociationTypeCode></fc2:PartyAccountAssociation>`;
    out += "</fc2:Account>";
  }
  return out + "</fc2:Party>";
}
const addrLine = (line: string | null | undefined): Addr | null => (line ? { street: line, city: "Vista Verde", state: "CO", zip: "99999" } : null);

/** A FinCEN CTR batch draft (FormTypeCode CTRX). */
export function ctrDraft(x: CtrDraft): string {
  const txns = x.transactions.length ? x.transactions : [...(x.cashIn > 0 ? [{ way: "in" as const, amount: x.cashIn }] : []), ...(x.cashOut > 0 ? [{ way: "out" as const, amount: x.cashOut }] : [])];
  const total = txns.reduce((t, r) => t + r.amount, 0), s = counter();
  const same = x.conductorName.trim().toLowerCase() === (x.onBehalfName ?? x.ownerName).trim().toLowerCase();
  const cIds = x.conductorIdNumber ? [{ number: x.conductorIdNumber, type: ID_CODE[(x.conductorIdType ?? "other").toLowerCase()] ?? "999" }] : [];
  const assoc = x.cashIn >= x.cashOut ? "8" : "9";
  // The Activity element comes before the parties in the file, so take its numbers first.
  const actSeq = s.n(), assocSeq = s.n();
  const parties: string[] = [];
  parties.push(party(s, "35", { name: x.bank.name, address: BANK_ADDR, ids: [{ number: "TBSATEST", type: "28" }] }));
  parties.push(party(s, "37", { name: "Rules Officer", person: true, address: BANK_ADDR, phone: "3035550100" }));
  parties.push(party(s, "30", { name: x.bank.name, address: BANK_ADDR, ids: [{ number: "999999999", type: "2" }] }));
  parties.push(party(s, "8", { name: "Rules Office", address: BANK_ADDR, phone: "3035550100" }));
  parties.push(party(s, "34", { name: `${x.bank.name}, Main Office`, address: BANK_ADDR }));
  parties.push(party(s, same ? "50" : "17", { name: x.conductorName, person: true, address: addrLine(x.ownerAddress), ids: cIds, account: x.accountNumber ?? null, assoc }));
  if (!same) parties.push(party(s, "23", { name: x.onBehalfName || x.ownerName, person: true, address: addrLine(x.onBehalfAddress ?? x.ownerAddress), account: x.accountNumber ?? null, assoc }));
  const o: string[] = [];
  o.push('<?xml version="1.0" encoding="UTF-8"?>', COMMENT);
  o.push(`<fc2:EFilingBatchXML TotalAmount="${dollars(total)}" PartyCount="${parties.length}" ActivityCount="1" xsi:schemaLocation="www.fincen.gov/base https://www.fincen.gov/sites/default/files/schema/base/EFL_CTRXBatchSchema.xsd" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:fc2="www.fincen.gov/base">`);
  o.push("<fc2:FormTypeCode>CTRX</fc2:FormTypeCode>");
  o.push(`<fc2:Activity SeqNum="${actSeq}">`);
  o.push(`<fc2:FilingDateText>${ymd(x.filingDay)}</fc2:FilingDateText>`);
  o.push(`<fc2:ActivityAssociation SeqNum="${assocSeq}"><fc2:CorrectsAmendsPriorReportIndicator/><fc2:FinCENDirectBackFileIndicator/><fc2:InitialReportIndicator>Y</fc2:InitialReportIndicator></fc2:ActivityAssociation>`);
  o.push(...parties);
  o.push(`<fc2:CurrencyTransactionActivity SeqNum="${s.n()}">`);
  o.push(`<fc2:AggregateTransactionIndicator>${txns.length > 1 ? "Y" : ""}</fc2:AggregateTransactionIndicator>`);
  o.push("<fc2:ArmoredCarServiceIndicator/><fc2:ATMIndicator/><fc2:MailDepositShipmentIndicator/><fc2:NightDepositIndicator/><fc2:SharedBranchingIndicator/>");
  o.push(`<fc2:TotalCashInReceiveAmountText>${x.cashIn > 0 ? dollars(x.cashIn) : ""}</fc2:TotalCashInReceiveAmountText>`);
  o.push(`<fc2:TotalCashOutAmountText>${x.cashOut > 0 ? dollars(x.cashOut) : ""}</fc2:TotalCashOutAmountText>`);
  o.push(`<fc2:TransactionDateText>${ymd(x.day)}</fc2:TransactionDateText>`);
  for (const t of txns) {
    const code = t.way === "in" ? (t.kind === "loan-cash" ? "46" : "55") : "56";
    o.push(`<fc2:CurrencyTransactionActivityDetail SeqNum="${s.n()}"><fc2:CurrencyTransactionActivityDetailTypeCode>${code}</fc2:CurrencyTransactionActivityDetailTypeCode><fc2:DetailTransactionAmountText>${dollars(t.amount)}</fc2:DetailTransactionAmountText><fc2:OtherCurrencyTransactionActivityDetailText/><fc2:OtherForeignCurrencyCountryText/></fc2:CurrencyTransactionActivityDetail>`);
  }
  o.push("</fc2:CurrencyTransactionActivity></fc2:Activity></fc2:EFilingBatchXML>");
  return o.join("");
}

export interface SarDraft {
  bank: { name: string; routing: string };
  filingDay: Day;
  detectedDay: Day;
  fromDay?: Day | null;
  toDay?: Day | null;
  category: "structuring" | "money-laundering" | "fraud" | "other";
  subjectName: string;
  subjectAddress?: string | null;
  amount: Cents;
  narrative: string;
  continuing?: boolean;
  priorBsaId?: string | null;
}
const SAR_TYPE: Record<SarDraft["category"], [string, string, string]> = {
  "structuring": ["1", "114", ""],
  "money-laundering": ["8", "8999", ""],
  "fraud": ["3", "3999", ""],
  "other": ["9", "9999", "Other suspicious activity"],
};

/** A FinCEN SAR batch draft (FormTypeCode SARX). */
export function sarDraft(x: SarDraft): string {
  const s = counter(), o: string[] = [];
  o.push('<?xml version="1.0" encoding="UTF-8"?>', COMMENT);
  o.push(`<fc2:EFilingBatchXML ActivityCount="1" TotalAmount="${dollars(x.amount)}" PartyCount="1" ActivityAttachmentCount="0" AttachmentCount="0" xsi:schemaLocation="www.fincen.gov/base https://www.fincen.gov/sites/default/files/schema/base/EFL_SARXBatchSchema.xsd" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:fc2="www.fincen.gov/base">`);
  o.push("<fc2:FormTypeCode>SARX</fc2:FormTypeCode>");
  o.push(`<fc2:Activity SeqNum="${s.n()}">`);
  if (x.priorBsaId) o.push(`<fc2:EFilingPriorDocumentNumber>${esc(x.priorBsaId)}</fc2:EFilingPriorDocumentNumber>`);
  o.push(`<fc2:FilingDateText>${ymd(x.filingDay)}</fc2:FilingDateText>`);
  o.push(`<fc2:ActivityAssociation SeqNum="${s.n()}"><fc2:ContinuingActivityReportIndicator>${x.continuing ? "Y" : ""}</fc2:ContinuingActivityReportIndicator><fc2:CorrectsAmendsPriorReportIndicator/><fc2:InitialReportIndicator>${x.continuing ? "" : "Y"}</fc2:InitialReportIndicator><fc2:JointReportIndicator/></fc2:ActivityAssociation>`);
  o.push(party(s, "35", { name: x.bank.name, address: BANK_ADDR, ids: [{ number: "999999999", type: "4" }, { number: "TBSATEST", type: "28" }] }));
  o.push(party(s, "37", { name: "Rules Officer", person: true, address: BANK_ADDR, phone: "3035550100" }));
  o.push(party(s, "30", { name: x.bank.name, address: BANK_ADDR, ids: [{ number: "999999999", type: "2" }] }));
  o.push(party(s, "8", { name: "Rules Office", address: BANK_ADDR, phone: "3035550100" }));
  o.push(party(s, "34", { name: x.bank.name, address: BANK_ADDR, extra: "<fc2:NoBranchActivityInvolvedIndicator>Y</fc2:NoBranchActivityInvolvedIndicator>" }));
  o.push(party(s, "33", { name: x.subjectName, person: true, address: addrLine(x.subjectAddress) }));
  const [type, subtype, other] = SAR_TYPE[x.category];
  o.push(`<fc2:SuspiciousActivity SeqNum="${s.n()}">`);
  o.push(`<fc2:SuspiciousActivityFromDateText>${ymd(x.fromDay ?? x.detectedDay)}</fc2:SuspiciousActivityFromDateText>`);
  o.push(x.toDay ? `<fc2:SuspiciousActivityToDateText>${ymd(x.toDay)}</fc2:SuspiciousActivityToDateText>` : "<fc2:SuspiciousActivityToDateText/>");
  o.push(`<fc2:TotalSuspiciousAmountText>${x.amount > 0 ? dollars(x.amount) : ""}</fc2:TotalSuspiciousAmountText>`);
  o.push(`<fc2:SuspiciousActivityClassification SeqNum="${s.n()}">`);
  if (other) o.push(`<fc2:OtherSuspiciousActivityTypeText>${esc(other)}</fc2:OtherSuspiciousActivityTypeText>`);
  o.push(`<fc2:SuspiciousActivitySubtypeID>${subtype}</fc2:SuspiciousActivitySubtypeID><fc2:SuspiciousActivityTypeID>${type}</fc2:SuspiciousActivityTypeID></fc2:SuspiciousActivityClassification></fc2:SuspiciousActivity>`);
  const chunks = x.narrative.slice(0, 20_000).match(/[\s\S]{1,4000}/g) ?? [""];
  chunks.slice(0, 5).forEach((chunk, i) => {
    o.push(`<fc2:ActivityNarrativeInformation SeqNum="${s.n()}"><fc2:ActivityNarrativeSequenceNumber>${i + 1}</fc2:ActivityNarrativeSequenceNumber><fc2:ActivityNarrativeText>${esc(chunk)}</fc2:ActivityNarrativeText></fc2:ActivityNarrativeInformation>`);
  });
  o.push("</fc2:Activity></fc2:EFilingBatchXML>");
  return o.join("");
}
