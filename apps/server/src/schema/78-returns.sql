-- Reports to the government, community lending proof, owner company reports, and moving from an old system.

-- One row is one version of a quarterly report. A signed report never changes again. An amended report is a new row.
create table quarter_report (
  id bigint generated always as identity primary key,
  period date not null,
  form text not null check (form in ('051', '5300')),
  version int not null check (version > 0),
  signed_by text references staff,
  signed_day date,
  second_by text references staff,
  second_day date,
  amends bigint references quarter_report,
  lines jsonb not null,
  checks jsonb not null,
  made_day date not null,
  made_by text references staff,
  unique (period, form, version)
);
create index on quarter_report (period, form, version desc);
create function returns_frozen() returns trigger language plpgsql as $$
begin
  if old.signed_by is not null then raise exception 'This report is signed and cannot change. Make an amended report.'; end if;
  return coalesce(new, old);
end $$;
create trigger quarter_report_frozen before update or delete on quarter_report for each row execute function returns_frozen();

-- What an officer wrote on a check that did not pass, before the report was signed.
create table quarter_note (
  id bigint generated always as identity primary key,
  report bigint not null references quarter_report,
  check_id text not null,
  said text not null,
  note text not null,
  how text not null check (how in ('explained','passed')), code int,
  day date not null,
  made_by text not null references staff,
  second_by text references staff
);
create index on quarter_note (report, id);

-- A value that staff type for one line of a quarterly report and one quarter. The line is not worked out from the books.
create table quarter_typed (
  id bigint generated always as identity primary key,
  form text not null check (form in ('051', '5300')),
  period date not null,
  code text not null,
  -- Money in cents, yes as 1 and no as 0, else the text. Empty means cleared. A new value is a new row, so older ones stay.
  value text not null,
  day date not null,
  made_by text not null references staff
);
create index on quarter_typed (form, period, code, id);

-- Is a home loan first on the house (1) or behind another loan (2)? Written by staff or brought by the moving-in file.
-- The id is a loan, a home equity line, or our part of a partner's home loan.
create table home_place (
  id text primary key,
  place int not null check (place in (1, 2)),
  day date not null,
  made_by text references staff
);

-- A service that helps the community (a class, a branch, advice). It belongs to our public file.
create table community_service (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('branch', 'class', 'counseling', 'volunteer', 'other')),
  name text not null,
  place text not null,
  day date not null,
  note text,
  made_by text references staff
);

-- A written comment from the public about our community lending, and our answer.
create table community_comment (
  id bigint generated always as identity primary key,
  day date not null,
  who text not null,
  text text not null,
  about text,
  answer text,
  answered date,
  answered_by text references staff,
  made_by text references staff,
  check ((answer is null) = (answered is null))
);

-- The income level of a borrower and the revenue band of a business, when a person sets it.
create table community_income (
  customer text primary key references customer,
  income text not null check (income in ('low', 'moderate', 'middle', 'upper', 'unknown')),
  revenue text not null check (revenue in ('under250k', '250k_to_1m', 'over1m', 'unknown')),
  set_by text references staff,
  set_day date not null
);

-- A change in the owner company's structure that needs an FR Y-10 within 30 days.
create table parent_event (
  id bigint generated always as identity primary key,
  kind text not null,
  name text not null,
  day date not null,
  due date not null,
  note text,
  filed date,
  filed_by text references staff,
  made_day date not null,
  made_by text references staff
);

-- Values that staff typed for the owner company's Federal Reserve forms (FR Y-6, FR Y-9SP, FR Y-10).
create table parent_typed (
  id bigint generated always as identity primary key,
  form text not null check (form in ('Y-6', 'Y-9SP', 'Y-10')),
  period text not null,
  field text not null,
  -- Empty means cleared. A new value is a new row, so older ones stay.
  value text not null,
  day date not null,
  made_by text references staff
);
create index on parent_typed (form, period, field, id);
-- A paper that was marked as filed is kept as it was on that day.
create table parent_filed (
  form text not null check (form in ('Y-6', 'Y-9SP', 'Y-10')),
  -- A period end day, or E and the number of a recorded event for FR Y-10.
  period text not null,
  day date not null,
  made_by text references staff,
  paper jsonb not null,
  primary key (form, period)
);

-- A column map for an old system: the old system's column name to a name that we use.
create table moving_map (
  file text not null,
  theirs text not null,
  ours text not null,
  primary key (file, theirs)
);

-- The last load or compare report from the command line tool.
create table moving_run (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  day date not null,
  what text not null check (what in ('load', 'compare')),
  ok boolean not null,
  made_by text,
  report jsonb not null
);
create index on moving_run (what, id desc);

-- One year of account movements from the old system, kept for the record. The load does not post them again.
create table moving_history (
  run bigint not null,
  account text not null,
  day date not null,
  amount bigint not null,
  memo text not null
);

-- The old numbers and the new numbers of a customer, account or loan that came from the old system.
create table moving_id (
  kind text not null check (kind in ('customer', 'account', 'loan')),
  old text not null,
  new text not null,
  primary key (kind, old)
);
