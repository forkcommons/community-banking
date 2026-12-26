-- One database for each institution. All money is in whole cents.
create table setting (key text primary key, value jsonb not null);

-- People who work here.
create table staff (
  id text primary key, name text not null, role text not null check (role in ('teller','lender','manager','operations','compliance','auditor','board','admin','system')),
  password text, totp text, totp_step bigint not null default 0, active boolean not null default true, failed int not null default 0, locked_until timestamptz,
  -- A first password must be changed. `off` is the day a person was turned off. `customer` is the person's own customer number.
  must_change boolean not null default false, off date, lock_from date, lock_to date, customer text, code_for text
);
create table session (token_hash text primary key, staff text not null references staff, made timestamptz not null default now(), expires timestamptz not null);

-- Every change starts as a command. This table is also the action log.
create table command (
  key uuid primary key, type text not null, input jsonb not null, status text not null check (status in ('waiting','done','refused','declined')),
  why text, result jsonb, error text, day date not null, made_by text not null references staff, decided_by text references staff,
  made_at timestamptz not null default now(), decided_at timestamptz,
  -- The full input of a waiting command whose log hides a part, locked like a tax number. Empty after the answer.
  secret text, check (decided_by is null or decided_by <> made_by)
);
create index on command (status, made_at);
create table log (id bigint generated always as identity primary key, at timestamptz not null default now(), staff text, what text not null, about text);
create index on log (at);

create table bank_day (one boolean primary key default true check (one), day date not null);
create table close_log (day date primary key, took_ms int not null, facts jsonb not null, at timestamptz not null default now());

-- The ledger. A deposit account and a loan are ledger accounts too, so their totals can never drift from the books.
create table gl (
  code text primary key check (code ~ '^[1-5][0-9]{3}$'), name text not null, grp text not null check (grp = (array['asset','debt','equity','income','cost'])[left(code, 1)::int]),
  detail boolean not null default false, by_hand boolean not null default false, active boolean not null default true
);
create table acct (id text primary key, gl text not null references gl, balance bigint not null default 0);
create index on acct (gl);
create table entry (
  id bigint generated always as identity primary key, day date not null, kind text not null, memo text not null, customer text,
  command uuid references command, undoes bigint unique references entry, at timestamptz not null default now(),
  tx xid8 not null default pg_current_xact_id()
);
create index on entry (day); create index on entry (kind, day);
create table line (entry bigint not null references entry, acct text not null references acct, amount bigint not null check (amount <> 0), primary key (entry, acct));
create index on line (acct, entry);
create table day_balance (day date not null, gl text not null references gl, balance bigint not null, primary key (day, gl));

create function never() returns trigger language plpgsql as $$ begin raise exception '% rows cannot be changed or deleted', tg_table_name; end $$;
create function move_balance() returns trigger language plpgsql as $$ begin update acct set balance = balance + new.amount where id = new.acct; return null; end $$;
create function entry_is_zero() returns trigger language plpgsql as $$
declare total numeric; n int;
begin
  select coalesce(sum(amount), 0), count(*) into total, n from line where entry = new.id;
  if total <> 0 or n < 2 then raise exception 'entry % does not add up to zero (% lines, total %)', new.id, n, total; end if;
  return null;
end $$;
-- A new line may join only an entry from the same transaction. Old entries are closed for good.
create function entry_is_new() returns trigger language plpgsql as $$ begin
  if not exists (select 1 from entry where id = new.entry and tx = pg_current_xact_id()) then raise exception 'entry % is closed', new.entry; end if;
  return new;
end $$;
create trigger entry_fixed before update or delete on entry for each row execute function never();
create trigger entry_kept before truncate on entry execute function never();
create trigger line_fixed before update or delete on line for each row execute function never();
create trigger line_kept before truncate on line execute function never();
create trigger line_joins before insert on line for each row execute function entry_is_new();
create trigger line_moves after insert on line for each row execute function move_balance();
create constraint trigger entry_adds_up after insert on entry deferrable initially deferred for each row execute function entry_is_zero();

-- Customers. A tax number is stored in secret form. Only the last four digits can be read.
create table customer (
  id text primary key, name text not null, kind text not null check (kind in ('person','business','nonprofit','government')),
  tax_secret text, tax_last4 text, born date, address text, phone text, email text, naics text,
  insider boolean not null default false, is_owner boolean not null default false, linked_to text references customer, since date not null
);
create index on customer (lower(name));

create table product (
  id text primary key, name text not null, type text not null check (type in ('checking','savings','certificate')),
  months int, penalty_days int not null default 0, min_balance bigint not null default 0, min_open bigint, active boolean not null default true
);
create table product_rate (product text not null references product, from_day date not null, rate numeric not null check (rate >= 0 and rate < 100), primary key (product, from_day));
create table deposit (
  id text primary key references acct, number text not null unique, customer text not null references customer, product text not null references product,
  status text not null default 'open' check (status in ('open','closed')), opened date not null, closed date, matures date, rate numeric,
  accrued numeric not null default 0, od_limit bigint not null default 0 check (od_limit >= 0),
  -- `opened` never changes. `term_start` is the start of the present term of a certificate. `at_end` says what happens when it ends.
  term_start date, at_end text not null default 'renew' check (at_end in ('renew','move','wait')), end_to text
);
-- Each time that a certificate starts or starts again, with the rate for that time.
create table deposit_term (deposit text not null references deposit, from_day date not null, rate numeric not null, primary key (deposit, from_day));
create table interest_paid (deposit text not null references deposit, year int not null, amount bigint not null, primary key (deposit, year));
create index on deposit (customer);
create table deposit_owner (deposit text not null references deposit, customer text not null references customer, role text not null check (role in ('joint','beneficiary')), primary key (deposit, customer));
create table hold (id bigint generated always as identity primary key, deposit text not null references deposit, amount bigint not null check (amount > 0), until date not null, why text not null, entry bigint references entry);
create index on hold (deposit, until);

create table loan (
  id text primary key references acct, customer text not null references customer, purpose text not null, status text not null check (status in ('asked','approved','declined','active','paid','lost')),
  terms jsonb not null, state jsonb, owed jsonb, apr text, fee bigint not null default 0, autopay text references deposit, asked_by text references staff, asked date not null,
  own_part bigint not null, weights jsonb not null, checks jsonb
);
create index on loan (customer); create index on loan (status);
-- What happened to a loan. An undo is a new row, not a change.
create table loan_event (
  loan text not null references loan, n int not null, day date not null, type text not null, data jsonb not null, undoes int, cash text, entry bigint references entry,
  primary key (loan, n), unique (loan, undoes)
);
create trigger loan_event_fixed before update or delete on loan_event for each row execute function never();
create table loan_part (
  loan text not null references loan, n int not null check (n > 0), lender text not null, amount bigint not null check (amount > 0),
  status text not null default 'asked' check (status in ('asked','accepted','declined')), paid_over bigint not null default 0, primary key (loan, n)
);
-- Our parts of loans that a partner lender runs.
create table bought (
  id text primary key, lender text not null, loan text not null, borrower text not null, purpose text not null, rate text not null, matures date not null,
  whole bigint not null, amount bigint not null, status text not null check (status in ('offered','accepted','declined','active','paid','lost')),
  part jsonb, seq int not null default 0, paid_over bigint not null default 0, days_late int not null default 0, checks jsonb, unique (lender, loan)
);
-- Each notice that changed a bought part, so that a quarter that is over is worked out as it stood then.
create table bought_history (id bigint generated always as identity primary key, bought text not null references bought, day date not null, part jsonb not null, status text not null, days_late int not null);
create table notice_out (id uuid primary key default gen_random_uuid(), seq bigint generated always as identity, partner text not null, body jsonb not null, sent timestamptz);
create index on notice_out (seq) where sent is null;
create table notice_in (id uuid primary key, partner text not null, body jsonb not null, at timestamptz not null default now());

create table bond (id text primary key, issuer text not null, what text not null, gl text not null references gl, amount bigint not null, rate numeric not null, matures date not null, accrued numeric not null default 0);

create table transfer (
  id bigint generated always as identity primary key, deposit text not null references deposit, name text not null, routing text not null, account text not null, code int not null,
  amount bigint not null check (amount > 0), status text not null default 'waiting' check (status in ('waiting','sent','settled','returned')), file bigint, effective date, trace text unique, why text,
  -- What the overdraft line gave for this transfer. It goes back to the line if the transfer comes back.
  from_line bigint not null default 0
);
create table ach_file (id bigint generated always as identity primary key, way text not null check (way in ('in','out','returns')), day date not null, hash text not null unique, content text not null, items int not null, debit bigint not null, credit bigint not null);
create table ach_item (file bigint not null references ach_file, n int not null, trace text not null, code int not null, account text not null, name text not null, amount bigint not null, result text not null, entry bigint references entry, primary key (file, n));

create table rule (
  id text not null, from_day date not null, to_day date, value text not null, name text not null, plain text not null, unit text not null, cite text not null, url text not null, primary key (id, from_day)
);
create sequence customer_no; create sequence deposit_no; create sequence loan_no; create sequence bought_no;
