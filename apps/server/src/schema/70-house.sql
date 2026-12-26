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
  logs int not null, log_from date, log_to date, made_by text not null references staff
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
create table house_update (id bigint generated always as identity primary key, day date not null, version text not null, what text not null, made_by text not null references staff);
create table house_outside (id bigint generated always as identity primary key, day date not null, who text not null, what text not null, result text not null, made_by text not null references staff);

create table house_incident (
  id bigint generated always as identity primary key,
  what text not null, found_at timestamptz not null default now(), found_by text not null references staff,
  decision text check (decision in ('report','not reportable')), decision_why text, decided_by text references staff, decided_at timestamptz,
  told_to text, told_how text check (told_how in ('email','phone','other')), notice text, told_at timestamptz,
  closed_at timestamptz, close_note text
);
