-- Crime checks: sanctions, large cash reports, alerts, secret cases, risk levels, name requests and fraud.

-- A case file for a sanctions match, an alert, a suspicious activity report, or a fraud alert.
create table case_file (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('sanctions','alert','fraud','sar')),
  subject text, customer text, name text, summary text,
  status text not null default 'open' check (status in ('open','cleared','blocked','closed')),
  decision text, reason text, decided_day date, decided_by text references staff,
  opened date not null, opened_by text references staff,
  list_version int, entry_ent_num text, entry_name text, score double precision, amount bigint, command_key uuid references command,
  scope_kind text, scope_value text
);
create index on case_file (kind, status);

-- Suspicious activity reports. Secret: only the rules officer may open these.
create table sar (
  id bigint generated always as identity primary key,
  case_id bigint not null unique references case_file,
  customer text, opened_day date not null, detected_day date not null, due_day date not null,
  has_suspect boolean not null default true,
  status text not null default 'open' check (status in ('open','filed','closed-no-file')),
  category text not null default 'other' check (category in ('structuring','money-laundering','fraud','other')),
  narrative text not null, amount bigint not null check (amount >= 0), people text not null,
  decision text, reason text, decided_day date, decided_by text references staff,
  filed_day date, filed_by text references staff, bsa_id text, keep_until date,
  review_due date, reviewed_day date, review_note text
);
create index on sar (status, due_day);

-- The sanctions list, a new version for each load. Same columns as OFAC's sdn.csv.
create table sanctions_list (version int primary key, loaded date not null, source text not null, count int not null, hash text not null);
create table sanctions_entry (
  version int not null references sanctions_list,
  ent_num text not null, name text not null, sdn_type text, program text, title text,
  call_sign text, vessel_type text, tonnage text, grt text, vessel_flag text, vessel_owner text, remarks text,
  norm text not null, primary key (version, ent_num)
);
-- Every name check, with the day and the list version.
create table sanctions_check (
  id bigint generated always as identity primary key,
  day date not null, version int not null references sanctions_list, what text not null,
  subject text, name text not null, score double precision, entry_ent_num text, entry_name text,
  result text not null check (result in ('clear','match','cleared')), case_id bigint references case_file
);
create index on sanctions_check (day);

create table blocked_property (
  id bigint generated always as identity primary key,
  case_id bigint not null references case_file, customer text, name text not null, amount bigint not null default 0,
  blocked_day date not null, report_due date not null, reported_day date, reported_by text references staff, note text
);
-- The yearly report of property held on June 30, due September 30.
create table blocked_annual (year int primary key, due_day date not null, sent_day date, sent_by text references staff, note text);

create table crime_setting (key text primary key, value jsonb not null);

-- Night alert rules and their work list.
create table alert_rule (id text primary key, name text not null, plain text not null, on_off boolean not null default true, settings jsonb not null default '{}'::jsonb);
create table alert (
  id bigint generated always as identity primary key,
  rule text not null references alert_rule, customer text, deposit text, day date not null,
  facts text not null, amount bigint not null default 0,
  status text not null default 'new' check (status in ('new','working','closed')),
  owner text references staff, result text check (result in ('nothing','case')), case_id bigint references case_file,
  opened_by text, made date not null, closed_day date, closed_by text references staff
);
create index on alert (status, day);
create table alert_note (id bigint generated always as identity primary key, alert bigint not null references alert, day date not null, staff text references staff, note text not null);

-- Large cash reports. The ID number is stored with hide(); only the last four show.
create table ctr (
  id bigint generated always as identity primary key,
  day date not null, customer text not null, due_day date not null,
  conductor text, id_type text, id_secret text, id_last4 text, on_behalf text,
  status text not null default 'open' check (status in ('open','filed','dismissed')),
  dismissed_day date, dismissed_by text references staff, dismiss_reason text,
  filed_day date, filed_by text references staff, keep_until date
);
create index on ctr (day, customer);
-- Customers whose cash we do not report, with a review at least once a year.
create table exempt (
  customer text primary key, reason text not null, since date not null, reviewed date not null, next_review date not null,
  active boolean not null default true, added_by text references staff
);

-- Risk level of a customer, with the reasons and the next review day.
create table risk (
  customer text primary key, country text not null default 'United States', cash_use text not null default 'low', business_type text not null default 'none',
  points int not null, level text not null check (level in ('low','medium','high')), reasons jsonb not null,
  assessed_day date not null, next_review date not null, extra_due date, extra_done date, extra_note text, assessed_by text references staff
);

-- Government name requests (314(a)). Secret: only the rules officer may open these.
create table gov_request (
  id bigint generated always as identity primary key,
  agency text not null, posted_day date not null, due_day date not null, note text,
  status text not null default 'open' check (status in ('open','answered')),
  answered_day date, answered_by text references staff, answer text, made_by text references staff
);
create table gov_request_name (request bigint not null references gov_request, n int not null, name text not null, matched boolean not null default false, primary key (request, n));
create table gov_match (
  id bigint generated always as identity primary key,
  request bigint not null references gov_request, name text not null, matched_name text,
  kind text not null check (kind in ('account','transaction')), customer text, deposit text, entry bigint,
  day date, amount bigint, detail text
);

-- Fraud work list.
create table fraud (
  id bigint generated always as identity primary key,
  day date not null, customer text, deposit text, source text not null check (source in ('person','rule')),
  kind text not null, summary text not null, amount bigint not null default 0,
  status text not null default 'open' check (status in ('open','working','closed')),
  owner text references staff, opened_by text references staff, closed_day date, outcome text,
  hold_kind text, hold_ref bigint, hold_amount bigint, hold_until date, block_ref bigint
);
create index on fraud (status, day);
create table fraud_note (id bigint generated always as identity primary key, fraud bigint not null references fraud, day date not null, staff text references staff, note text not null);
create table fraud_posting (
  id bigint generated always as identity primary key,
  fraud bigint not null references fraud, day date not null, kind text not null check (kind in ('loss','recovery')),
  amount bigint not null check (amount > 0), entry bigint not null references entry, made_by text references staff
);
