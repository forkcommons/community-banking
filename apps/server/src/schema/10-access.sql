-- Staff rights: what changed, limits for each person, votes on large loans and sign-offs.
create table change (
  n bigint generated always as identity primary key, what text not null, id text not null, field text not null, old text, new text,
  day date not null, who text, second text, at timestamptz not null default now()
);
create index on change (day);
create trigger change_fixed before update or delete on change for each row execute function never();
create trigger log_fixed before update or delete on log for each row execute function never();
create table change_review (day date primary key, "by" text not null references staff, on_day date not null);
create table job_limit (job text not null, what text not null, amount bigint not null check (amount >= 0), primary key (job, what));
create table staff_limit (staff text not null references staff, what text not null, amount bigint not null check (amount >= 0), primary key (staff, what));
-- `loan` is a loan of ours, or a part that we buy.
create table loan_vote (loan text not null, "by" text not null references staff, day date not null, primary key (loan, "by"));
-- The board area will fill this too. `about` is a loan number or another thing that the board voted on.
create table board_yes (about text not null, day date not null, "by" text not null references staff, primary key (about, "by"));
create table rights_sign (year int not null, "by" text not null references staff, role text not null, day date not null, hash text not null, primary key (year, "by"));
create table look_review (day date primary key, "by" text not null references staff, note text);
