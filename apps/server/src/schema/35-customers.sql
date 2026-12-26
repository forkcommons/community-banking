-- Customers: who they are, who owns a company, who may act, what stops their money, and their notes.
create table cust_id (
  id bigint generated always as identity primary key, customer text not null references customer, kind text not null,
  number_secret text, last4 text, place text, expires date, method text not null, result text not null check (result in ('passed','failed')),
  day date not null, by_staff text references staff
);
create index on cust_id (customer);
-- A manager lets the check wait. Money cannot leave until it is done.
create table cust_wait (customer text primary key references customer, why text not null, day date not null, due date not null, by_staff text references staff);
-- Each time that a company says who owns it. A change is a new row.
create table cust_cert (id bigint generated always as identity primary key, customer text not null references customer, reason text not null, signed_by text not null, day date not null, by_staff text references staff);
create index on cust_cert (customer);
create table cust_owner (
  cert bigint not null references cust_cert, n int not null, name text not null, born date not null, address text not null,
  tax_secret text, tax_last4 text, percent int not null check (percent between 0 and 100), control boolean not null, primary key (cert, n)
);
create table cust_doubt (customer text primary key references customer, why text not null, day date not null, by_staff text references staff);
create table cust_fraud (
  id bigint generated always as identity primary key, customer text not null references customer, found boolean not null, remarks text,
  day date not null, by_staff text references staff, refused date, decided date
);
create index on cust_fraud (customer);
-- What the bank knows about an account beyond its owners.
create table cust_account (deposit text primary key references deposit, together boolean not null default false, card bigint references document, retirement boolean not null default false);
-- A paper slip that all owners signed, for an account where they must act together. It is used once.
create table cust_slip (id bigint generated always as identity primary key, deposit text not null references deposit, amount bigint not null check (amount > 0), day date not null, used boolean not null default false, by_staff text references staff);
create index on cust_slip (deposit) where not used;
create table cust_actor (
  id bigint generated always as identity primary key, customer text not null references customer, agent text not null references customer,
  role text not null check (role in ('attorney','guardian','conservator','trustee','payee','parent')), may text not null check (may in ('look','money','all')),
  from_day date not null, until date, paper bigint not null references document, ended date, why_ended text, by_staff text references staff
);
create index on cust_actor (customer);
create index on cust_actor (agent);
create table cust_death (customer text primary key references customer, died date not null, day date not null, by_staff text references staff, estate text references customer, tax_secret text, tax_last4 text, settled date);
-- Papers that a case needs, one line each.
create table cust_need (id bigint generated always as identity primary key, customer text not null references customer, text text not null, done date, done_by text references staff);
create index on cust_need (customer);
create table cust_payout (deposit text not null references deposit, customer text not null references customer, amount bigint not null, day date not null, primary key (deposit, customer));
-- A freeze or a court order on one account. `why` may be for a few eyes only (kind crime).
create table cust_order (
  id bigint generated always as identity primary key, deposit text not null references deposit,
  kind text not null check (kind in ('death','court-levy','tax-levy','bankruptcy','court-order','customer-wish','crime')),
  why text not null, source text, reference text, day date not null, status text not null default 'open' check (status in ('open','paid','lifted')),
  block bigint references block, amount bigint, benefits bigint, protected bigint, held bigint, hold bigint, pay_after date, letter bigint references letter,
  ended date, ended_by text references staff, ended_why text, entry bigint references entry, by_staff text references staff
);
create index on cust_order (deposit);
create table cust_note (id bigint generated always as identity primary key, customer text not null references customer, kind text not null check (kind in ('note','call','visit','complaint')), text text not null, day date not null, by_staff text references staff);
create index on cust_note (customer);
