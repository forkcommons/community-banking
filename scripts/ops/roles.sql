-- Run by roles.sh on one database, as a database superuser. The owner user owns everything. The app user can read and write rows,
-- but it cannot drop a table, change one, or switch off a trigger.
select set_config('cb.owner', :'owner', false), set_config('cb.app', :'app', false) \gset
do $$
declare o text := current_setting('cb.owner'); a text := current_setting('cb.app'); r record;
begin
  if not exists (select 1 from pg_roles where rolname = o) then execute format('create role %I login nosuperuser nocreatedb nocreaterole', o); end if;
  if not exists (select 1 from pg_roles where rolname = a) then execute format('create role %I login nosuperuser nocreatedb nocreaterole', a); end if;
  for r in select c.oid::regclass::text t from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' loop execute format('alter table %s owner to %I', r.t, o); end loop;
  for r in select c.oid::regclass::text t from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype in ('a','i')) loop execute format('alter sequence %s owner to %I', r.t, o); end loop;
  for r in select p.oid::regprocedure::text f from pg_proc p where p.pronamespace = 'public'::regnamespace loop execute format('alter function %s owner to %I', r.f, o); end loop;
  execute format('revoke create on schema public from public');
  execute format('grant usage, create on schema public to %I', o);
  execute format('grant usage on schema public to %I', a);
  execute format('grant select, insert, update, delete on all tables in schema public to %I', a);
  execute format('revoke update, delete on entry, line, loan_event, log, change from %I', a);
  -- A request that waits or was answered is never taken out.
  execute format('revoke delete on command from %I', a);
  execute format('grant usage, select, update on all sequences in schema public to %I', a);
  execute format('alter default privileges for role %I in schema public grant select, insert, update, delete on tables to %I', o, a);
  execute format('alter default privileges for role %I in schema public grant usage, select, update on sequences to %I', o, a);
  execute format('grant connect on database %I to %I, %I', current_database(), o, a);
end $$;
