import { newId, now } from '../db';
import type { Db } from '../db';

export type ContactRef = {
  id: string;
  name: string;
  email: string;
  userId: string | null;
};

/** Finds or creates the contact with this email, and ties it to the account of the member who owns that email. */
export const contactStatement = (
  db: Db,
  organizationId: string,
  email: string,
  name: string,
) =>
  db.sql(
    `insert into contacts (id, organization_id, user_id, email, name, created_at)
    values (?1, ?2, (select u.id from "user" u join memberships m on m.user_id = u.id and m.organization_id = ?2
      where u.email = ?3 and u.emailVerified = 1), ?3, ?4, ?5)
    on conflict (organization_id, email) do update set
      user_id = coalesce(contacts.user_id, excluded.user_id),
      name = coalesce(nullif(contacts.name, ''), excluded.name)
    returning id, name, email, user_id as userId`,
    newId(),
    organizationId,
    email,
    name,
    now(),
  );
