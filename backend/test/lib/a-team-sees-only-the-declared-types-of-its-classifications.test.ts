/**
 * A TEAM SEES ONLY THE DECLARED CONVERSATION TYPES OF ITS OWN CLASSIFICATIONS (`GET /admin/assistants/{assistant}/conversation-types`).
 *
 * An admin reads every declared type (`manage-event-triggers`). A team member's workflow editor reads its team route
 * (`view-event-triggers`), which lists only the declared types that permit a classification its own assistant serves, after the
 * handler checks again that the caller's team owns that assistant. A type for a classification the team does not own is never
 * listed, and a listed type's copy leaves out the deployment's own groups.
 */
const mockRequireAdmin = jest.fn();
const mockRequireOwned = jest.fn();
jest.mock('../../lambda/src/lib/auth', () => ({ requireAdmin: (...a: unknown[]) => mockRequireAdmin(...a) }));
jest.mock('../../lambda/src/lib/assistant-scope', () => ({
  requireOwnedAssistant: (...a: unknown[]) => mockRequireOwned(...a),
  isRefusal: (v: unknown) => !!v && typeof v === 'object' && 'statusCode' in (v as object),
}));
jest.mock('../../lib/profile-registry', () => ({ ...jest.requireActual('../../lib/profile-registry'), loadProfileRegistry: jest.fn(async () => undefined) }));

import type { APIGatewayProxyEvent } from 'aws-lambda';
import { ADMIN_CAPABILITIES } from '../../lib/config/admin-capabilities';
import { installDeploymentConversationTypes, type ConversationTypeConfig } from '../../lib/config/conversation-types';

const DECLARED = {
  'premium-dispatch': { driftEnabled: false, classifications: ['premium'] },
  'standard-dispatch': { driftEnabled: false, classifications: ['standard'] },
  'any-dispatch': {
    driftEnabled: false,
    membershipSource: { group: 'dispatch-everyone' },
    participants: { participantRoles: { support: { from: [{ group: 'support-on-duty' }, { creator: true }] } } },
  },
} as unknown as Record<string, ConversationTypeConfig>;

let handler: (e: APIGatewayProxyEvent) => Promise<{ statusCode: number; body: string }>;
let declaredTypesPermitting: (d: Record<string, ConversationTypeConfig>, c: readonly string[]) => Record<string, ConversationTypeConfig>;

beforeAll(async () => {
  process.env.APP_INSTANCE_ARN = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
  process.env.EVENT_TRIGGER_RULE_PREFIX = 'ae';
  ({ handler, declaredTypesPermitting } = await import('../../lambda/src/event-triggers-api'));
  installDeploymentConversationTypes(DECLARED);
});
afterAll(() => installDeploymentConversationTypes({}));

const read = (assistant: string, httpMethod = 'GET') => handler({
  httpMethod, resource: '/admin/assistants/{assistant}/conversation-types', headers: {},
  pathParameters: { assistant }, requestContext: { accountId: '111122223333' },
} as unknown as APIGatewayProxyEvent);

const ownedAt = (...classifications: Array<string | null>) => ({
  assistant: 'dispatch', bots: classifications.map((classification) => ({ assistant: 'dispatch', classification })),
});

beforeEach(() => {
  jest.clearAllMocks();
  mockRequireAdmin.mockResolvedValue({ claims: { actor: 'team-member-1' } });
});

describe('the declared types a team reads', () => {
  it('lists a type permitting one of its classifications, and a type naming none', async () => {
    mockRequireOwned.mockResolvedValue(ownedAt('premium'));
    const res = await read('dispatch');
    expect(res.statusCode).toBe(200);
    expect(Object.keys(JSON.parse(res.body).conversationTypes).sort()).toEqual(['any-dispatch', 'premium-dispatch']);
  });

  it('DENY: never lists a type for a classification the team does not own', async () => {
    mockRequireOwned.mockResolvedValue(ownedAt('premium'));
    const listed = JSON.parse((await read('dispatch')).body).conversationTypes;
    expect(listed['standard-dispatch']).toBeUndefined();
    expect(Object.keys(declaredTypesPermitting(DECLARED, ['standard']))).not.toContain('premium-dispatch');
  });

  it('DENY: a team\'s copy names none of the deployment\'s groups, and keeps the roles a workflow addresses', async () => {
    mockRequireOwned.mockResolvedValue(ownedAt('premium'));
    const res = await read('dispatch');
    expect(res.body).not.toContain('dispatch-everyone');
    expect(res.body).not.toContain('support-on-duty');
    expect(JSON.parse(res.body).conversationTypes['any-dispatch'].participants.participantRoles.support.from).toEqual([{ creator: true }]);
  });

  it('DENY: an assistant serving no classification lists nothing', async () => {
    mockRequireOwned.mockResolvedValue(ownedAt(null));
    expect(JSON.parse((await read('dispatch')).body).conversationTypes).toEqual({});
  });

  it('DENY: an assistant the caller\'s team does not own is refused, and nothing is listed', async () => {
    mockRequireOwned.mockResolvedValue({ statusCode: 403, body: JSON.stringify({ code: 'ASSISTANT_NOT_OWNED' }) });
    const res = await read('someone-elses');
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('dispatch"');
  });

  it('DENY: a write on the route is refused', async () => {
    mockRequireOwned.mockResolvedValue(ownedAt('premium'));
    expect((await read('dispatch', 'POST')).statusCode).toBe(405);
  });

  it('is the team route of the read a team member holds, never the admin\'s whole list', () => {
    const view = ADMIN_CAPABILITIES['view-event-triggers'];
    expect(view.teamResources?.map((r) => `${r.method} ${r.path}`)).toContain('GET admin/assistants/{assistant}/conversation-types');
    expect(view.resources.map((r) => r.path)).not.toContain('admin/conversation-types');
    expect(ADMIN_CAPABILITIES['manage-event-triggers'].roles).toEqual(['admins']);
  });
});
