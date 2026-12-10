/**
 * A PERSON OPENS THEIR OWN CONVERSATION (DESIGN-EVENT-TARGETS 14.5, WT142; tenet D1).
 *
 * A type whose pattern names `{person}` is one person's own conversation. The widget's signed-in start asks the person-facing API
 * for it (`own: true`), which asks the classification's typed creator for the id the pattern names for the caller. What it proves:
 *  - the conversation asked for is the caller's own, by the person their session names, whatever the body says;
 *  - it is asked of the requested classification's typed creator, after the same reach gate an ordinary conversation passes;
 *  - DENY: a classification with no such type, or a deployment that declares none, opens nothing; a classification outside the
 *    caller's reach is refused before anything is asked;
 *  - DENY: the creator holds a person's own conversation to that person, whoever asks for it, and the API's invoke grant exists
 *    only where a deployment declares such a type.
 */
import * as fs from 'fs';
import * as path from 'path';

const invoked: Array<{ FunctionName: string; payload: any }> = [];
jest.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: jest.fn(() => ({
    send: async (cmd: { input: { FunctionName: string; Payload: Uint8Array } }) => {
      const payload = JSON.parse(new TextDecoder().decode(cmd.input.Payload));
      invoked.push({ FunctionName: cmd.input.FunctionName, payload });
      const id = 'pat-own-1';
      return { Payload: new TextEncoder().encode(JSON.stringify({ ok: true, reused: false, channelId: id, channelArn: `arn:aws:chime:us-east-1:111:app-instance/inst/channel/${id}` })) };
    },
  })),
  InvokeCommand: jest.fn((input: unknown) => ({ input })),
}), { virtual: true });
jest.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: jest.fn(() => ({ send: async () => { throw Object.assign(new Error('none'), { name: 'ParameterNotFound' }); } })),
  GetParameterCommand: jest.fn((input: unknown) => ({ input })),
}), { virtual: true });

import { CONVERSATION_TYPES, ownConversationTypeOf, patternResolvesForPerson } from '../../lib/config/conversation-types';
import { edgeContext } from '../helpers/edge-context';

const APP = 'arn:aws:chime:us-east-1:111:app-instance/inst';
const TYPES = CONVERSATION_TYPES as Record<string, unknown>;

beforeAll(() => {
  TYPES['test-main'] = { classifications: ['premium'], initiation: 'system', conversationPattern: 'main:{person}' };
  TYPES['test-ticket'] = { classifications: ['premium'], initiation: 'system', conversationPattern: 'ticket:{key}' };
});
afterAll(() => { delete TYPES['test-main']; delete TYPES['test-ticket']; });
beforeEach(() => { invoked.length = 0; });

describe('the type and the id', () => {
  it('a classification\'s own type is the one whose pattern names the person alone', () => {
    expect(ownConversationTypeOf('premium')).toBe('test-main');
    expect(ownConversationTypeOf('basic')).toBeUndefined();
  });

  it('DENY: an id resolved for another person is not theirs; a pattern without a person holds nobody to one', () => {
    expect(patternResolvesForPerson('test-main', 'main:p-1', 'p-1')).toBe(true);
    expect(patternResolvesForPerson('test-main', 'main:p-2', 'p-1')).toBe(false);
    expect(patternResolvesForPerson('test-main', 'main:p-1', undefined)).toBe(false);
    expect(patternResolvesForPerson('test-ticket', 'ticket:T-1', undefined)).toBe(true);
  });
});

describe('the person-facing API', () => {
  function loadHandler(pattern: string | null = 'Typed-{classification}') {
    jest.resetModules();
    process.env.APP_INSTANCE_ARN = APP;
    if (pattern) process.env.TYPED_CREATOR_NAME_PATTERN = pattern; else delete process.env.TYPED_CREATOR_NAME_PATTERN;
    // THE HANDLER'S OWN REGISTRY, fresh after the reset: the test types are declared on it, as a deployment declares its own.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fresh = require('../../lib/config/conversation-types').CONVERSATION_TYPES as Record<string, unknown>;
    fresh['test-main'] = TYPES['test-main'];
    fresh['test-ticket'] = TYPES['test-ticket'];
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../../lambda/src/create-conversation').handler as (e: unknown) => Promise<any>;
  }
  const request = (groups: string[], body: Record<string, unknown>) => ({
    requestContext: { authorizer: edgeContext({ claims: { sub: 'p-1', 'cognito:groups': groups } }) },
    body: JSON.stringify(body),
  });

  it('opens or finds the caller\'s own conversation at its classification\'s typed creator', async () => {
    const res = await loadHandler()(request(['premium'], { own: true, modelTier: 'premium' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ own: true, reused: false, conversation: { conversationType: 'test-main', modelTier: 'premium' } });
    expect(invoked).toHaveLength(1);
    expect(invoked[0].FunctionName).toBe('Typed-premium');
    const { detail } = invoked[0].payload;
    const person = String(detail.forUserArn).split('/user/')[1];
    expect(detail.forUserArn).toBe(`${APP}/user/${person}`);
    expect(detail).toMatchObject({ conversationType: 'test-main', patternRoom: { resolved: `main:${person}` } });
    expect(detail.patternRoom.capPerDay).toBeGreaterThan(0);
  });

  it('is at the caller\'s own classification where they name none', async () => {
    const res = await loadHandler()(request(['premium'], { own: true }));
    expect(res.statusCode).toBe(200);
    expect(invoked[0].FunctionName).toBe('Typed-premium');
  });

  it('DENY: a person named in the body is not who it is opened for', async () => {
    await loadHandler()(request(['premium'], { own: true, modelTier: 'premium', forUserArn: `${APP}/user/someone-else`, person: 'someone-else' }));
    expect(invoked[0].payload.detail.forUserArn).not.toMatch(/someone-else/);
    expect(invoked[0].payload.detail.patternRoom.resolved).not.toMatch(/someone-else/);
  });

  it('DENY: no such type at the classification, or none in the deployment, opens nothing', async () => {
    const none = await loadHandler()(request(['basic'], { own: true, modelTier: 'basic' }));
    expect(`${none.statusCode} ${JSON.parse(none.body).code}`).toBe('404 NO_OWN_CONVERSATION');
    const undeclared = await loadHandler(null)(request(['premium'], { own: true, modelTier: 'premium' }));
    expect(`${undeclared.statusCode} ${JSON.parse(undeclared.body).code}`).toBe('404 NO_OWN_CONVERSATION');
    expect(invoked).toHaveLength(0);
  });

  it('DENY: a classification outside the caller\'s reach is refused before anything is asked', async () => {
    const res = await loadHandler()(request(['basic'], { own: true, modelTier: 'premium' }));
    expect(res.statusCode).toBe(403);
    expect(invoked).toHaveLength(0);
  });
});

describe('the second layers', () => {
  const read = (f: string) => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');

  it('the creator refuses a person\'s own conversation asked for anyone else, before it counts a creation', () => {
    const src = read('lambda/src/typed-conversation-from-event.ts');
    const check = src.indexOf('patternResolvesForPerson(typeKey, detail.patternRoom.resolved');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(src.indexOf('claimPatternCreation(DEPLOYED_CLASSIFICATION'));
  });

  it('the API\'s invoke of the typed creators is granted only where a deployment declares a person\'s own type, bounded by audience', () => {
    const src = read('lib/stacks/conversations-stack.ts');
    expect(src).toMatch(/if \(Object\.keys\(CONVERSATION_TYPES\)\.some\(isPersonsOwnType\)\) \{[\s\S]{0,900}sid: 'OpenTheCallersOwnConversation'[\s\S]{0,300}conditions: ownInstanceMemberConversationFunctions\(PEOPLES_OWN_AND_SHARED_AUDIENCES\)/);
  });
});
