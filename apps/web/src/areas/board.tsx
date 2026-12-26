// The board papers, meetings and votes, policies, owners and members, and the audit work.
import { useState } from "react";
import type { ReactNode } from "react";
import { call, date, full, newKey, useData } from "../api.ts";
import type { Outcome } from "../api.ts";
import { Act, ICON, Link, Load, Table, Tile, useApp, useBank } from "../parts.tsx";
import type { Field } from "../parts.tsx";
import { webArea } from "../registry.ts";
import type { AreaPage } from "../registry.ts";
import type { Explainer, Kind } from "../words.ts";

const BOARD: string[] = ["manager", "board", "auditor"], AUDIT: string[] = ["manager", "auditor"], OWNERS: string[] = ["manager", "operations", "board", "auditor", "admin"];
const WORD = { pass: "OK", watch: "Look at this", fail: "Over the limit" } as const;
const KIND_WORD: Record<string, string> = { board: "Board", committee: "Committee", supervisory: "Supervisory committee" };
const PAPER_TYPES = ["application/pdf", "image/png", "image/jpeg", "text/plain"];
const list = (s: string): string[] => s.split(",").map((x) => x.trim()).filter(Boolean);

interface Nums {
  month: string; as_of: string; money: { assets: number; deposits: number; loans: number; ownersMoney: number; result: number; lastMonth: number | null; cashInVault: number; cashAtFed: number };
  lateLoans: number; limits: { name: string; now: string; limit: string; status: "pass" | "watch" | "fail" }[];
  crimeReports: string | { count: number; note: string }; complaints: string; attacks: string; audits: { packetsMade: number; openFindings: number }; votesWaiting: { motionsOpen: number };
}
interface Packet { month: string; as_of: string; numbers: Nums; made_by: string }

/** A paper that is kept in the documents. The number is typed into the form that uses it. */
function UploadPaper({ label }: { label: string }): ReactNode {
  const app = useApp(), [say, setSay] = useState("");
  const send = async (f: File | undefined): Promise<void> => {
    if (!f) return;
    if (!PAPER_TYPES.includes(f.type)) { setSay("Only PDF, PNG, JPEG and plain text can be kept."); return; }
    if (f.size > 4_000_000) { setSay("The file is larger than 4 MB."); return; }
    const data = await new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1] ?? ""); r.onerror = () => bad(r.error); r.readAsDataURL(f); });
    setSay("Keeping the paper…");
    try {
      const o = await call<Outcome>(app.url("commands"), { key: newKey(), type: "board.paper", input: { name: f.name, type: f.type, data } });
      setSay(o.status === "done" ? `Kept. The paper number is ${String(o.result?.["paper"])}. Type it in the form.` : `Not kept. ${o.error ?? ""}`);
      app.changed();
    } catch (e) { setSay((e as Error).message); }
  };
  return <div className="act"><label>{label}<input type="file" accept=".pdf,.png,.jpg,.jpeg,.txt" onChange={(e) => void send(e.target.files?.[0])} /></label><p className="say" role="status">{say}</p></div>;
}

function Paper({ n, sent }: { n: Nums; sent?: string }): ReactNode {
  const m = n.money, crime = typeof n.crimeReports === "string" ? n.crimeReports : `${n.crimeReports.count} (${n.crimeReports.note})`;
  return <section className="paper">
    <h2>Board packet for {n.month}</h2>
    <p className="note">{sent ? `Frozen on ${date(sent)}. These numbers do not change.` : `Not sent yet. The numbers are as of ${date(n.as_of)} and change until a manager sends the packet.`} No customer names are in this packet.</p>
    <div className="tiles">
      <Tile label="Result for the month" value={full(m.result)} note={m.lastMonth === null ? "No result for last month" : `Last month: ${full(m.lastMonth)}`} />
      <Tile label="Assets" value={full(m.assets)} /><Tile label="Customer deposits" value={full(m.deposits)} /><Tile label="Loans" value={full(m.loans)} />
      <Tile label="Owners' money" value={full(m.ownersMoney)} /><Tile label="Cash in the vault" value={full(m.cashInVault)} /><Tile label="Cash at the Fed (pretend)" value={full(m.cashAtFed)} />
      <Tile label="Late loans" value={String(n.lateLoans)} note="A count only" />
    </div>
    <h3>Limits</h3>
    <Table heads={["Limit", "Now", "Limit", "Status"]} rows={n.limits.map((l) => [l.name, l.now, l.limit, `${ICON[l.status]} ${WORD[l.status]}`])} />
    <h3>Other counts</h3>
    <Table heads={["Item", "Count or note"]} rows={[["Crime reports", crime], ["Complaints", n.complaints], ["Attacks on the bank", n.attacks], ["Audit packets made this month", String(n.audits.packetsMade)], ["Open findings", String(n.audits.openFindings)], ["Motions that wait for a vote", String(n.votesWaiting.motionsOpen)]]} />
  </section>;
}

export function BoardPapers(): ReactNode {
  const { me } = useApp(), { data: papers, error } = useBank<{ rows: Packet[] }>("board/packets"), [pick, setPick] = useState<string | null>(null);
  const { data: now, error: nowError } = useBank<Nums>(`board/now${pick ? `?month=${pick}` : ""}`);
  const sent = papers?.rows.find((r) => r.month === pick);
  return <>
    <p className="note">One page for each month, with the numbers at the end of that month. The numbers are frozen when a manager sends the packet.</p>
    {papers ? <p>Sent packets: {papers.rows.length ? papers.rows.map((r) => <button key={r.month} className="link" onClick={() => setPick(r.month)}>{r.month} </button>) : "none yet"}</p> : <Load error={error} />}
    {sent ? <Paper n={sent.numbers} sent={sent.as_of} /> : now ? <Paper n={now} /> : <Load error={nowError} />}
    <button className="go" onClick={() => window.print()}>Print this page</button>
    <Act type="packet.send" title="Send the packet for a month" fields={[{ name: "month", label: "Month, like 2026-12", value: me.day.slice(0, 7) }]} button="Send and freeze" />
  </>;
}

interface Body { id: string; name: string; kind: string; quorum: number; approves: string[] }
interface Member { id: string; body: string; name: string; staff: string | null; term_from: string; term_to: string | null }
interface Meet { id: number; body: string; day: string; minutes: string | null; came: string[]; left: { id: number; member: string; motion: number | null; why: string }[]; motions: { id: number; text: string; result: string | null; votes: { member: string; how: string }[] }[]; yes: { id: number; about: string; yes: number; no: number; away: number }[] }
interface MeetingsData { bodies: Body[]; members: Member[]; meetings: Meet[]; dealings: { id: number; day: string; what: string }[] }

export function Meetings(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<MeetingsData>("meetings"), { data: pol } = useBank<{ policies: { id: string; version: number; name: string }[] }>("policies");
  if (!d) return <Load error={error} />;
  const who = (id: string): string => d.members.find((m) => m.id === id)?.name ?? id, bodyName = (id: string): string => d.bodies.find((b) => b.id === id)?.name ?? id;
  const about: [string, string][] = [
    ...d.meetings.filter((m) => m.minutes).map((m): [string, string] => [`minutes:${m.id}`, `Minutes of ${bodyName(m.body)} on ${date(m.day)}`]),
    ...(pol?.policies ?? []).map((p): [string, string] => [`policy:${p.id}:${p.version}`, `Policy: ${p.name}, version ${p.version}`]),
    ...d.dealings.map((x): [string, string] => [`dealing:${x.id}`, `Dealing ${x.id} with the owner: ${x.what}`]),
  ];
  const meetingField: Field = { name: "meeting", label: "Meeting number (shown above)", kind: "number" };
  return <>
    <p className="note">A person who left the room for an item does not count for the quorum of that item, and cannot vote on it. Everyone who came and did not leave the room must vote yes, no or abstain. Write a whole-meeting conflict before the vote. Each board yes, vote result and new body or member needs a board member to say yes.</p>
    <h2>Boards and committees</h2>
    <Table heads={["Short name", "Name", "Kind", "Votes needed to decide", "May approve", "Members now"]} rows={d.bodies.map((b) => [b.id, b.name, KIND_WORD[b.kind] ?? b.kind, String(b.quorum), b.approves.join(", "), d.members.filter((m) => m.body === b.id && (!m.term_to || m.term_to >= me.day)).map((m) => m.name).join(", ") || "No one yet"])} />
    <h2>People in the bodies</h2>
    <Table heads={["Short name", "Body", "Name", "Sign-in name", "Term from", "Term to"]} rows={d.members.map((m) => [m.id, bodyName(m.body), m.name, m.staff ?? "Not staff", date(m.term_from), m.term_to ? date(m.term_to) : "Open"])} />
    <h2>Meetings</h2>
    {d.meetings.length === 0 && <p className="note">No meeting is written down yet.</p>}
    {d.meetings.map((m) => <section key={m.id} className="meeting">
      <h3>{bodyName(m.body)}, {date(m.day)} (meeting {m.id})</h3>
      <p>Came: {m.came.map(who).join(", ") || "nobody"}.</p>
      {m.left.map((l) => <p key={l.id}>{who(l.member)} left the room{l.motion ? ` for motion ${l.motion}` : " for the meeting"}: {l.why}</p>)}
      {m.motions.map((x) => <p key={x.id}><b>{x.text}</b> (motion {x.id}). {x.result ? (x.result === "passed" ? "Passed." : "Failed.") : "Waits for the vote."} {x.votes.map((v) => `${who(v.member)}: ${v.how}`).join("; ")}</p>)}
      <p>{m.minutes ? `Minutes: ${m.minutes}` : "No minutes yet."}</p>
      {m.yes.map((y) => <p key={y.id}>Counted at this meeting for {y.about}: {y.yes} yes, {y.no} no and {y.away} away. {y.yes > y.no ? "Approved." : "Not approved."}</p>)}
    </section>)}
    <h2>Write things down</h2>
    <Act type="body.add" title="Add a board or committee (a board member says yes)" fields={[{ name: "id", label: "Short name, small letters, like board" }, { name: "name", label: "Name" }, { name: "kind", label: "Kind", kind: "choice", options: [["board", "Board"], ["committee", "Committee"], ["supervisory", "Supervisory committee (credit unions)"]] }, { name: "quorum", label: "Votes needed to decide", kind: "number" }, { name: "approves", label: "What it may approve: minutes, policy, dealing (leave blank for a board to get all three)", optional: true }]} shape={(x) => ({ ...x, ...(typeof x["approves"] === "string" && String(x["approves"]).trim() ? { approves: list(String(x["approves"])) } : {}) })} />
    <Act type="member.add" title="Add a person, for a term (a board member says yes)" fields={[{ name: "id", label: "Short name, small letters" }, { name: "body", label: "Board or committee short name (shown above)" }, { name: "name", label: "Name" }, { name: "staff", label: "Sign-in name, if this person works here", optional: true }, { name: "from", label: "Term starts", kind: "date" }, { name: "to", label: "Term ends", kind: "date", optional: true }]} />
    <Act type="meeting.add" title="Write down a meeting and who came" fields={[{ name: "body", label: "Board or committee short name" }, { name: "day", label: "Day of the meeting", kind: "date" }, { name: "came", label: "Who came (short names, separated by commas)", optional: true }]} shape={(x) => ({ ...x, came: typeof x["came"] === "string" ? list(x["came"]) : [] })} />
    <Act type="motion.add" title="Add a motion" fields={[meetingField, { name: "text", label: "Motion" }]} />
    <Act type="motion.vote" title="Write how each person voted (a board member says yes)" fields={[{ name: "motion", label: "Motion number", kind: "number" }, { name: "votes", label: "Names and votes, like bea:yes, ruth:no, sam:abstain. Everyone who came and did not leave the room must be here." }]} shape={(x) => ({ motion: x["motion"], votes: list(String(x["votes"] ?? "")).map((p) => { const [member = "", how = ""] = p.split(":").map((s) => s.trim()); return { member, how }; }) })} />
    <Act type="room.leave" title="Write who left the room for a conflict" fields={[meetingField, { name: "member", label: "Person (short name)" }, { name: "motion", label: "Motion number, or blank for the whole meeting", kind: "number", optional: true }, { name: "why", label: "Why they left" }]} />
    <Act type="minutes.write" title="Write the minutes" fields={[meetingField, { name: "minutes", label: "Minutes, in words" }]} />
    <Act type="meeting.yes" title="Count the board's yes and no (a board member says yes)" fields={[{ name: "about", label: "What the vote is about", kind: "choice", options: about.length ? about : [["none", "Nothing waits yet"]] }, meetingField, { name: "yes", label: "Yes votes", kind: "number" }, { name: "no", label: "No votes", kind: "number" }, { name: "away", label: "Away votes (came but did not vote yes or no)", kind: "number", value: "0" }]} />
  </>;
}

interface Pol { id: string; version: number; name: string; owner: string; kind: string; body: string | null; paper: number | null; made: string; last: string | null; due: string; late: boolean; rules: string[]; versions: number }
export function Policies(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<{ policies: Pol[]; history: { id: string; version: number; name: string; made: string }[] }>("policies");
  if (!d) return <Load error={error} />;
  return <>
    <p className="note">Each policy needs a yes from the main board every year, at a meeting not older than 60 days and not before the policy version was written. A late one is on the first page as a task.</p>
    <Table heads={["Policy", "Short name", "Version", "Owner", "Text or paper", "Last yes", "Yes due by", "Late?", "Legal numbers it links to"]} rows={d.policies.map((p) => [p.name, p.id, String(p.version), p.owner, p.kind === "paper" ? `Paper ${p.paper}` : "Text", p.last ?? "None yet", p.due, p.late ? "Late" : "No", p.rules.join(", ") || "None"])} />
    <h2>Read the current policies</h2>
    {d.policies.length === 0 && <p className="note">No policy yet.</p>}
    {d.policies.map((p) => <section key={p.id}>
      <h3>{p.name}, version {p.version} ({p.id})</h3>
      {p.kind === "text" ? <p>{p.body}</p> : p.paper ? <p><a href={`/api/${me.bank.id}/board/paper/${p.paper}`} target="_blank" rel="noopener noreferrer">Open paper {p.paper}</a></p> : <p>No paper.</p>}
    </section>)}
    <h2>All versions</h2>
    <Table heads={["Policy", "Short name", "Version", "Written on"]} rows={d.history.map((h) => [h.name, h.id, String(h.version), h.made])} />
    <h2>Add a policy or a new version</h2>
    <UploadPaper label="Upload a policy on paper (PDF, PNG, JPEG or text), then type its paper number below" />
    <Act type="policy.add" title="Add a policy or a new version" fields={[{ name: "id", label: "Short name, small letters, like conflicts (use the same short name for a new version)" }, { name: "name", label: "Name of the policy" }, { name: "owner", label: "Owner (sign-in name of a staff member)" }, { name: "kind", label: "Text or paper", kind: "choice", options: [["text", "Text, typed here"], ["paper", "Paper, uploaded above"]] }, { name: "body", label: "Text of the policy (for text)", optional: true }, { name: "paper", label: "Paper number (for paper)", kind: "number", optional: true }, { name: "rules", label: "Legal numbers it links to, by id, separated by commas", optional: true }]} shape={(x) => ({ ...x, rules: typeof x["rules"] === "string" ? list(x["rules"]) : [] })} />
  </>;
}

interface YearlyMeeting { year: number; day: string; record_day: string; closed: string | null; result: unknown; yes: number; no: number; abstain: number; passed: boolean | null; unit: string }
interface YearlyVote { year: number; voter: string; shares: number; how: string }
function YearlyTable({ d, kind }: { d: { meetings: YearlyMeeting[]; votes: YearlyVote[] }; kind: "bank" | "cu" }): ReactNode {
  return <>
    <h2>Yearly meetings and votes</h2>
    <Table heads={["Year", "Meeting day", "Record day", "Closed", "Yes", "No", "Abstain", "Result"]} rows={d.meetings.map((m) => [String(m.year), date(m.day), date(m.record_day), m.closed ? date(m.closed) : "Open", String(m.yes), String(m.no), String(m.abstain), m.passed === null ? "Not closed yet" : m.passed ? "Passed" : "Failed"])} />
    <p className="note">The record day is the day before the meeting. It is fixed when the meeting is set. Votes count the {kind === "bank" ? "shares that each owner held on the record day" : "members whose share account was open on the record day and whose join check said yes"}. Votes go in only while the meeting is open. Closing the meeting keeps the result once.</p>
    <Table heads={["Year", kind === "bank" ? "Owner number" : "Member number", "Shares or votes", "Vote"]} rows={d.votes.map((v) => [String(v.year), v.voter, String(v.shares), v.how])} />
  </>;
}

function BankOwners({ d }: { d: { total: number | null; issued: number; holders: { id: string; name: string; shares: number }[]; meetings: YearlyMeeting[]; votes: YearlyVote[] } }): ReactNode {
  return <>
    <div className="tiles"><Tile label="Shares in the setup" value={d.total === null ? "Not set" : String(d.total)} /><Tile label="Shares issued" value={String(d.issued)} /><Tile label="Shares not issued" value={d.total === null ? "" : String(d.total - d.issued)} /></div>
    <h2>Owners</h2>
    <Table heads={["Owner number", "Owner", "Shares", "Share of all shares"]} rows={d.holders.map((h) => [h.id, h.name, String(h.shares), d.total ? `${((h.shares / d.total) * 100).toFixed(1)}%` : ""])} />
    <YearlyTable d={d} kind="bank" />
    <Act type="shares.total" title="Set the number of shares (an admin asks; a second person says yes)" fields={[{ name: "total", label: "Number of shares", kind: "number" }]} />
    <Act type="share.move" title="Move shares (a second person says yes)" fields={[{ name: "from", label: "From: owner number, or blank for new shares", optional: true }, { name: "to", label: "To: owner number, like C-00001" }, { name: "shares", label: "How many shares", kind: "number" }, { name: "why", label: "Why" }]} shape={(x) => ({ ...x, from: x["from"] ?? null })} />
    <Act type="yearly.meet" title="Set the yearly meeting (a day after today)" fields={[{ name: "year", label: "Year", kind: "number" }, { name: "day", label: "Day of the meeting", kind: "date" }]} />
    <Act type="yearly.vote" title="Write the yearly votes: one vote for each share on the record day" fields={[{ name: "year", label: "Year", kind: "number" }, { name: "votes", label: "Owner numbers and votes, like C-00001:yes, C-00002:no" }]} shape={(x) => ({ year: x["year"], votes: list(String(x["votes"] ?? "")).map((p) => { const [voter = "", how = ""] = p.split(":").map((s) => s.trim()); return { voter, how }; }) })} />
    <Act type="yearly.close" title="Close the yearly meeting and keep the result (a board member says yes)" fields={[{ name: "year", label: "Year", kind: "number" }]} />
  </>;
}

interface CuData { membership: { text: string; set_day: string } | null; checks: { id: string; name: string; ok: boolean; basis: string | null; day: string }[]; members: { id: string; name: string }[]; onDay: string; volunteers: { id: number; name: string; role: string; since: string; until: string | null }[]; supervisory: { id: string; name: string; term_from: string; term_to: string | null }[]; audits: { year: number; day: string; result: string }[]; lastMemberCheck: string | null; meetings: YearlyMeeting[]; votes: YearlyVote[] }
function CuMembers({ d, day, setDay }: { d: CuData; day: string; setDay: (x: string) => void }): ReactNode {
  return <>
    <h2>Who may join</h2>
    <p>{d.membership ? d.membership.text : "The field of membership is not set yet."}</p>
    <Table heads={["Number", "Person", "Result", "Basis", "Day"]} rows={d.checks.map((c) => [c.id, c.name, c.ok ? "May join" : "May not join", c.basis ?? "Not shown for this job", date(c.day)])} />
    <Act type="membership.set" title="Set the field of membership (an admin asks; a second person says yes)" fields={[{ name: "text", label: "Field of membership, in words" }]} />
    <Act type="join.check" title="Check a person who wants to join" fields={[{ name: "customer", label: "Customer number, like C-00001" }, { name: "ok", label: "May join", kind: "check" }, { name: "basis", label: "Basis of the check" }]} />
    <h2>Members on a day</h2>
    <label>Day <input type="date" value={day} onChange={(e) => setDay(e.target.value)} /></label>
    <p>{d.members.length} members with a share account open on {date(d.onDay)}.</p>
    <Table heads={["Number", "Member"]} rows={d.members.map((m) => [m.id, m.name])} />
    <YearlyTable d={d} kind="cu" />
    <Act type="yearly.meet" title="Set the yearly meeting (a day after today)" fields={[{ name: "year", label: "Year", kind: "number" }, { name: "day", label: "Day of the meeting", kind: "date" }]} />
    <Act type="yearly.vote" title="Write the yearly votes: one vote for each member on the record day" fields={[{ name: "year", label: "Year", kind: "number" }, { name: "votes", label: "Member numbers and votes, like C-00001:yes, C-00002:no" }]} shape={(x) => ({ year: x["year"], votes: list(String(x["votes"] ?? "")).map((p) => { const [voter = "", how = ""] = p.split(":").map((s) => s.trim()); return { voter, how }; }) })} />
    <Act type="yearly.close" title="Close the yearly meeting and keep the result (a board member says yes)" fields={[{ name: "year", label: "Year", kind: "number" }]} />
    <h2>Volunteers</h2>
    <Table heads={["Volunteer number", "Name", "Role", "Since", "Until"]} rows={d.volunteers.map((v) => [String(v.id), v.name, v.role, date(v.since), v.until ? date(v.until) : "Now"])} />
    <Act type="volunteer.add" title="Add a volunteer" fields={[{ name: "name", label: "Name" }, { name: "role", label: "Role" }, { name: "since", label: "Since", kind: "date" }]} />
    <Act type="volunteer.end" title="End a volunteer's time" fields={[{ name: "volunteer", label: "Volunteer number (shown above)", kind: "number" }, { name: "until", label: "Last day", kind: "date" }]} />
    <h2>Supervisory committee</h2>
    <Table heads={["Short name", "Member", "Term from", "Term to"]} rows={d.supervisory.map((s) => [s.id, s.name, date(s.term_from), s.term_to ? date(s.term_to) : "Open"])} />
    <Table heads={["Year", "Annual audit", "Result"]} rows={d.audits.map((a) => [String(a.year), date(a.day), a.result])} />
    <p className="note">The members' accounts must be checked against the books at least every two years (12 CFR 715.8). Last check: {d.lastMemberCheck ? date(d.lastMemberCheck) : "none yet"}. The annual audit is required by 12 CFR 715.4(a). A committee with no members cannot make the check.</p>
    <Act type="committee.check" title="Record the annual audit (a second person says yes)" fields={[{ name: "body", label: "Supervisory committee short name (shown above)" }, { name: "year", label: "Year", kind: "number" }, { name: "result", label: "Result, in words" }]} />
  </>;
}

function NpoOwner({ d }: { d: { ownersMoney: number; covered: number; limits: { id: string; value: string; cite: string; max: number }[]; dealings: { id: number; day: string; owner: string; owner_id: string; kind: string; what: string; amount: number; bank_pays: boolean; market: number | null }[]; ownLoans: { id: string; name: string; status: string; rate: string }[]; otherLoanRate: string | null } }): ReactNode {
  return <>
    <div className="tiles"><Tile label="Owners' money" value={full(d.ownersMoney)} /><Tile label="Covered dealings with the owner" value={full(d.covered)} note="Loans, assets and guarantees" /></div>
    <Table heads={["Limit", "Most allowed", "Now", "Status"]} rows={d.limits.map((l) => [`${l.value}% (${l.cite})`, full(l.max), full(d.covered), d.covered > l.max ? `${ICON.fail} Over` : `${ICON.pass} Within`])} />
    <h2>Loans to the owner</h2>
    <p>Rate of the owner's loans against the average rate of the other loans: {d.otherLoanRate ? `${d.otherLoanRate}% for others` : "no other loans yet"}.</p>
    <Table heads={["Loan", "Who", "Status", "Rate"]} rows={d.ownLoans.map((l) => [l.id, l.name, l.status, `${l.rate}%`])} />
    <h2>Dealings with the owner</h2>
    <Table heads={["Number", "Day", "Owner", "Kind", "What", "Amount", "Who pays", "Market price", "Terms"]} rows={d.dealings.map((x) => [String(x.id), date(x.day), x.owner, x.kind, x.what, full(x.amount), x.bank_pays ? "Bank" : "Owner", x.market === null ? "Not given" : full(x.market), x.market === null ? "" : (x.bank_pays ? x.amount <= x.market : x.amount >= x.market) ? "Market terms" : "Not on market terms"])} />
    <p><Link page="reports" id="owner-report">The report for the nonprofit&apos;s board</Link></p>
    <p className="note">Every dealing except a guarantee needs a market price. Asset and guarantee dealings count against the limits, and loans to the owner count too.</p>
    <Act type="dealing.add" title="Write down a dealing with the owner" fields={[{ name: "owner", label: "Owner number, like C-00001" }, { name: "kind", label: "Kind", kind: "choice", options: [["service", "Service"], ["rent", "Rent"], ["payment", "Payment"], ["asset", "Asset bought from the owner"], ["guarantee", "Guarantee for the owner"]] }, { name: "what", label: "What" }, { name: "amount", label: "Amount", kind: "money" }, { name: "bankPays", label: "The bank pays", kind: "check" }, { name: "market", label: "Market price for the same thing (not for a guarantee)", kind: "money", optional: true }]} />
  </>;
}

export function Owners(): ReactNode {
  const { me } = useApp(), [day, setDay] = useState(me.day), { data: d, error } = useBank<Record<string, unknown> & { kind: string }>(day ? `owners?day=${encodeURIComponent(day)}` : "owners");
  if (!d) return <Load error={error} />;
  if (d.kind === "bank") return <BankOwners d={d as never} />;
  if (d.kind === "cu") return <CuMembers d={d as never} day={day} setDay={setDay} />;
  if (d.kind === "npo") return <NpoOwner d={d as never} />;
  return <p className="note">{String(d["note"])}</p>;
}

interface Confirm { id: number; kind: string; method: string; seed: number | null; cutoff: number | null; day: string; letters: number; answered: number; agrees: number; disagrees: number; waiting: number }
interface LetterLine { round: number; deposit: string; customer: string; name: string; amount: number; letter: number; second_letter: number | null; answer: string | null; said: number | null; answered: string | null; title: string; body: string; day: string; sent: string | null; way: string | null; second_body: string | null }
export function AuditWork(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<{ packets: { id: number; purpose: string; from_day: string; to_day: string; seed: number; sample: { deposits: string[]; loans: string[] }; made: string; made_by: string }[]; rounds: Confirm[]; letters: LetterLine[]; findings: { id: number; text: string; risk: string; source: string; owner: string; due: string; answer: string | null; proof: number | null; closed: string | null; closed_by: string | null }[] }>("audit");
  const [round, setRound] = useState<number | null>(null);
  if (!d) return <Load error={error} />;
  const files = ["accounts", "loans", "entries", "rights", "changes", "sample"], chosen = round ?? d.rounds[0]?.id ?? null, shown = d.letters.filter((l) => l.round === chosen);
  return <>
    <h2>Audit packets</h2>
    <Table heads={["Number", "Purpose", "Visit", "Sample seed", "Sample size", "Made", "By", "Files (CSV)"]} rows={d.packets.map((p) => [String(p.id), p.purpose, `${date(p.from_day)} to ${date(p.to_day)}`, String(p.seed), String(p.sample.deposits.length + p.sample.loans.length), date(p.made), p.made_by, files.map((f) => <a key={f} href={`/api/${me.bank.id}/audit/${p.id}/${f}`}>{f}</a>).reduce<ReactNode[]>((a, x, i) => (i ? [...a, " | ", x] : [x]), [])])} />
    <Act type="audit.make" title="Make an audit packet" fields={[{ name: "purpose", label: "Purpose of the visit" }, { name: "from", label: "Visit covers from", kind: "date" }, { name: "to", label: "to", kind: "date" }, { name: "seed", label: "Seed for the sample (the same seed gives the same sample)", kind: "number" }]} />
    <h2>Letters to prove balances</h2>
    <Table heads={["Round", "Kind", "Method", "Day", "Letters", "Answered", "Agrees", "Does not agree", "No answer yet"]} rows={d.rounds.map((r) => [String(r.id), r.kind === "members" ? "Members (every two years)" : "Balances", r.method === "random" ? `Random, seed ${r.seed}` : `Above ${full(r.cutoff ?? 0)}`, date(r.day), String(r.letters), String(r.answered), String(r.agrees), String(r.disagrees), String(r.waiting)])} />
    <h3>Letters and answers</h3>
    <p className="note">Choose a round to see each account, the amount that we wrote, and the amount that the customer says.</p>
    {d.rounds.length > 0 && <div className="yes">{d.rounds.map((r) => <button key={r.id} className={r.id === chosen ? "go" : "no"} onClick={() => setRound(r.id)}>Round {r.id}</button>)}</div>}
    {chosen !== null && <>
      <Table heads={["Account", "Customer number", "Customer", ">Amount", "Answer", ">Amount the customer says", "Second letter", "Answered"]} rows={shown.map((l) => [l.deposit, l.customer, l.name, full(l.amount), l.answer ?? `${ICON.watch} No answer yet`, l.said === null ? "" : full(l.said), l.second_letter ? `Letter ${l.second_letter}` : "Not sent", l.answered ? date(l.answered) : ""])} />
      <details><summary>Read the letters of round {chosen}</summary>
        {shown.map((l) => <article key={l.deposit}><h4>{l.title}, account {l.deposit}</h4><p>{l.body}</p>{l.second_body && <><h4>Second letter</h4><p>{l.second_body}</p></>}</article>)}
      </details>
      <button className="go" onClick={() => window.print()}>Print the letters of this round</button>
    </>}
    <Act type="confirm.make" title="Send letters to prove balances" fields={[{ name: "kind", label: "Kind", kind: "choice", options: [["balances", "Balances"], ["members", "Members' accounts (credit unions)"]] }, { name: "method", label: "Choose", kind: "choice", options: [["random", "A random sample"], ["above", "Every account above an amount"]] }, { name: "count", label: "How many (random sample)", kind: "number", optional: true }, { name: "cutoff", label: "Amount (above an amount)", kind: "money", optional: true }, { name: "seed", label: "Seed for the random sample", kind: "number" }]} />
    <Act type="confirm.answer" title="Write down an answer" fields={[{ name: "round", label: "Round number", kind: "number" }, { name: "deposit", label: "Account number (shown above)" }, { name: "answer", label: "Answer", kind: "choice", options: [["agrees", "Agrees"], ["does not agree", "Does not agree"]] }, { name: "said", label: "Amount the customer says (if it does not agree)", kind: "money", optional: true }]} />
    <Act type="confirm.second" title="Send the second letter" fields={[{ name: "round", label: "Round number", kind: "number" }, { name: "deposit", label: "Account number (shown above)" }]} />
    <h2>Findings</h2>
    <Table heads={["Number", "Finding", "Risk", "Source", "Owner", "Due", "Answer", "Proof", "Closed"]} rows={d.findings.map((f) => [String(f.id), f.text, f.risk, f.source, f.owner, date(f.due), f.answer ?? "Waits for the owner", f.proof ? <a href={`/api/${me.bank.id}/board/paper/${f.proof}`} target="_blank" rel="noopener noreferrer">Paper {f.proof}</a> : "None", f.closed ? `${date(f.closed)} by ${f.closed_by}` : "Open"])} />
    <UploadPaper label="Upload the proof paper for a finding (then type its paper number in the answer)" />
    <Act type="finding.add" title="Write down a finding" fields={[{ name: "text", label: "Finding, in words" }, { name: "risk", label: "Risk", kind: "choice", options: [["high", "High"], ["medium", "Medium"], ["low", "Low"]] }, { name: "source", label: "Where it came from", kind: "choice", options: [["audit", "Audit"], ["examiner", "Examiner"], ["inside", "Inside the bank"]] }, { name: "owner", label: "Owner (sign-in name)" }, { name: "due", label: "Due day", kind: "date" }]} />
    <Act type="finding.answer" title="Answer a finding you own" fields={[{ name: "finding", label: "Finding number", kind: "number" }, { name: "answer", label: "Answer, in words" }, { name: "proof", label: "Paper number of the proof", kind: "number", optional: true }]} />
    <Act type="finding.close" title="Close a finding, with proof (auditor)" fields={[{ name: "finding", label: "Finding number", kind: "number" }]} />
  </>;
}

export function MyFindings(): ReactNode {
  const { me } = useApp(), { data: d, error } = useBank<{ findings: { id: number; text: string; risk: string; source: string; owner: string; due: string; answer: string | null; proof: number | null; closed: string | null; closed_by: string | null }[]; me: string }>("my-findings");
  if (!d) return <Load error={error} />;
  return <>
    <p className="note">These findings are yours to answer, whatever your job is. Upload the proof paper, then write your answer with its paper number.</p>
    {d.findings.length === 0 ? <p>No finding waits for you.</p> : <Table heads={["Number", "Finding", "Risk", "Source", "Due", "Answer", "Proof", "Closed"]} rows={d.findings.map((f) => [String(f.id), f.text, f.risk, f.source, date(f.due), f.answer ?? "Waits for your answer", f.proof ? <a href={`/api/${me.bank.id}/board/paper/${f.proof}`} target="_blank" rel="noopener noreferrer">Paper {f.proof}</a> : "None", f.closed ? `${date(f.closed)} by ${f.closed_by}` : "Open"])} />}
    <UploadPaper label="Upload the proof paper (then type its paper number in the answer)" />
    <Act type="finding.answer" title="Answer one of your findings" fields={[{ name: "finding", label: "Finding number", kind: "number" }, { name: "answer", label: "Answer, in words" }, { name: "proof", label: "Paper number of the proof", kind: "number", optional: true }]} />
  </>;
}

const explainers: Record<string, (k: Kind) => Explainer> = {
  board: () => ({ what: "The board packet: one page for each month, with the numbers at the end of that month.", why: "The board must see the money, the late loans and the limits before it decides anything.", go: "Choose a month, or send this month's packet and freeze it.", words: [["Frozen", "Saved as it is. It cannot change after a manager sends it."], ["Limit", "The most that the law or the bank's rule allows."], ["Quorum", "The number of people who must come before a body can decide."]] }),
  meetings: () => ({ what: "Boards and committees: who came, the motions, how each person voted, and the minutes.", why: "A decision counts only if enough people came, and nobody who left the room for a conflict voted or counted for the quorum.", go: "Write down a meeting, then its motions and votes. A board member confirms each result. Count the minutes at the next meeting.", words: [["Motion", "Something the board decides by a vote."], ["Minutes", "The written record of a meeting."], ["Conflict", "A reason that a person must not vote, such as a loan to a relative. A person who left the room does not count for the quorum of that item."]] }),
  policies: () => ({ what: "Each policy, who owns it, the text or paper, and when the main board last said yes to it.", why: "A policy that is not renewed by a yes each year is late. A yes from a meeting older than 60 days, or from before the version, does not count.", go: "Read the policy text or open its paper, upload a new one, then count the board's yes after the meeting.", words: [["Owner", "The staff member who keeps the policy up to date."], ["Version", "Each new text of a policy is a new version."], ["Legal numbers", "The limits in the program that this policy relies on."]] }),
  owners: (k) => ({ what: k === "bank" ? "Owners and shares of the bank, and the yearly vote." : k === "cu" ? "Who may join, the members on a day, yearly votes, volunteers, and the supervisory committee." : k === "npo" ? "Dealings with the owner of the bank, and the limits on them." : "This bank has no owners page.", why: k === "bank" ? "Each share is one vote, on the shares that the owner held on the record day." : k === "cu" ? "Only people in the field of membership may join, and each member has one vote on the record day." : "Section 23A limits dealings with the owner; section 23B requires market terms.", go: k === "bank" ? "Set the shares, then move them with a second person. Set the yearly meeting, write the votes, then close it." : k === "cu" ? "Check each person who joins, set the yearly meeting, write the votes, then close it." : "Write down each dealing with its market price. The program refuses one that breaks a limit.", words: k === "bank" ? [["Share", "One piece of ownership. One vote."], ["Yearly meeting", "The owners' meeting each year. The record day is the day before it."], ["Record day", "The day on which shares are counted for a yearly vote. It is fixed when the meeting is set."]] : k === "cu" ? [["Field of membership", "Who may join, in words."], ["Supervisory committee", "Checks the books for the members, each year."], ["Record day", "The day on which members are counted for a yearly vote. It is fixed when the meeting is set."]] : [["Affiliate", "A company that controls or is controlled by the bank's owner."], ["Market terms", "The same terms that a stranger would get."]] }),
  audit: () => ({ what: "Audit packets, letters to prove balances, and findings from the audit.", why: "An examiner or auditor needs the lists, a sample that can be made again, proof of balances, and each finding closed with proof.", go: "Make a packet for a visit, send letters for a sample, read the answers, and close each finding with the paper.", words: [["Seed", "A number that makes the random sample the same each time."], ["Finding", "Something found that must be fixed."], ["Proof", "The paper that shows a finding is fixed."]] }),
  findings: () => ({ what: "The findings that you own, and the answer you must write.", why: "The auditor closes a finding only after the owner answers with proof.", go: "Upload the proof paper, then write your answer with its paper number.", words: [["Finding", "Something found that must be fixed."], ["Proof", "The paper that shows a finding is fixed."]] }),
};
const page = (id: string, name: string, asks: string, group: AreaPage["group"], who: string[] | undefined, view: () => ReactNode, kinds?: Kind[]): AreaPage => ({ id, group, name, asks, explain: explainers[id]!, view, ...(who ? { who } : {}), ...(kinds ? { kinds } : {}) });

export default webArea({
  id: "board",
  actions: {
    "packet.send": "Send the board packet for a month", "body.add": "Add a board or committee", "member.add": "Add a person to a board or committee", "meeting.add": "Write down a meeting", "motion.add": "Add a motion", "motion.vote": "Write down a vote result", "room.leave": "Write who left the room", "minutes.write": "Write the minutes", "meeting.yes": "Count the board's yes and no", "policy.add": "Add a policy or version", "shares.total": "Set the number of shares", "share.move": "Move shares", "yearly.meet": "Set the yearly meeting", "yearly.vote": "Write the yearly votes", "yearly.close": "Close the yearly meeting", "membership.set": "Set the field of membership", "join.check": "Check a person who wants to join", "volunteer.add": "Add a volunteer", "volunteer.end": "End a volunteer's time", "committee.check": "Record the yearly audit", "dealing.add": "Write a dealing with the owner", "audit.make": "Make an audit packet", "confirm.make": "Send letters to prove balances", "confirm.answer": "Write a letter answer", "confirm.second": "Send a second letter", "board.paper": "Keep a paper", "finding.add": "Write down a finding", "finding.answer": "Answer a finding", "finding.close": "Close a finding",
  },
  pages: [
    page("board", "Board papers", "What does the board read this month?", "Reports and board", BOARD, () => <BoardPapers />),
    page("meetings", "Meetings and votes", "Who came, and how did each person vote?", "Reports and board", BOARD, () => <Meetings />),
    page("policies", "Policies", "Which policies wait for a yes?", "Safety and rules", BOARD, () => <Policies />),
    page("owners", "Owners and members", "Who owns it, who may join, and who votes?", "Reports and board", OWNERS, () => <Owners />),
    page("audit", "Audit work", "What does the auditor need, and what is still open?", "Safety and rules", AUDIT, () => <AuditWork />),
    page("findings", "My findings", "Which findings do you need to answer?", "Safety and rules", undefined, () => <MyFindings />),
  ],
});
