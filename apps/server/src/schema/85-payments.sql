-- Wires, instant payments and bill pay.
create sequence pay_payee_no;
create sequence pay_wire_no;
create sequence pay_instant_no;
create sequence pay_payment_no;
create sequence pay_plan_no;
create sequence pay_unclear_no;

-- People and companies that a customer pays.
create table pay_payee (
  id text primary key, customer text not null references customer, name text not null, address text not null,
  routing text not null, account text not null, type text not null default 'checking' check (type in ('checking','savings')), check_name text not null,
  status text not null default 'active' check (status in ('active','stopped')),
  stopped_why text, stopped_day date,
  day date not null, made_by text
);
create index on pay_payee (customer);

-- Monthly repeat payments.
create table pay_plan (
  id text primary key, customer text not null references customer, deposit text not null references deposit, payee text not null references pay_payee,
  amount bigint not null check (amount > 0), way text not null check (way in ('transfer','instant','check')),
  day_of_month int not null check (day_of_month between 1 and 28), next_due date not null,
  status text not null default 'active' check (status in ('active','stopped')),
  day date not null, made_by text
);
create index on pay_plan (status, next_due);

-- Wires in and out. A wire of $3,000 or more keeps the record that 31 CFR 1020.410 asks for.
create table pay_wire (
  id text primary key, direction text not null check (direction in ('out','in')),
  deposit text references deposit, customer text references customer,
  sender text not null, sender_address text, receiver text not null, receiver_address text,
  bank text not null, routing text not null, account text not null,
  amount bigint not null check (amount > 0), fee bigint not null default 0, reason text not null,
  status text not null check (status in ('callback','ready','sent','received','unclear','sentback','stopped')),
  after_cutoff boolean not null default false, effective date, sent_day date,
  called_by text, called_number text, callback_day date, callback_staff text references staff,
  stopped_why text, stopped_day date,
  sanctions text not null, record boolean not null default false, keep_until date,
  unclear_acct text references acct, entry bigint references entry, pacs text,
  day date not null, made_by text, returned_day date, returned_entry bigint references entry, returned_why text
);
create index on pay_wire (status);

-- Instant payments in and out. Incoming requests wait for a yes or no on the same bank day.
create table pay_instant (
  id text primary key, direction text not null check (direction in ('in','out')),
  deposit text not null references deposit, customer text not null references customer,
  name text not null, bank text not null, routing text, account text,
  amount bigint not null check (amount > 0),
  status text not null check (status in ('asked','received','refused','expired','sent','notsure','returned','settled','declined')),
  asked_day date not null, answered_day date, answer text, fraud_ok boolean not null default true,
  entry bigint references entry, return_entry bigint references entry, unclear_acct text references acct, day date not null, made_by text,
  from_line bigint not null default 0
);
create index on pay_instant (status);

-- One bill payment: one-time, scheduled after the cut-off, or from a repeat plan.
create table pay_payment (
  id text primary key, customer text not null references customer, deposit text not null references deposit,
  payee text not null references pay_payee, amount bigint not null check (amount > 0),
  way text not null check (way in ('transfer','instant','check')),
  status text not null check (status in ('scheduled','sent','stopped','failed','returned')),
  after_cutoff boolean not null default false, go_day date not null, done_day date, why text,
  transfer bigint references transfer, instant text references pay_instant, check_no text, check_text text,
  entry bigint references entry, clear_day date, clear_entry bigint references entry, plan text references pay_plan, day date not null, made_by text
);
create index on pay_payment (status, go_day);
create index on pay_payment (customer, day);

-- Bank choices for payments, not legal numbers.
create table pay_setting (
  key text primary key,
  cents bigint not null check (cents >= 0)
);
