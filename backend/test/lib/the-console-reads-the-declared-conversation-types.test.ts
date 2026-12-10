/**
 * THE CONSOLE READS THE DEPLOYMENT'S DECLARED CONVERSATION TYPES AT RUNTIME (`GET /admin/conversation-types`, DESIGN-CONVERSATION-TYPES
 * section 8), an admin's alone.
 *
 * The console's build carries the core types only. A deployment's own types (`conversationTypes` in deploy.config.json) ride its
 * registry rows, which the trigger service installs when it loads the registry, and the route returns exactly those, so the
 * trigger panel and the workflow editor offer them. A declaration names the deployment's own groups, so the route is never a
 * person's (`/classifications` is not widened) and never a team member's:
 *  - IAM: the route is in `manage-event-triggers`, whose roles are the admins alone, and no team route names it. A team reads its
 *    own route instead, which lists only its classifications' types without their groups
 *    (`a-team-sees-only-the-declared-types-of-its-classifications.test.ts`);
 *  - the handler: the admin gate answers first, and a refused caller is told nothing of any type.
 */
const mockRequireAdmin = jest.fn();
jest.mock('../../lambda/src/lib/auth', () => ({ requireAdmin: (...a: unknown[]) => mockRequireAdmin(...a) }));
jest.mock('../../lib/profile-registry', () => ({ ...jest.requireActual('../../lib/profile-registry'), loadProfileRegistry: jest.fn(async () => undefined) }));
jest.mock('../../lambda/src/lib/chime/clients', () => ({ chimeMessagingClient: () => ({ send: jest.fn() }) }));

import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { ADMIN_CAPABILITIES } from '../../lib/config/admin-capabilities';
import { CORE_CONVERSATION_TYPE_KEYS } from '../../lib/config/conversation-types';
import { FIELD_SERVICE_CONVERSATION_TYPES } from '../../../demo/field-service/deployment-config';
import { useDefaultDeployment, withFieldServiceTypes } from '../helpers/field-service-deployment';

const STACK = readFileSync(join(__dirname, '../../lib/stacks/admin-services-stack.ts'), 'utf8');
const STACKS = join(__dirname, '../../lib/stacks');
const ROUTE = 'admin/conversation-types';
let handler: (e: APIGatewayProxyEvent) => Promise<{ statusCode: number; body: string }>;

beforeAll(async () => {
  process.env.APP_INSTANCE_ARN = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
  process.env.EVENT_TRIGGER_RULE_PREFIX = 'ae-';
  ({ handler } = await import('../../lambda/src/event-triggers-api'));
});

beforeEach(() => { jest.clearAllMocks(); });

const read = (method = 'GET') => handler({ httpMethod: method, resource: `/${ROUTE}`, headers: {}, requestContext: {} } as unknown as APIGatewayProxyEvent);

describe('who may read the declared types', () => {
  it('DENY: the route is an admin\'s capability alone, and no team route names it', () => {
    const holding = Object.values(ADMIN_CAPABILITIES).filter((c) => c.resources.some((r) => r.path === ROUTE));
    expect(holding.map((c) => c.key)).toEqual(['manage-event-triggers']);
    expect(holding[0].roles).toEqual(['admins']);
    expect(Object.values(ADMIN_CAPABILITIES).flatMap((c) => c.teamResources ?? []).filter((r) => r.path === ROUTE)).toEqual([]);
  });

  it('is served by the trigger function on the admin API, and never on the person API', () => {
    expect(STACK).toContain("conversations('GET', '/admin/conversation-types', triggersFn);");
    const serving = readdirSync(STACKS).filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts') && /'\/[a-z/{}-]*conversation-types'/.test(readFileSync(join(STACKS, f), 'utf8')));
    expect(serving).toEqual(['admin-services-stack.ts']);
  });

  describe('on a deployment that declares the field-service types', () => {
    withFieldServiceTypes();

    it('DENY: a caller the admin gate refuses is told nothing of any type', async () => {
      mockRequireAdmin.mockResolvedValue({ statusCode: 403, body: JSON.stringify({ error: 'Admin access required' }) });
      const res = await read();
      expect(mockRequireAdmin).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(403);
      for (const key of Object.keys(FIELD_SERVICE_CONVERSATION_TYPES)) expect(res.body).not.toContain(key);
    });

    it('an admin reads exactly the declared types, and none of the core ones', async () => {
      mockRequireAdmin.mockResolvedValue({ claims: { actor: 'admin-1' } });
      const res = await read();
      expect(res.statusCode).toBe(200);
      const types = JSON.parse(res.body).conversationTypes as Record<string, unknown>;
      expect(Object.keys(types).sort()).toEqual(Object.keys(FIELD_SERVICE_CONVERSATION_TYPES).sort());
      expect(Object.keys(types).filter((k) => CORE_CONVERSATION_TYPE_KEYS.includes(k))).toEqual([]);
      expect(types['service-visit']).toEqual(JSON.parse(JSON.stringify(FIELD_SERVICE_CONVERSATION_TYPES['service-visit'])));
    });

    it('takes no write', async () => {
      mockRequireAdmin.mockResolvedValue({ claims: { actor: 'admin-1' } });
      expect((await read('POST')).statusCode).toBe(405);
    });
  });

  it('a deployment that declares none returns none', async () => {
    useDefaultDeployment();
    mockRequireAdmin.mockResolvedValue({ claims: { actor: 'admin-1' } });
    const res = await read();
    expect(JSON.parse(res.body)).toEqual({ conversationTypes: {} });
  });
});
