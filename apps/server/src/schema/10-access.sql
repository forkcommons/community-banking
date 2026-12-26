-- Staff rights: what changed, limits for each person, votes on large loans and sign-offs.
create table change (
  n bigint generated always as identity primary key, what text not null, id text not null, field text not null, old text, new text,
  day date not null, who text, second text, at timestamptz not null default now()
);
create index on change (day);
create trigger change_fixed before update or delete on change for each row execute function never();
-- Nobody can change the log. Only old looks at customers can go, and only through purge_looks, which the "keep and delete" rules use.
create function log_kept() returns trigger language plpgsql as $$ begin
  if tg_op = 'DELETE' and current_setting('cb.purge', true) = 'on' and old.what in ('looked at a customer', 'looked at an account', 'looked at a loan') and old.at < now() - interval '1 year' then return old; end if;
  raise exception '% rows cannot be changed or deleted', tg_table_name;
end $$;
create trigger log_fixed before update or delete on log for each row execute function log_kept();
create function purge_looks(older interval, out n int, out from_day date, out to_day date) language plpgsql security definer set search_path = public, pg_temp as $$ begin
  perform set_config('cb.purge', 'on', true);
  with gone as (delete from log where what in ('looked at a customer', 'looked at an account', 'looked at a loan') and at < now() - greatest(older, interval '1 year') returning at)
  select count(*)::int, min((at at time zone 'America/Denver')::date), max((at at time zone 'America/Denver')::date) into n, from_day, to_day from gone;
  perform set_config('cb.purge', 'off', true);
end $$;
create table change_review (day date primary key, "by" text not null references staff, on_day date not null);
create table job_limit (job text not null, what text not null, amount bigint not null check (amount >= 0), primary key (job, what));
create table staff_limit (staff text not null references staff, what text not null, amount bigint not null check (amount >= 0), primary key (staff, what));
-- `loan` is a loan of ours, or a part that we buy.
create table loan_vote (loan text not null, "by" text not null references staff, day date not null, primary key (loan, "by"));
-- The board area will fill this too. `about` is a loan number or another thing that the board voted on.
create table board_yes (about text not null, day date not null, "by" text not null references staff, primary key (about, "by"));
create table rights_sign (year int not null, "by" text not null references staff, role text not null, day date not null, hash text not null, primary key (year, "by"));
create table look_review (day date primary key, "by" text not null references staff, note text);
