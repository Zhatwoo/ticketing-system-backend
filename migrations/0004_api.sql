-- Everything the web app's pages save, on top of the core tables.
create table plans (
  id text primary key,
  name text not null,
  -- In centavos. Null until a price is set on /platform/plans, and such a plan cannot be bought.
  monthly_price integer,
  -- Null means no limit.
  agent_limit integer,
  description text not null,
  features text not null
);
insert into plans (id, name, agent_limit, description, features) values
  ('trial', 'Trial', 5, 'Everything in Pro for 14 days', '["sla","automation","reports","custom_fields"]'),
  ('starter', 'Starter', 3, 'Ticketing, email, portal and knowledge base', '[]'),
  ('pro', 'Pro', 15, 'Starter plus SLA, automation, reports and custom fields', '["sla","automation","reports","custom_fields"]'),
  ('business', 'Business', null, 'Pro plus API, webhooks, custom domain and audit log', '["sla","automation","reports","custom_fields","api","webhooks","custom_domain","audit_log"]');

alter table organizations add column plan text not null default 'trial' check (plan in ('trial','starter','pro','business'));
-- End of the trial, grace period or paid period.
alter table organizations add column ends_at integer;
alter table organizations add column logo_url text;
alter table organizations add column color text not null default '#0b3f42';
alter table organizations add column timezone text not null default 'Asia/Manila';
alter table organizations add column support_email text not null default '';
-- JSON. Null means the defaults in src/orgs/defaults.ts.
alter table organizations add column business_hours text;
alter table organizations add column sla_policy text;
alter table organizations add column automation text;
alter table organizations add column email_signature text;
alter table organizations add column email_templates text;

create table platform_admins (user_id text primary key references user(id) on delete cascade);
create table notification_preferences (
  user_id text primary key references user(id) on delete cascade,
  preferences text not null
);

create table invitations (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  email text not null collate nocase,
  role text not null check (role in ('admin','agent','employee','customer')),
  -- SHA-256 of the token in the emailed link.
  token_hash text not null unique,
  invited_by text not null,
  expires_at integer not null,
  unique (organization_id, email)
);

create table client_companies (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  name text not null,
  domain text not null
);
create index client_companies_org on client_companies (organization_id);
create table teams (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  name text not null,
  description text not null,
  member_ids text not null
);
create index teams_org on teams (organization_id);
create table categories (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  name text not null,
  team_id text references teams(id) on delete set null
);
create index categories_org on categories (organization_id);
create table tags (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  name text not null
);
create index tags_org on tags (organization_id);
create table custom_fields (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  label text not null,
  type text not null,
  options text not null,
  required integer not null
);
create index custom_fields_org on custom_fields (organization_id);
create table canned_replies (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  name text not null,
  body text not null,
  set_status text,
  set_priority text
);
create index canned_replies_org on canned_replies (organization_id);
create table holidays (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  name text not null,
  date text not null
);
create index holidays_org on holidays (organization_id);
create table views (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  name text not null,
  filters text not null
);
create index views_org on views (organization_id);
create table automation_rules (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  name text not null,
  is_active integer not null,
  conditions text not null,
  actions text not null
);
create index automation_rules_org on automation_rules (organization_id);
create table webhooks (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  url text not null,
  events text not null,
  is_active integer not null
);
create index webhooks_org on webhooks (organization_id);
create table article_categories (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  name text not null
);
create index article_categories_org on article_categories (organization_id);
create table articles (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  slug text not null,
  title text not null,
  body text not null,
  category_id text references article_categories(id) on delete set null,
  status text not null check (status in ('draft','published')),
  visibility text not null check (visibility in ('public','internal')),
  helpful integer not null default 0,
  not_helpful integer not null default 0,
  updated_at integer not null,
  unique (organization_id, slug)
);
create table api_keys (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  name text not null,
  prefix text not null,
  -- SHA-256 of the key, which is shown only once.
  key_hash text not null unique,
  created_at integer not null default (unixepoch()),
  last_used_at integer
);
create index api_keys_org on api_keys (organization_id);

alter table contacts add column phone text not null default '';
alter table contacts add column company_id text references client_companies(id) on delete set null;
alter table contacts add column created_at integer not null default 0;
update contacts set created_at = unixepoch();

alter table tickets add column channel text not null default 'portal' check (channel in ('portal','email','agent'));
alter table tickets add column team_id text references teams(id) on delete set null;
alter table tickets add column category_id text references categories(id) on delete set null;
alter table tickets add column tags text not null default '[]';
alter table tickets add column custom_fields text not null default '{}';
alter table tickets add column updated_at integer not null default 0;
-- Business minutes spent Pending so far, for when a new priority recalculates the due dates.
alter table tickets add column sla_paused_minutes integer not null default 0;
alter table tickets add column merged_into_id text references tickets(id) on delete set null;
alter table tickets add column rating_score integer check (rating_score between 1 and 5);
alter table tickets add column rating_comment text;
update tickets set updated_at = created_at;
create index tickets_updated on tickets (organization_id, updated_at desc, id desc);
create index tickets_resolved on tickets (organization_id, resolved_at);
create index tickets_created on tickets (organization_id, created_at);

create table ticket_events (
  id text primary key,
  organization_id text not null,
  ticket_id text not null,
  actor text not null,
  text text not null,
  created_at integer not null default (unixepoch()),
  foreign key (organization_id, ticket_id) references tickets (organization_id, id) on delete cascade
);
create index ticket_events_ticket on ticket_events (organization_id, ticket_id, created_at);
-- Both directions are stored, so one lookup finds every linked ticket.
create table ticket_links (
  organization_id text not null,
  ticket_id text not null,
  other_id text not null,
  primary key (organization_id, ticket_id, other_id),
  foreign key (organization_id, ticket_id) references tickets (organization_id, id) on delete cascade,
  foreign key (organization_id, other_id) references tickets (organization_id, id) on delete cascade
);
create table attachments (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  uploaded_by text references user(id) on delete set null,
  -- Null until the file is sent with a message. A logo keeps it null.
  message_id text references ticket_messages(id) on delete cascade,
  file_name text not null,
  size integer not null,
  content_type text not null,
  created_at integer not null default (unixepoch())
);
create index attachments_message on attachments (message_id);

create table notifications (
  id text primary key,
  organization_id text not null references organizations(id) on delete cascade,
  user_id text not null references user(id) on delete cascade,
  text text not null,
  ticket_number integer,
  is_read integer not null default 0,
  created_at integer not null default (unixepoch())
);
create index notifications_user on notifications (organization_id, user_id, created_at desc, id desc);
-- organization_id is null for what a platform admin did.
create table audit_logs (
  id text primary key,
  organization_id text references organizations(id) on delete cascade,
  actor text not null,
  action text not null,
  target text not null,
  created_at integer not null default (unixepoch())
);
create index audit_logs_org on audit_logs (organization_id, created_at desc, id desc);
