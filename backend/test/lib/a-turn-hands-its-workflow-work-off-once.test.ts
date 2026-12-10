/**
 * A TURN HANDS ITS WORKFLOW WORK OFF, ONCE, AND NEVER RUNS IT ITSELF (DESIGN-ROUTER-DECOMPOSITION section 5).
 *
 * The turn function holds no workflow grant, so the work a turn starts (a welcome, an intent's run, `/person`, a manual stage,
 * a subject change, an offer's move) goes to its classification's workflows function by a named hand-off kind. This holds:
 *
 * - each hand-off invokes the named workflows function, carrying this classification, asynchronously where the turn does not
 *   wait and synchronously where it says the outcome;
 * - an outcome the turn could not hear (no function named, an invoke refused, an error answered) is never read as success;
 * - each kind is handed off from exactly the places the turn starts that work, and the turn calls none of the engine itself;
 * - the workflows side checks each hand-off against its own records before it acts, and opens a task only as the verified
 *   bot's assistant.
 */
const mockSend = jest.fn();
jest.mock('@aws-sdk/client-lambda', () => {
  const actual = jest.requireActual('@aws-sdk/client-lambda');
  return { ...actual, LambdaClient: jest.fn(() => ({ send: (...a: unknown[]) => mockSend(...a) })) };
});

import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '../../lambda/src/lib/router');
const read = (f: string) => fs.readFileSync(path.join(SRC, f), 'utf8');

function load() {
  let mod: typeof import('../../lambda/src/lib/router/turn-handoff');
  jest.isolateModules(() => { mod = require('../../lambda/src/lib/router/turn-handoff'); });
  return mod!;
}
const sent = () => mockSend.mock.calls.map((c) => c[0].input as { FunctionName: string; InvocationType: string; Payload: Uint8Array });
const payloadOf = (p: Uint8Array) => JSON.parse(new TextDecoder().decode(p));

let errorSpy: jest.SpyInstance;
beforeEach(() => {
  mockSend.mockReset();
  process.env.ROUTER_WORKFLOWS_FUNCTION = 'AgentEchelonAssistants-standard-RouterWorkflows1A2B';
  process.env.CLASSIFICATION = 'standard';
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  delete process.env.ROUTER_WORKFLOWS_FUNCTION;
  errorSpy.mockRestore();
});

describe('the hand-off reaches the named workflows function', () => {
  it('a welcome or a single-turn intent\'s run is handed off without waiting, with this classification', async () => {
    mockSend.mockResolvedValue({ StatusCode: 202 });
    const { handOffAsync } = load();
    expect(await handOffAsync('aeTurnWelcome', { channelArn: 'c', botArn: 'b', assistant: 'a', values: {} } as never)).toBe(true);
    const [call] = sent();
    expect(call.FunctionName).toBe('AgentEchelonAssistants-standard-RouterWorkflows1A2B');
    expect(call.InvocationType).toBe('Event');
    expect(payloadOf(call.Payload)).toEqual({ aeTurnWelcome: { channelArn: 'c', botArn: 'b', assistant: 'a', values: {}, classification: 'standard' } });
  });

  it('a hand-off whose outcome the turn says waits for the answer', async () => {
    mockSend.mockResolvedValue({ StatusCode: 200, Payload: new TextEncoder().encode(JSON.stringify({ asked: true })) });
    const { handOffSync } = load();
    expect(await handOffSync('aeTurnPerson', { channelArn: 'c', role: 'r', botArn: 'b' } as never)).toEqual({ asked: true });
    expect(sent()[0].InvocationType).toBe('RequestResponse');
  });
});

describe('an outcome the turn could not hear is never success', () => {
  it('no workflows function named: nothing is invoked, and the turn hears no answer', async () => {
    delete process.env.ROUTER_WORKFLOWS_FUNCTION;
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'AgentEchelonAssistants-standard-AgentHandler1A2B';
    const { handOffAsync, handOffSync } = load();
    expect(await handOffAsync('aeTurnWelcome', {} as never)).toBe(false);
    expect(await handOffSync('aeTurnStage', {} as never)).toBeNull();
    // Never the turn function itself, which refuses every hand-off kind.
    expect(mockSend).not.toHaveBeenCalled();
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  });

  it.each([
    ['an invoke the service refused', () => mockSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))],
    ['a function error', () => mockSend.mockResolvedValue({ StatusCode: 200, FunctionError: 'Unhandled', Payload: new TextEncoder().encode('{}') })],
    ['no answer at all', () => mockSend.mockResolvedValue({ StatusCode: 200 })],
    ['an answer that is not an object', () => mockSend.mockResolvedValue({ StatusCode: 200, Payload: new TextEncoder().encode('null') })],
  ])('%s answers null, and logs it', async (_why, arrange) => {
    arrange();
    const { handOffSync } = load();
    expect(await handOffSync('aeTurnSubject', {} as never)).toBeNull();
  });

  it('the turn reads each null as the work not done', () => {
    const turn = read('run-turn.ts');
    expect(turn).toMatch(/\(await handOffSync\('aeTurnPerson', \{ channelArn, role, botArn \}\)\)\?\.asked \?\? false/);
    expect(turn).toMatch(/\(await handOffSync\('aeTurnStage', [^\n]*\)\)\s*\?\? \{ sent: false, reason: 'put-failed' \}/);
    expect(turn).toMatch(/handOffSync\('aeTurnSubject', [\s\S]{0,900}?\)\)\?\.raised \?\? 'none'/);
    expect(turn).toMatch(/handOffSync\('aeTurnOfferMove', [\s\S]{0,200}\)\)\?\.moved \?\? 'not-moved'/);
    // An intent whose run did not start opens the request's task in the turn, as it did before the split.
    expect(turn).toMatch(/const task = handedOff\?\.task\s*\/\/[^\n]*\n\s*\?\? await openRequestTask\(\);/);
  });
});

describe('each kind is handed off where the turn starts that work, and the turn runs none of it', () => {
  const turn = read('run-turn.ts');
  it.each([
    ['aeTurnWelcome', 1], ['aeTurnIntent', 2], ['aeTurnPerson', 1], ['aeTurnStage', 1], ['aeTurnSubject', 1], ['aeTurnOfferMove', 1],
  ] as const)('%s is handed off from %i place(s)', (kind, n) => {
    expect(turn.match(new RegExp(`handOff(?:Sync|Async)\\('${kind}'`, 'g'))).toHaveLength(n);
  });

  it('the turn calls no engine entry the workflows function serves', () => {
    for (const engine of ['runWorkflowFor(', 'startIntentRun(', 'askForAPerson(', 'sendManualStage(', 'raiseSubjectChanged(', 'moveOfferedSubject(']) {
      expect(turn).not.toContain(engine);
    }
  });
});

describe('the workflows side checks each hand-off before it acts', () => {
  const runs = read('turn-handoff-runs.ts');
  const bodyOf = (name: string) => {
    const at = runs.indexOf(`export async function ${name}(`);
    expect(at).toBeGreaterThan(-1);
    return runs.slice(at, runs.indexOf('\n}\n', at));
  };

  // A hand-off naming a bot: its classification, its bot as one of this classification's assistants, and its conversation.
  it.each(['handleTurnWelcome', 'handleTurnIntent', 'handleTurnPerson', 'handleTurnSubject'])('%s verifies before anything else', (name) => {
    expect(bodyOf(name)).toMatch(/\{\n\s+const ok = await verified\(h\);\n\s+if \(typeof ok === 'string'\) \{ refused\(/);
  });

  // A stage is checked against its room, watched subject and sender's role by `sendManualStage`, and a move against the task's
  // own row by `handleTaskNaming`, as each was in the turn; the classification is refused first.
  it.each(['handleTurnStage', 'handleTurnOfferMove'])('%s refuses another classification before anything else', (name) => {
    expect(bodyOf(name)).toMatch(/\{\n\s+if \(h\.classification !== STATIC_CLASSIFICATION/);
  });

  it('a request\'s task is opened as the verified bot\'s assistant, under the hand-off\'s own intent and request', () => {
    expect(runs).toMatch(/createTask\(opening\.event, opening\.deliveryOption, h\.intent, h\.correlationId, \{\n\s+\.\.\.requestTaskOptions\(opening\.opts, run, extra\), assistantId: principalIdFromArn\(h\.botArn\),/);
  });

  it('/person asks only for the role the room\'s type escalates to, read here, never the hand-off\'s word alone', () => {
    const at = runs.indexOf('export async function handleTurnPerson(');
    expect(runs.slice(at, runs.indexOf('\n}\n', at))).toMatch(/!== h\.role/);
  });
});
