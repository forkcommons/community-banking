-- What the lender knows and keeps about a loan application: people, numbers, protection and papers.
-- "loan" in app_file, app_party and pledge is the number of a loan (L-) or of a credit line (R-). Both have an account row.
create table app_file (
  loan text primary key references acct, use text, asked date not null, numbers_day date, complete date,
  income bigint, debts bigint, business_cash bigint, payment bigint, add_ons bigint not null default 0,
  score int, dti numeric, dscr numeric, mapr numeric, military boolean not null default false,
  summary text, exceptions jsonb not null default '[]', papers jsonb not null default '[]', warnings jsonb not null default '[]',
  outcome text check (outcome in ('yes','no','counter','incomplete')), decided date, reasons jsonb, signed date, signed_by jsonb, signed_limit bigint, service_from date,
  service_refunds jsonb not null default '[]',
  disclosed_apr numeric, disclosed_product text, disclosed_first_due date, disclosed_day date,
  cancel_by text, cancel_signed boolean, cancel_note text,
  -- For the home loan data file: what was asked for before a counteroffer, the day of a cancel, a file closed because papers never came, and other debt on the house at the decision.
  asked_amount bigint, canceled date, closed_incomplete boolean not null default false, cltv_debt bigint
);
create table app_party (
  loan text not null references acct, customer text not null references customer, role text not null check (role in ('co','guarantor')),
  share numeric not null check (share > 0 and share <= 100), benefit boolean not null default false, common boolean not null default false,
  spouse boolean not null default false, joint boolean not null default false, added date not null, score int, primary key (loan, customer)
);
create index on app_party (customer);
-- Answers for fair treatment. They are apart from the application, so that the person who decides does not see them.
create table app_fair (loan text primary key references loan, ethnicity text not null, race text not null, sex text not null, marital text not null, age int, day date not null, races text,
  -- How the application was taken, what was noted by sight or surname, and the first co-applicant's answers (12 CFR 1003 Appendix B).
  taken text not null default 'remote' check (taken in ('in-person','remote')), seen text, co jsonb, detail jsonb);
create table collateral (
  id bigint generated always as identity primary key, owner text not null references customer,
  kind text not null check (kind in ('house','land','car','machine','stock','deposit')), what text not null,
  value bigint not null check (value > 0), valued_by text not null, valued date not null,
  claim_no text, claim_from date, claim_until date, insured_by text, insured_until date, insured bigint,
  deposit text references deposit, hold bigint references hold,
  flood_zone text, building bigint, flood_told date, short_told date, forced date, released date, made date not null
);
create table pledge (collateral bigint not null references collateral, loan text not null references acct, made date not null, primary key (collateral, loan));
create index on pledge (loan);
-- The same questions for a home equity line, kept apart from the line in the same way.
create table line_file (line text primary key references credit_line, income bigint not null, debts bigint not null, value bigint not null check (value > 0), house_debt bigint not null default 0, payment bigint not null default 0, ours bigint not null default 0, dti numeric, day date not null, made_by text references staff);
create table line_fair (line text primary key references credit_line, ethnicity text not null, race text not null, sex text not null, marital text not null, age int, day date not null, races text,
  -- How the application was taken, what was noted by sight or surname, and the first co-applicant's answers (12 CFR 1003 Appendix B).
  taken text not null default 'remote' check (taken in ('in-person','remote')), seen text, detail jsonb, co jsonb);
-- What a thing can protect: loans and credit lines, in the words of a loan. An open line counts with its whole limit, because it can all be taken.
create view debt as
  select id, customer, status, (case when status = 'active' then (state->>'principal')::bigint else (terms->>'principal')::bigint end) amount,
    (case when status = 'approved' then own_part when status = 'active' then round((state->>'principal')::numeric * (weights->>0)::numeric / (select sum(w::numeric) from jsonb_array_elements_text(weights) w))::bigint end) ours from loan
  union all
  select id, customer, case status when 'open' then 'active' when 'closed' then 'paid' else status end, x.amount, x.amount from credit_line,
    lateral (select case when status = 'open' then greatest((state->>'limit')::bigint, (state->>'principal')::bigint) when status = 'lost' then (state->>'principal')::bigint else (terms->>'limit')::bigint end amount) x;
-- Home loan data that staff type for the HMDA loan/application register (12 CFR 1003.4).
create table hmda_data (
  loan text primary key references acct,
  values jsonb not null default '{}',
  day date not null,
  made_by text references staff
);
