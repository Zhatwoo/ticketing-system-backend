create table organizations (
  id text primary key,
  name text not null,
  slug text not null unique,
  status text not null default 'trialing',
  created_at integer not null default (unixepoch())
);

create table memberships (
  organization_id text not null references organizations(id) on delete cascade,
  user_id text not null references user(id) on delete cascade,
  role text not null check (role in ('owner','admin','agent','employee','customer')),
  is_active integer not null default 1,
  primary key (organization_id, user_id)
);
create index memberships_user on memberships (user_id);

-- A contact with tickets cannot be deleted. For a privacy request (RA 10173), blank its name and email instead.
create table contacts (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  user_id text references user(id) on delete set null,
  email text not null collate nocase,
  name text,
  unique (organization_id, email),
  unique (organization_id, id)
);
create index contacts_user on contacts (user_id, organization_id);

create table tickets (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  number integer not null,
  subject text not null,
  status text not null default 'new'
    check (status in ('new','open','pending','on_hold','resolved','closed')),
  priority text not null default 'normal'
    check (priority in ('low','normal','high','urgent')),
  requester_id text not null,
  assignee_id text,
  -- Secret part of the reply-to address. Not hashed: every outgoing email needs it again.
  reply_token text not null unique default (lower(hex(randomblob(16)))),
  first_response_due_at integer,
  resolution_due_at integer,
  -- Set while Pending. On resume, move both due dates by the paused time and clear it.
  sla_paused_at integer,
  first_responded_at integer,
  resolved_at integer,
  created_at integer not null default (unixepoch()),
  unique (organization_id, number),
  unique (organization_id, id),
  foreign key (organization_id, requester_id)
    references contacts (organization_id, id),
  foreign key (organization_id, assignee_id)
    references memberships (organization_id, user_id)
);
create index tickets_list on tickets (organization_id, status, created_at desc);
create index tickets_requester on tickets (organization_id, requester_id, created_at desc);
create index tickets_assignee on tickets (organization_id, assignee_id, status);
-- For the SLA cron. SQLite uses them only when the query repeats the "where" condition.
create index tickets_first_response_due on tickets (first_response_due_at)
  where first_responded_at is null and sla_paused_at is null;
create index tickets_resolution_due on tickets (resolution_due_at)
  where resolved_at is null and sla_paused_at is null;

create trigger tickets_assignee_insert before insert on tickets
when new.assignee_id is not null and not exists (
  select 1 from memberships where organization_id = new.organization_id and user_id = new.assignee_id
    and role in ('owner','admin','agent') and is_active = 1)
begin
  select raise(abort, 'assignee must be active staff');
end;

create trigger tickets_assignee_update before update of assignee_id on tickets
when new.assignee_id is not null and new.assignee_id is not old.assignee_id and not exists (
  select 1 from memberships where organization_id = new.organization_id and user_id = new.assignee_id
    and role in ('owner','admin','agent') and is_active = 1)
begin
  select raise(abort, 'assignee must be active staff');
end;

-- "on delete set null" would also clear organization_id, so unassign here. Also runs when the user is deleted.
create trigger memberships_unassign before delete on memberships
begin
  update tickets set assignee_id = null
  where organization_id = old.organization_id and assignee_id = old.user_id;
end;

create table ticket_messages (
  id text primary key,
  organization_id text not null,
  ticket_id text not null,
  -- Staff write as a user. Requesters write as a contact, because email senders may have no account.
  author_user_id text references user(id) on delete set null,
  author_contact_id text,
  body text not null,
  is_internal integer not null default 0,
  email_message_id text,
  created_at integer not null default (unixepoch()),
  unique (organization_id, email_message_id),
  foreign key (organization_id, ticket_id)
    references tickets (organization_id, id) on delete cascade,
  foreign key (organization_id, author_contact_id)
    references contacts (organization_id, id)
);
create index ticket_messages_thread on ticket_messages (organization_id, ticket_id, created_at);

create table ticket_counters (
  organization_id text primary key references organizations(id) on delete cascade,
  last_number integer not null default 0
);
