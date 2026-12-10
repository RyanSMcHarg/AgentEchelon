/**
 * THE SHARED DATA PLANE SERVES EACH CALLER ITS OWN OPERATIONS (`lambda/src/lib/data-plane-aliases.ts`).
 *
 * The shared data plane reaches every classification's projection on its own role. Each operation a deployed function sends
 * belongs to one alias, the client sends it there, the handler refuses any other operation through that alias, and each role
 * holds the aliases of the operations it sends: a function that appends events cannot list another classification's archived
 * messages, erase a person or relabel a conversation's classification.
 */
import * as fs from 'fs';
import * as path from 'path';
import { DATA_PLANE_ALIASES, DATA_PLANE_ALIAS_NAMES, DATA_PLANE_OPERATOR_OPS, dataPlaneAliasOf, sharedDataPlaneServes } from '../../lambda/src/lib/data-plane-aliases';
import { TURN_OPS } from '../../lambda/src/analytics-aurora/turn-data-plane-binding';
import { SYNTH_VARIANTS, synthesizeApp } from '../../lib/docs/api-contract';

const HANDLER = path.join(__dirname, '../../lambda/src/analytics-aurora/data-plane-handler.ts');
const handledOps = (): string[] => [...fs.readFileSync(HANDLER, 'utf8').matchAll(/case '([a-zA-Z]+)':/g)].map((m) => m[1]);

describe('every operation the data plane serves has one place it is served from', () => {
  it('is a turn operation, an alias\'s, or the operator\'s maintenance, and exactly one of those', () => {
    const ops = handledOps();
    expect(ops.length).toBeGreaterThan(30);
    for (const op of ops) {
      const homes = [TURN_OPS.has(op), !!dataPlaneAliasOf(op), DATA_PLANE_OPERATOR_OPS.has(op)].filter(Boolean);
      expect([op, homes.length]).toEqual([op, 1]);
    }
    // NO OPERATION SITS IN TWO ALIASES, so a role granted one alias reaches no operation another role was granted.
    const all = DATA_PLANE_ALIAS_NAMES.flatMap((a) => DATA_PLANE_ALIASES[a] as readonly string[]);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('the gate', () => {
  it('serves an alias its own operations', () => {
    for (const alias of DATA_PLANE_ALIAS_NAMES) for (const op of DATA_PLANE_ALIASES[alias]) expect(sharedDataPlaneServes(alias, op)).toBe(true);
    expect(sharedDataPlaneServes(undefined, 'setChannelClassifications')).toBe(true);
  });

  it.each([
    ['events', 'adminListMessages'], ['events', 'erasePerson'], ['events', 'setChannelClassifications'], ['events', 'cleanCopyWrite'],
    ['meeting-read', 'adminMembershipHistory'], ['admin-read', 'erasePerson'], ['erase', 'ingestClientEvents'], ['clean-copy', 'adminListMessages'],
    ['events', 'retrieve'], ['call-record', 'ingestClientEvents'],
  ])('DENY: the %s alias does not serve %s', (alias, op) => {
    expect(sharedDataPlaneServes(alias, op)).toBe(false);
  });

  it('DENY: the unqualified function serves no caller\'s operation and no turn operation, and an unknown operation is served nowhere', () => {
    for (const op of ['ingestClientEvents', 'adminListMessages', 'erasePerson', 'readMeetingEvents', 'cleanCopyWrite', 'retrieve', 'getSummary']) {
      expect(sharedDataPlaneServes(undefined, op)).toBe(false);
    }
    for (const alias of [undefined, ...DATA_PLANE_ALIAS_NAMES]) expect(sharedDataPlaneServes(alias, 'dropEverything')).toBe(false);
  });
});

describe('the handler', () => {
  const ensureSchema = jest.fn(async () => undefined);
  let handler: (req: unknown, context?: { invokedFunctionArn?: string }) => Promise<unknown>;
  const FN = 'arn:aws:lambda:us-east-1:111122223333:function:AgentEchelonArchive-DataPlaneLambda1A2B';
  beforeAll(async () => {
    jest.resetModules();
    jest.doMock('../../lambda/src/analytics-aurora/db-client.js', () => ({ ensureSchema, query: jest.fn() }), { virtual: false });
    jest.doMock('../../lambda/src/analytics-aurora/db-client', () => ({ ensureSchema, query: jest.fn() }));
    jest.doMock('../../lib/profile-registry', () => ({ ...jest.requireActual('../../lib/profile-registry'), loadProfileRegistry: async () => undefined }));
    delete process.env.DATA_PLANE_CLASSIFICATION;
    handler = (await import('../../lambda/src/analytics-aurora/data-plane-handler')).handler as typeof handler;
  });
  beforeEach(() => ensureSchema.mockClear());

  it.each([
    [`${FN}:events`, 'adminListMessages'],
    [`${FN}:events`, 'setChannelClassifications'],
    [`${FN}:meeting-read`, 'erasePerson'],
    [FN, 'adminListMessages'],
  ])('DENY: invoked as %s, %s is refused before any database work', async (invokedFunctionArn, op) => {
    await expect(handler({ op, input: {} }, { invokedFunctionArn })).rejects.toThrow(/does not serve/);
    expect(ensureSchema).not.toHaveBeenCalled();
  });
});

describe('the client', () => {
  const send = jest.fn();
  const BASE = 'arn:aws:lambda:us-east-1:111122223333:function:AgentEchelonArchive-DataPlaneLambda1A2B';
  let client: typeof import('../../lambda/src/lib/data-plane-client');
  beforeAll(async () => {
    jest.resetModules();
    jest.doMock('@aws-sdk/client-lambda', () => {
      const actual = jest.requireActual('@aws-sdk/client-lambda');
      return { ...actual, LambdaClient: class { send = send; } };
    });
    process.env.AURORA_DATA_PLANE_ARN = BASE;
    client = await import('../../lambda/src/lib/data-plane-client');
  });
  afterAll(() => { delete process.env.AURORA_DATA_PLANE_ARN; });
  beforeEach(() => send.mockReset().mockResolvedValue({ Payload: Buffer.from('{"inserted":0}') }));

  it('sends each operation to its alias of the shared data plane', async () => {
    await client.ingestClientEvents([{ a: 1 }]).catch(() => undefined);
    await client.adminListMessages('arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c').catch(() => undefined);
    await client.readMeetingEvents({ fromIso: '2026-12-01T00:00:00Z', toIso: '2026-12-02T00:00:00Z' }).catch(() => undefined);
    expect(send.mock.calls.map(([c]) => c.input.FunctionName)).toEqual([`${BASE}:events`, `${BASE}:admin-read`, `${BASE}:meeting-read`]);
  });

  it('sends a turn operation to the turn data plane it is configured with, unqualified', async () => {
    send.mockResolvedValue({ Payload: Buffer.from('null') });
    await client.getLatestSummary('arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c');
    expect(send.mock.calls[0][0].input.FunctionName).toBe(BASE);
  });
});

type Templates = Record<string, { Resources?: Record<string, { Type: string; Properties?: Record<string, any> }> }>;

describe('the deployed grants (aurora)', () => {
  let templates: Templates;
  beforeAll(() => {
    const v = SYNTH_VARIANTS.find((x) => x.id === 'aurora')!;
    templates = synthesizeApp(path.resolve(__dirname, '..', '..', '..'), { id: 'data-plane-aliases', context: v.context }).templates as Templates;
  }, 600_000);

  /** Each role's invokes of the shared data plane, as the aliases they name ('' for the unqualified function). */
  const sharedInvokes = (): Map<string, Set<string>> => {
    const out = new Map<string, Set<string>>();
    const note = (role: string, resource: unknown) => {
      const s = JSON.stringify(resource);
      if (!/DataPlaneLambda/.test(s) || /TurnDataPlane/.test(s)) return;
      const alias = DATA_PLANE_ALIAS_NAMES.find((a) => s.includes(`:${a}"`)) ?? '';
      out.set(role, (out.get(role) ?? new Set()).add(alias));
    };
    const visit = (role: string, statements: any[]) => {
      for (const st of statements ?? []) {
        if (st.Effect !== 'Allow' || ![].concat(st.Action).includes('lambda:InvokeFunction' as never)) continue;
        for (const r of [].concat(st.Resource)) note(role, r);
      }
    };
    for (const [stack, t] of Object.entries(templates)) {
      for (const [id, r] of Object.entries(t.Resources ?? {})) {
        if (r.Type === 'AWS::IAM::Policy') for (const role of r.Properties?.Roles ?? []) visit(`${stack}/${JSON.stringify(role)}`, r.Properties?.PolicyDocument?.Statement);
        if (r.Type === 'AWS::IAM::Role') for (const p of r.Properties?.Policies ?? []) visit(`${stack}/${id}`, p.PolicyDocument?.Statement);
      }
    }
    return out;
  };

  it('DENY: no role is granted the shared data plane unqualified', () => {
    const invokes = sharedInvokes();
    expect(invokes.size).toBeGreaterThan(5);
    expect([...invokes].filter(([, aliases]) => aliases.has('')).map(([role]) => role)).toEqual([]);
  });

  it.each([
    ['ClientEventsFunction', ['events']],
    ['CleanCopyBatchFunction', ['clean-copy']],
    ['Offboarding', ['erase', 'events']],
    ['MeetingSummaryFunction', ['meeting-read']],
    ['MeetingApiFunction', ['events']],
    ['MeetingEventsFunction', ['events']],
    ['AdminConversationRole', ['admin-read']],
    ['AdminMeetingsFunction', ['admin-read', 'meeting-read']],
  ])('%s is granted %j alone', (role, expected) => {
    const held = [...sharedInvokes()].filter(([r]) => r.includes(role));
    expect(held.length).toBeGreaterThan(0);
    for (const [, aliases] of held) expect([...aliases].sort()).toEqual(expected);
  });

  it('the shared data plane carries each alias', () => {
    const aliases = Object.values(templates).flatMap((t) => Object.values(t.Resources ?? {}))
      .filter((r) => r.Type === 'AWS::Lambda::Alias' && JSON.stringify(r.Properties?.FunctionName).includes('DataPlaneLambda'))
      .map((r) => r.Properties?.Name).sort();
    expect(aliases).toEqual([...DATA_PLANE_ALIAS_NAMES].sort());
  });
});
