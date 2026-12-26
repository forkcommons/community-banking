-- Money that nobody can place yet. Each item has its own ledger account, so it can never drift from the books.
create table unclear (id text primary key, side text check (side in ('in','out')), amount bigint, memo text, day date, owner text, cleared date, cleared_entry bigint, about text);
create sequence unclear_no;
