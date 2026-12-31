alter table organizations add column custom_domain text;
-- The id Cloudflare gave this hostname.
alter table organizations add column custom_domain_id text;
create unique index organizations_custom_domain on organizations (custom_domain) where custom_domain is not null;
