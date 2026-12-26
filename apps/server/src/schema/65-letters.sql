-- Letters, statements, opening papers, "this is wrong" cases, complaints and tax forms.
-- How a customer wants letters.
create table letter_pref (customer text primary key references customer, language text not null default 'en' check (language in ('en','es')), large boolean not null default false, combined boolean not null default false);
create table letter_setting (key text primary key, value text not null);
-- Opening and closing lines that a manager can change. A change is a new version.
create table letter_template (kind text not null, lang text not null check (lang in ('en','es')), version int not null, opening text not null, closing text not null, made_by text references staff, day date not null, primary key (kind, lang, version));
-- `en_title` and `en_body`: the English words of a letter in another language, made at the same moment.
create table letter_info (letter bigint primary key references letter, lang text not null, en_title text, en_body text);
-- What went out: the whole page as it was, and a fingerprint of all of it.
create table letter_proof (letter bigint primary key references letter, facts jsonb not null, sha256 text not null);
create function letter_sent() returns trigger language plpgsql as $$
declare
  v_lang text; v_opening text; v_closing text; v_version int;
  v_name text; v_address text; v_bank text; v_kind text; v_addr text; v_phone text;
  v_open text; v_close text; v_sign text; v_ins text; v_note text;
  v_facts jsonb; v_text text;
begin
  if old.sent is null and new.sent is not null then
    select coalesce((select lang from letter_info where letter = new.id), 'en') into v_lang;
    select opening, closing, version into v_opening, v_closing, v_version from letter_template
      where kind in (new.kind, '*') and lang = v_lang order by (kind = new.kind) desc, version desc limit 1;
    select name, address into v_name, v_address from customer where id = new.customer;
    select value->>'name', value->>'kind' into v_bank, v_kind from setting where key = 'config';
    v_addr := coalesce((select value from letter_setting where key = 'address'), '1 Main Street, Vista Verde, CO 80000');
    v_phone := coalesce((select value from letter_setting where key = 'phone'), '303-555-0100');
    if v_lang = 'es' then
      v_open := coalesce(v_opening, 'Estimado/a {name}:');
      v_close := coalesce(v_closing, 'Si tiene alguna pregunta, llámenos al {phone}. Atentamente, {bank}');
      v_sign := 'Firmado por {bank}';
      v_ins := case when v_kind = 'cu' then 'Asegurado federalmente por la NCUA hasta $250,000 (ficticio: esta cooperativa es inventada).'
                    when v_kind = 'city' then ''
                    else 'Depósitos asegurados por la FDIC hasta $250,000 (ficticio: este banco es inventado).' end;
      v_note := 'Esta traducción no ha sido revisada por un traductor.';
    else
      v_open := coalesce(v_opening, 'Dear {name},');
      v_close := coalesce(v_closing, 'If you have a question, call us at {phone}. Sincerely, {bank}');
      v_sign := 'Signed for {bank}';
      v_ins := case when v_kind = 'cu' then 'Federally insured by NCUA up to $250,000 (pretend: this credit union is made up).'
                    when v_kind = 'city' then ''
                    else 'Deposits are insured by the FDIC up to $250,000 (pretend: this bank is made up).' end;
      v_note := '';
    end if;
    v_open := replace(replace(replace(replace(v_open, '{name}', coalesce(v_name, '')), '{bank}', coalesce(v_bank, '')), '{phone}', v_phone), '{date}', new.day::text);
    v_close := replace(replace(replace(replace(v_close, '{name}', coalesce(v_name, '')), '{bank}', coalesce(v_bank, '')), '{phone}', v_phone), '{date}', new.day::text);
    v_sign := replace(v_sign, '{bank}', coalesce(v_bank, ''));
    v_facts := jsonb_build_object('bank', coalesce(v_bank, ''), 'bankAddress', v_addr || '. ' || v_phone, 'name', coalesce(v_name, ''), 'address', coalesce(v_address, ''),
      'opening', v_open, 'closing', v_close, 'sign', v_sign, 'insured', v_ins, 'note', v_note, 'lang', v_lang, 'version', v_version);
    v_text := concat_ws(E'\n', new.title, coalesce(v_name, ''), coalesce(v_address, ''), v_open, new.body, v_close, v_sign, v_ins, coalesce(v_bank, ''), v_addr || '. ' || v_phone, v_note, new.day::text, v_lang, coalesce(v_version::text, ''));
    insert into letter_proof values (new.id, v_facts, encode(sha256(convert_to(v_text, 'UTF8')), 'hex')) on conflict (letter) do nothing;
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
  id text primary key, kind text not null check (kind in ('transfer','card','other','home-loan')), customer text not null references customer, deposit text references deposit, entry bigint references entry, loan text references loan,
  amount bigint not null default 0 check (amount >= 0), happened date not null, reported date not null, how text not null, what text not null,
  unauthorized boolean not null default false, device boolean not null default false, learned date, new_account boolean not null default false, late_report boolean not null default false,
  status text not null check (status in ('open','credited','right','wrong','elsewhere','answered')),
  decide_by date, long_by date, max_loss bigint not null default 0, withheld bigint not null default 0, credited bigint not null default 0, credit_day date, credit_entry bigint references entry,
  decided date, why text, settle_entry bigint references entry, take_on date, takeback_entry bigint references entry, outside text, made_by text references staff
);
create index on dispute (status);
-- One open or won case for each ledger entry.
create unique index dispute_entry_once on dispute (entry) where entry is not null and status in ('open','credited','right');
create sequence complaint_no;
create table complaint (
  id text primary key, customer text references customer, name text not null, day date not null, how text not null check (how in ('person','phone','writing','online','regulator')),
  about text not null check (about in ('account','loan','card','payment','fee','staff','other')), what text not null, owner text references staff,
  due date not null, longest date not null, longer_why text, fair boolean not null default false, fair_why text,
  closed date, outcome text check (outcome in ('agreed','partly','not agreed')), answer text, made_by text references staff,
  -- The complaint note on the customer that this entry is about.
  note bigint
);
create index on complaint (day);

create sequence tax_form_no;
create table tax_form (id bigint primary key, year int not null, type text not null check (type in ('1099-INT','1098','1099-C','1099-DIV','1099-R','5498')), customer text not null references customer, about text not null default '', version int not null, boxes jsonb not null, letter bigint references letter, made date not null, made_by text references staff, batch text, unique (year, type, customer, about, version));
create sequence forgiven_no;
create table forgiven_debt (id bigint primary key, loan text not null references acct, customer text not null references customer, day date not null, amount bigint not null check (amount > 0), code text not null check (code in ('A','B','C','D','E','F','G','H')), what text not null, made_by text references staff);
-- Who must have tax held back, and why.
create sequence withhold_no;
create table withholding (id bigint primary key, customer text not null references customer, reason text not null check (reason in ('no-number','b-first','b-second')), notice_day date not null, starts date not null, stopped date, stop_how text, letter bigint references letter);
create index on withholding (customer);
create sequence backup_no;
create table backup_tax (id bigint primary key, customer text not null references customer, deposit text not null references deposit, day date not null, interest bigint not null, tax bigint not null check (tax > 0), entry bigint not null references entry, paid date, paid_entry bigint references entry);
create index on backup_tax (customer, day);
-- Interest paid on each home loan up to the end of each year, for form 1098.
create table home_year (loan text not null references acct, year int not null, interest bigint not null, principal bigint not null, primary key (loan, year));
