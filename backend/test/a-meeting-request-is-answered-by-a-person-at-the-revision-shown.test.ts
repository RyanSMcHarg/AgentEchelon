/**
 * THE CONSOLE'S MEETING REQUESTS ROUTE (DESIGN-MEETING-REQUESTS 3): an answer is a person's, names the revision shown, and asks
 * the scheduler's console alias; and the listing asks for the list alone. The console route's grant is proven in `lib/a-meeting-request-reads-free-starts-from-one-grant.test.ts`.
 */
jest.mock('../lib/profile-registry', () => ({ withProfileRegistry: (fn: unknown) => fn }));
jest.mock('../lambda/src/lib/auth', () => ({
  ...jest.requireActual('../lambda/src/lib/auth'),
  requireAdmin: jest.fn(async () => ({ claims: { actor: 'admin-sub', personId: 'owner-1' } })),
}));

import { handleAdminMeetingRequests } from '../lambda/src/admin-meeting-requests';
import { requireAdmin } from '../lambda/src/lib/auth';
import { capabilitiesForRole } from '../lib/config/admin-capabilities';

const ID = '0192f3a4-5b6c-4d8e-9f01-23456789abcd';
const REVISION = '0192f3a4-5b6c-4d8e-9f01-000000000001';
const ALIAS = 'arn:aws:lambda:us-east-1:123456789012:function:DevMeetingRequests-Scheduler:console';

function scheduler(answer: { status: number; body: unknown }) {
  return {
    calls: [] as { fn: string; payload: Record<string, unknown> }[],
    async send(cmd: any) { // eslint-disable-line @typescript-eslint/no-explicit-any
      this.calls.push({ fn: cmd.input.FunctionName, payload: JSON.parse(new TextDecoder().decode(cmd.input.Payload)) });
      return { Payload: new TextEncoder().encode(JSON.stringify(answer)) };
    },
  };
}
const answerEvent = (decision: string, body: unknown) => ({
  httpMethod: 'POST', resource: `/admin/meeting-requests/{requestId}/${decision}`, path: `/admin/meeting-requests/${ID}/${decision}`,
  pathParameters: { requestId: ID }, headers: {}, body: body === undefined ? null : JSON.stringify(body),
}) as never;

beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => undefined));
afterEach(() => jest.restoreAllMocks());

describe('the console meeting requests route', () => {
  it('asks the console alias to answer, as the person, at the revision shown, and records who answered', async () => {
    const lambda = scheduler({ status: 200, body: { request: { status: 'accepted' } } });
    const r = await handleAdminMeetingRequests(answerEvent('accept', { revision: REVISION }), { lambda, scheduler: ALIAS });
    expect(r.statusCode).toBe(200);
    expect(lambda.calls).toEqual([{ fn: ALIAS, payload: { op: 'answer', requestId: ID, revision: REVISION, decision: 'accept', actor: 'owner-1' } }]);
    expect((console.log as jest.Mock).mock.calls.map((c) => String(c[0])).join('\n')).toContain('admin_meeting_request_accept');
  });

  it('passes the scheduler\'s refusal through, and lists with the list op alone', async () => {
    const refused = scheduler({ status: 409, body: { code: 'NO_LONGER_FREE' } });
    expect((await handleAdminMeetingRequests(answerEvent('accept', { revision: REVISION }), { lambda: refused, scheduler: ALIAS })).statusCode).toBe(409);
    const lister = scheduler({ status: 200, body: { requests: [] } });
    await handleAdminMeetingRequests({ httpMethod: 'GET', resource: '/admin/meeting-requests', path: '/admin/meeting-requests', headers: {} } as never, { lambda: lister, scheduler: ALIAS });
    expect(lister.calls[0].payload).toEqual({ op: 'list' });
  });

  it('DENY: an answer without the revision, with no person behind it, or on an unknown action asks nothing', async () => {
    const lambda = scheduler({ status: 200, body: {} });
    expect((await handleAdminMeetingRequests(answerEvent('decline', {}), { lambda, scheduler: ALIAS })).statusCode).toBe(400);
    expect((await handleAdminMeetingRequests(answerEvent('delete', { revision: REVISION }), { lambda, scheduler: ALIAS })).statusCode).toBe(404);
    (requireAdmin as jest.Mock).mockResolvedValueOnce({ claims: { actor: 'role-session' } });
    expect((await handleAdminMeetingRequests(answerEvent('accept', { revision: REVISION }), { lambda, scheduler: ALIAS })).statusCode).toBe(403);
    expect(lambda.calls).toEqual([]);
  });

  it('is an admin capability of its own', () => {
    expect(capabilitiesForRole('admins').map((c) => c.key)).toContain('answer-meeting-requests');
  });

});
