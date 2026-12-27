-- Things that every area uses: tasks with a due date, letters, papers and blocks on accounts.
create table task (
  id bigint generated always as identity primary key, area text not null, text text not null, due date,
  who text not null, page text not null, about text, made date not null, done date, done_by text references staff,
  -- Whose record the words are about (customer, account, loan and line numbers), so that a colleague's can be hidden.
  whose text[] not null default '{}'
);
create index on task (due) where done is null;
create index on task (area, about);
-- A letter never changes after it is made. Only the day and the way that it went out are added.
create table letter (
  id bigint generated always as identity primary key, customer text references customer, about text, kind text not null, title text not null, body text not null,
  day date not null, made_by text references staff, sent date, way text check (way in ('mail','online','window')), check ((sent is null) = (way is null)),
  keep_until date
);
create index on letter (customer);
create index on letter (kind, about);
create table document (
  id bigint generated always as identity primary key, customer text references customer, about text, name text not null, type text not null, size int not null check (size > 0),
  sha256 text not null, data bytea not null, day date not null, keep_until date, made_by text references staff,
  -- True when the program chose the keep-until day, not a person.
  keep_auto boolean not null default false
);
create index on document (customer);
create index on document (about);
-- A stop on a whole account. For a stop on a part of the money, use a hold.
create table block (
  id bigint generated always as identity primary key, deposit text not null references deposit, way text not null check (way in ('in','out','both')),
  kind text not null, why text not null, from_day date not null, until date, lifted date, lifted_by text references staff, made_by text references staff
);
create index on block (deposit) where lifted is null;
