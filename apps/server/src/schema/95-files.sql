-- Stored files and reports get a day until which they are kept, from the rules on the keep list. After it, the deletion by
-- two people empties the file. The row stays, with its day and counts.
alter table ach_file add column keep_until date;
alter table check_file add column keep_until date;
alter table bureau_file add column keep_until date;
alter table unclaimed_report add column keep_until date;
alter table quarter_report add column keep_until date;
alter table cecl_paper add column keep_until date;
alter table parent_filed add column keep_until date;
-- The day its words were deleted, so that the screen can say so.
alter table parent_filed add column emptied date;
create function file_keep() returns trigger language plpgsql as $$
declare v_from date := (to_jsonb(new) ->> tg_argv[1])::date; k house_keep;
begin
  select * into k from house_keep where kind = tg_argv[0];
  if found and v_from is not null and (tg_op = 'INSERT' or new.keep_until is null) then
    new.keep_until := (v_from + make_interval(years => coalesce(k.years, 0), months => coalesce(k.months, 0)))::date;
  end if;
  return new;
end $$;
create trigger ach_file_keep before insert on ach_file for each row execute function file_keep('Transfer files', 'day');
create trigger check_file_keep before insert on check_file for each row execute function file_keep('Check files', 'day');
create trigger bureau_file_keep before insert on bureau_file for each row execute function file_keep('Credit bureau files', 'day');
-- Money that nobody claimed is still owed until it is paid over, so the time starts then.
create trigger unclaimed_keep before insert or update of paid on unclaimed_report for each row execute function file_keep('Unclaimed property reports', 'paid');
create trigger quarter_keep before insert on quarter_report for each row execute function file_keep('Report files', 'made_day');
create trigger cecl_keep before insert on cecl_paper for each row execute function file_keep('Report files', 'day');
create trigger parent_keep before insert on parent_filed for each row execute function file_keep('Report files', 'day');
-- A signed report does not change. The one change allowed is that its figures go after its keep time.
create or replace function returns_frozen() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and new.lines = '[]'::jsonb and old.keep_until < (select day from bank_day)
    and to_jsonb(new) - 'lines' - 'checks' = to_jsonb(old) - 'lines' - 'checks' then return new; end if;
  if old.signed_by is not null then raise exception 'This report is signed and cannot change. Make an amended report.'; end if;
  return coalesce(new, old);
end $$;
