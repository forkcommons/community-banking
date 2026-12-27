-- Money that nobody can place yet. Each item has its own ledger account below GL.unclearIn or GL.unclearOut, so it can never drift from the books.
create table unclear (
  id text primary key,
  side text not null check (side in ('in', 'out')),
  amount bigint not null check (amount > 0),
  memo text not null,
  day date not null,
  owner text,
  cleared date,
  cleared_entry bigint references entry,
  about text,
  -- Whose money it is, as far as the program knows: record numbers.
  whose text[] not null default '{}'
);
create sequence unclear_no;
