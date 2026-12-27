-- Running loans: bills and statements, collections, help, risk grades, credit reports,
-- property taken back, escrow accounts, and setoff.

-- I7: bills and loan statements
create table loan_opt (loan text primary key references loan, bill_days int not null default 15 check (bill_days between 1 and 60), bill_on boolean not null default true);
create table loan_bill (
  loan text not null references loan, due date not null, day date not null, amount bigint not null check (amount > 0),
  letter bigint not null references letter, primary key (loan, due)
);
create index on loan_bill (day);
-- One row for each loan and year, to know the interest paid in that year. The statement letter is made at year end.
create table loan_year (
  loan text not null references loan, year int not null, paid_start bigint not null default 0, principal_start bigint not null default 0,
  statement_letter bigint references letter, primary key (loan, year)
);
create table loan_change_letter (loan text not null references loan, n int not null, letter bigint not null references letter, primary key (loan, n));

-- I8: collections
-- A number here is a loan or a credit line, so it points at its account in the books, which both have.
create table collect_case (loan text primary key references acct, owner text, lawyer text, legal_stage text, opened date);
create table collect_note (
  id bigint generated always as identity primary key, loan text not null references acct, day date not null, time text,
  kind text not null check (kind in ('call','visit','letter','email','other')), note text not null, by text not null, warning text
);
create index on collect_note (loan, day);
create table promise (
  id bigint generated always as identity primary key, loan text not null references acct, made date not null, due date not null,
  amount bigint not null check (amount > 0), paid_start bigint not null, note text,
  status text not null default 'open' check (status in ('open','kept','broken')), checked date
);
create index on promise (loan, status);
-- Letters for each time late: 10, 30, 60, early-call, early-notice, credit-neg. A new time late gets its own letters.
create table collect_letter (
  id bigint generated always as identity primary key, loan text not null references acct, kind text not null, day date not null,
  episode date not null, letter bigint references letter
);
create index on collect_letter (loan, kind, episode);
create table cure_notice (
  id bigint generated always as identity primary key, loan text not null references acct, day date not null, deadline date not null,
  amount bigint not null check (amount > 0), letter bigint not null references letter, by text
);
create table repo_step (
  id bigint generated always as identity primary key, loan text not null references acct, day date not null,
  step text not null check (step in ('order','taken','notice','sale')), earliest_sale date, thing bigint references collateral, proceeds bigint, surplus bigint not null default 0, surplus_paid bigint not null default 0, note text, by text
);
create table legal_step (
  id bigint generated always as identity primary key, loan text not null references acct, day date not null,
  stage text not null check (stage in ('demand','lawsuit','judgment','garnishment','closed')), note text, by text
);

-- I9: help for a borrower in trouble. The old loan is paid off by the new loan.
create table loan_help (
  id bigint generated always as identity primary key, old_loan text not null references loan, new_loan text not null references loan,
  customer text not null references customer, day date not null, rate_before text not null, rate_after text not null,
  extend_months int not null default 0, skip_payments int not null default 0, forgiven bigint not null default 0,
  note text, by text not null
);

-- I10: risk grades, history and papers
create table loan_grade (
  id bigint generated always as identity primary key, loan text not null references acct, day date not null,
  grade int not null check (grade between 1 and 8), reason text not null, by text not null
);
create index on loan_grade (loan, id);
create trigger loan_grade_fixed before update or delete on loan_grade for each row execute function never();
create table loan_paper (
  id bigint generated always as identity primary key, loan text not null references acct, name text not null,
  kind text not null check (kind in ('financial','tax','insurance','appraisal','other')), as_of date, got date,
  missing boolean not null default false, note text, by text, day date not null
);
create index on loan_paper (loan);

-- I11: report to the credit bureaus
create table bureau_file (
  id bigint generated always as identity primary key, day date not null, month text not null, content text not null,
  items int not null, month_end boolean not null default false,
  status text not null default 'made' check (status in ('made','sent')), ack text, sent date
);
create table bureau_fix (
  id bigint generated always as identity primary key, loan text not null references acct, day date not null, field text not null,
  old_value text, new_value text not null, why text not null, by text not null, file bigint references bureau_file
);
create table bureau_dispute (
  id bigint generated always as identity primary key, loan text not null references acct, day date not null, what text not null,
  due date not null, status text not null default 'open' check (status in ('open','resolved')), result text, closed date, by text not null
);

-- I12: property we took back
create table taken (
  id text primary key references acct, loan text not null references acct, customer text not null references customer, thing bigint references collateral,
  kind text not null check (kind in ('real_estate','other')), what text not null, taken date not null,
  value_start bigint not null check (value_start > 0), book bigint not null check (book >= 0),
  status text not null default 'held' check (status in ('held','sold')), sold date, sold_price bigint, gain bigint,
  surplus bigint not null default 0, surplus_paid bigint not null default 0, limit_date date not null, by text not null
);
create table taken_move (
  id bigint generated always as identity primary key, property text not null references taken, day date not null,
  kind text not null check (kind in ('start','cost','writedown','sale','rent','surplus','surplus-paid')), acct bigint not null, amount bigint not null,
  entry bigint not null references entry, memo text not null
);
create index on taken_move (property);

-- I6: escrow for taxes and insurance
create table escrow (
  id text primary key references acct, loan text not null unique references loan, customer text not null references customer,
  monthly bigint not null default 0, repay bigint not null default 0,
  cushion_months int not null default 2 check (cushion_months between 0 and 2),
  opened date not null, closed date, status text not null default 'open' check (status in ('open','closed'))
);
create table escrow_item (
  id bigint generated always as identity primary key, escrow text not null references escrow, what text not null, payee text not null,
  amount bigint not null check (amount > 0), due date not null, active boolean not null default true
);
create table escrow_paid (
  id bigint generated always as identity primary key, item bigint not null references escrow_item, escrow text not null references escrow,
  due date not null, paid date not null, amount bigint not null, entry bigint not null references entry
);
create table escrow_month (
  escrow text not null references escrow, month text not null, day date not null, amount bigint not null check (amount > 0),
  deposit text not null, entry bigint not null references entry, primary key (escrow, month)
);
create table escrow_move (
  id bigint generated always as identity primary key, escrow text not null references escrow, day date not null,
  kind text not null check (kind in ('first','collect','bill','refund','close')), amount bigint not null, entry bigint not null references entry, memo text not null
);
create table escrow_check (
  id bigint generated always as identity primary key, escrow text not null references escrow, day date not null, year int not null,
  start_balance bigint not null, target bigint not null, surplus bigint not null, shortage bigint not null, refund bigint not null,
  deficiency bigint not null default 0, refund_pending bigint not null default 0,
  new_monthly bigint not null, letter bigint not null references letter, unique (escrow, year)
);
-- A month of the escrow part that was not collected. It stays owed and is tried again each business day.
create table escrow_miss (
  escrow text not null references escrow, month text not null, first_day date not null, last_try date not null,
  tries int not null default 1, letter bigint not null references letter, primary key (escrow, month)
);

-- I14: setoff against the borrower's own account
create table setoff (
  id bigint generated always as identity primary key, loan text not null references loan, deposit text not null references deposit,
  day date not null, amount bigint not null check (amount > 0), protected_amount bigint not null default 0, by text not null,
  letter bigint not null references letter
);

create sequence property_no;
create sequence escrow_no;
