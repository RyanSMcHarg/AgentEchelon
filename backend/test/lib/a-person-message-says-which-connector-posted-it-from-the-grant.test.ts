/**
 * A PERSON MESSAGE SAYS WHICH CONNECTOR POSTED IT, FROM THE GRANT RECORD ALONE (integrated edition PLAN, Phase 4a; DESIGN-CONNECTOR-
 * PERSON-MESSAGES 4.1; migration 111).
 *
 *  - a person message whose metadata names a grant is archived with its connector, `vendor-signed` and the inbound instants, read from
 *    the grant, which must agree on the message id, the sender and the conversation;
 *  - DENY: a hint whose grant names another message, sender or conversation, an unposted grant, no grant, a malformed key, a bot's
 *    message and an update each record nothing; a hint pointing at another classification's table finds nothing that agrees;
 *  - the read is retried twice within about two seconds, so a grant recorded just after the message is still found;
 *  - migration 111 adds the columns and `v_connector_inbound` idempotently, with no destructive statement;
 *  - A REDACTION SAYS WHICH SURFACE REMOVED ITS MESSAGE (migration 112): a redaction a person vend made because its message was
 *    deleted on a client surface is archived with that surface's connector, its kind and `surface-delete`, read from the removal record
 *    the vend writes before it redacts, so it is there however the redaction and the record race; DENY: an admin's redaction (no
 *    record), a record of another conversation or sender, one the vend took back, a create, and a malformed record each carry none.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  connectorFieldsOf, GRANT_READ_DELAYS_MS, GrantReadError, NO_CONNECTOR, NO_REMOVAL, REMOVAL_KEY_PREFIX, REMOVAL_PENDING_WINDOW_MS, surfaceRemovalOf, type GrantRow, type RemovalRow,
} from '../../lambda/src/analytics-aurora/connector-grant-read';

const KEY = 'a'.repeat(64);
const ROOM = 'arn:aws:chime:us-east-1:1:app-instance/i/channel/inc-1';
const PERSON = 'arn:aws:chime:us-east-1:1:app-instance/i/user/person-jordan';
const message = (over: Record<string, unknown> = {}) => ({
  is_bot: false, event_type: 'CREATE_CHANNEL_MESSAGE', message_id: 'm-1', sender_arn: PERSON, channel_arn: ROOM, conversation_classification: null,
  metadata: { via: 'slack', connectorId: 'slack-premium', grant: KEY, classification: 'premium' }, ...over,
});
const grant: GrantRow = {
  state: 'posted', messageId: 'm-1', person: PERSON, conversation: ROOM, connectorId: 'slack-premium', via: 'slack',
  vendorSent: 1_800_000_000_000, ingressReceived: 1_800_000_000_200, vendStarted: 1_800_000_000_300, evidenceVerified: 1_800_000_000_310,
};
const noSleep = async () => undefined;

describe('archival reads the grant', () => {
  it('records the connector, its assurance and the instants where the grant agrees', async () => {
    const reads: string[] = [];
    const out = await connectorFieldsOf(message(), async (cls, key) => { reads.push(`${cls}/${key}`); return grant; }, noSleep);
    expect(out).toEqual({
      connector_id: 'slack-premium', assurance: 'vendor-signed',
      connector_instants: JSON.stringify({ vendor_sent: 1_800_000_000_000, ingress_received: 1_800_000_000_200, vend_started: 1_800_000_000_300, evidence_verified: 1_800_000_000_310 }),
    });
    expect(reads).toEqual([`premium/${KEY}`]);
  });

  it('retries a grant not yet posted, twice, within about two seconds', async () => {
    let tries = 0;
    const slept: number[] = [];
    const out = await connectorFieldsOf(message(), async () => (++tries < 3 ? { ...grant, state: 'pending' } : grant), async (ms) => { slept.push(ms); });
    expect(out.connector_id).toBe('slack-premium');
    expect(slept).toEqual(GRANT_READ_DELAYS_MS.filter(Boolean));
    expect(slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2000);
  });

  it.each([
    ['another message', { ...grant, messageId: 'm-2' }],
    ['another sender', { ...grant, person: 'arn:aws:chime:us-east-1:1:app-instance/i/user/someone-else' }],
    ['another conversation', { ...grant, conversation: 'arn:aws:chime:us-east-1:1:app-instance/i/channel/other' }],
    ['another via', { ...grant, via: 'sms' }],
    ['a grant never posted', { ...grant, state: 'pending' }],
    ['no grant', null],
  ])('DENY: a grant naming %s records nothing', async (_why, row) => {
    expect(await connectorFieldsOf(message(), async () => row, noSleep)).toEqual(NO_CONNECTOR);
  });

  it.each([
    ['a bot', { is_bot: true }],
    ['an update', { event_type: 'UPDATE_CHANNEL_MESSAGE' }],
    ['a malformed key', { metadata: { via: 'slack', grant: 'not-a-key', classification: 'premium' } }],
    ['no via', { metadata: { grant: KEY, classification: 'premium' } }],
  ])('DENY: %s is never looked up', async (_why, over) => {
    const read = jest.fn(async () => grant);
    expect(await connectorFieldsOf(message(over), read, noSleep)).toEqual(NO_CONNECTOR);
    expect(read).not.toHaveBeenCalled();
  });

  it('a read that fails counts as no answer, and is retried', async () => {
    let tries = 0;
    const out = await connectorFieldsOf(message(), async () => { if (++tries === 1) throw new Error('throttled'); return grant; }, noSleep);
    expect(out.connector_id).toBe('slack-premium');
  });
});

const REDACTED_AT = '2027-01-15T10:00:30.000Z';
const CLAIMED_AT = Date.parse('2027-01-15T10:00:29.000Z');

describe('a redaction says which surface removed its message', () => {
  const redaction = (over: Record<string, unknown> = {}) => ({
    event_type: 'REDACT_CHANNEL_MESSAGE', base_message_id: 'm-1', sender_arn: PERSON, channel_arn: ROOM, conversation_classification: null, redacted_at: REDACTED_AT, ...over,
  });
  const removal: RemovalRow = { state: 'redacted', connectorId: 'slack-premium', surface: 'slack', removedBy: 'surface-delete', person: PERSON, conversation: ROOM };
  const CLASSIFICATIONS = ['basic', 'standard', 'premium'];
  const noTable = () => Object.assign(new Error('Requested resource not found'), { name: 'ResourceNotFoundException' });

  it('a surface redaction\'s row carries its connector, its surface and how, read from the removal record by the message\'s own id', async () => {
    const reads: string[] = [];
    const out = await surfaceRemovalOf(redaction(), CLASSIFICATIONS, async (cls, pk) => { reads.push(`${cls}/${pk}`); return cls === 'premium' ? removal : null; }, noSleep);
    expect(out).toEqual({ connector_id: 'slack-premium', removed_on: 'slack', removed_by: 'surface-delete' });
    expect(reads).toEqual(['basic/removal#m-1', 'standard/removal#m-1', 'premium/removal#m-1']);
    expect(REMOVAL_KEY_PREFIX).toBe('removal#');
  });

  it('another surface\'s removal carries that surface\'s own kind', async () => {
    expect(await surfaceRemovalOf(redaction({ conversation_classification: 'premium' }), CLASSIFICATIONS, async () => ({ ...removal, connectorId: 'chirp-premium', surface: 'chirp' }), noSleep))
      .toEqual({ connector_id: 'chirp-premium', removed_on: 'chirp', removed_by: 'surface-delete' });
  });

  it('THE RACE: the record is written before the redaction, so a redaction archived before the vend marks it redacted still carries it', async () => {
    expect(await surfaceRemovalOf(redaction({ conversation_classification: 'premium' }), CLASSIFICATIONS, async () => ({ ...removal, state: 'pending', claimedAt: CLAIMED_AT }), noSleep))
      .toEqual({ connector_id: 'slack-premium', removed_on: 'slack', removed_by: 'surface-delete' });
    // A READ THAT FAILS is tried again on the post's schedule, not taken for no record.
    let tries = 0;
    const slept: number[] = [];
    const out = await surfaceRemovalOf(redaction({ conversation_classification: 'premium' }), CLASSIFICATIONS, async () => { if (++tries < 3) throw new Error('throttled'); return removal; }, async (ms) => { slept.push(ms); });
    expect(out.removed_by).toBe('surface-delete');
    expect(slept).toEqual(GRANT_READ_DELAYS_MS.filter(Boolean));
  });

  it('a classification with no grant table answers nothing at once, never retried, and the table that holds it is still read', async () => {
    const slept: number[] = [];
    const reads: string[] = [];
    const out = await surfaceRemovalOf(redaction(), CLASSIFICATIONS, async (cls) => { reads.push(cls); if (cls !== 'premium') throw noTable(); return removal; }, async (ms) => { slept.push(ms); });
    expect(out.removed_by).toBe('surface-delete');
    expect(reads).toEqual(['basic', 'standard', 'premium']);
    expect(slept).toEqual([]);
  });

  it('a read that fails every time fails the transform, so the batch is retried rather than filed without its source', async () => {
    await expect(surfaceRemovalOf(redaction({ conversation_classification: 'premium' }), CLASSIFICATIONS, async () => { throw Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' }); }, noSleep))
      .rejects.toBeInstanceOf(GrantReadError);
  });

  it.each<[string, Record<string, unknown>, RemovalRow | null]>([
    ['a pending record the vend never finished, claimed long before this redaction (an admin\'s later one)', {}, { ...removal, state: 'pending', claimedAt: Date.parse(REDACTED_AT) - REMOVAL_PENDING_WINDOW_MS - 1 }],
    ['a pending record claimed after this redaction was made', {}, { ...removal, state: 'pending', claimedAt: Date.parse(REDACTED_AT) + 10 * 60_000 }],
    ['a pending record with no claim time', {}, { ...removal, state: 'pending' }],
    ['a pending record, for a redaction with no time of its own', { redacted_at: null }, { ...removal, state: 'pending', claimedAt: CLAIMED_AT }],
    ['an admin\'s redaction in the console (no removal record)', {}, null],
    ['a record the vend took back (its redaction refused)', {}, { ...removal, state: 'dropped' }],
    ['a record of another conversation', {}, { ...removal, conversation: 'arn:aws:chime:us-east-1:1:app-instance/i/channel/other' }],
    ['a record of another sender', {}, { ...removal, person: 'arn:aws:chime:us-east-1:1:app-instance/i/user/someone-else' }],
    ['a record that names an actor-free value of another kind', {}, { ...removal, removedBy: 'admin' }],
    ['a record whose surface is not a registry kind', {}, { ...removal, surface: 'Slack <b>' }],
  ])('DENY: %s carries no surface source', async (_why, over, row) => {
    expect(await surfaceRemovalOf(redaction(over), CLASSIFICATIONS, async () => row, noSleep)).toEqual(NO_REMOVAL);
  });

  it.each([
    ['a create', { event_type: 'CREATE_CHANNEL_MESSAGE' }],
    ['a delete', { event_type: 'DELETE_CHANNEL_MESSAGE' }],
    ['a redaction naming no message', { base_message_id: null }],
  ])('DENY: %s is never looked up', async (_why, over) => {
    const read = jest.fn(async () => removal);
    expect(await surfaceRemovalOf(redaction(over), CLASSIFICATIONS, read, noSleep)).toEqual(NO_REMOVAL);
    expect(read).not.toHaveBeenCalled();
  });

  it('archival files it on the redaction\'s row, in the columns migration 112 adds, and only for a redaction', () => {
    const archival = fs.readFileSync(path.join(__dirname, '../../lambda/src/analytics-aurora/kinesis-archival.ts'), 'utf8');
    expect(archival).toContain("'removed_on',\n    'removed_by',");
    expect(archival).toContain('removed_on: r.removed_on,');
    expect(archival).toMatch(/record\.event_type === 'REDACT_CHANNEL_MESSAGE' && !record\.is_bot && process\.env\.PERSON_GRANTS_TABLE_PREFIX\) \{\s*const removal = await surfaceRemovalOf\(\{ \.\.\.record, redacted_at: record\.last_updated_at \}, profiles\.classificationValues\(\), readPersonGrantRow\);/);
    // A REMOVAL RECORD THAT COULD NOT BE READ RETRIES THE BATCH, as an analytics read does.
    expect(archival).toMatch(/if \(error instanceof GrantReadError\) \{[\s\S]{0,200}unreadable\.push\(error\);/);
    // THE VIEW DATES A REMOVAL BY THE REDACTION'S OWN TIME (migration 113), never its message's.
    const view = fs.readFileSync(path.join(__dirname, '../../lambda/src/analytics-aurora/schema/113-a-surface-removal-is-dated-when-it-was-removed.sql'), 'utf8');
    expect(view).toContain('COALESCE(m.last_updated_at, m.created_at) AS redacted_at');
    expect(view.replace(/--.*$/gm, '').trim()).toMatch(/^CREATE OR REPLACE VIEW v_surface_removals AS/);
    const sql = fs.readFileSync(path.join(__dirname, '../../lambda/src/analytics-aurora/schema/112-a-redaction-says-which-surface-removed-its-message.sql'), 'utf8');
    const statements = sql.replace(/--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
    for (const st of statements) expect(st).toMatch(/^(ALTER TABLE messages ADD COLUMN IF NOT EXISTS|COMMENT ON COLUMN|CREATE OR REPLACE VIEW)/);
    expect(sql).not.toMatch(/\bDROP\b|\bTRUNCATE\b/i);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS removed_on TEXT;[\s\S]*ADD COLUMN IF NOT EXISTS removed_by TEXT;/);
    expect(sql).toContain('v_surface_removals');
    // NO ACTOR IS EVER A COLUMN of a surface removal.
    expect(statements.filter((s) => !s.startsWith('COMMENT')).join('\n')).not.toMatch(/removed_by_person|actor/i);
  });
});

describe('migration 111', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../../lambda/src/analytics-aurora/schema/111-a-person-message-says-which-connector-posted-it.sql'), 'utf8');
  it('is idempotent and transaction-safe: every addition is IF NOT EXISTS or OR REPLACE, and nothing is dropped', () => {
    const statements = sql.replace(/--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
    for (const st of statements) expect(st).toMatch(/^(ALTER TABLE messages ADD COLUMN IF NOT EXISTS|COMMENT ON COLUMN|CREATE INDEX IF NOT EXISTS|CREATE OR REPLACE VIEW)/);
    expect(sql).not.toMatch(/\bDROP\b|\bCONCURRENTLY\b|\bTRUNCATE\b/i);
    expect(sql).toContain('v_connector_inbound');
  });
});
