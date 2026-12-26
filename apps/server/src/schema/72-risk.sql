-- Risk area: bond pricing, borrowing, cash plan assumptions, CECL, board limits.
-- A made-up yield curve. Each row is the yearly yield for that many years to the end.
create table risk_yield (years numeric primary key, yield numeric not null check (yield >= 0 and yield < 30));

-- Bonds keep their cost and their purpose. `pledged` is null, 'public' (government money) or a borrowing id.
alter table bond add column cost bigint not null default 0;
alter table bond add column book text not null default 'hold' check (book in ('hold', 'sale'));
alter table bond add column bought date;
alter table bond add column price numeric;
alter table bond add column value bigint;
alter table bond add column valued date;
alter table bond add column pledged text;
alter table bond add column sold date;

create sequence bond_no start 100;
create sequence bond_trade_no start 1;
create table bond_trade (
  id text primary key, bond text not null references bond, day date not null, side text not null check (side in ('buy', 'sell')),
  issuer text not null, what text not null, rate numeric not null, matures date not null, gl text not null references gl,
  face bigint not null check (face > 0), price numeric not null, value bigint not null, accrued bigint not null default 0, gain bigint not null default 0,
  cost bigint not null, book text not null check (book in ('hold', 'sale')), made_by text references staff, entry bigint references entry
);
create table bond_price (
  bond text not null references bond, day date not null, price numeric not null, value bigint not null, yield numeric not null, gain bigint not null,
  primary key (bond, day)
);
-- Book value of a bond: face plus a premium, or minus a discount, spread in equal parts by day to the end date.
create table bond_book (
  bond text primary key references bond, clean bigint not null, premium bigint not null, unamortized bigint not null,
  bought date not null, matures date not null
);

-- Credit lines from the Federal Home Loan Bank or the Fed (pretend). Each borrowing has its own ledger account B-00001.
create sequence risk_line_no start 1;
create table risk_line (
  id text primary key, lender text not null check (lender in ('FHLB', 'Fed')), name text not null,
  limit_amount bigint not null check (limit_amount > 0), rate numeric not null check (rate >= 0 and rate < 30),
  bond_cut numeric not null check (bond_cut >= 0 and bond_cut < 100), loan_cut numeric not null check (loan_cut >= 0 and loan_cut < 100),
  active boolean not null default true, opened date not null, note text not null default ''
);
create sequence borrow_no start 1;
create table borrow (
  id text primary key, line text not null references risk_line, lender text not null, name text not null,
  drawn bigint not null default 0 check (drawn >= 0), rate numeric not null, opened date not null, matures date, closed date,
  accrued numeric not null default 0, collateral jsonb not null default '{"bonds":[],"loans":[]}'
);

-- Assumptions and board limits, kept with the day and the person who set them.
create table risk_assumption (
  id bigint generated always as identity primary key, name text not null, value jsonb not null, day date not null, made_by text not null references staff
);
create index on risk_assumption (name, id desc);
-- Phone roles for the contingency plan.
create table risk_contact (
  id bigint generated always as identity primary key, role text not null, name text not null, phone text not null,
  sort int not null default 50, day date not null, made_by text references staff
);

-- CECL: loan groups, their history and forecast, and the quarterly paper that a manager signs.
create table cecl_group (
  id text primary key, name text not null, purposes text[] not null,
  history_rate numeric not null check (history_rate >= 0 and history_rate < 100), forecast numeric not null check (forecast > 0 and forecast <= 20),
  reason text not null, day date not null, made_by text references staff
);
create sequence cecl_paper_no start 1;
create table cecl_paper (
  id text primary key, quarter text not null, day date not null, text text not null,
  total bigint not null, simple_total bigint not null, reserve_now bigint not null,
  made_by text references staff, signed date, signed_by text references staff
);
