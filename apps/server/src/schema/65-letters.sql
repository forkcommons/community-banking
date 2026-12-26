-- Letters, statements, opening papers, "this is wrong" cases, complaints and tax forms.
-- How a customer wants letters.
create table letter_pref (customer text primary key references customer, language text not null default 'en' check (language in ('en','es')), large boolean not null default false, combined boolean not null default false);
create table letter_setting (key text primary key, value text not null);
-- Opening and closing lines that a manager can change. A change is a new version.
create table letter_template (kind text not null, lang text not null check (lang in ('en','es')), version int not null, opening text not null, closing text not null, made_by text references staff, day date not null, primary key (kind, lang, version));
create table letter_info (letter bigint primary key references letter, lang text not null);
-- What went out: the name, address and lines as they were, and a fingerprint of all of it.
create table letter_proof (letter bigint primary key references letter, name text, address text, opening text, closing text, version int, sha256 text not null);
create function letter_sent() returns trigger language plpgsql as $$
declare t letter_template; c customer; l text;
begin
  if old.sent is null and new.sent is not null then
    select lang into l from letter_info where letter = new.id;
    select * into t from letter_template where kind in (new.kind, '*') and lang = coalesce(l, 'en') order by (kind = new.kind) desc, version desc limit 1;
    select * into c from customer where id = new.customer;
    insert into letter_proof values (new.id, c.name, c.address, t.opening, t.closing, t.version,
      encode(sha256(convert_to(concat_ws(E'\n', new.title, c.name, c.address, t.opening, new.body, t.closing), 'UTF8')), 'hex')) on conflict (letter) do nothing;
  end if;
  return null;
end $$;
create trigger letter_proof_made after update on letter for each row execute function letter_sent();

-- A statement is kept as facts. It never changes.
create sequence statement_no;
create table statement (id bigint primary key, customer text not null references customer, from_day date not null, to_day date not null, facts jsonb not null);
create index on statement (customer);
create table statement_account (statement bigint not null references statement, deposit text not null references deposit, to_day date not null, primary key (statement, deposit));
create index on statement_account (deposit, to_day);
create table statement_sent (statement bigint primary key references statement, day date not null, way text not null check (way in ('mail','online','window')), made_by text references staff);
create trigger statement_fixed before update or delete on statement for each row execute function never();

create sequence dispute_no;
create table dispute (
  id text primary key, kind text not null check (kind in ('transfer','card','other','home-loan')), customer text not null references customer, deposit text references deposit, loan text references loan,
  amount bigint not null default 0 check (amount >= 0), happened date not null, reported date not null, how text not null, what text not null,
  unauthorized boolean not null default false, device boolean not null default false, learned date, new_account boolean not null default false, late_report boolean not null default false,
  status text not null check (status in ('open','credited','right','wrong','elsewhere','answered')),
  decide_by date, long_by date, max_loss bigint not null default 0, withheld bigint not null default 0, credited bigint not null default 0, credit_day date, credit_entry bigint references entry,
  decided date, why text, settle_entry bigint references entry, take_on date, takeback_entry bigint references entry, outside text, made_by text references staff
);
create index on dispute (status);
create sequence complaint_no;
create table complaint (
  id text primary key, customer text references customer, name text not null, day date not null, how text not null check (how in ('person','phone','writing','online','regulator')),
  about text not null check (about in ('account','loan','card','payment','fee','staff','other')), what text not null, owner text references staff,
  due date not null, longest date not null, longer_why text, fair boolean not null default false, fair_why text,
  closed date, outcome text check (outcome in ('agreed','partly','not agreed')), answer text, made_by text references staff
);
create index on complaint (day);

create sequence tax_form_no;
create table tax_form (id bigint primary key, year int not null, type text not null check (type in ('1099-INT','1098','1099-C')), customer text not null references customer, about text not null default '', version int not null, boxes jsonb not null, letter bigint references letter, made date not null, made_by text references staff, unique (year, type, customer, about, version));
create sequence forgiven_no;
create table forgiven_debt (id bigint primary key, loan text not null references loan, customer text not null references customer, day date not null, amount bigint not null check (amount > 0), code text not null check (code in ('A','B','C','D','E','F','G','H')), what text not null, made_by text references staff);
-- Who must have tax held back, and why.
create sequence withhold_no;
create table withholding (id bigint primary key, customer text not null references customer, reason text not null check (reason in ('no-number','b-first','b-second')), notice_day date not null, starts date not null, stopped date, stop_how text, letter bigint references letter);
create index on withholding (customer);
create sequence backup_no;
create table backup_tax (id bigint primary key, customer text not null references customer, deposit text not null references deposit, day date not null, interest bigint not null, tax bigint not null check (tax > 0), entry bigint not null references entry, paid date, paid_entry bigint references entry);
create index on backup_tax (customer, day);
-- Interest paid on each home loan up to the end of each year, for form 1098.
create table loan_year (loan text not null references loan, year int not null, interest bigint not null, principal bigint not null, primary key (loan, year));
