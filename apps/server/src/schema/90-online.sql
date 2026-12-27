-- Online banking: the customer's own side. Another sign-in, other sessions, other rights.
create sequence online_user_no;

-- Who a sign-in of a business really is. Two sign-ins with one row here are one person.
create table online_person (id bigint generated always as identity primary key, name text not null, born date, customer text references customer);

-- A person who may sign in. `customer` is the customer record that the person is (a person) or works for (a business).
create table online_user (
  id text primary key, customer text not null references customer, name text not null,
  role text not null check (role in ('person','owner','member')),
  status text not null default 'invited' check (status in ('invited','active','closed')),
  login text unique, password text, second text not null default 'text' check (second in ('app','text')), totp text, totp_step bigint not null default 0, phone text,
  -- The bank's lock. Mistakes at sign-in are counted in online_try and lock only for a short time.
  locked date, lock_why text,
  -- The code in a letter for the first sign-up, and the code of a pretend text message.
  invite_hash text, invite_until date, code_hash text, code_until timestamptz,
  -- The language this person chose for their own screens and letters. Null until they choose.
  language text check (language in ('en','es')),
  day_limit bigint not null default 250000 check (day_limit >= 0),
  -- A higher limit that the person asked for. It counts from the next bank day.
  limit_next bigint, limit_from date, made date not null, made_by text,
  -- The person, for a business. `checked`: bank staff said yes to who it is, so the person may say yes to others and sign.
  person bigint references online_person, checked boolean not null default false
);
-- The first answer of each online order, so that the same key never does anything twice.
create table online_key ("user" text not null references online_user, key uuid not null, hash text not null, result jsonb not null, at timestamptz not null default now(), primary key ("user", key));
-- Tries at a password or code, for each person and place (a known device, or else an address).
create table online_try (key text primary key, n int not null, until timestamptz not null);
create index on online_user (customer);
create table online_session (token_hash text primary key, "user" text not null references online_user, made timestamptz not null default now(), expires timestamptz not null);
create table online_device ("user" text not null references online_user, hash text not null, day date not null, primary key ("user", hash));
-- What a member of a business may do with one account or loan. An owner needs no rows.
create table online_right ("user" text not null references online_user, account text not null references acct, may_see boolean not null default true, may_pay boolean not null default false, may_approve boolean not null default false, top bigint not null default 0 check (top >= 0), primary key ("user", account));
-- Above this amount a second person of the business must say yes.
create table online_business (customer text primary key references customer, two_above bigint not null check (two_above >= 0));
-- A payment of a business that waits for its second person. `command` is set when it was sent to the bank's program.
create table online_request (
  id bigint generated always as identity primary key, customer text not null references customer, "user" text not null references online_user,
  type text not null, input jsonb not null, amount bigint not null, account text not null, what text not null,
  state text not null default 'waiting' check (state in ('waiting','sent','declined')),
  second text references online_user, command uuid references command, spent bigint, asked uuid unique, run uuid, day date not null
);
create index on online_request (customer, state);
-- Money that left to others, for the daily limit of a person.
create table online_spent (id bigint generated always as identity primary key, "user" text not null references online_user, day date not null, amount bigint not null, command uuid references command, key uuid, unique ("user", key));
create index on online_spent ("user", day);
-- A picture deposit that was made online. The money waits on a hold until a staff member looked at the pictures.
create table online_deposit (check_item bigint primary key references check_item, "user" text not null references online_user, hold bigint, later jsonb not null, day date not null);
-- Messages and alerts. An alert is written by the program. `staff` is never shown to the customer.
create table online_msg (
  id bigint generated always as identity primary key, "user" text not null references online_user, from_bank boolean not null,
  kind text not null check (kind in ('message','alert')), subject text not null, text text not null, day date not null, at timestamptz not null default now(), staff text references staff, seen boolean not null default false
);
create index on online_msg ("user", id);
create table online_alert (
  "user" text primary key references online_user, low bigint, large bigint, signin boolean not null default true, card boolean not null default false, late boolean not null default true,
  -- The last entry and card payment that the program looked at.
  entry_mark bigint not null default 0, auth_mark bigint not null default 0
);
-- So that an alert goes out one time.
create table online_told (key text primary key, day date not null);
-- The yes to electronic papers (15 USC 7001(c)). The newest row counts. `version` is the list of what a device needs.
create table online_consent (
  id bigint generated always as identity primary key, customer text not null references customer, "user" text not null references online_user,
  day date not null, state text not null check (state in ('asked','yes','no')), version int not null, code_hash text,
  -- The words the person read before the yes: in their language, and the English with them.
  shown text
);
create index on online_consent (customer, id);
-- A form from a new person, or from a customer, for an account or a loan. Staff decide. Nothing opens by itself.
create table online_apply (
  id bigint generated always as identity primary key, kind text not null check (kind in ('account','loan')),
  customer text references customer, "user" text references online_user, name text not null, born date, address text, phone text, email text,
  tax_secret text, tax_last4 text, product text, amount bigint not null check (amount > 0), months int, purpose text, from_account text,
  sign_name text not null, sign_day date not null, sign_text text not null, sign_sha text not null,
  -- When the words were signed in Spanish, `sign_text` holds them and this holds the same words in English.
  sign_text_en text,
  state text not null default 'sent' check (state in ('sent','more','identity','approved','declined','loan')),
  -- The fingerprint of the address that a public form came from, for the limit for each address.
  note text, ticket_hash text, asked uuid unique, from_hash text, at timestamptz not null default now(), loan text references loan, deposit text references deposit, day date not null, decided_by text references staff, decided date,
  -- The day after which the personal data of the form may go, and the day when it went.
  keep_until date, emptied date,
  -- The day when the applicant was told that something is missing.
  told date
);
-- How long a form and its pictures are kept. A credit form: the ECOA time from the day the applicant was told of the answer
-- or that the form is not complete (12 CFR 1002.12(b)(1)), or from the day it came in when neither happened. A form that
-- became an account or a loan keeps everything while that is open, and after it closed for the longer of the identity time and
-- its file time. Account forms that were refused are not credit: they get the time of other papers, which is our own setting.
create function apply_keep(r online_apply) returns date language plpgsql stable as $$
declare v_kinds text[]; v_from date := coalesce(r.decided, r.told, r.day); v_status text; v_deposit text;
  v_ecoa text := case when coalesce((select kind from customer where id = r.customer), 'person') = 'person' then 'Consumer loan applications (ECOA)' else 'Business loan applications (ECOA)' end;
begin
  if r.state = 'loan' then
    select status into v_status from loan where id = r.loan;
    if v_status in ('asked','approved','active') then return null; end if;
    if v_status in ('paid','lost') then
      v_kinds := array['Loan files', 'Customer identification records'];
      v_from := coalesce((select max(day) from loan_event where loan = r.loan), v_from);
    else
      v_kinds := array[v_ecoa];
      v_from := coalesce((select max(day) from loan_event where loan = r.loan),
        (select max(day) from command where type in ('loan.decide','loan.cancel') and status = 'done' and input->>'loan' = r.loan), v_from);
    end if;
  elsif r.state = 'approved' then
    -- The account: the one made with the yes, or the first one of this kind that was opened for the person after it.
    v_deposit := coalesce(r.deposit, (select id from deposit where customer = r.customer and product = r.product and opened >= r.decided order by opened, id limit 1));
    -- No money ever came, so there is no account: 25 months from the notice. A later account is looked at again each night.
    if v_deposit is null then
      return (select (r.decided + make_interval(years => coalesce(k.years, 0), months => coalesce(k.months, 0)))::date from house_keep k where k.kind = 'Consumer loan applications (ECOA)');
    end if;
    select status, closed into v_status, v_from from deposit where id = v_deposit;
    if v_status is distinct from 'closed' then return null; end if;
    v_kinds := array['Other letters and papers', 'Customer identification records'];
  elsif r.kind = 'loan' then v_kinds := array[v_ecoa];
  else v_kinds := array['Other letters and papers'];
  end if;
  return (select max((v_from + make_interval(years => coalesce(k.years, 0), months => coalesce(k.months, 0)))::date) from house_keep k where k.kind = any(v_kinds));
end $$;
create function apply_dated() returns trigger language plpgsql as $$ begin
  if new.emptied is null then new.keep_until := apply_keep(new); end if;
  return new;
end $$;
create trigger apply_date before insert or update on online_apply for each row execute function apply_dated();
-- The copies of the pictures among the customer's papers follow the form while it was refused or never finished.
create function apply_papers() returns trigger language plpgsql as $$ begin
  if new.emptied is null then
    update document set keep_auto = true, keep_until = case when form_over(about) then new.keep_until end
      where about = 'apply-' || new.id and name <> 'deleted' and (keep_auto or keep_until is null);
  end if;
  return null;
end $$;
create trigger apply_paper_date after update on online_apply for each row execute function apply_papers();
create index on online_apply (state);
create index on online_apply (customer);
-- Pictures that came with a form. They become papers of the customer when staff take the form up.
create table online_apply_paper (id bigint generated always as identity primary key, apply bigint not null references online_apply, name text not null, type text not null, data bytea not null);
