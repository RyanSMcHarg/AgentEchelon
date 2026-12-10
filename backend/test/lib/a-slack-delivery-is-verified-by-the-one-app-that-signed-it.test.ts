/**
 * A SLACK DELIVERY IS VERIFIED BY THE ONE APP THAT SIGNED IT (integrated edition PLAN, section 8, decided 2026-11-25: a signing secret
 * per app). Slack issues one signing secret per app, so a connector's signing secret is a map of each declared app to its own.
 *
 *  - the vend checks the signature against every declared app's secret, all of them, and exactly one must verify: that app is the
 *    delivery's, and the verified body's `api_app_id` must name it;
 *  - DENY: a delivery signed by app A naming app B; a delivery signed by an undeclared app's secret; a map naming an undeclared app;
 *    a plain secret where the connector declares more than one app; one secret stored for two apps, refused as `ambiguous-app`;
 *  - Slack's URL verification, which names no app, is answered only where one declared app's secret signed it.
 */
import { createHmac } from 'crypto';
import { appSecretsOf, verifyAsOneApp } from '../../lambda/src/lib/connectors/slack-delivery';
import { answerHandshake, decideQueuedDelivery, type VendDeps } from '../../lambda/src/lib/connectors/person-vend';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const NOW = 1_800_000_000_000;
const TS = '1800000000';
const OPS = 'A0OPS';
const ADVISOR = 'A0ADVISOR';
const SECRETS = JSON.stringify({ [OPS]: 'ops-secret', [ADVISOR]: 'advisor-secret' });
const K = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: [OPS, ADVISOR] };

const sign = (raw: string, secret: string) => `v0=${createHmac('sha256', secret).update(`v0:${TS}:${raw}`).digest('hex')}`;
const delivery = (app: string, secret: string) => {
  const raw = JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: app, event_id: 'Ev0APP1', event: { type: 'message', channel: 'C0INCIDENT', user: 'U0JORDAN', text: 'rolled back', ts: '1800000000.000500' } });
  return { connectorId: 'slack-premium', kind: 'events', body: Buffer.from(raw).toString('base64'), timestamp: TS, signature: sign(raw, secret), receivedAt: NOW };
};
function deps(secret = SECRETS): { d: VendDeps; posted: string[] } {
  const posted: string[] = [];
  const d: VendDeps = {
    now: () => NOW, paused: async () => false, signingSecret: async () => secret, underLimit: async () => true,
    person: async () => ({ role: 'sender', state: 'admitted', personArn: JORDAN }),
    conversationOf: async () => ({ room: ROOM, classification: 'premium' }), isMember: async () => true, extract: async () => 'rolled back',
    claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined,
    postAsPerson: async (p) => { posted.push(p.text); return 'm-1'; },
    notice: async () => undefined, noticeText: () => 'x', mintLink: async () => null, pressTask: async () => ({ ok: true }),
  };
  return { d, posted };
}

describe('a delivery is the one app\'s that signed it', () => {
  it('a delivery signed by the app it names is posted', async () => {
    for (const [app, secret] of [[OPS, 'ops-secret'], [ADVISOR, 'advisor-secret']]) {
      const w = deps();
      expect((await decideQueuedDelivery(delivery(app, secret), K, APP, w.d)).disposition).toBe('posted');
    }
  });

  it.each<[string, ReturnType<typeof delivery>, string | undefined, string]>([
    ['signed by the Advisor app, naming the Ops app', delivery(OPS, 'advisor-secret'), undefined, 'app-mismatch'],
    ['signed by an undeclared app\'s secret', delivery(OPS, 'someone-elses-secret'), undefined, 'bad-signature'],
    ['a secret map naming an undeclared app', delivery(OPS, 'ops-secret'), JSON.stringify({ [OPS]: 'ops-secret', A0OTHER: 'x' }), 'bad-signature'],
    ['a plain secret where the connector declares two apps', delivery(OPS, 'ops-secret'), 'ops-secret', 'bad-signature'],
    ['one secret stored for both apps (a configuration fault, told apart by its reason)', delivery(OPS, 'ops-secret'), JSON.stringify({ [OPS]: 'ops-secret', [ADVISOR]: 'ops-secret' }), 'ambiguous-app'],
  ])('DENY: %s posts nothing', async (_why, m, secret, reason) => {
    const w = deps(secret);
    expect(await decideQueuedDelivery(m, K, APP, w.d)).toEqual({ disposition: 'refused', reason });
    expect(w.posted).toEqual([]);
  });

  it('a plain secret is the one app\'s where the connector declares exactly one', async () => {
    expect(appSecretsOf('ops-secret', [OPS])).toEqual({ [OPS]: 'ops-secret' });
    expect(appSecretsOf('ops-secret', [OPS, ADVISOR])).toBeNull();
    expect(appSecretsOf('{"A0OPS": 7}', [OPS])).toBeNull();
    expect(appSecretsOf('{}', [OPS])).toBeNull();
  });

  it('every secret is tried, with no exit on the first match, and two that verify verify nothing', () => {
    const tried: string[] = [];
    const out = verifyAsOneApp({ a: 'x', b: 'y', c: 'z' }, (s) => { tried.push(s); return { verified: s === 'x' }; });
    expect(tried).toEqual(['x', 'y', 'z']);
    expect(out).toMatchObject({ app: 'a' });
    expect(verifyAsOneApp({ a: 'x', b: 'x' }, () => ({ verified: true }))).toEqual({ refused: 'bad-signature' });
  });
});

describe('Slack\'s URL verification', () => {
  const handshake = (secret: string) => {
    const raw = JSON.stringify({ type: 'url_verification', token: 't', challenge: 'abc123' });
    return { connectorId: 'slack-premium', body: Buffer.from(raw).toString('base64'), timestamp: TS, signature: sign(raw, secret) };
  };
  it('is answered where one declared app\'s secret signed it', async () => {
    expect(await answerHandshake(handshake('advisor-secret'), K, { now: () => NOW, signingSecret: async () => SECRETS })).toBe('abc123');
  });
  it('DENY: an undeclared app\'s secret is answered nothing', async () => {
    expect(await answerHandshake(handshake('someone-elses-secret'), K, { now: () => NOW, signingSecret: async () => SECRETS })).toBeNull();
  });
});
