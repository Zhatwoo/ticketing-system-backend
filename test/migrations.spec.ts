import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

describe('D1 migrations', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    for (const file of readdirSync('migrations').sort())
      db.exec(readFileSync(`migrations/${file}`, 'utf8'));
    db.exec(`
      insert into user (id, name, email, emailVerified, createdAt, updatedAt) values
        ('agentA', 'A', 'a@x.com', 1, 0, 0), ('agentB', 'B', 'b@x.com', 1, 0, 0), ('customer', 'C', 'c@x.com', 1, 0, 0);
      insert into organizations (id, name, slug) values ('A', 'A', 'a'), ('B', 'B', 'b');
      insert into memberships (organization_id, user_id, role) values
        ('A', 'agentA', 'agent'), ('B', 'agentB', 'agent'), ('A', 'customer', 'customer');
      insert into contacts (id, organization_id, email) values ('contactA', 'A', 'juan@x.com'), ('contactB', 'B', 'juan@x.com');
      insert into tickets (id, organization_id, number, subject, requester_id, assignee_id)
        values ('t1', 'A', 1, 's', 'contactA', 'agentA');
    `);
  });
  afterEach(() => db.close());

  const plan = (sql: string) =>
    db
      .prepare(`explain query plan ${sql}`)
      .all()
      .map((row) => row.detail)
      .join('\n');

  it.each([
    [
      'a requester from another company',
      `insert into tickets (id, organization_id, number, subject, requester_id) values ('t2', 'A', 2, 's', 'contactB')`,
    ],
    [
      'an assignee from another company',
      `update tickets set assignee_id = 'agentB'`,
    ],
    ['a customer as assignee', `update tickets set assignee_id = 'customer'`],
    [
      'a new ticket assigned to a customer',
      `insert into tickets (id, organization_id, number, subject, requester_id, assignee_id) values ('t2', 'A', 2, 's', 'contactA', 'customer')`,
    ],
    [
      'a message author from another company',
      `insert into ticket_messages (id, organization_id, ticket_id, author_contact_id, body) values ('m', 'A', 't1', 'contactB', 'x')`,
    ],
    [
      'the same email in different letter case',
      `insert into contacts (id, organization_id, email) values ('c2', 'A', 'JUAN@x.com')`,
    ],
  ])('rejects %s', (_name, sql) => {
    expect(() => db.exec(sql)).toThrow();
  });

  it('unassigns tickets when the assignee deletes their account', () => {
    db.exec(`delete from user where id = 'agentA'`);
    expect(
      db.prepare('select organization_id, assignee_id from tickets').get(),
    ).toEqual({ organization_id: 'A', assignee_id: null });
  });

  it('deletes a company with everything in it and nothing else', () => {
    db.exec(
      `insert into ticket_messages (id, organization_id, ticket_id, author_contact_id, body) values ('m', 'A', 't1', 'contactA', 'x')`,
    );
    db.exec(`delete from organizations where id = 'A'`);
    expect(db.prepare('select count(*) as n from tickets').get()).toEqual({
      n: 0,
    });
    expect(db.prepare('select id from contacts').all()).toEqual([
      { id: 'contactB' },
    ]);
  });

  it.each([
    ['memberships_user', `select * from memberships where user_id = 'x'`],
    [
      'tickets_requester',
      `select * from tickets where organization_id = 'A' and requester_id = 'x' order by created_at desc`,
    ],
    [
      'tickets_assignee',
      `select * from tickets where organization_id = 'A' and assignee_id = 'x'`,
    ],
    [
      'tickets_resolution_due',
      `select * from tickets where resolved_at is null and sla_paused_at is null and resolution_due_at < 1`,
    ],
    [
      'tickets_first_response_due',
      `select * from tickets where first_responded_at is null and sla_paused_at is null and first_response_due_at < 1`,
    ],
    [
      'ticket_messages_thread',
      `select * from ticket_messages where organization_id = 'A' and ticket_id = 'x' order by created_at`,
    ],
  ])('uses the index %s', (index, sql) => {
    expect(plan(sql)).toContain(`USING INDEX ${index}`);
    expect(plan(sql)).not.toContain('TEMP B-TREE');
  });
});
