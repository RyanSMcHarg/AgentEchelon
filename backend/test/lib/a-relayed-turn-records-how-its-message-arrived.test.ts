/**
 * A RELAYED TURN RECORDS HOW ITS MESSAGE ARRIVED (migration 108, DESIGN-TELEPHONY section 7).
 *
 * A person's text, email reply or call line is posted by the classification's relay with the person attributed, and a
 * relayed text or email reply is a full turn of that person. Its transport is a dimension of the turn beside its entry:
 *   - the router reads `AE.relayed.via` only on the flow's own entry and only as one of `RELAY_VIAS`, declares it on what it
 *     writes and passes it on the async event;
 *   - the processor stamps it beside the entry on the analytics record and the update that carries it;
 *   - archival writes `messages.relayed_via` from the metadata, the analytics record or the content declaration, and folds it
 *     onto the turn's CREATE row as the entry is folded. Any other value lands in no column.
 */
const mockReadAnalytics = jest.fn();
jest.mock('../../lambda/src/lib/message-analytics', () => ({
  readMessageAnalytics: (...args: unknown[]) => mockReadAnalytics(...args),
  writeMessageAnalytics: jest.fn(async () => undefined),
}));
jest.mock('../../lambda/src/analytics-aurora/db-client', () => ({
  batchInsert: jest.fn(async () => 0),
  query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
  transaction: jest.fn(),
  ensureSchema: jest.fn(),
  resetConnection: jest.fn(),
  isAuthError: jest.fn(() => false),
}));
jest.mock('../../lambda/src/analytics-aurora/drift-detection', () => ({ detectDrift: jest.fn(), recordDriftFire: jest.fn() }));
jest.mock('../../lambda/src/analytics-aurora/cross-conversation-context', () => ({ updateConversationContext: jest.fn() }));
jest.mock('../../lambda/src/lib/sleep-mode', () => ({ touchActivity: jest.fn() }));

import * as fs from 'fs';
import * as path from 'path';
import { RELAYED_TRANSPORTS_ENV, formatRelayedTransports, relayViaOf, relayVias } from '../../lambda/src/lib/relay-vias';
import { VENDORS, deploymentRelayTransports } from '../../lib/config/connectors';
import { turnDeclarationOf, withTurnDeclaration } from '../../lambda/src/lib/turn-declaration';
import { buildAnalyticsMetadata } from '../../lambda/src/lib/analytics-metadata';
import { transformToMessageRecord } from '../../lambda/src/analytics-aurora/kinesis-archival';
import { routerSource } from '../helpers/router-source';
import { processorSource } from '../helpers/processor-source';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
const flat = (s: string) => s.replace(/\s+/g, ' ');

/** The environment of a deployment declaring a twilio connector, as synth stamps it on every function. */
const TWILIO_ENV = { [RELAYED_TRANSPORTS_ENV]: formatRelayedTransports(deploymentRelayTransports({ emailReplies: true, connectors: [{ vendor: 'twilio' }] })) };
const RELAY_VIAS = relayVias(TWILIO_ENV);
beforeAll(() => { process.env[RELAYED_TRANSPORTS_ENV] = TWILIO_ENV[RELAYED_TRANSPORTS_ENV]; });
afterAll(() => { delete process.env[RELAYED_TRANSPORTS_ENV]; });

describe('the transport is one of the relay vias, or nothing', () => {
  it('keeps each relay via and drops anything else', () => {
    expect(RELAY_VIAS).toEqual(['email', 'sms', 'call']);
    for (const via of RELAY_VIAS) expect(relayViaOf(via)).toBe(via);
    for (const other of ['fax', 'SMS', '', 'sms ', 1, null, undefined, { via: 'sms' }]) expect(relayViaOf(other)).toBeUndefined();
  });

  it('accepts the core email reply in every deployment, and a vendor transport only where a connector carries it', () => {
    expect(relayViaOf('email', {})).toBe('email');
    expect(relayViaOf('sms', {})).toBeUndefined();
    expect(relayViaOf('call', {})).toBeUndefined();
  });

  it('accepts a transport a new vendor declares, with no change to the reader or the column', () => {
    const vendors = VENDORS as Record<string, { vendor?: string; transports?: unknown }>;
    vendors.pigeon = { vendor: 'pigeon', transports: [{ via: 'carrier-pigeon', turn: true }] };
    try {
      const env = { [RELAYED_TRANSPORTS_ENV]: formatRelayedTransports(deploymentRelayTransports({ emailReplies: false, connectors: [{ vendor: 'pigeon' }] })) };
      expect(relayViaOf('carrier-pigeon', env)).toBe('carrier-pigeon');
      // Undeclared in another deployment, it is dropped.
      expect(relayViaOf('carrier-pigeon', TWILIO_ENV)).toBeUndefined();
    } finally {
      delete vendors.pigeon;
    }
  });

  it('round-trips on the content declaration, and a crafted value is read as none', () => {
    expect(turnDeclarationOf(withTurnDeclaration('An answer.', { entry: 'flow', via: 'sms' }))).toMatchObject({ entry: 'flow', via: 'sms' });
    expect(turnDeclarationOf('An answer.<!--turn:entry=flow;via=telepathy-->').via).toBeUndefined();
  });

  it('rides the analytics record beside the entry, copied and never invented', () => {
    const base = { messageNumber: 1, role: 'assistant' as const };
    expect(buildAnalyticsMetadata({ ...base, entry: 'flow', relayedVia: 'email' } as never)).toMatchObject({ entry: 'flow', relayedVia: 'email' });
    expect(buildAnalyticsMetadata({ ...base, entry: 'flow' } as never)).not.toHaveProperty('relayedVia');
  });
});

describe('the router reads it on the flow entry alone and passes it on', () => {
  const router = flat(routerSource());

  it('reads the attribute only when the flow entered the turn, through the closed set', () => {
    expect(router).toContain('return isFlowEntry(event) ? relayViaOf(event.requestAttributes?.[BYPASS_RELAYED_VIA_ATTR]) : undefined;');
  });

  it('declares it beside the entry on the placeholder, a direct answer and a refusal, and puts it on the async event', () => {
    expect(router).toContain('const relayedVia = relayedViaOf(event); const relayedStepUp = relayedStepUpOf(event); const viaDeclared = relayedVia ? { via: relayedVia,');
    expect(router).toContain('{ answers: declaredAnswerId(), entry: turnEntry, ...viaDeclared, ...recapKind } : { entry: turnEntry, ...viaDeclared, ...recapKind }');
    expect(router.split("phase: 'final', entry: turnEntry, ...viaDeclared,")).toHaveLength(3);
    expect(router).toContain("entry: isFlowEntry(event) ? 'flow' : 'lex', // HOW A RELAYED TURN'S MESSAGE ARRIVED");
    expect(router).toContain('...(relayedViaOf(event) ? { relayedVia: relayedViaOf(event) } : {}),');
  });

  it('is stamped by the processor beside the entry on the analytics record and its update', () => {
    const core = flat(processorSource());
    expect(core).toContain('const relayedVia = relayViaOf(event.relayedVia);');
    expect(core.split('...(turnEntry && { entry: turnEntry }), ...(relayedVia && { relayedVia }),')).toHaveLength(3);
  });
});

describe('the archive writes it, and folds it onto the turn', () => {
  const APP = 'arn:aws:chime:us-east-1:1:app-instance/i';
  const message = (metadata: Record<string, unknown>, content = 'An answer.') => ({
    EventType: 'UPDATE_CHANNEL_MESSAGE',
    Payload: {
      MessageId: 'm-1', ChannelArn: `${APP}/channel/c1`, Content: content,
      Sender: { Arn: `${APP}/bot/advisor`, Name: 'Advisor' },
      CreatedTimestamp: '2026-11-22T10:00:00.000Z', LastUpdatedTimestamp: '2026-11-22T10:00:05.000Z',
      Persistence: 'PERSISTENT', Metadata: JSON.stringify({ respPhase: 'final', ...metadata }),
    },
  });

  beforeEach(() => mockReadAnalytics.mockResolvedValue(null));

  it.each([
    ['a text, on the metadata', { entry: 'flow', relayedVia: 'sms' }, undefined, 'sms'],
    ['an email reply, on the metadata', { entry: 'flow', relayedVia: 'email' }, undefined, 'email'],
    ['a text, on the content declaration alone', { entry: 'flow' }, 'An answer.<!--turn:entry=flow;via=sms-->', 'sms'],
    ['a typed message', { entry: 'flow' }, undefined, null],
    ['a value no relay declares', { entry: 'flow', relayedVia: 'pigeon' }, undefined, null],
  ] as const)('%s', async (_label, metadata, content, expected) => {
    const rec = await transformToMessageRecord(message(metadata, content) as never);
    expect(rec?.relayed_via).toBe(expected);
  });

  it('DENY: a person\'s own message names no transport or assurance, whatever Metadata they wrote', async () => {
    const own = message({ relayedVia: 'sms', relayedStepUp: 'code' }) as { Payload: { Sender: { Arn: string; Name: string } } };
    own.Payload.Sender = { Arn: `${APP}/user/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b`, Name: 'Ada' };
    const rec = await transformToMessageRecord(own as never);
    expect(rec?.relayed_via).toBeNull();
    expect(rec?.relayed_step_up).toBeNull();
    expect(rec?.relayed_assurance).toBeNull();
  });

  it('reads it from the out-of-band analytics record when the inline metadata was slimmed', async () => {
    mockReadAnalytics.mockResolvedValue({ entry: 'flow', relayedVia: 'call' });
    const rec = await transformToMessageRecord(message({}) as never);
    expect(rec?.relayed_via).toBe('call');
  });

  it('inserts the column and folds it as parameter 34, the last one bound', () => {
    const archival = read('lambda/src/analytics-aurora/kinesis-archival.ts');
    expect(archival).toContain("'relayed_via',");
    expect(archival).toContain('relayed_via: r.relayed_via,');
    expect(archival).toContain('relayed_via            = COALESCE($34, relayed_via)');
    // The position in the bound list IS the parameter number: $34 is the element after $33's.
    expect(flat(archival)).toContain('upd.profile_name, // $34. Appended last, same reason as $18-$33. upd.relayed_via, // $35-$36.');
  });

  it('adds the column idempotently, in its own migration', () => {
    const sql = read('lambda/src/analytics-aurora/schema/108-a-relayed-turn-says-how-its-message-arrived.sql');
    expect(sql).toMatch(/ALTER TABLE messages ADD COLUMN IF NOT EXISTS relayed_via VARCHAR\(8\);/);
    // Widened to any declared transport's name, so a new vendor's transport needs no migration of its own.
    const widened = read('lambda/src/analytics-aurora/schema/109-a-relayed-turns-transport-is-any-declared-one.sql');
    expect(widened).toMatch(/ALTER TABLE messages ALTER COLUMN relayed_via TYPE TEXT;/);
  });
});
