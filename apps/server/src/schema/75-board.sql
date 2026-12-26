-- The board and its papers, owners and members, policies, the audit work, letters to prove balances, and findings.
-- A row is written once. A change is a new row, except where the table says so.

-- The board packet of one month. Its numbers are frozen when a manager sends it, so the packet never changes.
create table packet (
  month text primary key check (month ~ '^\d{4}-(0[1-9]|1[0-2])$'), as_of date not null, numbers jsonb not null, made_by text not null references staff
);
create trigger packet_fixed before update or delete on packet for each row execute function never();

-- A board, a committee, or the supervisory committee of a credit union. The quorum is how many must come before it decides.
-- `approves` is the list of things that this body may approve: minutes, policy, or dealing.
create table body (
  id text primary key, name text not null, kind text not null check (kind in ('board','committee','supervisory')), quorum int not null check (quorum > 0),
  approves text[] not null default array['minutes'] check (approves <@ array['minutes','policy','dealing']::text[])
);
-- A person in a body, for a term. A staff member is linked when that person also works here.
create table member (
  id text primary key, body text not null references body, name text not null, staff text references staff, term_from date not null, term_to date,
  check (term_to is null or term_to > term_from)
);
create index on member (body);
create table meeting (
  id bigint generated always as identity primary key, body text not null references body, day date not null, minutes text, minutes_by text references staff, made_by text references staff
);
create index on meeting (body, day);
-- Who came. A row for each member of the body, so that a missing person is written down too.
create table attendance (
  meeting bigint not null references meeting, member text not null references member, came boolean not null, primary key (meeting, member)
);
create table motion (
  id bigint generated always as identity primary key, meeting bigint not null references meeting, text text not null, result text check (result in ('passed','failed')), made_by text references staff, closed date,
  check ((result is null) = (closed is null))
);
create index on motion (meeting);
create table vote (
  motion bigint not null references motion, member text not null references member, how text not null check (how in ('yes','no','abstain')), primary key (motion, member)
);
-- A member who left the room for a conflict. Motion null means for the whole meeting.
create table left_room (
  id bigint generated always as identity primary key, meeting bigint not null references meeting, member text not null references member, motion bigint references motion, why text not null, made_by text references staff
);
-- A board yes or no, counted at a meeting. About is 'minutes:<meeting id>', 'policy:<id>:<version>' or 'dealing:<id>'.
-- The name is meeting_yes because area access has its own board_yes for a board member's personal yes to a large loan.
create table meeting_yes (
  id bigint generated always as identity primary key, about text not null, day date not null, meeting bigint not null references meeting, yes int not null check (yes >= 0), no int not null check (no >= 0), away int not null default 0 check (away >= 0), made_by text references staff,
  check (yes + no + away > 0), unique (about, meeting)
);
create index on meeting_yes (about);

-- A policy. Each new version is a new row. Its text is typed in, or it is a paper that is kept in the documents.
create table policy (
  id text not null, version int not null check (version > 0), name text not null, owner text not null references staff, kind text not null check (kind in ('text','paper')),
  body text, paper bigint references document, made date not null, made_by text references staff, primary key (id, version),
  check ((kind = 'text') = (body is not null)), check ((kind = 'paper') = (paper is not null))
);
-- Links from a policy to a legal number in the program. The rule is an id in RULES.
create table policy_rule (
  policy text not null, version int not null, rule text not null, primary key (policy, version, rule), foreign key (policy, version) references policy
);

-- The number of shares, set in the setup by an admin with a second person.
create table share_total (
  one boolean primary key default true check (one), total int not null check (total > 0), set_day date not null, made_by text references staff
);
-- A move of shares. From is null when the shares are new, from the number in share_total.
create table share_move (
  id bigint generated always as identity primary key, day date not null, from_owner text references customer, to_owner text not null references customer, shares int not null check (shares > 0), why text not null, made_by text references staff,
  check (from_owner is null or from_owner <> to_owner)
);
create index on share_move (to_owner);
create index on share_move (from_owner);

-- The yearly meeting of a bank's owners or a credit union's members. One row for each vote.
-- The record day is the day before the meeting, fixed when the meeting is made. The result is kept once, when closed.
create table yearly_meeting (
  year int primary key, day date not null, record_day date not null, closed date, result jsonb, made_by text references staff,
  check (record_day < day), check ((closed is null) = (result is null))
);
create table yearly_vote (
  year int not null references yearly_meeting, voter text not null references customer, shares int not null check (shares > 0), how text not null check (how in ('yes','no','abstain')), primary key (year, voter)
);

-- A credit union's field of membership, in words, and a check of each person who joins.
create table membership (
  one boolean primary key default true check (one), text text not null, set_day date not null, made_by text references staff
);
create table join_check (
  id bigint generated always as identity primary key, customer text not null references customer, day date not null, ok boolean not null, basis text not null, made_by text references staff
);
create index on join_check (customer);
create table volunteer (
  id bigint generated always as identity primary key, name text not null, role text not null, since date not null, until date, made_by text references staff,
  check (until is null or until >= since)
);
-- A yearly check by the supervisory committee, for example its annual audit (12 CFR 715.4(a)).
create table committee_check (
  id bigint generated always as identity primary key, body text not null references body, kind text not null check (kind in ('annual audit')), year int not null, day date not null, result text not null, made_by text references staff,
  unique (body, kind, year)
);

-- A dealing with the owner of a nonprofit-owned bank. Asset and guarantee are covered by section 23A. Others must be on market terms (23B).
create table dealing (
  id bigint generated always as identity primary key, day date not null, owner text not null references customer,
  kind text not null check (kind in ('service','rent','payment','asset','guarantee')), what text not null, amount bigint not null check (amount > 0), bank_pays boolean not null, market bigint check (market is null or market > 0), made_by text references staff
);
create index on dealing (owner);

-- An audit packet for one visit. The sample is kept, so that the packet can be read again without a change.
create table audit_packet (
  id bigint generated always as identity primary key, purpose text not null, from_day date not null, to_day date not null, seed int not null, sample jsonb not null, made date not null, made_by text references staff,
  check (to_day >= from_day)
);

-- A round of letters to prove balances. Members' accounts are checked every two years (12 CFR 715.8).
create table confirm_round (
  id bigint generated always as identity primary key, kind text not null check (kind in ('balances','members')), method text not null check (method in ('random','above')), seed int, cutoff bigint, day date not null, made_by text references staff
);
create table confirm (
  round bigint not null references confirm_round, deposit text not null references deposit, customer text not null references customer, amount bigint not null,
  letter bigint not null references letter, second_letter bigint references letter, answer text check (answer in ('agrees','does not agree')), said bigint, answered date,
  primary key (round, deposit), check ((answer is null) = (answered is null))
);

-- A finding from an audit, an examiner, or inside. The owner answers it. An auditor closes it, and never the owner.
create table finding (
  id bigint generated always as identity primary key, text text not null, risk text not null check (risk in ('high','medium','low')), source text not null check (source in ('audit','examiner','inside')),
  owner text not null references staff, due date not null, made date not null, made_by text references staff,
  answer text, answered date, proof bigint references document, closed date, closed_by text references staff,
  check ((answer is null) = (answered is null)), check (closed is null or (proof is not null and answer is not null))
);
create index on finding (closed);
