/**
 * A SLACK DELIVERY IS POSTED ONLY ONCE ITS SIGNATURE VERIFIES (integrated edition PLAN, Phase 3 and section 6, C1;
 * DESIGN-CONNECTOR-PERSON-MESSAGES section 6.2).
 *
 * The person vend's verifier (`verifySlackDelivery`, `lambda/src/lib/connectors/slack-delivery.ts`) takes a queued delivery and
 * the signing secret only the vend holds:
 *  - a delivery is Slack's when `X-Slack-Signature` is `v0=` and the hex HMAC-SHA256 of `v0:<timestamp>:<raw bytes>` under the
 *    signing secret, compared in constant time, with the timestamp inside five minutes;
 *  - DENY: unsigned, a malformed header, a bad signature, another secret's signature, a body differing by one byte from the signed
 *    bytes, a stale timestamp and a future one;
 *  - NOTHING IS PARSED BEFORE IT VERIFIES: a body that is not JSON is refused for its signature, never for its shape, and a forged
 *    `url_verification` is never answered;
 *  - a verified `url_verification` answers its challenge, and only one of Slack's shape.
 * The vend that consumes the queue and posts as the person is Phase 4a; this is its first piece, built ahead of it.
 */
import { createHmac } from 'crypto';
import { verifySlackDelivery, type SlackQueuedDelivery } from '../../lambda/src/lib/connectors/slack-delivery';
import { v0HeaderRefusal, v0Signature, v0SignatureMatches, v0TimestampSeconds } from '../../lambda/src/lib/connectors/v0-signature';

const SECRET = '8f742231b10e8888abcd99yyyzzz85a5';
const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const sign = (raw: string, secret = SECRET, ts = TS) => `v0=${createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`;
const queued = (raw: string, over: Partial<SlackQueuedDelivery> = {}): SlackQueuedDelivery => ({
  v: 1, connectorId: 'slack-premium', kind: 'events', body: Buffer.from(raw, 'utf8').toString('base64'), signature: sign(raw), timestamp: TS, receivedAt: NOW, ...over,
});
const EVENT = JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0123ABCD', event: { type: 'message', text: 'hi' } });

describe("Slack's v0 signature", () => {
  it('is v0= and the hex HMAC-SHA256 of v0:<timestamp>:<raw body> under the signing secret', () => {
    const expected = `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${EVENT}`).digest('hex')}`;
    expect(v0Signature(SECRET, TS, EVENT)).toBe(expected);
    expect(v0SignatureMatches(SECRET, TS, EVENT, expected)).toBe(true);
  });

  it('DENY: an empty secret, a signature of another length and another secret verify nothing', () => {
    expect(v0SignatureMatches('', TS, EVENT, v0Signature('', TS, EVENT))).toBe(false);
    expect(v0SignatureMatches(SECRET, TS, EVENT, 'v0=abc')).toBe(false);
    expect(v0SignatureMatches(SECRET, TS, EVENT, v0Signature('another-secret', TS, EVENT))).toBe(false);
  });

  it('reads a timestamp of ten digits as seconds and of thirteen as milliseconds, and nothing else', () => {
    expect(v0TimestampSeconds('1800000000')).toBe(1_800_000_000);
    expect(v0TimestampSeconds('1800000000123')).toBe(1_800_000_000);
    expect(v0TimestampSeconds('18e8')).toBeNull();
    expect(v0HeaderRefusal({ signature: sign(EVENT), timestamp: '-1', nowMs: NOW })).toBe('malformed');
  });
});

describe('the vend verifies before it reads', () => {
  it('a signed delivery is verified', () => {
    expect(verifySlackDelivery(queued(EVENT), SECRET, NOW)).toEqual({ verified: true });
    // Inside the tolerance either way.
    expect(verifySlackDelivery(queued(EVENT), SECRET, NOW + 299_000)).toEqual({ verified: true });
  });

  it.each([
    ['unsigned', { signature: '' }, 'unsigned'],
    ['no timestamp', { timestamp: '' }, 'unsigned'],
    ['a malformed signature', { signature: 'v1=' + '0'.repeat(64) }, 'malformed'],
    ['a bad signature', { signature: 'v0=' + '0'.repeat(64) }, 'bad-signature'],
    ["another secret's signature", { signature: sign(EVENT, 'another-secret') }, 'bad-signature'],
    ['a body differing from the signed bytes', { body: Buffer.from(EVENT.replace('"hi"', '"hj"')).toString('base64') }, 'bad-signature'],
    ['a stale timestamp, signed for it', { timestamp: String(NOW / 1000 - 301), signature: sign(EVENT, SECRET, String(NOW / 1000 - 301)) }, 'stale'],
    ['a future timestamp, signed for it', { timestamp: String(NOW / 1000 + 301), signature: sign(EVENT, SECRET, String(NOW / 1000 + 301)) }, 'stale'],
  ])('DENY: %s', (_why, over, reason) => {
    expect(verifySlackDelivery(queued(EVENT, over as Partial<SlackQueuedDelivery>), SECRET, NOW)).toEqual({ verified: false, reason });
  });

  it('DENY: a body that is not JSON is refused for its signature, never parsed first', () => {
    const parse = jest.spyOn(JSON, 'parse');
    expect(verifySlackDelivery(queued('{not json', { signature: 'v0=' + '1'.repeat(64) }), SECRET, NOW)).toEqual({ verified: false, reason: 'bad-signature' });
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });
});

describe("Slack's url_verification is answered by the vend alone, after its signature check", () => {
  const HANDSHAKE = JSON.stringify({ token: 'deprecated', challenge: '3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P', type: 'url_verification' });

  it('a signed handshake answers its challenge', () => {
    expect(verifySlackDelivery(queued(HANDSHAKE), SECRET, NOW)).toEqual({ verified: true, challenge: '3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P' });
  });

  it('DENY: a forged or stale handshake answers nothing', () => {
    expect(verifySlackDelivery(queued(HANDSHAKE, { signature: sign(HANDSHAKE, 'forger') }), SECRET, NOW)).toEqual({ verified: false, reason: 'bad-signature' });
    expect(verifySlackDelivery(queued(HANDSHAKE), SECRET, NOW + 600_000)).toEqual({ verified: false, reason: 'stale' });
  });

  it('DENY: a challenge not of Slack\'s shape is not echoed, and only the Events API answers one', () => {
    const odd = JSON.stringify({ type: 'url_verification', challenge: '<script>x</script>' });
    expect(verifySlackDelivery(queued(odd), SECRET, NOW)).toEqual({ verified: true });
    expect(verifySlackDelivery(queued(HANDSHAKE, { kind: 'interactions' }), SECRET, NOW)).toEqual({ verified: true });
  });
});
