/**
 * THE ADMIN ASSISTANT ANSWERS ONLY AN ADMIN, ONLY IN THE ADMIN CONVERSATION, AND ONLY READS (DESIGN-ADMIN-AGENT-NOTIFICATIONS 5.1).
 */
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { ADMIN_TURN_READS, readsFor, runAdminTurn, type AdminTurnDeps } from '../lambda/src/lib/admin-assistant-turn';
import { handOff, handler as lexHandler } from '../lambda/src/admin-agent-lex-handler';
import { capabilitiesForRole } from '../lib/config/admin-capabilities';
import { ADMIN_ASSISTANT_REGISTRATION_ATTRIBUTES } from '../lambda/src/lib/upgrade';
import * as path from 'path';
import { SYNTH_VARIANTS, synthesizeApp } from '../lib/docs/api-contract';
import { SYNTH_TIMEOUT_MS } from './deploy-matrix/matrix';

const CHANNEL = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/admin-notices';
const BOT = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/bot/admin-agent';
const ADMIN = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/admin-1';
const FORMER = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/former-admin';

const deps = (over: Partial<AdminTurnDeps> = {}) => {
  const replies: string[] = [];
  const recorded: unknown[] = [];
  const calls: string[] = [];
  const d: AdminTurnDeps = {
    adminChannelArn: CHANNEL,
    adminBotArn: BOT,
    admins: async () => new Set([ADMIN]),
    record: async (line) => { recorded.push(line); },
    waitingRegistrations: async () => { calls.push('registrations'); return [{ registrationId: 'r-1', name: 'Pat', kind: 'recruiter' }]; },
    alarms: async () => { calls.push('alarms'); return []; },
    converse: async ({ messages }) => (messages.length === 1
      ? { toolUses: [{ id: 't1', name: 'list_waiting_registrations', input: {} }], assistantMessage: { role: 'assistant', content: [] } }
      : { text: 'One registration is waiting: Pat.', toolUses: [], assistantMessage: {} }),
    reply: async (text) => { replies.push(text); },
    consoleOrigin: 'https://console.example',
    ...over,
  };
  return { d, replies, recorded, calls };
};

describe('who it answers', () => {
  it('answers an admin\'s question in the admin conversation, reading what is waiting, after recording the turn', async () => {
    const t = deps();
    const out = await runAdminTurn({ channelArn: CHANNEL, senderArn: ADMIN, text: 'what is waiting?' }, t.d);
    expect(out).toEqual({ answered: true, reads: ['list_waiting_registrations'] });
    expect(t.replies).toEqual(['One registration is waiting: Pat.']);
    expect(t.recorded).toEqual([{ adminPersonId: 'admin-1', channelArn: CHANNEL, capabilities: ['approve-registrations', 'manage-event-triggers'] }]);
  });

  it.each([
    ['another conversation', { channelArn: CHANNEL.replace('admin-notices', 'customer-1') }, 'not-the-admin-conversation'],
    ['the admin assistant itself', { senderArn: BOT }, 'not-a-person'],
    ['another bot', { senderArn: BOT.replace('admin-agent', 'liaison') }, 'not-a-person'],
    ['an empty message', { text: '  ' }, 'empty'],
  ])('DENY: a message from %s is not answered and reads nothing', async (_what, change, why) => {
    const t = deps();
    expect(await runAdminTurn({ channelArn: CHANNEL, senderArn: ADMIN, text: 'what is waiting?', ...change }, t.d)).toMatchObject({ answered: false, why });
    expect([t.replies, t.recorded, t.calls]).toEqual([[], [], []]);
  });

  it('DENY: a member who is no longer an admin is not answered, though the roster has not caught up', async () => {
    const t = deps();
    expect(await runAdminTurn({ channelArn: CHANNEL, senderArn: FORMER, text: 'what is waiting?' }, t.d)).toMatchObject({ answered: false, why: 'not-an-admin' });
    expect([t.replies, t.recorded, t.calls]).toEqual([[], [], []]);
  });
});

describe('what it reads', () => {
  it('offers each read only under the console capability that reads the same thing, held by the admins\' role', () => {
    const held = capabilitiesForRole('admins').map((c) => c.key);
    for (const capability of Object.values(ADMIN_TURN_READS)) expect(held).toContain(capability);
    expect(readsFor({ waitingRegistrations: async () => [], alarms: async () => [] })).toEqual(['list_waiting_registrations', 'list_alarms']);
  });

  it('DENY: where the deployment routes no registration to an admin, it offers no registration read', () => {
    expect(readsFor({ alarms: async () => [] })).toEqual(['list_alarms']);
  });

  it('DENY: a turn the access log cannot record reads nothing, and says so', async () => {
    const t = deps({ record: async () => { throw new Error('table down'); } });
    expect(await runAdminTurn({ channelArn: CHANNEL, senderArn: ADMIN, text: 'what is waiting?' }, t.d)).toMatchObject({ answered: true, why: 'unrecorded', reads: [] });
    expect(t.calls).toEqual([]);
    expect(t.replies[0]).toMatch(/access log is unavailable/);
  });

  it('DENY: a tool the model names that the turn did not offer runs nothing', async () => {
    let seen: unknown;
    const t = deps({
      waitingRegistrations: undefined,
      converse: async ({ messages }) => {
        if (messages.length === 1) return { toolUses: [{ id: 't1', name: 'approve_registration', input: { id: 'r-1' } }, { id: 't2', name: 'list_waiting_registrations', input: {} }], assistantMessage: {} };
        seen = messages[messages.length - 1];
        return { text: 'done', toolUses: [], assistantMessage: {} };
      },
    });
    await runAdminTurn({ channelArn: CHANNEL, senderArn: ADMIN, text: 'approve r-1' }, t.d);
    expect(t.calls).toEqual([]);
    expect(JSON.stringify(seen)).toContain('unknown tool: approve_registration');
    expect(JSON.stringify(seen)).toContain('unknown tool: list_waiting_registrations');
  });

  it('gives each waiting registration its console link', async () => {
    let seen: unknown;
    const t = deps({
      converse: async ({ messages }) => {
        if (messages.length === 1) return { toolUses: [{ id: 't1', name: 'list_waiting_registrations', input: {} }], assistantMessage: {} };
        seen = messages[messages.length - 1];
        return { text: 'ok', toolUses: [], assistantMessage: {} };
      },
    });
    await runAdminTurn({ channelArn: CHANNEL, senderArn: ADMIN, text: 'what is waiting?' }, t.d);
    expect(JSON.stringify(seen)).toContain('https://console.example/?admin=users&registration=r-1');
  });
});

describe('the Lex hook', () => {
  const event = { inputTranscript: 'what is waiting?', requestAttributes: { 'CHIME.channel.arn': CHANNEL, 'CHIME.sender.arn': ADMIN } };

  it('hands the question to the turn without waiting, and posts nothing itself', async () => {
    const sent: InvokeCommand[] = [];
    expect(await handOff(event, { functionName: 'turn', lambda: { send: async (c) => { sent.push(c); } } })).toBe(true);
    expect(sent[0].input.InvocationType).toBe('Event');
    expect(JSON.parse(new TextDecoder().decode(sent[0].input.Payload as Uint8Array))).toEqual({ channelArn: CHANNEL, senderArn: ADMIN, text: 'what is waiting?' });
    const closed = await lexHandler({});
    expect(closed.messages).toEqual([]);
  });

  it('DENY: hands nothing over without the turn function or the sender', async () => {
    const send = jest.fn();
    expect(await handOff(event, { functionName: '', lambda: { send } })).toBe(false);
    expect(await handOff({ ...event, requestAttributes: { 'CHIME.channel.arn': CHANNEL } }, { functionName: 'turn', lambda: { send } })).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('the turn function\'s grants', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { adminServicesTemplate } = require('./helpers/synth');
  const statements = (): any[] => (Object.values(adminServicesTemplate({}).findResources('AWS::IAM::Policy')) as any[])
    .filter((p) => JSON.stringify(p.Properties.Roles).includes('AdminAssistantTurnFunction'))
    .flatMap((p) => p.Properties.PolicyDocument.Statement);

  it('DENY: reads and answers only; it writes nothing but its access record, and sends only into the admin conversation as the admin assistant', () => {
    const all = statements();
    const actions = all.flatMap((s) => [s.Action].flat());
    for (const write of ['dynamodb:UpdateItem', 'dynamodb:DeleteItem', 's3:PutObject', 'ssm:PutParameter', 'chime:CreateChannelMembership', 'cognito-idp:AdminAddUserToGroup']) expect(actions).not.toContain(write);
    expect(all.find((s) => s.Sid === 'RecordsEachTurnsReads').Action).toBe('dynamodb:PutItem');
    const asBot = all.find((s) => s.Sid === 'AnswersAsTheAdminAssistant');
    // As its own bot alone, by its exact ARN: never any bot of the admin plane.
    expect(JSON.stringify(asBot.Resource)).not.toContain('bot/*');
    expect(asBot.Condition).toBeUndefined();
    expect(JSON.stringify(all.find((s) => s.Sid === 'AnswersInTheAdminConversation').Resource)).not.toContain('channel/*');
  });

  it('DENY: reads the waiting registrations field-limited, never where a claim link goes, and holds no invoke of path B', () => {
    // The deployment shape where registrations are routed to an admin.
    const variant = SYNTH_VARIANTS.find((v) => v.id === 'athena+guest')!;
    const { templates } = synthesizeApp(path.resolve(__dirname, '..', '..'), variant);
    const services = Object.entries(templates).find(([name]) => name.endsWith('AdminServices'))![1] as { Resources: Record<string, any> };
    const all: any[] = Object.values(services.Resources)
      .filter((r) => r.Type === 'AWS::IAM::Policy' && JSON.stringify(r.Properties.Roles).includes('AdminAssistantTurnFunction'))
      .flatMap((r) => r.Properties.PolicyDocument.Statement);
    const read = all.find((s) => s.Sid === 'ReadsWhoIsWaitingNeverWhere');
    expect(read).toBeDefined();
    expect(read.Action).toBe('dynamodb:Query');
    expect(JSON.stringify(read.Resource)).toContain('/index/registrationsAwaitingApproval');
    const admitted = read.Condition['ForAllValues:StringEquals']['dynamodb:Attributes'];
    expect(admitted).toEqual([...ADMIN_ASSISTANT_REGISTRATION_ATTRIBUTES]);
    for (const where of ['deliverTo', 'phone']) expect(admitted).not.toContain(where);
    expect(read.Condition.Null).toEqual({ 'dynamodb:Attributes': 'false' });
    expect(all.flatMap((s) => [s.Action].flat())).not.toContain('lambda:InvokeFunction');
  }, SYNTH_TIMEOUT_MS);
});
