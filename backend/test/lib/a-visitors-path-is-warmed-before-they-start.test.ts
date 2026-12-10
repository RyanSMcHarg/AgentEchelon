/**
 * A VISITOR'S PATH IS WARMED BEFORE THEY START (`lambda/src/lib/warm-up.ts`): a warm-up is recognized by its one field and
 * nothing else, it is passed on asynchronously and never fails its sender, and each function on the path answers it
 * without doing a request's work. The exchange's route is covered in `the-guest-session-fails-closed.test.ts`.
 */
import { isWarmUp, warmNext, WARM_UP } from '../../lambda/src/lib/warm-up';

describe('a warm-up', () => {
  it('is `{ warmUp: true }` and nothing else', () => {
    expect(isWarmUp(WARM_UP)).toBe(true);
    expect(isWarmUp({ warmUp: true, kind: 'guest' })).toBe(false);
    expect(isWarmUp({ warmUp: 'true' })).toBe(false);
    expect(isWarmUp({ kind: 'guest', classification: 'guest', userArn: 'arn' })).toBe(false);
    expect(isWarmUp(null)).toBe(false);
  });

  it('is passed on asynchronously, carrying only itself', async () => {
    const send = jest.fn(async () => ({}));
    expect(await warmNext('the-handler', { send } as never)).toBe(true);
    const [cmd] = send.mock.calls[0] as unknown as [{ input: { FunctionName: string; InvocationType: string; Payload: Uint8Array } }];
    expect(cmd.input.FunctionName).toBe('the-handler');
    expect(cmd.input.InvocationType).toBe('Event');
    expect(JSON.parse(new TextDecoder().decode(cmd.input.Payload))).toEqual({ warmUp: true });
  });

  it('with nowhere to go, or a next function that cannot be invoked, never fails its sender', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const send = jest.fn(async () => { throw Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }); });
    expect(await warmNext(undefined, { send } as never)).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(await warmNext('the-handler', { send } as never)).toBe(false);
    warn.mockRestore();
  });
});

describe('the conversation creator, warmed', () => {
  it('loads the registry a creation reads first, passes the warm-up to its assistant\'s handler, and creates nothing', async () => {
    const loadProfileRegistry = jest.fn(async () => undefined);
    const warmNextMock = jest.fn(async () => true);
    const createConversationForPerson = jest.fn();
    const saved = { ...process.env };
    Object.assign(process.env, {
      CREATOR_CLASSIFICATION: 'guest',
      APP_INSTANCE_ARN: 'arn:aws:chime:us-east-1:111122223333:app-instance/inst',
      CHANNEL_FLOW_ARN_PARAM: '/flow-arn',
      CREATOR_BEARER_ARN_PARAM: '/admin-arn',
      WARM_UP_TARGET: 'AgentEchelonAssistants-guest-AgentHandler',
    });
    delete process.env.AWS_EXECUTION_ENV;
    let mod: typeof import('../../lambda/src/create-conversation-at-classification') | undefined;
    try {
      jest.isolateModules(() => {
        jest.doMock('../../lib/profile-registry', () => {
          const actual = jest.requireActual('../../lib/profile-registry');
          return new Proxy(actual, { get: (t, p) => (p === 'loadProfileRegistry' ? loadProfileRegistry : t[p]) });
        });
        jest.doMock('../../lambda/src/lib/warm-up', () => ({ ...jest.requireActual('../../lambda/src/lib/warm-up'), warmNext: warmNextMock }));
        jest.doMock('../../lambda/src/lib/channel-creation', () => ({
          ...jest.requireActual('../../lambda/src/lib/channel-creation'),
          createConversationForPerson,
        }));
        mod = require('../../lambda/src/create-conversation-at-classification');
      });
      expect(await mod!.handler(WARM_UP)).toEqual({ warmed: true });
    } finally {
      process.env = saved;
    }
    expect(loadProfileRegistry).toHaveBeenCalledTimes(1);
    expect(warmNextMock).toHaveBeenCalledWith('AgentEchelonAssistants-guest-AgentHandler');
    expect(createConversationForPerson).not.toHaveBeenCalled();
  });
});

describe('the data plane, warmed', () => {
  it('opens its database connection by the schema check every cold start makes, and reads or writes nothing', async () => {
    const ensureSchema = jest.fn(async () => undefined);
    const query = jest.fn();
    let mod: typeof import('../../lambda/src/analytics-aurora/data-plane-handler') | undefined;
    jest.isolateModules(() => {
      jest.doMock('../../lambda/src/analytics-aurora/db-client', () => ({
        ...jest.requireActual('../../lambda/src/analytics-aurora/db-client'),
        ensureSchema,
        query,
      }));
      mod = require('../../lambda/src/analytics-aurora/data-plane-handler');
    });
    expect(await mod!.handler(WARM_UP as never)).toEqual({ warmed: true });
    expect(ensureSchema).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });
});
