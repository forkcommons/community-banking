-- Kinds of account, rates by balance, fees, overdrafts, sleeping accounts, retirement, business and trust accounts, sweeps.
create table product_info (
  product text primary key references product, template text not null default '', who text[] not null default '{person,business,nonprofit,government}',
  age_under int, payout text check (payout ~ '^\d\d-\d\d$'), ira text check (ira in ('traditional','roth')), trust boolean not null default false, analysis boolean not null default false
);
-- A change of terms that waits for its day. A change that hurts the customer waits 30 days, with a letter.
create table product_change (id bigint generated always as identity primary key, product text not null references product, from_day date not null, data jsonb not null, done date);
create table rate_tier (product text not null references product, from_day date not null, floor bigint not null check (floor >= 0), rate numeric not null check (rate >= 0 and rate < 100), way text not null check (way in ('whole','each')), primary key (product, from_day, floor));

create table fee (
  product text not null references product, kind text not null, from_day date not null, amount bigint not null check (amount >= 0),
  min_balance bigint, avg_balance bigint, direct_deposit boolean not null default false, under_age int, students boolean not null default false, per_day int,
  primary key (product, kind, from_day)
);
create table account_flag (deposit text primary key references deposit, paper boolean not null default false, student boolean not null default false, paper_by text, paper_day date, student_by text, student_day date);
create table fee_taken (id bigint generated always as identity primary key, deposit text not null references deposit, kind text not null, about text not null, day date not null, amount bigint not null check (amount > 0), entry bigint not null references entry, back date, back_entry bigint references entry);
create index on fee_taken (deposit, day);

create table od_consent (id bigint generated always as identity primary key, deposit text not null references deposit, day date not null, way text not null, yes boolean not null);
create index on od_consent (deposit, id);
create table overdrawn (deposit text primary key references deposit, since date not null);
create table od_loss (id bigint generated always as identity primary key, deposit text not null references deposit, day date not null, amount bigint not null check (amount > 0), recovered bigint not null default 0);
-- Money that came in for a written-off overdraft, so that an undo can put the debt back.
create table od_recovery (entry bigint primary key references entry, loss bigint not null references od_loss, amount bigint not null check (amount > 0));

-- An incoming payment that the overdraft limit does not cover. A person says pay or send back before the close.
create table ach_decision (
  id bigint generated always as identity primary key,
  file bigint not null references ach_file, n int not null, trace text not null, account text not null, deposit text not null references deposit, name text not null,
  company text not null, what text not null, amount bigint not null check (amount > 0), day date not null,
  state text not null check (state in ('waiting','paid','returned')), reason text, entry bigint references entry, fee bigint not null default 0,
  decided_by text references staff, decided date, unique (file, n)
);
create index on ach_decision (state);

-- The last day that the customer did something, from a system that was here before.
create table old_activity (deposit text primary key references deposit, last_day date not null, noted date not null);
-- Something the owner did at the bank that is not a line of an account: a consent, a signature, a flag.
create table customer_touch (customer text primary key references customer, day date not null, what text not null);
create table sleeping (deposit text primary key references deposit, marked date not null, letter bigint not null references letter, block bigint not null references block);
create table unclaimed_notice (deposit text primary key references deposit, day date not null, letter bigint references letter);
create table unclaimed_report (id bigint generated always as identity primary key, year int not null, day date not null, content text not null, items int not null, amount bigint not null, paid date);
create table unclaimed_item (report bigint not null references unclaimed_report, deposit text not null references deposit, amount bigint not null, last_day date not null, moved date, paid date, primary key (report, deposit));

create table ira (deposit text primary key references deposit, kind text not null check (kind in ('traditional','roth')), withhold int not null default 10 check (withhold between 0 and 100), payout_to text references deposit, prior_year int, prior_value bigint);
create table ira_move (id bigint generated always as identity primary key, deposit text not null references deposit, day date not null, way text not null check (way in ('in','out')), tax_year int not null, amount bigint not null check (amount > 0), code text, withheld bigint not null default 0, entry bigint not null references entry, payee text references customer);
create index on ira_move (deposit, tax_year);
-- The forced payout that each year asks for, kept open until it is paid.
create table ira_due (deposit text not null references deposit, year int not null, must bigint not null check (must > 0), paid bigint not null default 0 check (paid >= 0), due date not null, primary key (deposit, year));

create table signer (id bigint generated always as identity primary key, deposit text not null references deposit, name text not null, limit_amount bigint not null check (limit_amount > 0), active boolean not null default true);
create table sign_rule (deposit text primary key references deposit, two_above bigint not null check (two_above >= 0));
-- Who signed for money that leaves. One slip is for one payment.
create table slip (id bigint generated always as identity primary key, deposit text not null references deposit, day date not null, amount bigint not null, signers text not null, used date);
create table analysis_price (product text primary key references product, monthly bigint not null, per_item bigint not null, credit_rate numeric not null);
create table analysis (deposit text not null references deposit, month text not null, avg_balance bigint not null, credit bigint not null, charges bigint not null, items int not null, fee bigint not null, primary key (deposit, month));
create table trust_client (id bigint generated always as identity primary key, deposit text not null references deposit, name text not null, balance bigint not null default 0 check (balance >= 0));
create table trust_line (id bigint generated always as identity primary key, client bigint not null references trust_client, day date not null, amount bigint not null, what text not null, entry bigint not null references entry);
create table coltaf_interest (deposit text not null references deposit, day date not null, amount bigint not null check (amount > 0), primary key (deposit, day));

create table sweep (deposit text primary key references deposit, other text not null references deposit, target bigint not null check (target >= 0), refill boolean not null default false);
create table club_link (deposit text primary key references deposit, payout_to text not null references deposit);
