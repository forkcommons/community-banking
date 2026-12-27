-- Checks: money that customers put in, checks that customers write, stops, pictures, matching and checkbooks.
-- Money that nobody can place goes to the table `unclear` in 24-unclear.sql.
create sequence check_no;
create sequence checkbook_no;

create table check_file (
  id bigint generated always as identity primary key,
  way text not null check (way in ('in', 'out')),
  day date not null,
  hash text not null unique,
  content text not null,
  items int not null,
  amount bigint not null
);

create table check_item (
  id bigint generated always as identity primary key,
  deposit text not null references deposit,
  customer text not null references customer,
  routing text not null,
  account text not null,
  number text not null,
  -- The check number as given, without leading zeros. Null when the number was not given.
  number_key text,
  amount bigint not null check (amount > 0),
  kind text not null check (kind in ('government', 'bank', 'own', 'other')),
  day date not null,
  state text not null check (state in ('taken', 'sent', 'cleared', 'returned', 'paid', 'cancelled')),
  entry bigint references entry,
  hold_until date,
  reason text,
  sent_file bigint references check_file,
  sent_day date,
  fed_day date,
  returned date,
  return_reason text,
  return_entry bigint references entry,
  fee bigint not null default 0,
  picture boolean not null default false,
  front_doc bigint references document,
  back_doc bigint references document,
  reviewed date,
  reviewed_by text references staff,
  redeposit_of bigint references check_item,
  redeposited boolean not null default false
);
create index on check_item (deposit, day);
create index on check_item (routing, account, number);
create index on check_item (state);
-- One copy of a check can be waiting or paid at a time, even when two people take it at the same moment.
-- Only checks with a given routing, account and number use this; a blank field is worked out in the command.
create unique index check_item_once on check_item (routing, account, number_key, amount) where number_key is not null and routing <> '990000990' and account <> '00000000' and state in ('taken', 'sent', 'cleared', 'paid');

-- A stop on one check, a range of checks, or a company that takes money by ACH.
create table check_stop (
  id bigint generated always as identity primary key,
  deposit text not null references deposit,
  kind text not null check (kind in ('check', 'ach')),
  check_no text,
  check_from int,
  check_to int,
  company text,
  company_id text,
  -- A stop on one payment that stopped its payment. It still stops the same payment when the company sends it again.
  used boolean not null default false,
  amount bigint check (amount is null or amount > 0),
  reason text not null,
  day date not null,
  end_day date not null,
  fee bigint not null default 0,
  entry bigint references entry,
  written boolean not null default true,
  renewed_from bigint references check_stop,
  cancelled date,
  made_by text references staff
);
create index on check_stop (deposit) where cancelled is null;

-- A list that a business gives us: the checks that it wrote, by number, amount and payee.
create table check_match (
  id bigint generated always as identity primary key,
  deposit text not null references deposit,
  customer text not null references customer,
  day date not null,
  items jsonb not null,
  made_by text references staff,
  -- The person of the business who sent the list in online banking.
  sent_by text
);
create index on check_match (deposit, day);

-- Checks drawn on us that come in the daily file.
create table on_us (
  id bigint generated always as identity primary key,
  -- The last day to answer, when it is later than the day the line arrived.
  answer_day date,
  file bigint references check_file,
  n int not null,
  check_no text not null,
  account text not null,
  amount bigint not null check (amount > 0),
  payee text not null default '',
  written date,
  day date not null,
  state text not null check (state in ('paid', 'returned', 'decision', 'match', 'unclear')),
  reason text,
  warning text,
  deposit text references deposit,
  entry bigint references entry,
  fee bigint not null default 0,
  match_id bigint references check_match,
  bank_check boolean not null default false,
  decided_by text references staff,
  decided date,
  -- Set when the check was put in at the window from our own bank, not from the daily file.
  check_item bigint references check_item,
  -- The copy of a paid check.
  doc bigint references document,
  -- When staff looked at the signatures and found them right.
  looked date,
  looked_by text references staff
);
create index on on_us (account, check_no);
create index on on_us (state);

create table checkbook (
  id bigint generated always as identity primary key,
  deposit text not null references deposit,
  customer text not null references customer,
  first_no int not null,
  last_no int not null,
  fee bigint not null default 0,
  day date not null,
  printer text not null,
  reference text not null,
  entry bigint references entry,
  made_by text references staff,
  check (first_no >= 0 and last_no >= first_no)
);
create index on checkbook (deposit);

-- Limits and fees that the bank sets itself, not the law.
-- What an account does when a check is not on the business's list and nobody answers in time.
create table check_choice (
  deposit text primary key references deposit,
  choice text not null check (choice in ('pay', 'return')),
  day date not null,
  made_by text references staff
);

create table check_setting (
  one boolean primary key default true check (one),
  match_hour int not null default 14 check (match_hour between 0 and 23),
  stop_fee bigint not null default 2500 check (stop_fee >= 0),
  return_fee bigint not null default 3000 check (return_fee >= 0),
  picture_limit_day bigint not null default 300000 check (picture_limit_day > 0),
  picture_limit_item bigint not null default 100000 check (picture_limit_item > 0),
  checkbook_fee bigint not null default 1500 check (checkbook_fee >= 0),
  -- What the close does with a check that needs a look at its signatures, when nobody looked in time.
  unseen text not null default 'return' check (unseen in ('return','pay'))
);
