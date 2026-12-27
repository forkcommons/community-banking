-- House: the building, keys and visitors, shredding, robbery plans, training, suppliers, records, concerns, signs, safety watch and attacks.

create table house_place (name text primary key, since date not null);
create table house_check (
  id bigint generated always as identity primary key,
  day date not null, place text not null references house_place,
  kind text not null check (kind in ('open','close')),
  step text not null, by_staff text not null references staff,
  at_time text not null check (at_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  unique (day, place, kind, step)
);
create index on house_check (day, place);
-- The second person of an opening or closing list: somebody who did none of its steps.
create table house_confirm (day date not null, place text not null references house_place, kind text not null check (kind in ('open','close')), by_staff text not null references staff, primary key (day, place, kind, by_staff));
create table house_test (
  id bigint generated always as identity primary key,
  day date not null, place text not null references house_place,
  kind text not null check (kind in ('alarm','vault_light','locks')),
  ok boolean not null, note text, by_staff text not null references staff
);
create index on house_test (place, kind, day desc);

create table house_key (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('key','code')),
  name text not null, holder text not null references staff,
  given date not null, returned date, returned_by text references staff, made_by text not null references staff
);
create index on house_key (holder) where returned is null;

create table house_visit (
  id bigint generated always as identity primary key,
  day date not null, place text not null, name text not null, company text, what text not null,
  in_time text not null check (in_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  out_time text check (out_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  by_staff text not null references staff
);
create index on house_visit (day);

create table house_shred (
  id bigint generated always as identity primary key,
  day date not null, what text not null, by_staff text not null references staff,
  with_staff text not null references staff,
  at_time text not null check (at_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  check (by_staff <> with_staff)
);
create table house_desk (
  id bigint generated always as identity primary key,
  day date not null, place text not null, ok boolean not null, note text, by_staff text not null references staff
);
create index on house_desk (day desc);

create table house_plan (
  id bigint generated always as identity primary key,
  name text not null, title text not null, body text not null, version int not null check (version > 0),
  day date not null, made_by text not null references staff, unique (name, version)
);
create table house_plan_yes (
  name text not null, year int not null, version int not null, by_staff text not null references staff, day date not null,
  primary key (name, year)
);
create table house_drill (id bigint generated always as identity primary key, day date not null, kind text not null, people text not null, note text, by_staff text not null references staff);
create table house_call (id bigint generated always as identity primary key, name text not null, what text not null, phone text not null, position int not null default 0, made_by text not null references staff);
create table house_robbery (teller text primary key references staff, day date not null, body text not null, made_by text not null references staff);

create table house_course (
  id bigint generated always as identity primary key,
  name text not null unique, roles text[] not null check (cardinality(roles) > 0),
  every_months int not null check (every_months > 0), made date not null, made_by text not null references staff
);
create table house_training (
  id bigint generated always as identity primary key,
  course bigint not null references house_course, staff text not null references staff,
  day date not null, made_by text not null references staff, note text
);
create index on house_training (course, staff, day desc);
create table house_away (
  id bigint generated always as identity primary key,
  staff text not null references staff, year int not null, start_day date not null, end_day date not null,
  made date not null, made_by text not null references staff,
  check (end_day = start_day + 13), unique (staff, year)
);
create table house_file (
  staff text primary key references staff, checked date not null, result text not null check (result in ('clear','needs consent','waiting')),
  note text, day date not null, made_by text not null references staff
);

create table house_supplier (
  id bigint generated always as identity primary key,
  name text not null unique, what text not null, risk text not null check (risk in ('low','medium','high','critical')),
  contract_end date not null, notice_days int not null check (notice_days >= 0 and notice_days <= 365),
  exit_plan text not null, yearly_check date, checked_by text references staff,
  soc_doc bigint references document, soc_day date, made date not null, made_by text not null references staff
);

create table house_keep (
  kind text primary key, years int, months int, from_event text not null, source text not null, url text not null,
  check ((years is null) <> (months is null))
);
create table house_hold (
  id bigint generated always as identity primary key, why text not null,
  scope text not null check (scope in ('all','documents','log')),
  from_day date not null, released date, released_by text references staff, made_by text not null references staff
);
create table house_purge (
  id bigint generated always as identity primary key,
  day date not null, papers int not null, paper_from date, paper_to date,
  logs int not null, log_from date, log_to date, made_by text not null references staff,
  letters int not null default 0, forms int not null default 0, files int not null default 0
);
-- One line for each letter whose words were deleted: what kind it was, whose it was, and its dates. Never the words.
create table house_purge_letter (
  purge bigint not null references house_purge, letter bigint not null references letter, kind text not null, customer text,
  day date not null, sent date not null, keep_until date not null, primary key (purge, letter)
);

create table house_concern (
  id bigint generated always as identity primary key, code_hash text not null unique, what text not null, about text,
  made_day date not null, reply text, answered date
);

create table house_window (
  id bigint generated always as identity primary key, place text not null, name text not null,
  checked date not null, ok boolean not null, note text, by_staff text not null references staff, unique (place, name)
);

create table house_set (key text primary key, value text not null, what text not null);
-- One line for each backup and each load test, written by the scripts in scripts/ops.
create table house_backup (id bigint generated always as identity primary key, at timestamptz not null default now(), kind text not null check (kind in ('backup','load test')), ok boolean not null, what text not null default '');
create table house_update (id bigint generated always as identity primary key, day date not null, version text not null, what text not null, made_by text not null references staff);
create table house_outside (id bigint generated always as identity primary key, day date not null, who text not null, what text not null, result text not null, made_by text not null references staff);

create table house_incident (
  id bigint generated always as identity primary key,
  what text not null, found_at timestamptz not null default now(), found_by text not null references staff,
  decision text check (decision in ('report','not reportable')), decision_why text, decided_by text references staff, decided_at timestamptz,
  told_to text, told_how text check (told_how in ('email','phone','other')), notice text, told_at timestamptz,
  closed_at timestamptz, close_note text
);

-- Door codes, alarm codes and safe combinations that were changed. The code itself is never kept.
create table house_code (
  id bigint generated always as identity primary key, day date not null, kind text not null check (kind in ('door','alarm','safe')),
  name text not null, why text not null, by_staff text not null references staff, second text references staff
);

-- Every paper and letter gets its keep-until day from the keep-time table. A paper whose time starts
-- at an event that has not happened yet (a loan still runs) has no day yet; the work of the night fills it in.
-- Has this person any open role with us? Signers of an account are kept by name only, so they are not in this list.
create function still_customer(p text) returns boolean language plpgsql stable as $$ begin
  return exists (select 1 from deposit where customer = p and status = 'open')
    or exists (select 1 from deposit_owner o join deposit d on d.id = o.deposit where o.customer = p and d.status = 'open')
    or exists (select 1 from loan where customer = p and status in ('asked','approved','active'))
    or exists (select 1 from app_party a join debt l on l.id = a.loan where a.customer = p and l.status in ('asked','approved','active'))
    or exists (select 1 from credit_line where customer = p and status in ('asked','open'))
    or exists (select 1 from cust_actor where (agent = p or customer = p) and ended is null and (until is null or until >= (select day from bank_day)))
    or exists (select 1 from box where renter = p and status = 'rented')
    or exists (select 1 from box_renter r join box x on x.id = r.box where r.customer = p and x.status = 'rented');
end $$;
-- A paper about a person, not about a check, a payment, a loan file, the board or a supplier.
create function identity_paper(p_about text, p_customer text) returns boolean language sql immutable as $$
  select p_customer is not null and coalesce(p_about, '') !~ '^(check-|dispute-|pull-|L-|R-|supplier:|board$)' $$;

-- A paper of an online form that was refused or never finished. Such a paper goes after its time, also for a customer.
create function form_over(p_about text) returns boolean language plpgsql stable as $$ begin
  return exists (select 1 from online_apply a where 'apply-' || a.id = p_about
    and (a.state in ('sent','more','identity','declined') or (a.state = 'loan' and (select status from loan where id = a.loan) not in ('asked','approved','active','paid','lost'))));
end $$;
create function keep_date(p_about text, p_customer text, p_letter text, p_day date) returns date language plpgsql stable as $$
declare v_kind text; v_start date := p_day; v_today date; v_status text; k house_keep;
begin
  select day into v_today from bank_day;
  if p_letter is not null then
    v_kind := case
      when p_letter = 'loan-estimate' then 'Mortgage loan disclosures (TRID)'
      when p_letter = 'closing-disclosure' then 'Mortgage closing disclosures'
      when p_letter in ('truth-in-lending','line-application','line-opening') then 'Consumer loan disclosures (Truth in Lending)'
      when p_letter in ('change-in-terms','certificate-end') then 'Deposit disclosures (Truth in Savings)'
      when p_letter in ('adverse-action','counteroffer','incomplete') then
        case when (select kind from customer where id = p_customer) = 'person' then 'Consumer loan applications (ECOA)' else 'Business loan applications (ECOA)' end
      else 'Other letters and papers' end;
  elsif form_over(p_about) then return (select keep_until from online_apply where 'apply-' || id = p_about);
  elsif p_about like 'check-%' then v_kind := 'Copies of checks';
  elsif p_about = 'board' then v_kind := 'Board papers';
  elsif p_about like 'dispute-%' then v_kind := 'Electronic payment records';
  elsif p_about like 'pull-%' then
    v_kind := 'Electronic payment records';
    select status into v_status from ach_auth where 'pull-' || id = p_about;
    v_start := case when v_status = 'stopped' then v_today end;
  elsif p_about like 'L-%' then
    v_kind := 'Loan files';
    select status into v_status from loan where id = p_about;
    v_start := case when v_status in ('declined','paid','lost') then coalesce((select max(day) from loan_event where loan = p_about), v_today) end;
  elsif p_about like 'R-%' then
    -- A credit line is a loan file too: the time starts when the line is over.
    v_kind := 'Loan files';
    select status, decided into v_status, v_start from credit_line where id = split_part(p_about, ':', 1);
    v_start := case when v_status in ('declined','closed','lost') then coalesce((select max(day) from line_event where line = split_part(p_about, ':', 1)), v_start, v_today) end;
  elsif p_customer is not null then
    v_kind := 'Customer identification records';
    -- A person who had a role and has none now: the time starts when the night work first sees it.
    v_start := case when still_customer(p_customer) then null
      when exists (select 1 from deposit where customer = p_customer) or exists (select 1 from loan where customer = p_customer)
        or exists (select 1 from deposit_owner where customer = p_customer) or exists (select 1 from app_party where customer = p_customer)
        or exists (select 1 from credit_line where customer = p_customer) or exists (select 1 from cust_actor where agent = p_customer or customer = p_customer)
        or exists (select 1 from box_renter where customer = p_customer) then v_today
      else p_day end;
  else v_kind := 'Other letters and papers';
  end if;
  select * into k from house_keep where kind = v_kind;
  if not found or v_start is null then return null; end if;
  return (v_start + make_interval(years => coalesce(k.years, 0), months => coalesce(k.months, 0)))::date;
end $$;
-- When the words of a letter may go. A letter about a loan or a line waits while that runs (null), and then for its keep time.
create function letter_due(p_about text, p_customer text, p_kind text, p_until date) returns date language plpgsql stable as $$
declare v_id text; v_status text; v_closed date; v_due date := p_until;
begin
  for v_id in select split_part(p_about, ':', 1) where p_about ~ '^[LR]-' union all select loan from pledge where 'col-' || collateral = p_about loop
    select status into v_status from loan where id = v_id;
    if found then
      if v_status in ('asked','approved','active') then return null; end if;
      v_closed := coalesce((select max(day) from loan_event where loan = v_id),
        (select max(day) from command where type in ('loan.decide','loan.cancel') and status = 'done' and input->>'loan' = v_id));
    else
      select status, coalesce((select max(day) from line_event where line = v_id), decided) into v_status, v_closed from credit_line where id = v_id;
      if not found then continue; end if;
      if v_status in ('asked','open') then return null; end if;
    end if;
    if v_closed is null then return null; end if;
    v_due := greatest(v_due, keep_date(null, p_customer, p_kind, v_closed));
  end loop;
  return v_due;
end $$;
create function keep_paper() returns trigger language plpgsql as $$ begin
  if new.keep_until is null then new.keep_until := keep_date(new.about, new.customer, null, new.day); new.keep_auto := new.keep_until is not null; end if;
  return new;
end $$;
create trigger paper_keep before insert on document for each row execute function keep_paper();
create function keep_letter() returns trigger language plpgsql as $$ begin
  if new.keep_until is null then new.keep_until := keep_date(new.about, new.customer, new.kind, new.day); end if;
  return new;
end $$;
create trigger letter_keep before insert on letter for each row execute function keep_letter();
