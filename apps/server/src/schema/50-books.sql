-- Lines that staff added below a main line, and departments on entries.
create table gl_more (code text primary key references gl, under text not null references gl, added date not null);
create table entry_dept (entry bigint primary key references entry, dept text not null);
create table unclear_note (id bigint generated always as identity primary key, item text not null references unclear, day date not null, staff text references staff, note text not null);

-- Statements from outside (all pretend) and which of our lines they match.
create table stmt (
  id bigint generated always as identity primary key, account text not null references gl, day date not null, opening bigint not null, closing bigint not null,
  made_by text not null references staff, reviewed_by text references staff, reviewed date, unique (account, day), check (reviewed_by <> made_by)
);
create table stmt_line (
  stmt bigint not null references stmt, n int not null, amount bigint not null, kind text not null, ref text not null,
  entry bigint references entry, how text check (how in ('auto','hand')), matched_by text references staff, primary key (stmt, n)
);
create unique index on stmt_line (entry, stmt);

create table vendor (
  id text primary key, name text not null, ok boolean not null default false, routing text, account_secret text, account_last4 text,
  new_routing text, new_secret text, new_last4 text, call_note text, asked_by text references staff, ok_by text references staff, req text
);
create table bill (
  id text primary key, vendor text not null references vendor, number text not null, day date not null, due date not null, amount bigint not null check (amount > 0),
  line text not null references gl, dept text, months int not null default 1, spread bigint not null default 0,
  paid date, how text check (how in ('transfer','check')), cashed date, unique (vendor, number)
);
create table asset (
  id text primary key, name text not null, kind text not null check (kind in ('building','equipment')), cost bigint not null check (cost > 0), bought date not null,
  months int not null check (months > 0), worn bigint not null default 0, sold date, price bigint
);
create table payee_staff (id text primary key, title text not null, yearly bigint not null check (yearly >= 0), held_percent numeric not null check (held_percent >= 0 and held_percent < 60));
create table payroll (period text primary key, day date not null, total bigint not null, held bigint not null, paid bigint not null, entry bigint not null references entry);
-- A change of pay and a payroll run wait here for a second person. The action log does not keep the amounts.
create table pay_request (
  id text primary key, job text not null, title text not null, yearly bigint not null check (yearly >= 0),
  held_percent numeric not null check (held_percent >= 0 and held_percent < 60), asked_by text not null references staff, day date not null
);
create table payrun_request (
  id text primary key, period text not null, total bigint not null check (total > 0), held bigint not null, paid bigint not null,
  asked_by text not null references staff, day date not null
);

create table tax_loss (year int primary key, amount bigint not null, used bigint not null default 0);
create table month_step (month text not null, step text not null, day date not null, staff text not null references staff, primary key (month, step));
create table month_close (month text primary key, day date not null, staff text not null references staff);
create table budget (month text not null, line text not null references gl, amount bigint not null, primary key (month, line));

-- Net income that was not paid out, for the years before this program kept the books.
create table past_year (year int primary key, retained bigint not null);
create table dividend (id text primary key, day date not null, vote text not null, vote_day date not null, total bigint not null check (total > 0), paid date);
create table dividend_payee (dividend text not null references dividend, customer text not null references customer, amount bigint not null check (amount > 0), entry bigint references entry, primary key (dividend, customer));
create sequence vendor_no; create sequence vendor_req_no; create sequence pay_request_no; create sequence payrun_request_no; create sequence bill_no; create sequence asset_no; create sequence dividend_no;
