-- Transfers between banks: what this area adds to the core tables, and its own tables.
alter table transfer drop constraint transfer_status_check;
alter table transfer add constraint transfer_status_check check (status in ('waiting','sent','settled','returned','cancelled'));
alter table transfer
  add column same_day boolean not null default false, add column secc text not null default 'PPD', add column company text, add column company_id text,
  add column source text not null default 'person' check (source in ('person','repeat','payroll')), add column ref bigint, add column sent_day date;
-- What a received entry said, and what we did with it later.
alter table ach_item add column company text, add column secc text, add column note text, add column returned text, add column wait_item text, add column wait_note text;
-- For a return that came to us: its code, and the trace number of the transfer that it answers.
alter table ach_item add column got text, add column answers text;

create table ach_repeat (
  id bigint generated always as identity primary key, deposit text not null references deposit, name text not null, routing text not null, account text not null, code int not null,
  amount bigint not null check (amount > 0), every text not null check (every in ('once','week','two-weeks','month')), first_day date not null, end_day date,
  done int not null default 0, next_due date not null, status text not null default 'on' check (status in ('on','stopped','done')),
  consent_way text not null, consent text not null, made date not null, made_by text references staff
);
create table ach_skip (repeat bigint not null references ach_repeat, due date not null, day date not null, made_by text references staff, primary key (repeat, due));
create table ach_company (
  id bigint generated always as identity primary key, customer text not null references customer, deposit text not null references deposit, name text not null,
  pays boolean not null, collects boolean not null, file_limit bigint not null check (file_limit > 0), day_limit bigint not null check (day_limit > 0),
  agreement text not null, made date not null, made_by text references staff, stopped date
);
create table ach_batch (
  id bigint generated always as identity primary key, company bigint not null references ach_company, way text not null check (way in ('pay','collect')), secc text not null,
  total bigint not null, items int not null, status text not null default 'preview' check (status in ('preview','approved','sent','held','cancelled')),
  why text, made date not null, made_by text references staff, approved date, sent_day date
);
create table ach_line (batch bigint not null references ach_batch, n int not null, name text not null, routing text not null, account text not null, code int not null, amount bigint not null check (amount > 0), primary key (batch, n));
-- A person's written yes to take money from an account at another bank.
create table ach_auth (
  id bigint generated always as identity primary key, deposit text not null references deposit, name text not null, routing text not null, account text not null, code int not null,
  purpose text not null check (purpose in ('deposit','loan')), loan text references loan, consent_way text not null, consent text not null, consent_day date not null, day_limit bigint not null check (day_limit > 0), document bigint references document,
  status text not null default 'active' check (status in ('active','stopped')), why text, test_file bigint references ach_file, test_trace text, ready_on date, made_by text references staff
);
create table ach_pull (
  id bigint generated always as identity primary key, auth bigint references ach_auth, batch bigint references ach_batch, deposit text not null references deposit,
  name text not null, routing text not null, account text not null, code int not null, amount bigint not null check (amount > 0),
  status text not null default 'waiting' check (status in ('waiting','sent','settled','returned','cancelled')),
  file bigint references ach_file, effective date, trace text unique, sent_day date, free_on date, hold bigint references hold, paid date, why text, made date not null
);
-- The first deposit of a new account that comes from the person's account at another bank. It is taken when the test entry is back.
create table first_pull (
  auth bigint primary key references ach_auth, amount bigint not null check (amount > 0), pull bigint references ach_pull, ended date
);
-- Entries that we send back.
create table ach_back (id bigint generated always as identity primary key, file bigint not null, n int not null, reason text not null, day date not null, sent bigint references ach_file, statement bigint references document,
  -- The entry that moved the money when we queued it, so that a refusal of it can turn it around.
  entry bigint references entry, foreign key (file, n) references ach_item);
-- Notices of change. 'out' is one that we send. 'in' is one that came to us.
create table ach_noc (
  id bigint generated always as identity primary key, way text not null check (way in ('in','out')), file bigint not null, n int not null, change text not null, data text not null,
  day date not null, sent bigint references ach_file, used text, target text check (target in ('repeat','auth')), target_id bigint,
  old_account text, old_routing text, old_code int, new_account text, new_routing text, new_code int, applied date, foreign key (file, n) references ach_item
);
create table ach_window (day date not null, n int not null check (n between 1 and 3), file bigint not null references ach_file, primary key (day, n));
