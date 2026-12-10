/**
 * EACH ROUTER FUNCTION ACCEPTS ONLY ITS OWN KINDS (DESIGN-ROUTER-DECOMPOSITION section 4.1, the handler's layer).
 *
 * IAM grants each caller the one router function it names; this is the layer behind it. A caller admitted to one function that
 * sends another function's kind (the channel flow sending the turn function an `aeDeadline`, case (e) of section 7) is refused
 * by the handler, before the registry or the integrations are read, and the refusal is counted by its kind.
 *
 * The registry read is replaced with one that throws a sentinel, so "accepted" and "refused" are told apart by whether the
 * read was reached: an accepted kind rejects with the sentinel, a refused one answers `KIND_REFUSED` and reads nothing.
 */
const READ = new Error('the registry was read');
const mockLoadRegistry = jest.fn(async () => { throw READ; });
jest.mock('../../lib/profile-registry', () => ({
  ...jest.requireActual('../../lib/profile-registry'),
  loadProfileRegistry: (...a: unknown[]) => mockLoadRegistry(...(a as [])),
}));

import { handler as turns, TURNS_FUNCTION_KINDS } from '../../lambda/src/router-agent-handler';
import { handler as workflows, WORKFLOWS_FUNCTION_KINDS } from '../../lambda/src/router-workflows';
import { handler as notices, NOTICES_FUNCTION_KINDS } from '../../lambda/src/router-notices-entry';
import { ROUTER_FUNCTION_OF_KIND } from '../../lambda/src/lib/router-arn';

type Entry = (e: never, c?: { invokedFunctionArn?: string }) => Promise<unknown>;
const FUNCTIONS: Record<'turns' | 'workflows' | 'notices', Entry> = {
  turns: turns as unknown as Entry, workflows: workflows as unknown as Entry, notices: notices as unknown as Entry,
};
const LEX = { sessionState: { intent: { name: 'FallbackIntent' } }, inputTranscript: 'hello', bot: { id: 'B' } };
const CALL_RECORD_ARN = 'arn:aws:lambda:us-east-1:111122223333:function:AgentEchelonAssistants-standard-RouterWorkflows1A2B:call-record';

let errorSpy: jest.SpyInstance;
let logSpy: jest.SpyInstance;
beforeEach(() => {
  mockLoadRegistry.mockClear();
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => { errorSpy.mockRestore(); logSpy.mockRestore(); });

/** The refusal's metric line: an Embedded Metric Format record naming the function and the kind. */
const refusalMetric = () => logSpy.mock.calls.map((c) => String(c[0])).map((l) => { try { return JSON.parse(l); } catch { return null; } })
  .find((m) => m && m.EntryRefused === 1);

describe('every kind is accepted by its own function and refused, unread, by the other two', () => {
  const kinds = Object.entries(ROUTER_FUNCTION_OF_KIND).filter(([k]) => k !== 'aeCall');
  it.each(kinds)('%s is the %s function\'s', async (kind, own) => {
    for (const [fn, entry] of Object.entries(FUNCTIONS)) {
      mockLoadRegistry.mockClear();
      logSpy.mockClear();
      const event = { [kind]: { channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c' } } as never;
      if (fn === own) {
        await expect(entry(event)).rejects.toBe(READ);
      } else {
        await expect(entry(event)).resolves.toEqual({ ok: false, reason: 'KIND_REFUSED' });
        expect(mockLoadRegistry).not.toHaveBeenCalled();
        expect(refusalMetric()).toMatchObject({ Function: fn, Kind: kind, EntryRefused: 1 });
      }
    }
  });
});

describe('a Lex turn, a call\'s record and an unknown payload', () => {
  it('a Lex V2 event is the turn function\'s alone', async () => {
    await expect(FUNCTIONS.turns(LEX as never)).rejects.toBe(READ);
    for (const fn of ['workflows', 'notices'] as const) {
      await expect(FUNCTIONS[fn](LEX as never)).resolves.toEqual({ ok: false, reason: 'KIND_REFUSED' });
    }
    expect(refusalMetric()).toMatchObject({ Kind: 'lex' });
  });

  it('a call\'s record is the workflows function\'s, through its call-record alias alone', async () => {
    const call = { aeCall: { event: 'started', room: 'r', callId: 'c' } } as never;
    await expect(FUNCTIONS.workflows(call, { invokedFunctionArn: CALL_RECORD_ARN })).rejects.toBe(READ);
    await expect(FUNCTIONS.workflows(call, { invokedFunctionArn: CALL_RECORD_ARN.replace(/:call-record$/, '') })).resolves.toMatchObject({ ok: false });
    for (const fn of ['turns', 'notices'] as const) {
      await expect(FUNCTIONS[fn](call, { invokedFunctionArn: CALL_RECORD_ARN })).resolves.toMatchObject({ ok: false });
    }
    expect(mockLoadRegistry).toHaveBeenCalledTimes(1);
  });

  it('DENY: an aeCall key that is not a call\'s record is refused as an unknown kind, never thrown at a handler the kind does not have', async () => {
    for (const aeCall of ['x', 1, null, true]) {
      mockLoadRegistry.mockClear();
      await expect(FUNCTIONS.workflows({ aeCall } as never)).resolves.toEqual({ ok: false, reason: 'KIND_REFUSED' });
      expect(mockLoadRegistry).not.toHaveBeenCalled();
    }
  });

  it('a payload naming no kind, or one no function serves, is refused by all three and reads nothing', async () => {
    for (const payload of [{}, { aeAnythingYouLike: { x: 1 } }, { notAKind: true }, null]) {
      for (const entry of Object.values(FUNCTIONS)) {
        await expect(entry(payload as never)).resolves.toMatchObject({ ok: false });
      }
    }
    expect(mockLoadRegistry).not.toHaveBeenCalled();
  });

  it('the kind lists and the lookup table agree, so a kind is never served by two functions', () => {
    const served = [...TURNS_FUNCTION_KINDS, ...WORKFLOWS_FUNCTION_KINDS, ...NOTICES_FUNCTION_KINDS];
    expect(new Set(served).size).toBe(served.length);
    expect(served.sort()).toEqual(Object.keys(ROUTER_FUNCTION_OF_KIND).sort());
  });
});
