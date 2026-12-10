/**
 * AN APPROVAL NAMES THE REVISION ITS OPERATOR SAW (B6, P-12).
 *
 * The console's approve route (`admin-registrations.ts`) passes the `revision` its body names to path B's
 * writer with the registration's id and the approving person, and refuses an approval that names none, so
 * the writer's conditional update always has the revision to match. The writer's side (the stale revision
 * refused, two approvals sending one link, an unsent link returned to waiting) is proven in
 * `the-visit-carries-over-with-nothing-to-click.test.ts`.
 */
jest.mock('../lib/profile-registry', () => ({ withProfileRegistry: (fn: unknown) => fn }));
jest.mock('../lambda/src/lib/auth', () => ({
  ...jest.requireActual('../lambda/src/lib/auth'),
  requireAdmin: jest.fn(async () => ({ claims: { actor: 'admin-sub', personId: 'operator-1' } })),
}));

import { handleAdminRegistrations } from '../lambda/src/admin-registrations';

const ID = '0192f3a4-5b6c-7d8e-9f01-23456789abcd';
const REVISION = '0192f3a4-5b6c-7d8e-9f01-000000000001';

function writer(answer: { status: number; body: unknown }) {
  return {
    payloads: [] as any[],
    async send(cmd: any) {
      this.payloads.push(JSON.parse(new TextDecoder().decode(cmd.input.Payload)));
      return { Payload: new TextEncoder().encode(JSON.stringify(answer)) };
    },
  };
}

const approveEvent = (body: unknown) => ({
  httpMethod: 'POST',
  resource: '/users/guest/registrations/{registrationId}/approve',
  path: `/users/guest/registrations/${ID}/approve`,
  pathParameters: { registrationId: ID },
  headers: {},
  body: body === undefined ? null : JSON.stringify(body),
}) as never;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('the console approve route', () => {
  it('passes the revision the operator saw to the writer, with the id and the approving person', async () => {
    const lambda = writer({ status: 200, body: { registrationId: ID, status: 'sent' } });
    const r = await handleAdminRegistrations(approveEvent({ revision: REVISION }), { lambda, upgradeFunction: 'fn' });
    expect(r.statusCode).toBe(200);
    expect(lambda.payloads).toEqual([{ op: 'admin-approve-registration', registrationId: ID, revision: REVISION, actor: 'operator-1' }]);
  });

  it('DENY: an approval naming no revision, or a malformed one, is refused and the writer is not invoked', async () => {
    const lambda = writer({ status: 200, body: {} });
    for (const body of [undefined, {}, { revision: '' }, { revision: 'stale' }, { revision: 7 }]) {
      const r = await handleAdminRegistrations(approveEvent(body), { lambda, upgradeFunction: 'fn' });
      expect(r.statusCode).toBe(400);
      expect(JSON.parse(r.body).code).toBe('REGISTRATION_INVALID');
    }
    expect(lambda.payloads).toEqual([]);
  });

  it('DENY: the writer refusing a changed registration is passed back with its code, and the audit line names it', async () => {
    const lambda = writer({ status: 409, body: { error: 'changed', code: 'REGISTRATION_CHANGED' } });
    const r = await handleAdminRegistrations(approveEvent({ revision: REVISION }), { lambda, upgradeFunction: 'fn' });
    expect(r.statusCode).toBe(409);
    expect(JSON.parse(r.body).code).toBe('REGISTRATION_CHANGED');
    const audit = (console.log as unknown as jest.Mock).mock.calls.map(([l]) => JSON.parse(String(l)));
    expect(audit).toEqual([expect.objectContaining({ _auditEvent: 'admin_registration_approve', registrationId: ID, revision: REVISION, status: 409, code: 'REGISTRATION_CHANGED' })]);
  });
});

describe('the console reject route (D4)', () => {
  const rejectEvent = (body: unknown) => ({
    httpMethod: 'POST',
    resource: '/users/guest/registrations/{registrationId}/reject',
    path: `/users/guest/registrations/${ID}/reject`,
    pathParameters: { registrationId: ID },
    headers: {},
    body: body === undefined ? null : JSON.stringify(body),
  }) as never;

  it('passes the revision the operator saw to the writer as a rejection, and the audit line names it', async () => {
    const lambda = writer({ status: 200, body: { registrationId: ID, status: 'rejected' } });
    const r = await handleAdminRegistrations(rejectEvent({ revision: REVISION }), { lambda, upgradeFunction: 'fn' });
    expect(r.statusCode).toBe(200);
    expect(lambda.payloads).toEqual([{ op: 'admin-reject-registration', registrationId: ID, revision: REVISION, actor: 'operator-1' }]);
    const audit = (console.log as unknown as jest.Mock).mock.calls.map(([l]) => JSON.parse(String(l)));
    expect(audit).toEqual([expect.objectContaining({ _auditEvent: 'admin_registration_reject', registrationId: ID, revision: REVISION, status: 200 })]);
  });

  it('DENY: a rejection naming no revision is refused, and a POST to any other decision is not found; the writer is not invoked', async () => {
    const lambda = writer({ status: 200, body: {} });
    expect((await handleAdminRegistrations(rejectEvent({}), { lambda, upgradeFunction: 'fn' })).statusCode).toBe(400);
    const other = { ...(rejectEvent({ revision: REVISION }) as object), resource: '/users/guest/registrations/{registrationId}/delete', path: `/users/guest/registrations/${ID}/delete` } as never;
    expect((await handleAdminRegistrations(other, { lambda, upgradeFunction: 'fn' })).statusCode).toBe(404);
    expect(lambda.payloads).toEqual([]);
  });
});
