-- Rows come only from the PayMongo webhook. The id is PayMongo's payment id, so one payment cannot be saved twice.
create table invoices (
  id text primary key,
  organization_id text references organizations(id) on delete set null,
  organization_name text not null,
  plan text not null,
  -- In centavos.
  amount integer not null,
  method text not null check (method in ('card','maya','gcash')),
  -- What the billing page shows, such as "Visa ending in 4242".
  method_label text not null,
  status text not null check (status in ('paid','failed','open')),
  receipt_url text,
  created_at integer not null default (unixepoch())
);
create index invoices_org on invoices (organization_id, created_at desc);
create index invoices_created on invoices (created_at desc);

-- PayMongo can deliver an event more than once.
create table payment_events (
  id text primary key,
  created_at integer not null default (unixepoch())
);

create table ticket_viewers (
  organization_id text not null,
  ticket_id text not null,
  user_id text not null references user(id) on delete cascade,
  seen_at integer not null,
  primary key (ticket_id, user_id),
  foreign key (organization_id, ticket_id) references tickets (organization_id, id) on delete cascade
);

-- The name of the API key that wrote it. Null for people.
alter table ticket_messages add column author_name text;

-- What the SLA cron already sent for each timer: 0 nothing, 1 the warning, 2 the missed deadline.
alter table tickets add column first_response_notice integer not null default 0;
alter table tickets add column resolution_notice integer not null default 0;
create index tickets_unresolved_due on tickets (organization_id)
  where status in ('new','open','on_hold');
create index tickets_auto_close on tickets (organization_id, resolved_at) where status = 'resolved';
