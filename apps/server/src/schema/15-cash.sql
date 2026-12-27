-- Cash: branches, teller drawers, the vault, cash orders, bank checks, night drops, machines and safe boxes.

create table branch (
  id text primary key,
  name text not null,
  address text,
  -- The head office keeps the bank's own books. Until someone chooses one, it is the first branch.
  head boolean not null default false
);
create unique index one_head_office on branch (head) where head;
create function head_office() returns text language sql stable as $$ select id from branch order by head desc, id limit 1 $$;
create table staff_branch (
  staff text primary key references staff,
  branch text not null references branch
);
create table customer_branch (
  customer text primary key references customer,
  branch text not null references branch
);
-- The home branch of each deposit account.
create table deposit_branch (
  deposit text primary key references deposit,
  branch text not null references branch
);
-- The home branch of each loan and credit line.
create table loan_branch (
  acct text primary key references acct,
  branch text not null references branch
);
-- A new loan or line gets the branch of the staff member who opens it, or else that of the borrower.
create function loan_home() returns trigger language plpgsql as $$ begin
  insert into loan_branch select new.id, b from coalesce((select branch from staff_branch where staff = new.asked_by), (select branch from customer_branch where customer = new.customer)) b
    where b is not null on conflict (acct) do nothing;
  return new;
end $$;
create trigger loan_in_branch after insert on loan for each row execute function loan_home();
-- The home branch that an entry gets from its accounts. Money going from one account to another names the branch that it left.
-- The bank's own books belong to the head office. A bulk entry over accounts of several branches gets none here: the reports
-- give each of its lines the branch of its account, and the rest of the lines to the head office.
create function home_branch(accts text[], amounts bigint[]) returns text language sql stable as $$
  with h as (select x.a, x.v, coalesce(d.branch, l.branch) b from unnest(accts, amounts) x(a, v) left join deposit_branch d on d.deposit = x.a left join loan_branch l on l.acct = x.a)
  select case
    when count(distinct b) = 0 then head_office()
    when count(distinct b) = 1 then max(b)
    when count(b) = 2 and min(v) filter (where b is not null) < 0 and max(v) filter (where b is not null) > 0 then (array_agg(b order by v desc, a) filter (where b is not null))[1]
  end from h
$$;
-- Each entry keeps the branch where it was made: the branch of the person who asked. The night work and online banking keep the
-- home branch of the account, which post() gives.
alter table entry add column branch text;
create function entry_branch() returns trigger language plpgsql as $$ begin
  new.branch := coalesce((select sb.branch from command c join staff_branch sb on sb.staff = c.made_by where c.key = new.command and c.type <> 'day.close'), new.branch);
  return new;
end $$;
create trigger entry_in_branch before insert on entry for each row execute function entry_branch();
-- Bank choices for cash, not legal numbers. Legal numbers live in the engine rules.
create table cash_setting (
  name text primary key,
  cents bigint not null check (cents >= 0)
);

create sequence drawer_no;
create table drawer (
  id text primary key,
  branch text not null references branch,
  teller text not null references staff,
  limit_cents bigint not null default 2000000 check (limit_cents > 0)
);
create table drawer_session (
  id bigint generated always as identity primary key,
  drawer text not null references drawer,
  day date not null,
  branch text not null references branch,
  teller text not null references staff,
  status text not null default 'open' check (status in ('open','closed')),
  open_counts jsonb not null,
  open_total bigint not null,
  open_entry bigint references entry,
  open_second_by text references staff,
  close_second_by text references staff,
  close_day date,
  close_counts jsonb,
  close_total bigint,
  expected bigint,
  over_short bigint,
  reason text,
  signed_by text references staff,
  close_entry bigint references entry,
  at timestamptz not null default now()
);
create unique index drawer_session_one_open on drawer_session (drawer) where status = 'open';

create sequence machine_no;
create table machine (
  id text primary key,
  branch text not null references branch,
  name text not null,
  kind text not null default 'atm' check (kind in ('atm','coin')),
  limit_cents bigint not null default 5000000 check (limit_cents > 0)
);
create table machine_load (
  id bigint generated always as identity primary key,
  machine text not null references machine,
  day date not null,
  staff text not null references staff,
  amount bigint not null check (amount > 0),
  second_by text references staff,
  entry bigint references entry,
  at timestamptz not null default now()
);
create table machine_count (
  id bigint generated always as identity primary key,
  machine text not null references machine,
  day date not null,
  branch text not null references branch,
  staff text not null references staff,
  counts jsonb not null,
  counted bigint not null,
  expected bigint not null,
  difference bigint not null,
  reason text,
  signed_by text references staff,
  entry bigint references entry,
  at timestamptz not null default now()
);

create table vault_count (
  id bigint generated always as identity primary key,
  day date not null,
  asked_by text not null references staff,
  surprise boolean not null default false,
  counts jsonb not null,
  total bigint not null,
  confirmed_day date,
  confirmed_by text references staff,
  confirmed_counts jsonb,
  confirmed_total bigint,
  book_total bigint,
  difference bigint,
  mismatch bigint,
  status text not null default 'waiting' check (status in ('waiting','confirmed','mismatch')),
  note text,
  at timestamptz not null default now()
);
create table vault_move (
  id bigint generated always as identity primary key,
  day date not null,
  drawer text not null references drawer,
  branch text not null references branch,
  way text not null check (way in ('to_vault','to_drawer')),
  amount bigint not null check (amount > 0),
  reason text not null,
  made_by text not null references staff,
  second_by text references staff,
  status text not null default 'done' check (status = 'done'),
  entry bigint references entry,
  at timestamptz not null default now()
);

create sequence cash_order_no;
-- Cash that we order from the Federal Reserve (way = 'in') or ship back to it (way = 'out').
create table cash_order (
  id text primary key,
  way text not null default 'in' check (way in ('in','out')),
  day date not null,
  branch text not null references branch,
  amount bigint not null check (amount > 0),
  bags jsonb not null,
  courier text not null,
  sig1 text not null references staff,
  sig2 text not null references staff,
  status text not null default 'shipped' check (status in ('shipped','arrived','cancelled')),
  ship_entry bigint references entry,
  arrive_day date,
  arrived_amount bigint,
  arrive_entry bigint references entry,
  arrive_by text references staff,
  note text
);
create table cash_case (
  id bigint generated always as identity primary key,
  order_id text not null references cash_order,
  day date not null,
  difference bigint not null,
  kind text not null check (kind in ('short','over')),
  status text not null default 'open' check (status in ('open','closed')),
  note text,
  close_day date,
  close_by text references staff,
  close_note text,
  close_entry bigint references entry,
  at timestamptz not null default now()
);

create table instrument_log (
  id bigint generated always as identity primary key,
  day date not null,
  buyer text references customer,
  name text not null,
  address text,
  born date,
  id_kind text,
  id_secret text,
  id_last4 text,
  checks jsonb not null,
  total bigint not null,
  made_by text references staff,
  at timestamptz not null default now()
);

create sequence bank_check_no start 100001;
create table bank_check (
  number text primary key,
  kind text not null check (kind in ('bank_check','money_order')),
  day date not null,
  branch text references branch,
  teller text references staff,
  amount bigint not null check (amount > 0),
  payee text not null,
  buyer text references customer,
  buyer_name text not null,
  id_key text,
  from_account text references deposit,
  status text not null default 'issued' check (status in ('issued','paid','void','lost','claimed','unclaimed')),
  sale_entry bigint references entry,
  made_for text, -- set when the program wrote the check for another job, such as a levy or an estate. Nobody bought it at the window.
  paid_day date,
  paid_amount bigint,
  paid_entry bigint references entry,
  void_day date,
  void_why text,
  void_entry bigint references entry,
  lost_day date,
  wait_until date,
  unclaimed_day date,
  log_id bigint references instrument_log
);

create table night_drop (
  id bigint generated always as identity primary key,
  day date not null,
  branch text not null references branch,
  bag text not null,
  customer text references customer,
  deposit text not null references deposit,
  declared bigint not null check (declared > 0),
  status text not null default 'waiting' check (status in ('waiting','opened')),
  made_by text not null references staff,
  open_day date,
  counted bigint,
  difference bigint,
  opened_by text references staff,
  second_by text references staff,
  note text,
  entry bigint references entry,
  at timestamptz not null default now()
);

create sequence box_no;
create table box (
  id text primary key,
  branch text not null references branch,
  size text not null check (size in ('small','medium','large')),
  rent bigint not null check (rent > 0),
  status text not null default 'free' check (status in ('free','rented','drilled')),
  renter text references customer,
  rent_through date,
  keys int not null default 2 check (keys between 0 and 2)
);
create table box_renter (
  box text not null references box,
  customer text not null references customer,
  primary key (box, customer)
);
create table box_open (
  id bigint generated always as identity primary key,
  box text not null references box,
  day date not null,
  staff text not null references staff,
  visitor text,
  signature boolean not null,
  two_keys boolean not null,
  note text,
  at timestamptz not null default now()
);
create table box_payment (
  id bigint generated always as identity primary key,
  box text not null references box,
  day date not null,
  amount bigint not null,
  late_fee bigint not null default 0,
  deposit text not null references deposit,
  staff text not null references staff,
  entry bigint references entry,
  at timestamptz not null default now()
);
create table box_drill (
  id bigint generated always as identity primary key,
  box text not null references box,
  status text not null default 'open' check (status in ('open','done')),
  asked_day date not null,
  asked_by text not null references staff,
  reason text not null,
  steps jsonb not null default '[]',
  done_day date,
  at timestamptz not null default now()
);

-- The balance that a waiting drawer or machine count was compared to.
create table count_wait (
  command uuid primary key references command,
  acct text not null references acct,
  expected bigint not null
);

create table receipt (
  id bigint generated always as identity primary key,
  day date not null,
  at timestamptz not null default now(),
  branch text references branch,
  teller text not null references staff,
  customer text references customer,
  last4 text,
  amount bigint not null,
  holds jsonb not null default '[]',
  what text not null,
  kind text,
  lines jsonb,
  command uuid references command,
  -- The accounts and loans that the visit touched. A joint owner of one of them counts.
  accounts text[] not null default '{}'
);
create index on receipt (day, id);
