/**
 * A RELAYED TURN RECORDS ITS ASSURANCE (migration 110, DESIGN-CONNECTOR-PERSON-MESSAGES section 7).
 *
 * The relay writes `assurance: 'stepped-up'` and its `method` (`code`, `link`) into the metadata of a message it posts on a stepped-up
 * route. The assurance is carried exactly as the transport is (`relayed_via`, migration 108):
 *   - the channel flow reads it from the relay's own message (`relayedTurnOf`) and hands it to the router as `relayedStepUp`;
 *   - the router reads `AE.relayed.stepUp` only on a relayed turn the flow entered, declares it beside `via` and passes it on;
 *   - the processor stamps it beside `relayedVia` on the analytics record;
 *   - archival writes `messages.relayed_assurance` (`relayed` or `stepped-up`) and `messages.relayed_step_up` (`code`, `link`),
 *     only beside a transport, and folds them onto the turn's CREATE row. Any other value lands in no column;
 *   - the Performance overview's message flow groups by all three, and its turn list and turn record return them.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';

const mockReadAnalytics = jest.fn();
jest.mock('../../lambda/src/lib/message-analytics', () => ({
  readMessageAnalytics: (...args: unknown[]) => mockReadAnalytics(...args),
  writeMessageAnalytics: jest.fn(async () => undefined),
}));
const mockDbQuery = jest.fn();
jest.mock('../../lambda/src/analytics-aurora/db-client', () => ({
  batchInsert: jest.fn(async () => 0),
  query: (...args: unknown[]) => mockDbQuery(...args),
  transaction: jest.fn(),
  ensureSchema: jest.fn().mockResolvedValue(undefined),
  getClient: jest.fn(),
  resetConnection: jest.fn(),
  isAuthError: jest.fn(() => false),
}));
jest.mock('../../lambda/src/analytics-aurora/drift-detection', () => ({ detectDrift: jest.fn(), recordDriftFire: jest.fn() }));
jest.mock('../../lambda/src/analytics-aurora/cross-conversation-context', () => ({ updateConversationContext: jest.fn() }));
jest.mock('../../lambda/src/lib/sleep-mode', () => ({ touchActivity: jest.fn() }));

process.env.ADMIN_IAM_ENFORCEMENT = 'true';

import * as fs from 'fs';
import * as path from 'path';
import { RELAYED_TRANSPORTS_ENV, formatRelayedTransports } from '../../lambda/src/lib/relay-vias';
import { deploymentRelayTransports } from '../../lib/config/connectors';
import { turnDeclarationOf, withTurnDeclaration } from '../../lambda/src/lib/turn-declaration';
import { buildAnalyticsMetadata } from '../../lambda/src/lib/analytics-metadata';
import { readRelayedMessage, relayedMetadata } from '../../lambda/src/lib/relayed-message';
import { transformToMessageRecord } from '../../lambda/src/analytics-aurora/kinesis-archival';
import { handler, MESSAGE_FLOW_COLUMNS } from '../../lambda/src/analytics-aurora/analytics-query';
import { routerSource } from '../helpers/router-source';
import { processorSource } from '../helpers/processor-source';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
const flat = (s: string) => s.replace(/\s+/g, ' ');

const TWILIO_ENV = formatRelayedTransports(deploymentRelayTransports({ emailReplies: true, connectors: [{ vendor: 'twilio' }] }));
beforeAll(() => { process.env[RELAYED_TRANSPORTS_ENV] = TWILIO_ENV; });
afterAll(() => { delete process.env[RELAYED_TRANSPORTS_ENV]; });

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';

describe('the relay writes it and the strict reader takes it only from the relay', () => {
  const relay = `${APP}/user/ae-transcriber-standard`;
  it('reads stepped-up with its method from the relay, and relayed where the relay wrote none', () => {
    const stepped = readRelayedMessage({ Sender: { Arn: relay }, Content: '/person', Metadata: relayedMetadata('person-1', 'sms', 'stepped-up', 'link') }, 'standard');
    expect(stepped).toMatchObject({ speaker: 'person-1', via: 'sms', assurance: 'stepped-up', method: 'link' });
    const plain = readRelayedMessage({ Sender: { Arn: relay }, Content: 'hello', Metadata: relayedMetadata('person-1', 'sms') }, 'standard');
    expect(plain).toMatchObject({ assurance: 'relayed' });
    expect(plain).not.toHaveProperty('method');
  });

  it('reads a member\'s own message carrying the same metadata as nothing relayed', () => {
    const own = readRelayedMessage({ Sender: { Arn: `${APP}/user/person-1` }, Content: '/person', Metadata: relayedMetadata('person-1', 'sms', 'stepped-up', 'code') }, 'standard');
    expect(own).toBeNull();
  });
});

describe('the turn carries it beside its transport', () => {
  it('round-trips on the content declaration, and a crafted value is read as none', () => {
    expect(turnDeclarationOf(withTurnDeclaration('An answer.', { entry: 'flow', via: 'sms', stepUp: 'code' }))).toMatchObject({ via: 'sms', stepUp: 'code' });
    expect(turnDeclarationOf('An answer.<!--turn:entry=flow;via=sms;stepUp=retina-->').stepUp).toBeUndefined();
  });

  it('rides the analytics record only beside a transport', () => {
    const base = { messageNumber: 1, role: 'assistant' as const };
    expect(buildAnalyticsMetadata({ ...base, relayedVia: 'sms', relayedStepUp: 'link' } as never)).toMatchObject({ relayedVia: 'sms', relayedStepUp: 'link' });
    expect(buildAnalyticsMetadata({ ...base, relayedStepUp: 'link' } as never)).not.toHaveProperty('relayedStepUp');
  });

  it('is read by the router only on a relayed turn the flow entered, declared beside via, and put on the async event', () => {
    const router = flat(routerSource());
    expect(router).toContain('return relayedViaOf(event) ? stepUpMethodOf(event.requestAttributes?.[BYPASS_RELAYED_STEP_UP_ATTR]) : undefined;');
    expect(router).toContain('const viaDeclared = relayedVia ? { via: relayedVia, ...(relayedStepUp ? { stepUp: relayedStepUp } : {}) } : {};');
    expect(router).toContain('...(relayedStepUpOf(event) ? { relayedStepUp: relayedStepUpOf(event) } : {}),');
    expect(router).toContain('...(req.relayedVia && req.relayedStepUp && { [BYPASS_RELAYED_STEP_UP_ATTR]: req.relayedStepUp }),');
  });

  it('is set by the channel flow from the relay\'s own message, and stamped by the processor beside the transport', () => {
    const flow = flat(read('lambda/src/channel-flow-processor.ts'));
    expect(flow).toContain("if (turn.assurance === 'stepped-up' && turn.method) relayedStore.stepUp = turn.method;");
    expect(flow).toContain('...(relayedStepUp && { relayedStepUp }),');
    const core = flat(processorSource());
    expect(core).toContain('const relayedStepUp = relayedVia ? stepUpMethodOf(event.relayedStepUp) : undefined;');
    expect(core.split('...(relayedVia && { relayedVia }), ...(relayedStepUp && { relayedStepUp }),')).toHaveLength(3);
  });
});

describe('the archive writes it, only beside a transport', () => {
  const message = (metadata: Record<string, unknown>, content = 'An answer.') => ({
    EventType: 'UPDATE_CHANNEL_MESSAGE',
    Payload: {
      MessageId: 'm-1', ChannelArn: `${APP}/channel/c1`, Content: content,
      Sender: { Arn: `${APP}/bot/advisor`, Name: 'Advisor' },
      CreatedTimestamp: '2026-11-23T10:00:00.000Z', LastUpdatedTimestamp: '2026-11-23T10:00:05.000Z',
      Persistence: 'PERSISTENT', Metadata: JSON.stringify({ respPhase: 'final', ...metadata }),
    },
  });

  beforeEach(() => mockReadAnalytics.mockResolvedValue(null));

  it.each([
    ['a text stepped up by a code', { entry: 'flow', relayedVia: 'sms', relayedStepUp: 'code' }, undefined, 'stepped-up', 'code'],
    ['a text stepped up by a link', { entry: 'flow', relayedVia: 'sms', relayedStepUp: 'link' }, undefined, 'stepped-up', 'link'],
    ['a text not stepped up', { entry: 'flow', relayedVia: 'sms' }, undefined, 'relayed', null],
    ['an email reply, never stepped up', { entry: 'flow', relayedVia: 'email' }, undefined, 'relayed', null],
    ['on the content declaration alone', { entry: 'flow' }, 'An answer.<!--turn:entry=flow;via=sms;stepUp=link-->', 'stepped-up', 'link'],
    ['a crafted method', { entry: 'flow', relayedVia: 'sms', relayedStepUp: 'voiceprint' }, undefined, 'relayed', null],
    ['a method with no transport', { entry: 'flow', relayedStepUp: 'code' }, undefined, null, null],
    ['a typed message', { entry: 'flow' }, undefined, null, null],
  ] as const)('%s', async (_label, metadata, content, assurance, method) => {
    const rec = await transformToMessageRecord(message(metadata, content) as never);
    expect(rec?.relayed_assurance).toBe(assurance);
    expect(rec?.relayed_step_up).toBe(method);
  });

  it('reads it from the out-of-band analytics record when the inline metadata was slimmed', async () => {
    mockReadAnalytics.mockResolvedValue({ entry: 'flow', relayedVia: 'sms', relayedStepUp: 'code' });
    const rec = await transformToMessageRecord(message({}) as never);
    expect(rec).toMatchObject({ relayed_via: 'sms', relayed_assurance: 'stepped-up', relayed_step_up: 'code' });
  });

  it('inserts both columns and folds them as parameters 35 and 36, the last ones bound', () => {
    const archival = read('lambda/src/analytics-aurora/kinesis-archival.ts');
    expect(archival).toContain("'relayed_assurance',");
    expect(archival).toContain("'relayed_step_up',");
    expect(archival).toContain('relayed_assurance      = COALESCE($35, relayed_assurance)');
    expect(archival).toContain('relayed_step_up        = COALESCE($36, relayed_step_up)');
    expect(flat(archival)).toContain('upd.relayed_via, // $35-$36. Appended last, same reason as $18-$34. upd.relayed_assurance, upd.relayed_step_up, ]');
  });

  it('adds the columns idempotently, in their own migration', () => {
    const sql = read('lambda/src/analytics-aurora/schema/110-a-relayed-turn-records-its-assurance.sql');
    expect(sql).toMatch(/ALTER TABLE messages ADD COLUMN IF NOT EXISTS relayed_assurance TEXT;/);
    expect(sql).toMatch(/ALTER TABLE messages ADD COLUMN IF NOT EXISTS relayed_step_up TEXT;/);
    expect(sql).not.toMatch(/\bBEGIN\b|\bCOMMIT\b|CONCURRENTLY/);
  });
});

describe('the analytics query groups by it', () => {
  const SUB = '11111111-2222-3333-4444-555555555555';
  const teamPost = (body: Record<string, unknown>): APIGatewayProxyEvent => ({
    httpMethod: 'POST',
    path: '/analytics/assistants/analyst/query',
    pathParameters: { assistant: 'analyst' },
    body: JSON.stringify({ dateRange: { start: '2026-11-01', end: '2026-11-23' }, ...body }),
    requestContext: { identity: { userArn: `arn:aws:sts::1:assumed-role/agent-echelon-team-console/console-${SUB}@standard` } },
  } as unknown as APIGatewayProxyEvent);
  beforeEach(() => mockDbQuery.mockReset().mockResolvedValue({ rows: [] }));
  const firstSql = () => flat(String(mockDbQuery.mock.calls[0]?.[0] ?? ''));

  it('returns the transport, the assurance and the method as dimensions of the message flow', async () => {
    expect(MESSAGE_FLOW_COLUMNS.slice(0, 6)).toEqual(['path', 'intent', 'outcome', 'relayed_via', 'relayed_assurance', 'relayed_step_up']);
    await handler(teamPost({ queryType: 'message_flow' }));
    const sql = firstSql();
    expect(sql).toContain('m.relayed_via AS relayed_via, m.relayed_assurance AS relayed_assurance, m.relayed_step_up AS relayed_step_up');
    expect(sql).toContain('GROUP BY 1, 2, 3, 4, 5, 6');
  });

  it.each(['flow_turns', 'flow_turn'])('returns them on each turn of %s', async (queryType) => {
    await handler(teamPost({ queryType, messageId: '42' }));
    expect(firstSql()).toContain('m.relayed_via AS relayed_via, m.relayed_assurance AS relayed_assurance, m.relayed_step_up AS relayed_step_up');
  });
});
