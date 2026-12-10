/**
 * A ROLE ADD IS ASKED BY THE CLASSIFICATION'S OWN ROUTER ALONE (WT127, WT28; tenet D3).
 *
 * A role add names who joins a conversation, and for a fact-sourced role it names the person. Several principals hold the
 * invoke on a classification's typed creator (the trigger service, the proposal apply endpoint and the meetings function, each
 * on every classification's creator by a name pattern), so the creator serves a role add only through its `role-add` alias,
 * which only its own router's role may invoke (`creator-callers.ts`).
 *
 * What it proves:
 *  - DENY: the creator refuses a role add invoked unqualified (as the trigger service, the apply endpoint or the meetings
 *    function invoke it), through `$LATEST` or through any other alias, and reads and writes nothing; a fact-role add naming a
 *    person is refused the same way; the role-add alias serves nothing but a role add;
 *  - the router asks every role add through the alias;
 *  - IAM: the alias exists on the creator and only the router's role is granted its invoke; the name patterns the other
 *    principals hold, and another classification's router's grant, reach no role-add alias.
 */
const mockSend = jest.fn(async () => { throw new Error('nothing is read or written on a refused role add'); });
jest.mock('../../lambda/src/lib/channel-context-client', () => ({
  readChannelContext: (...a: unknown[]) => mockSend(...(a as [])),
  putChannelContext: (...a: unknown[]) => mockSend(...(a as [])),
}));
jest.mock('@aws-sdk/client-chime-sdk-messaging', () => {
  const actual = jest.requireActual('@aws-sdk/client-chime-sdk-messaging');
  return { ...actual, ChimeSDKMessagingClient: jest.fn(() => ({ send: mockSend })) };
});
jest.mock('@aws-sdk/client-lambda', () => {
  const actual = jest.requireActual('@aws-sdk/client-lambda');
  return { ...actual, LambdaClient: jest.fn(() => ({ send: mockSend })) };
});

import { readFileSync } from 'fs';
import { resolve } from 'path';
import { creatorAliasRefusal, ROLE_ADD_ALIAS } from '../../lambda/src/lib/creator-callers';
import { typedCreatorName } from '../../lib/constructs/conversation-creator';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';
import { routerSource } from '../helpers/router-source';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const ROOM = `${APP}/channel/visit-1`;
const FN = (qualifier?: string) => `arn:aws:lambda:us-east-1:111122223333:function:${typedCreatorName('shared')}${qualifier ? `:${qualifier}` : ''}`;

describe('the creator serves a role add through the role-add alias alone', () => {
  it('names the refusal by the alias an invoke came through', () => {
    expect(creatorAliasRefusal(true, FN(ROLE_ADD_ALIAS))).toBeUndefined();
    expect(creatorAliasRefusal(false, FN())).toBeUndefined();
    for (const via of [FN(), FN('$LATEST'), FN('1'), FN('role-add-x'), FN('experiments'), undefined, '']) {
      expect(creatorAliasRefusal(true, via)).toBe('NOT_THE_ROUTER');
    }
    expect(creatorAliasRefusal(false, FN(ROLE_ADD_ALIAS))).toBe('ROLE_ADD_ONLY');
  });

  describe('DENY: the handler', () => {
    const OLD = { ...process.env };
    beforeAll(() => { Object.assign(process.env, { APP_INSTANCE_ARN: APP, CLASSIFICATION: 'shared', CHANNEL_CONTEXT_TABLE: 'ctx' }); });
    afterAll(() => { process.env = OLD; });
    beforeEach(() => mockSend.mockClear());
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const handler = () => (require('../../lambda/src/typed-conversation-from-event') as typeof import('../../lambda/src/typed-conversation-from-event')).handler;
    const groupAdd = { aeRoleAdd: { channelArn: ROOM, role: 'support' } };
    const factAdd = { aeRoleAdd: { channelArn: ROOM, role: 'agent', person: `${APP}/user/someone`, continueRun: { channelArn: ROOM, runKey: 'r' } } };

    it.each([
      ['unqualified, as the trigger service, the apply endpoint and the meetings function invoke it', FN()],
      ['through $LATEST', FN('$LATEST')],
      ['through another alias', FN('other')],
      ['with no invoke context', undefined],
    ])('refuses a group-role add and a fact-role add naming a person %s, reads nothing and hands no run back', async (_l, via) => {
      for (const req of [groupAdd, factAdd]) {
        expect(await handler()(req as never, via === undefined ? undefined : { invokedFunctionArn: via })).toEqual({ outcome: 'refused', added: 0, notAdmitted: 0, code: 'NOT_THE_ROUTER' });
      }
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses a call\'s revocation and a call\'s transcript outside the alias in each request\'s own answer shape, reading nothing', async () => {
      const revoke = { aeRoleRevoke: { channelArn: ROOM, callId: 'CA0123456789abcdef0123456789abcdef' } };
      const transcript = { aeCallTranscript: { roomArn: ROOM, callId: 'CA0123456789abcdef0123456789abcdef' } };
      expect(await handler()(revoke as never, { invokedFunctionArn: FN() })).toEqual({ revoked: 0, kept: 0, code: 'NOT_THE_ROUTER' });
      expect(await handler()(transcript as never, { invokedFunctionArn: FN() })).toEqual({ ok: false, code: 'NOT_THE_ROUTER' });
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('serves nothing but a role add through the role-add alias', async () => {
      const open = { detail: { conversationType: 'service-visit', forPerson: 'x' } };
      expect(await handler()(open as never, { invokedFunctionArn: FN(ROLE_ADD_ALIAS) })).toMatchObject({ outcome: 'refused', code: 'ROLE_ADD_ONLY' });
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});

describe('the router asks every role add through the alias', () => {
  it('qualifies each aeRoleAdd invoke with the role-add alias', () => {
    const src = routerSource();
    const asks = [...src.matchAll(/new InvokeCommand\(\{([\s\S]*?)\}\)\);/g)].map((m) => m[1]).filter((b) => b.includes('aeRoleAdd'));
    expect(asks).toHaveLength(2);
    for (const a of asks) expect(a).toContain('Qualifier: ROLE_ADD_ALIAS');
  });
});

describe('IAM: only the own router reaches the role-add alias', () => {
  /** IAM's ARN glob: `*` any run of characters, `?` one. */
  const globMatches = (pattern: string, arn: string) =>
    new RegExp(`^${pattern.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`).test(arn);
  const fnArn = (name: string) => `arn:aws:lambda:us-east-1:111122223333:function:${name}`;

  it('the every-classification name pattern reaches the creators, and no role-add alias', () => {
    const pattern = fnArn(typedCreatorName('*'));
    expect(globMatches(pattern, FN())).toBe(true);
    expect(globMatches(pattern, FN(ROLE_ADD_ALIAS))).toBe(false);
  });

  it('another classification\'s router reaches its own creator, and no other classification\'s alias', () => {
    expect(globMatches(fnArn(typedCreatorName('field')), FN(ROLE_ADD_ALIAS))).toBe(false);
    expect(globMatches(fnArn(`${typedCreatorName('field')}:${ROLE_ADD_ALIAS}`), FN(ROLE_ADD_ALIAS))).toBe(false);
  });

  it('every stack that grants a creator by pattern grants the unqualified name, never a qualifier', () => {
    const stacks = ['admin-services-stack.ts', 'conversations-stack.ts', 'meetings-stack.ts'];
    for (const s of stacks) {
      const src = readFileSync(resolve(__dirname, '../../lib/stacks', s), 'utf8');
      const grants = src.match(/function:\$\{typedCreatorName\('\*'\)\}[^`]*`/g) ?? [];
      expect([s, grants.length > 0]).toEqual([s, true]);
      for (const g of grants) expect(g).toBe("function:${typedCreatorName('*')}`");
    }
  });

  describe('synth', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cdk = require('aws-cdk-lib');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Template } = require('aws-cdk-lib/assertions');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { assistantsOf } = require('../helpers/assistants');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CLASSIFICATION_TEST_PROPS } = require('../helpers/synth');
    type Res = { Type: string; Properties?: Record<string, any> };
    const app = new cdk.App();
    const stack = assistantsOf('premium')(app, 'AgentEchelonAssistants-premium', CLASSIFICATION_TEST_PROPS);
    const r = (Template.fromStack(stack).toJSON() as { Resources: Record<string, Res> }).Resources;
    const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

    it('the creator carries the role-add alias, and only the router\'s role may invoke it', () => {
      const aliases = Object.entries(r).filter(([, x]) => x.Type === 'AWS::Lambda::Alias' && x.Properties?.Name === ROLE_ADD_ALIAS);
      expect(aliases).toHaveLength(1);
      const [aliasId, alias] = aliases[0];
      expect(JSON.stringify(alias.Properties?.FunctionName)).toMatch(/TypedConversationFromEvent/);
      const reaching: Array<[string, Record<string, unknown>]> = [];
      for (const x of Object.values(r)) {
        if (x.Type !== 'AWS::IAM::Policy' && x.Type !== 'AWS::IAM::ManagedPolicy') continue;
        for (const s of x.Properties?.PolicyDocument?.Statement ?? []) {
          // The grant names the alias by the creator's fixed qualified name, the one the router's boundary names too.
          if (JSON.stringify(s.Resource ?? '').includes(`-TypedCreator:${ROLE_ADD_ALIAS}`)) reaching.push([JSON.stringify(x.Properties?.Roles), s]);
        }
      }
      expect(reaching).toHaveLength(1);
      expect(reaching[0][0]).toMatch(/RouterWorkflowsRole/);
      expect(list(reaching[0][1].Action)).toEqual(['lambda:InvokeFunction']);
      expect(list(reaching[0][1].Resource)).toHaveLength(1);
      expect(JSON.stringify(reaching[0][1].Resource)).toMatch(new RegExp(`:function:AgentEchelonAssistants-premium-TypedCreator:${ROLE_ADD_ALIAS}"`));
      // No permission on the alias for a service principal or another account.
      expect(Object.values(r).filter((x) => x.Type === 'AWS::Lambda::Permission' && JSON.stringify(x.Properties?.FunctionName).includes(aliasId))).toEqual([]);
    });
  });
});
