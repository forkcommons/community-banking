-- Rates that move, credit lines, building loans, lenders outside our system and government guarantees.
create sequence line_no; create sequence index_no; create sequence rate_offer_no;

-- A public rate that loans and lines can follow. The values are typed in by a person, and a second person checks them.
create table rate_index (id text primary key, name text not null, source text not null);
create table index_value (idx text not null references rate_index, day date not null, value numeric not null check (value >= 0 and value < 100), entered_by text references staff, primary key (idx, day));
-- How one loan follows a rate. `pending` is the new rate that was told to the borrower and is not in force yet.
create table loan_float (
  loan text primary key references loan, idx text not null references rate_index, margin numeric not null, cap_each numeric, cap_life numeric, floor numeric not null, round numeric not null,
  start_rate numeric not null, next_change date not null, every int not null check (every between 1 and 60), home boolean not null, told_first boolean not null default false, pending jsonb
);

create table credit_line (
  id text primary key references acct, customer text not null references customer, kind text not null check (kind in ('business','home','overdraft')), purpose text not null,
  status text not null check (status in ('asked','declined','open','closed','lost')), terms jsonb not null, state jsonb, idx text references rate_index, margin numeric, max_rate numeric,
  deposit text references deposit, asked_by text references staff, asked date not null, checks jsonb, decided date
);
-- May we refuse more money at any time, as far as federal law permits? The agreement says so for home and overdraft lines.
-- Only then does the unused part count 0% in the capital test (12 CFR 324.2, "unconditionally cancelable").
alter table credit_line add column may_refuse boolean;
create function line_may_refuse() returns trigger language plpgsql as $$ begin new.may_refuse := coalesce(new.may_refuse, new.kind <> 'business'); return new; end $$;
create trigger line_may_refuse before insert on credit_line for each row execute function line_may_refuse();
alter table credit_line alter column may_refuse set not null;
-- A higher rate on a person's overdraft line waits 45 days after the written notice went out (12 CFR 1026.9(c)(2)).
alter table credit_line add column next_rate jsonb;
create index on credit_line (customer);
create trigger line_in_branch after insert on credit_line for each row execute function loan_home();
create unique index on credit_line (deposit) where status = 'open' and kind = 'overdraft';
create table line_event (line text not null references credit_line, n int not null, day date not null, type text not null, data jsonb not null, cash text, entry bigint references entry, primary key (line, n));
create trigger line_event_fixed before update or delete on line_event for each row execute function never();
-- A line of a person in military service that the 6% cap protects.
-- One right to cancel a home equity line: the line itself, a new claim on a home, or a higher limit (12 CFR 1026.15). Each owner of the home gets notices of it.
create table line_right (line text not null references credit_line, n int not null, what text not null check (what in ('open','house','raise')), day date not null, limit_from bigint, collateral bigint,
  canceled date, canceled_by text references customer, primary key (line, n));
create table line_right_notice (letter bigint primary key, line text not null, n int not null, foreign key (line, n) references line_right);
create table line_service (line text primary key references credit_line, from_day date not null, given_back bigint not null default 0);

create table build_item (loan text not null references loan, n int not null, what text not null, budget bigint not null check (budget > 0), done bigint not null default 0, drawn bigint not null default 0, primary key (loan, n), check (drawn <= budget and done <= budget));
create table build_check (loan text not null references loan, n int not null, day date not null, staff text references staff, note text not null, items jsonb not null, primary key (loan, n));

create table outside_lender (name text primary key, routing text not null, account_secret text not null, account_last4 text not null);
create table outside_payment (id bigint generated always as identity primary key, loan text not null references loan, lender text not null references outside_lender, day date not null, amount bigint not null);
-- Our wish to change the rate of a shared loan, one line for each owner.
create table rate_ask (id bigint generated always as identity primary key, loan text not null references loan, lender text not null, rate text not null, day date not null, answer boolean, closed date);
-- A partner's wish to change the rate of a loan that we own a part of.
create table rate_offer (id text primary key, lender text not null, loan text not null, rate text not null, day date not null, answer boolean);

create table gov_loan (
  loan text primary key references loan, program text not null check (program in ('sba','fsa')), percent numeric not null check (percent > 0 and percent <= 95), number text not null,
  first_fee bigint not null check (first_fee >= 0), yearly numeric not null check (yearly >= 0), first_paid date
);
-- One line of the monthly report for one loan. It is kept as it was sent.
create table gov_report (month text not null, loan text not null references gov_loan, data jsonb not null, fee bigint not null, sent date, primary key (month, loan));
