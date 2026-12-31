import { now } from '../db';
import type { Db } from '../db';
import { fail } from '../errors';
import { isStaff } from './defaults';
import type { Role } from './defaults';

const tooMany = (limit: number) =>
  fail(
    409,
    'agent_limit',
    `Your plan includes ${limit} agents. Change the plan to add more.`,
  );

/** Open invitations hold a seat too, so accepting one never fails for lack of seats. */
// shortcut: two admins adding someone in the same moment can go one over, check inside the insert if that is abused
export async function checkSeats(
  db: Db,
  org: { id: string; agentLimit: number | null },
  role: Role,
) {
  if (!isStaff(role) || org.agentLimit === null) return;
  const used = await db.first<{ n: number }>(
    `select (select count(*) from memberships where organization_id = ?1 and is_active = 1
        and role in ('owner', 'admin', 'agent'))
      + (select count(*) from invitations where organization_id = ?1 and expires_at > ?2
        and role in ('admin', 'agent')) as n`,
    org.id,
    now(),
  );
  if (used!.n >= org.agentLimit) tooMany(org.agentLimit);
}
/** For a company that is only now being created: its owner takes the first seat. */
export function checkFirstSeats(limit: number | null, invited: Role[]) {
  if (limit !== null && invited.filter(isStaff).length + 1 > limit)
    tooMany(limit);
}
