-- Debit cards, card payment holds, card error cases, and the link to a partner's credit cards.
create sequence card_no;
-- A card number is stored with hide(). Only last4 can be read. No PIN and no security code are stored.
create table card (
  id text primary key, number_secret text not null, last4 text not null, deposit text not null references deposit,
  status text not null default 'ordered' check (status in ('ordered','active','locked','replaced','closed','ended')),
  ordered date not null, activated date, ends date not null,
  replaces text references card, replace_why text check (replace_why in ('lost','damaged','endsSoon')),
  locked date, lock_why text, closed date,
  limit_atm bigint not null check (limit_atm >= 0), limit_shop bigint not null check (limit_shop >= 0), limit_online bigint not null check (limit_online >= 0),
  -- The signer of a business account who holds this card.
  -- No link in the database: the signers are in an area that a full copy loads after the cards. card.issue checks the signer.
  holder bigint
);
create index on card (deposit);
create index on card (status);

-- One try to use a card. A held payment has one row in hold; a posted payment has an entry.
create table card_auth (
  id bigint generated always as identity primary key, card text not null references card, deposit text not null references deposit,
  day date not null, posted date, kind text not null check (kind in ('shop','online','atm')), place text check (place in ('own','other')),
  merchant text not null, amount bigint not null check (amount > 0), final bigint check (final is null or final >= 0),
  fee bigint not null default 0 check (fee >= 0),
  status text not null check (status in ('held','posted','released','expired','declined','undone')),
  reason text, forced boolean not null default false, hold bigint, until date,
  entry bigint references entry, settle_on date, settled date, settle_entry bigint references entry,
  -- True when the yes used the customer's overdraft. Only then does the payment cost the overdraft fee.
  overdraws boolean not null default false,
  -- True when the yes counted on the room of the overdraft line. The line is drawn when the payment posts, not before.
  on_line boolean not null default false,
  -- The entry of the cash machine fee. It links the fee to its row in fee_taken, so it is given back only once.
  fee_entry bigint references entry,
  -- Our own cash machine that paid out the cash, and the day its account was lowered.
  machine text references machine
);
create index on card_auth (card, day);
create index on card_auth (deposit, day);
create index on card_auth (status);
-- A card hold has no entry yet. The column hold.entry is already open to null.
alter table hold add column auth bigint;
create index on hold (auth);

create table card_return (
  id bigint generated always as identity primary key, card text not null references card, deposit text not null references deposit,
  auth bigint not null references card_auth, day date not null, amount bigint not null check (amount > 0), why text not null,
  entry bigint references entry, settle_on date not null, settled date
);
create index on card_return (auth);

-- The pretend network keeps its own copy of each payment. The daily match compares it with ours.
create table card_net_txn (
  id bigint generated always as identity primary key, day date not null, ref text not null, kind text not null,
  amount bigint not null, merchant text not null
);
create index on card_net_txn (day);
create table card_match (day date primary key, items int not null, ours bigint not null, net bigint not null, diffs int not null, note text not null, resolved date, resolution text);

-- A card error case. Clocks follow 12 CFR 1005.11.
create sequence card_dispute_no;
create table card_dispute (
  id text primary key, card text not null references card, deposit text not null references deposit, customer text not null references customer,
  day date not null, why text not null, kind text not null default 'not_mine', amount bigint not null check (amount > 0),
  state text not null default 'open' check (state in ('open','provisional','closed')),
  result text check (result in ('right','wrong')), due date not null, long_due date not null,
  credited bigint not null default 0, withheld bigint not null default 0, entry bigint references entry, closed date,
  chargeback text not null default 'none' check (chargeback in ('none','sent','won','lost')),
  written_off bigint not null default 0, cb_entry bigint references entry, letters_case text, max_liable bigint,
  opened_by text references staff
);
create table card_dispute_item (dispute text not null references card_dispute, auth bigint not null references card_auth, amount bigint not null check (amount > 0), primary key (dispute, auth));

-- Credit cards come from a partner. We keep only the application, state, monthly balance and our share. Not on our books.
create sequence card_credit_no;
create table card_credit_app (
  id text primary key, customer text not null references customer, partner text not null,
  status text not null check (status in ('sent','approved','declined')), asked date not null, decided date, why text,
  limit_amount bigint, share_percent text not null default '25'
);
create table card_credit_month (
  app text not null references card_credit_app, month date not null, balance bigint not null check (balance >= 0),
  income bigint not null check (income >= 0), share bigint not null check (share >= 0), day date not null,
  primary key (app, month)
);
