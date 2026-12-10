/**
 * A VENDOR ACCOUNT LINKED FROM SLACK IS LINKED ONLY WHEN ITS PERSON CONFIRMS IT (integrated edition PLAN, Phase 4b step 1; PLAN 6.2
 * C9, C10, C15; tenets D1, D3).
 *
 * A linked person presses **Connect PagerDuty** (or **Connect Zoom**) on a Slack app home. No AgentEchelon session is in their browser,
 * so the person is bound by Slack's signed press, the browser by Sign in with Slack as that same presser and a cookie, and the account
 * by the vendor, and nothing is linked until the person confirms, in Slack, the account the vendor named. Against in-memory tables, a
 * fake vendor, a fake Slack that signs its `id_token` with a real key, and signed Slack interactions:
 *
 *  - the vend: a linked, admitted presser's home shows a button per linkable connector; a press mints an offer for that person alone
 *    and sends its URL to the presser alone; a card press is decided as the person, through the vendor-link session;
 *  - DENY (the vend): an unlinked presser gets the app's own link offer, never a vendor link; a connector the vend does not declare
 *    linkable, another workspace, an undeclared app and a forged signature are refused; a card pressed by an unlinked account decides
 *    nothing;
 *  - the flow: offer, Sign in with Slack as the presser in the bound browser, the vendor's return in that browser and "Link it" write
 *    `<connector id>|<vendor user id>` with its record and its email;
 *  - DENY (the browser binding): a forwarded offer opened by another Slack user; Slack's return with no cookie, another browser's or a
 *    malformed one; a forwarded vendor sign-in finished in another browser; a replayed Slack state; an offer verified twice; a vendor
 *    return without the Slack leg, and each leg's state on the other's route; a Slack `id_token` of another workspace, user or app;
 *    Slack's refusal; an offer or a Slack state that expired; an offer naming an undeclared surface connector or workspace. Each ends
 *    the flow with nothing written, no card and no vendor asked, and spends the offer;
 *  - DENY (the flow, the second layer): a vendor sign-in naming another account links nothing until the presser confirms a card naming
 *    it, and "This isn't me" discards it; a replayed or expired offer; a replayed or expired state; a chat-app state on the return
 *    and a surface state on the chat app's callback; a confirm by another Slack user, after the person was unlinked, for another
 *    person, by a caller that is not the vendor-link role, and after the pending link expired;
 *  - the routes: the start sets an HttpOnly, Secure, SameSite=Lax cookie scoped to the connector's link routes and redirects to Sign in
 *    with Slack with no referrer and no cache; Slack's return in the bound browser redirects to the vendor, and without the binding
 *    answers the refusal and clears it; the return answers a static page from the template with a strict CSP and no script, and clears
 *    the binding; a refusal answers the same page's refusal and never the reason;
 *  - the Slack adapter reads the presses by their own action ids alone, and the sender says a vendor offer only as PersonApi's offer
 *    route, a card only to a linked account, and only of a declared linkable connector;
 *  - the registry refuses a surface redirect that is not PersonApi's return route for its connector.
 */
import { createHash, createHmac, generateKeyPairSync, sign } from 'crypto';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { decideQueuedDelivery, type VendConnector, type VendDeps } from '../../lambda/src/lib/connectors/person-vend';
import {
  SLACK_LINK_ACTION, SLACK_VENDOR_CONFIRM_ACTION, SLACK_VENDOR_CONNECT_ACTION, SLACK_VENDOR_DISCARD_ACTION, slackSurface,
} from '../../lambda/src/lib/client-surface/slack';
import type { ParticipantOutcome } from '../../lambda/src/lib/connector-participants';
import {
  VENDOR_OFFER_TTL_SECONDS, completeLink, completeSurfaceSignIn, completeSurfaceVendorLink, confirmSurfaceVendorLink, mintVendorOffer, startLink,
  displayNameOf, startSurfaceVendorLink, vendorLinkCookie, vendorLinkCookieName, vendorLinkIdOf, vendorOfferKey, type VendorLinkDeps,
} from '../../lambda/src/lib/vendor-account-link';
import { bindingsOf, handleLinkRoute, vendorLinkLine } from '../../lambda/src/connector-link-routes';
import { _resetSurfaceSenderCache, handleSurfaceCall, vendorOfferUrlOf, type SurfaceSenderConfig, type SurfaceSenderDeps } from '../../lambda/src/surface-sender';
import { issuerSubjectKey } from '../../lambda/src/lib/person-identity';
import { connectorContextOf } from '../../lib/constructs/connectors';
import { VENDOR_RETURN_PATH, VENDOR_SIGNED_IN_PATH, connectorErrors, surfaceRedirectUriError, vendorSignedInUriOf, type RuntimeConnector } from '../../lib/config/connectors';

const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const SECRET = 'signing-secret';
const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
process.env.APP_INSTANCE_ARN = APP;
const JANE = '0192a000-0000-7000-8000-00000000000a';
const OMAR = '0192a000-0000-7000-8000-00000000000b';
const arnOf = (id: string) => `${APP}/user/${id}`;
// THE PERSON PAGES' execute-api URL, under their stage, as `PersonPagesUrl` publishes it.
const API = 'https://abc123.execute-api.us-east-1.amazonaws.com/pages';
const RETURN = `${API}/connectors/pagerduty/link/return`;
const SIGNED_IN = `${API}/connectors/pagerduty/link/signed-in`;

// ── THE VEND ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const CONNECTOR: VendConnector = {
  connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0PLATFORM'],
  linkable: [{ connectorId: 'pagerduty', name: 'PagerDuty' }, { connectorId: 'zoom', name: 'Zoom' }],
};
const interaction = (payload: Record<string, unknown>) => new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
const press = (action: Record<string, unknown>, over: Record<string, unknown> = {}) => interaction({
  type: 'block_actions', api_app_id: 'A0PLATFORM', team: { id: 'T0STRATUM' }, user: { id: 'U0JANE', team_id: 'T0STRATUM' }, actions: [action], ...over,
});
const connectPress = (connector = 'pagerduty', over: Record<string, unknown> = {}) => press({ action_id: `${SLACK_VENDOR_CONNECT_ACTION}-${connector}`, value: connector }, over);
const PENDING = 'p'.repeat(43);
const decisionPress = (decision: 'confirm' | 'discard', over: Record<string, unknown> = {}) => press({
  action_id: decision === 'confirm' ? SLACK_VENDOR_CONFIRM_ACTION : SLACK_VENDOR_DISCARD_ACTION, value: JSON.stringify({ p: PENDING, k: 'pagerduty' }),
}, { channel: { id: 'D0JANE' }, ...over });
const queued = (raw: string, kind = 'interactions', secret = SECRET) => ({
  connectorId: 'slack-premium', kind, body: Buffer.from(raw).toString('base64'), timestamp: TS,
  signature: `v0=${createHmac('sha256', secret).update(`v0:${TS}:${raw}`).digest('hex')}`, receivedAt: NOW,
});
const homeOpened = JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0PLATFORM', event_id: 'Ev0HOME1', event: { type: 'app_home_opened', tab: 'home', user: 'U0JANE' } });

function vend(o: { person?: ParticipantOutcome; decided?: { ok: boolean; code?: string } } = {}) {
  const notices: Array<{ teamId: string; call: unknown }> = [];
  const offers: unknown[] = [];
  const decisions: unknown[] = [];
  const surfaceLinks: unknown[] = [];
  const deps: VendDeps = {
    now: () => NOW, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
    person: async () => o.person ?? { role: 'sender', state: 'admitted', personArn: arnOf(JANE) },
    conversationOf: async () => null, isMember: async () => true, extract: async () => null,
    claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined,
    postAsPerson: async () => { throw new Error('a press posts nothing'); },
    notice: async (teamId, call) => { notices.push({ teamId, call }); },
    noticeText: (form) => `[${form}]`,
    accountUrl: () => 'https://chat.example.com?settings=accounts',
    mintLink: async (account) => { surfaceLinks.push(account); return 'https://chat.example.com?linkAccount=slack-premium.TOKEN'; },
    pressTask: async () => { throw new Error('no task is pressed'); },
    vendorLine: (form, values) => `[${form}:${values.vendor}]`,
    mintVendorOffer: async (offer) => { offers.push(offer); return `${API}/connectors/${offer.connectorId}/link/offer?offer=${'t'.repeat(43)}`; },
    decideVendorLink: async (d) => { decisions.push(d); return o.decided ?? { ok: true }; },
  };
  return { deps, notices, offers, decisions, surfaceLinks, decide: (m: unknown, k: VendConnector = CONNECTOR) => decideQueuedDelivery(m, k, APP, deps) };
}

describe('the app home offers a linked person a button per vendor they may link', () => {
  it('shows Connect for each linkable connector to a linked, admitted person, labelled from the template', async () => {
    const v = vend();
    expect(await v.decide(queued(homeOpened, 'events'))).toEqual({ disposition: 'answered', action: 'home' });
    expect(v.notices).toEqual([{ teamId: 'T0STRATUM', call: { op: 'home', app: 'A0PLATFORM', user: 'U0JANE', home: {
      text: '[homeLinked]', open: { label: '[openAccount]', url: 'https://chat.example.com?settings=accounts' },
      connect: [{ label: '[connect:PagerDuty]', connector: 'pagerduty' }, { label: '[connect:Zoom]', connector: 'zoom' }],
    } } }]);
  });

  it.each([
    ['an unlinked member, who sees Sign in alone', { role: 'sender', state: 'unresolved' }],
    ['a linked member not admitted at the classification', { role: 'sender', state: 'refused' }],
  ])('DENY: %s gets no vendor button', async (_why, person) => {
    const v = vend({ person: person as ParticipantOutcome });
    await v.decide(queued(homeOpened, 'events'));
    expect(JSON.stringify(v.notices)).not.toContain('connect');
  });

  it('DENY: a vend that declares no linkable connector shows none', async () => {
    const v = vend();
    await v.decide(queued(homeOpened, 'events'), { ...CONNECTOR, linkable: [] });
    expect(JSON.stringify(v.notices)).not.toContain('connect');
  });
});

describe('a Connect press mints an offer for the presser\'s person alone', () => {
  it('mints the offer for the admitted person and the presser\'s own account, and sends its URL to the presser alone, privately', async () => {
    const v = vend();
    expect(await v.decide(queued(connectPress()))).toEqual({ disposition: 'answered', action: 'vendor-offer' });
    expect(v.offers).toEqual([{ personArn: arnOf(JANE), connectorId: 'pagerduty', teamId: 'T0STRATUM', userTeam: 'T0STRATUM', userId: 'U0JANE' }]);
    expect(v.notices).toEqual([{ teamId: 'T0STRATUM', call: {
      op: 'private-thread', app: 'A0PLATFORM', user: 'U0JANE', text: '[offer:PagerDuty]', offer: { label: '[open:PagerDuty]', url: `${API}/connectors/pagerduty/link/offer?offer=${'t'.repeat(43)}` },
    } }]);
  });

  it('DENY: an unlinked presser gets the app\'s own link offer, never a vendor link', async () => {
    const v = vend({ person: { role: 'sender', state: 'unresolved' } });
    expect(await v.decide(queued(connectPress()))).toEqual({ disposition: 'answered', action: 'link-offer' });
    expect(v.offers).toEqual([]);
    expect(v.surfaceLinks).toEqual([{ teamId: 'T0STRATUM', vendorUserId: 'U0JANE' }]);
    expect(JSON.stringify(v.notices)).not.toContain('/link/offer');
  });

  it.each([
    ['a connector the vend does not declare linkable', connectPress('salesforce'), 'undeclared-connector'],
    ['another workspace', connectPress('pagerduty', { team: { id: 'T0OTHER' } }), 'undeclared-workspace'],
    ['a presser of another workspace', connectPress('pagerduty', { user: { id: 'U0JANE', team_id: 'T0OUTSIDE' } }), 'undeclared-workspace'],
    ['an undeclared app', connectPress('pagerduty', { api_app_id: 'A0FORGED' }), 'app-mismatch'],
    ['an action id and a value naming two connectors', press({ action_id: `${SLACK_VENDOR_CONNECT_ACTION}-pagerduty`, value: 'zoom' }), 'not-an-interaction'],
  ])('DENY: %s mints nothing', async (_why, raw, reason) => {
    const v = vend();
    expect(await v.decide(queued(raw))).toEqual({ disposition: 'refused', reason });
    expect(v.offers).toEqual([]);
    expect(v.notices).toEqual([]);
  });

  it('DENY: a press signed with another secret mints nothing', async () => {
    const v = vend();
    expect(await v.decide(queued(connectPress(), 'interactions', 'another-secret'))).toEqual({ disposition: 'refused', reason: 'bad-signature' });
    expect(v.offers).toEqual([]);
  });

  it('DENY: a pending or not-admitted presser mints nothing', async () => {
    for (const state of ['pending', 'refused'] as const) {
      const v = vend({ person: { role: 'sender', state } as ParticipantOutcome });
      expect((await v.decide(queued(connectPress()))).disposition).toBe('refused');
      expect(v.offers).toEqual([]);
    }
  });
});

describe('a pending link\'s card is decided as the person who pressed it', () => {
  it.each(['confirm', 'discard'] as const)('%s: decided through the vendor-link session as the presser, who is told privately', async (decision) => {
    const v = vend();
    expect(await v.decide(queued(decisionPress(decision)))).toEqual({ disposition: 'answered', action: decision === 'confirm' ? 'vendor-link-confirmed' : 'vendor-link-discarded' });
    expect(v.decisions).toEqual([{ personArn: arnOf(JANE), connectorId: 'pagerduty', pendingId: PENDING, decision, teamId: 'T0STRATUM', userTeam: 'T0STRATUM', userId: 'U0JANE' }]);
    expect(v.notices).toEqual([{ teamId: 'T0STRATUM', call: { op: 'private-thread', app: 'A0PLATFORM', user: 'U0JANE', text: decision === 'confirm' ? '[linked:PagerDuty]' : '[discarded:PagerDuty]' } }]);
  });

  it('DENY: a card pressed by an unlinked account decides nothing, and they are told privately', async () => {
    const v = vend({ person: { role: 'sender', state: 'unresolved' } });
    expect(await v.decide(queued(decisionPress('confirm')))).toEqual({ disposition: 'refused', reason: 'unlinked' });
    expect(v.decisions).toEqual([]);
  });

  it('DENY: a confirmation the route refuses is told as refused', async () => {
    const v = vend({ decided: { ok: false, code: '403' } });
    expect(await v.decide(queued(decisionPress('confirm')))).toEqual({ disposition: 'refused', reason: 'vendor-link-refused' });
    expect(v.notices).toEqual([{ teamId: 'T0STRATUM', call: { op: 'private-thread', app: 'A0PLATFORM', user: 'U0JANE', text: '[refused:PagerDuty]' } }]);
  });

  it.each([
    ['a pending id of the wrong shape', press({ action_id: SLACK_VENDOR_CONFIRM_ACTION, value: JSON.stringify({ p: 'short', k: 'pagerduty' }) })],
    ['a value that is not a card\'s', press({ action_id: SLACK_VENDOR_DISCARD_ACTION, value: 'pagerduty' })],
  ])('DENY: %s decides nothing', async (_why, raw) => {
    const v = vend();
    expect(await v.decide(queued(raw))).toEqual({ disposition: 'refused', reason: 'not-an-interaction' });
    expect(v.decisions).toEqual([]);
  });
});

// ── THE FLOW ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const PD: RuntimeConnector = {
  id: 'pagerduty', vendor: 'pagerduty', capabilities: ['resolveParticipant', 'ingest'], subscribes: [], namespace: 'pagerduty',
  link: { redirectUri: 'https://chat.example.com/connectors/link', scopes: ['read'], surfaceRedirectUri: RETURN },
};
const SLACK: RuntimeConnector = {
  id: 'slack-premium', vendor: 'slack', capabilities: ['resolveParticipant'], subscribes: [], namespace: 'slack-premium',
  slack: { classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0PLATFORM'] },
} as RuntimeConnector;
const ROLE_ARN = 'arn:aws:sts::111122223333:assumed-role/agent-echelon-connector-vendor-link-premium/vendor-link-jane';
const JANE_SLACK = issuerSubjectKey('slack-premium', 'T0STRATUM:U0JANE');

const createHashOf = (s: string) => createHash('sha256').update(s, 'utf8').digest('base64url');

// A FAKE SLACK that signs its id_token with a real key.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const idTokenOf = (claims: Record<string, unknown>) => {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const head = enc({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
  const body = enc(claims);
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
};

/** The condition each update the link routes make must carry, exactly as the code sends it. */
const CONDITIONS = {
  'SET started = :now': 'attribute_exists(pk) AND attribute_not_exists(started) AND expiresAt > :now AND connectorId = :c',
  'SET verified = :now': 'attribute_exists(pk) AND attribute_exists(started) AND attribute_not_exists(verified) AND expiresAt > :now AND connectorId = :c AND personId = :p AND userTeam = :t AND userId = :u',
  'SET decidedAt = if_not_exists(decidedAt, :now), decision = :d, decidedBy = :by': 'attribute_exists(pk) AND (attribute_not_exists(decidedAt) OR (decision = :d AND decidedBy = :by))',
} as const;

/** In-memory tables, a fake Slack and a fake PagerDuty that answer as whichever account signed in, and the card the return sends. */
function world() {
  const tables = new Map<string, Map<string, Record<string, unknown>>>([['Tokens', new Map()], ['State', new Map()], ['Identities', new Map()]]);
  const audit: Array<Record<string, unknown>> = [];
  const refusals: Array<Record<string, unknown>> = [];
  const emails: string[] = [];
  const cards: Array<Record<string, string>> = [];
  const vendorCalls: Array<{ url: string; body?: URLSearchParams }> = [];
  let now = NOW;
  /** Who finishes the vendor's sign-in: the account PagerDuty's "who am I" answers. */
  let signedIn = { id: 'PJANE01', name: 'Jane Doe' };
  /** Who finishes Sign in with Slack, as Slack's id_token says it: the account, its workspace and the app it was issued to. */
  let slackSays: { team: string; user: string; aud?: string } = { team: 'T0STRATUM', user: 'U0JANE' };
  let slackNonce = '';
  /** The binding cookie of the browser that last opened an offer. */
  let binding = '';
  const slackCalls: string[] = [];
  const cond = () => Object.assign(new Error('ConditionalCheckFailedException'), { name: 'ConditionalCheckFailedException' });
  const keyOf = (i: any) => i.Key?.pk ?? i.Key?.issuerSubject ?? i.Item?.pk ?? i.Item?.issuerSubject;
  const doc = {
    async send(cmd: any) {
      const n = cmd.constructor.name;
      const i = cmd.input;
      const table = tables.get(i.TableName)!;
      if (n === 'PutCommand') {
        const held = table.get(keyOf(i));
        // A LINK'S HOLD ON ITS PERSON AND CONNECTOR, claimed while none holds it or the one held has lapsed.
        if (i.ConditionExpression === 'attribute_not_exists(pk) OR expiresAt <= :now') {
          if (held && !((held.expiresAt as number) <= i.ExpressionAttributeValues[':now'])) throw cond();
        } else if (i.ConditionExpression?.startsWith('attribute_not_exists') && held) throw cond();
        table.set(keyOf(i), { ...i.Item });
        return {};
      }
      if (n === 'UpdateCommand') {
        const old = table.get(keyOf(i));
        const v = i.ExpressionAttributeValues;
        // EACH UPDATE IS HELD TO THE CONDITION THE CODE SENDS, word for word: a term dropped from it fails here, not only against DynamoDB.
        expect(i.ConditionExpression).toBe(CONDITIONS[i.UpdateExpression as keyof typeof CONDITIONS]);
        if (i.UpdateExpression === 'SET decidedAt = if_not_exists(decidedAt, :now), decision = :d, decidedBy = :by') {
          // A PENDING LINK, DECIDED ONCE: present, and undecided or decided the same way by the same presser.
          if (!old || !(old.decidedAt === undefined || (old.decision === v[':d'] && old.decidedBy === v[':by']))) throw cond();
          const next = { ...old, decidedAt: old.decidedAt ?? v[':now'], decision: v[':d'], decidedBy: v[':by'] };
          table.set(keyOf(i), next);
          return { Attributes: next };
        }
        if (i.UpdateExpression === 'SET verified = :now') {
          // THE SLACK LEG'S MARK, as its one condition reads: opened, never verified, unexpired, this connector, person and Slack account.
          if (!old || old.started === undefined || old.verified !== undefined || !((old.expiresAt as number) > v[':now']) || old.connectorId !== v[':c']
            || old.personId !== v[':p'] || old.userTeam !== v[':t'] || old.userId !== v[':u']) throw cond();
          table.set(keyOf(i), { ...old, verified: v[':now'] });
          return {};
        }
        // THE OFFER'S START, as its one condition reads: present, never started, unexpired, of this connector.
        if (!old || old.started !== undefined || !((old.expiresAt as number) > v[':now']) || old.connectorId !== v[':c']) throw cond();
        const next = { ...old, started: v[':now'] };
        table.set(keyOf(i), next);
        return { Attributes: next };
      }
      if (n === 'DeleteCommand') {
        const old = table.get(keyOf(i));
        if (i.ConditionExpression === 'personArn = :me' && old?.personArn !== i.ExpressionAttributeValues[':me']) throw cond();
        table.delete(keyOf(i));
        return i.ReturnValues === 'ALL_OLD' ? { Attributes: old } : {};
      }
      if (n === 'GetCommand') return { Item: table.get(keyOf(i)) };
      if (n === 'QueryCommand') {
        return { Items: [...tables.get('Identities')!.values()].filter((r) => r.personArn === i.ExpressionAttributeValues[':p']).map((r) => ({ issuerSubject: r.issuerSubject, personArn: r.personArn })) };
      }
      throw new Error(`unexpected ${n}`);
    },
  };
  // Jane's Slack account is linked to her.
  tables.get('Identities')!.set(JANE_SLACK, { issuerSubject: JANE_SLACK, personArn: arnOf(JANE), issuer: 'slack-premium', status: 'active' });
  const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const deps: VendorLinkDeps = {
    doc, stateTable: 'State', identitiesTable: 'Identities', surfaceLinkTable: 'Tokens', connectors: [PD, SLACK], resourcePrefix: 'agent-echelon',
    oauthClient: async (id) => (id === 'slack-premium' ? { clientId: 'slack-client', clientSecret: 'slack-secret' } : { clientId: 'client-1', clientSecret: 'secret-1' }),
    audit: async (line) => { audit.push(line); },
    refusal: async (line) => { refusals.push(line); },
    notifyLinked: async (p) => { emails.push(p.personId); },
    sendLinkConfirm: async (card) => { cards.push(card as never); return true; },
    now: () => new Date(now),
    random: (() => { let i = 0; return (n: number) => Buffer.alloc(n, ++i); })(),
    fetch: async (url, init) => {
      if (url === 'https://slack.com/api/openid.connect.token') {
        slackCalls.push(url);
        expect(init.body!.get('redirect_uri')).toBe(SIGNED_IN);
        expect(init.body!.get('client_id')).toBe('slack-client');
        const claims = { iss: 'https://slack.com', aud: slackSays.aud ?? 'slack-client', exp: Math.floor(now / 1000) + 300, nonce: slackNonce, 'https://slack.com/user_id': slackSays.user, 'https://slack.com/team_id': slackSays.team };
        return json(200, { ok: true, id_token: idTokenOf(claims) });
      }
      if (url === 'https://slack.com/openid/connect/keys') { slackCalls.push(url); return json(200, { keys: [JWK] }); }
      vendorCalls.push({ url, body: init.body });
      if (url === 'https://identity.pagerduty.com/oauth/token') return json(200, { access_token: 'tok-1' });
      if (url === 'https://api.pagerduty.com/users/me') return json(200, { user: { id: signedIn.id, name: signedIn.name } });
      if (url === 'https://identity.pagerduty.com/oauth/revoke') return json(200, {});
      throw new Error(`a call to an undeclared host: ${url}`);
    },
  };
  const mint = async (over: Record<string, string> = {}) => (await mintVendorOffer({
    personArn: arnOf(JANE), connectorId: 'pagerduty', surfaceConnectorId: 'slack-premium', classification: 'premium', teamId: 'T0STRATUM', userTeam: 'T0STRATUM', userId: 'U0JANE', ...over,
  }, { doc, table: 'Tokens', now: () => now, random: (n) => Buffer.alloc(n, 200) })).token;
  /** Open an offer in a browser: Sign in with Slack's state, and the binding that browser's cookie now holds. */
  const open = async (token: string) => {
    const started = await startSurfaceVendorLink('pagerduty', { offer: token }, deps);
    const url = new URL(started.authorizeUrl);
    slackNonce = url.searchParams.get('nonce')!;
    binding = started.binding;
    return { slackState: url.searchParams.get('state')!, binding: started.binding, url };
  };
  /** Slack's return, in a browser holding these bindings: answers the vendor's state. */
  const signedInAs = async (slackState: string, as: string[] = [binding], code: unknown = 'slack-code') =>
    new URL((await completeSurfaceSignIn('pagerduty', { code, state: slackState, binding: as }, deps)).authorizeUrl).searchParams.get('state')!;
  /** Open an offer and sign in with Slack, in the same browser, and answer the vendor's state. */
  const start = async (token: string) => signedInAs((await open(token)).slackState);
  const ret = (state: string, code: unknown = 'vendor-code', as: string[] = [binding]) => completeSurfaceVendorLink('pagerduty', { code, state, binding: as }, deps);
  const decide = (decision: 'confirm' | 'discard', o: { personId?: string; caller?: string; userId?: string; pendingId?: string } = {}) => confirmSurfaceVendorLink({
    classification: 'premium', personId: o.personId ?? JANE, linkId: vendorLinkIdOf(o.pendingId ?? cards.at(-1)!.pendingId), callerArn: o.caller ?? ROLE_ARN,
    body: { decision, connectorId: 'pagerduty', surfaceConnectorId: 'slack-premium', teamId: 'T0STRATUM', userTeam: 'T0STRATUM', userId: o.userId ?? 'U0JANE' },
  }, deps);
  const pdRow = (id = 'PJANE01') => tables.get('Identities')!.get(issuerSubjectKey('pagerduty', id));
  return {
    deps, tables, audit, refusals, emails, cards, vendorCalls, slackCalls, mint, open, signedInAs, start, ret, decide, pdRow,
    signIn: (as: { id: string; name: string }) => { signedIn = as; }, advance: (ms: number) => { now += ms; },
    slackSignIn: (as: { team: string; user: string; aud?: string }) => { slackSays = as; }, binding: () => binding,
  };
}

describe('a vendor account is linked from Slack only when its person confirms it', () => {
  it('offer, start, return and Link it write the link for the presser\'s person, with its record and its email', async () => {
    const w = world();
    const token = await w.mint();
    // THE TOKEN IS STORED BY ITS HASH ALONE.
    expect(JSON.stringify([...w.tables.get('Tokens')!.keys()])).not.toContain(token);
    const state = await w.start(token);
    // THE AUTHORIZE URL: the vendor's fixed host, the surface redirect, S256, and a verifier no client holds.
    const held = [...w.tables.get('State')!.values()][0];
    expect(held).toMatchObject({ via: 'surface', personId: JANE, connectorId: 'pagerduty' });
    expect(await w.ret(state)).toEqual({ pending: true });
    // THE CODE IS EXCHANGED WITH THE HELD VERIFIER AND THE SURFACE REDIRECT, and the token revoked.
    const exchange = w.vendorCalls.find((c) => c.url.endsWith('/oauth/token'))!;
    expect(exchange.body!.get('code_verifier')).toBe(held.verifier);
    expect(exchange.body!.get('redirect_uri')).toBe(RETURN);
    expect(w.vendorCalls.map((c) => c.url)).toContain('https://identity.pagerduty.com/oauth/revoke');
    // NOTHING IS LINKED AT THE RETURN: a card naming the account goes to the presser's Slack account alone.
    expect(w.pdRow()).toBeUndefined();
    expect(w.cards).toEqual([expect.objectContaining({ surfaceConnectorId: 'slack-premium', teamId: 'T0STRATUM', userId: 'U0JANE', connectorId: 'pagerduty', vendor: 'PagerDuty', accountId: 'PJANE01', accountName: 'Jane Doe' })]);
    expect(await w.decide('confirm')).toEqual({ decision: 'confirm', created: true });
    expect(w.pdRow()).toMatchObject({ personArn: arnOf(JANE), issuer: 'pagerduty', status: 'active', linkedBy: 'slack-premium' });
    expect(w.audit).toEqual([expect.objectContaining({ _auditEvent: 'vendor_account_linked', personId: JANE, connectorId: 'pagerduty', via: 'surface-confirm' })]);
    expect(w.emails).toEqual([JANE]);
    // EVERY SINGLE-USE ROW IS GONE, but the pending link, kept decided until it expires (a retry answers the same), and the person's
    // hold on the connector, which lapses on its own.
    expect([...w.tables.get('Tokens')!.values()]).toEqual([expect.objectContaining({ decision: 'confirm' })]);
    expect([...w.tables.get('State')!.keys()]).toEqual([`link-hold#pagerduty#${JANE}`]);
    // THE SAME PRESS RETRIED (the vend never read the first answer) answers what the first did, and links and emails nothing more.
    expect(await w.decide('confirm')).toEqual({ decision: 'confirm', created: false });
    expect(w.emails).toEqual([JANE]);
    expect(w.audit).toHaveLength(1);
  });

  it('DENY (the second layer): a vendor sign-in naming another account links nothing until the presser confirms a card naming it', async () => {
    const w = world();
    const state = await w.start(await w.mint());
    // In the presser's own bound browser, after Slack proved the presser, PagerDuty says another account signed in.
    w.signIn({ id: 'POMAR01', name: 'Omar Haddad' });
    await w.ret(state);
    expect(w.pdRow('POMAR01')).toBeUndefined();
    // THE CARD GOES TO JANE'S SLACK ACCOUNT, NAMING OMAR'S PAGERDUTY ACCOUNT, so Jane sees whose it is.
    expect(w.cards).toEqual([expect.objectContaining({ userId: 'U0JANE', accountId: 'POMAR01', accountName: 'Omar Haddad' })]);
    // "THIS ISN'T ME" DISCARDS IT.
    expect(await w.decide('discard')).toEqual({ decision: 'discard' });
    expect(w.pdRow('POMAR01')).toBeUndefined();
    expect(w.refusals).toContainEqual(expect.objectContaining({ _auditEvent: 'vendor_account_link_discarded', personId: JANE }));
    // AND A LATER CONFIRM FINDS NOTHING.
    await expect(w.decide('confirm')).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.pdRow('POMAR01')).toBeUndefined();
    expect(w.emails).toEqual([]);
  });

  it('DENY: a forwarded offer cannot link the presser\'s vendor account to the forwardee: the person is the offer\'s, never the browser\'s', async () => {
    const w = world();
    const state = await w.start(await w.mint());
    await w.ret(state);
    // Omar cannot confirm Jane's pending link for himself: the path's person must be the pending link's, and IAM pins it to his tags.
    await expect(w.decide('confirm', { personId: OMAR })).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.pdRow()).toBeUndefined();
  });

  it('DENY: a replayed offer starts nothing', async () => {
    const w = world();
    const token = await w.mint();
    await w.start(token);
    await expect(w.start(token)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.tables.get('State')!.size).toBe(1);
  });

  it('DENY: an offer already returned is gone, and starts nothing', async () => {
    const w = world();
    const token = await w.mint();
    await w.ret(await w.start(token));
    await expect(w.start(token)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
  });

  it('DENY: an expired offer starts nothing', async () => {
    const w = world();
    const token = await w.mint();
    w.advance(VENDOR_OFFER_TTL_SECONDS * 1000 + 1);
    await expect(w.start(token)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
  });

  it('DENY: an offer that expires before the vendor returns links nothing, and asks the vendor nothing', async () => {
    const w = world();
    const token = await w.mint();
    w.advance(VENDOR_OFFER_TTL_SECONDS * 1000 - 1000);
    const state = await w.start(token);
    w.advance(2000);
    await expect(w.ret(state)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.vendorCalls).toEqual([]);
    expect(w.cards).toEqual([]);
  });

  it('DENY: a replayed state returns nothing a second time', async () => {
    const w = world();
    const state = await w.start(await w.mint());
    await w.ret(state);
    await expect(w.ret(state)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.cards).toHaveLength(1);
  });

  it('DENY: an expired state returns nothing, and asks the vendor nothing', async () => {
    const w = world();
    const state = await w.start(await w.mint());
    w.advance(600_001);
    await expect(w.ret(state)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.vendorCalls).toEqual([]);
  });

  it('DENY: the vendor\'s refusal returns nothing, and spends the offer', async () => {
    const w = world();
    const state = await w.start(await w.mint());
    await expect(completeSurfaceVendorLink('pagerduty', { state, error: 'access_denied', binding: [w.binding()] }, w.deps)).rejects.toMatchObject({ code: 'VENDOR_REFUSED' });
    expect([...w.tables.get('Tokens')!.keys()]).toEqual([]);
    expect(w.cards).toEqual([]);
  });

  it('DENY: a chat-app state is never completed on the surface return, and a surface state never on the chat app\'s callback', async () => {
    const w = world();
    const challenge = 'c'.repeat(43);
    const chatState = new URL((await startLink({ personId: JANE, personArn: arnOf(JANE), issuerId: 'deployment' }, 'pagerduty', challenge, w.deps)).authorizeUrl).searchParams.get('state')!;
    await expect(w.ret(chatState)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    const surfaceState = await w.start(await w.mint());
    const held = [...w.tables.get('State')!.values()].find((s) => s.via === 'surface')!;
    await expect(completeLink({ personId: JANE, personArn: arnOf(JANE), issuerId: 'deployment' }, 'pagerduty', { code: 'c', state: surfaceState, codeVerifier: held.verifier }, w.deps))
      .rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.pdRow()).toBeUndefined();
  });

  it('DENY: a confirm by another Slack user links nothing, and spends the pending link', async () => {
    const w = world();
    await w.ret(await w.start(await w.mint()));
    const pendingId = w.cards[0].pendingId;
    await expect(w.decide('confirm', { userId: 'U0OMAR' })).rejects.toMatchObject({ code: 'LINK_ACCOUNT_MISMATCH' });
    expect(w.pdRow()).toBeUndefined();
    await expect(w.decide('confirm', { pendingId })).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
  });

  it('DENY: a confirm after the person\'s Slack account was unlinked links nothing', async () => {
    const w = world();
    await w.ret(await w.start(await w.mint()));
    w.tables.get('Identities')!.delete(JANE_SLACK);
    await expect(w.decide('confirm')).rejects.toMatchObject({ code: 'LINK_ACCOUNT_MISMATCH' });
    expect(w.pdRow()).toBeUndefined();
  });

  it('DENY: a confirm after the Slack account came to name another person links nothing', async () => {
    const w = world();
    await w.ret(await w.start(await w.mint()));
    w.tables.get('Identities')!.set(JANE_SLACK, { issuerSubject: JANE_SLACK, personArn: arnOf(OMAR), issuer: 'slack-premium', status: 'active' });
    await expect(w.decide('confirm')).rejects.toMatchObject({ code: 'LINK_ACCOUNT_MISMATCH' });
    expect(w.pdRow()).toBeUndefined();
  });

  it('DENY: a confirm by any caller but the classification\'s vendor-link role links nothing, and leaves the pending link', async () => {
    const w = world();
    await w.ret(await w.start(await w.mint()));
    for (const caller of [
      'arn:aws:sts::111122223333:assumed-role/agent-echelon-connector-task-premium/press-jane',
      'arn:aws:sts::111122223333:assumed-role/agent-echelon-connector-vendor-link-standard/vendor-link-jane',
      'arn:aws:iam::111122223333:user/admin',
    ]) {
      await expect(w.decide('confirm', { caller })).rejects.toMatchObject({ code: 'LINK_NOT_SUPPORTED' });
    }
    expect(w.pdRow()).toBeUndefined();
    expect(await w.decide('confirm')).toMatchObject({ decision: 'confirm', created: true });
  });

  it('DENY: a pending link that expired links nothing', async () => {
    const w = world();
    await w.ret(await w.start(await w.mint()));
    w.advance(600_001);
    await expect(w.decide('confirm')).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.pdRow()).toBeUndefined();
  });

  it('DENY: a vendor account already another person\'s is not linked on confirm', async () => {
    const w = world();
    const key = issuerSubjectKey('pagerduty', 'PJANE01');
    w.tables.get('Identities')!.set(key, { issuerSubject: key, personArn: arnOf(OMAR), issuer: 'pagerduty', status: 'active' });
    await w.ret(await w.start(await w.mint()));
    await expect(w.decide('confirm')).rejects.toMatchObject({ code: 'ACCOUNT_ALREADY_LINKED' });
    expect(w.pdRow()).toMatchObject({ personArn: arnOf(OMAR) });
  });

  it('DENY: a card that could not be sent leaves no pending link', async () => {
    const w = world();
    w.deps.sendLinkConfirm = async () => false;
    await expect(w.ret(await w.start(await w.mint()))).rejects.toMatchObject({ code: 'LINK_UNAVAILABLE' });
    expect([...w.tables.get('Tokens')!.keys()]).toEqual([]);
  });

  it('DENY: minting refuses a surface account or a connector of the wrong shape', async () => {
    const w = world();
    await expect(w.mint({ userId: 'u0lower' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(w.mint({ connectorId: 'Pager Duty' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(w.mint({ personArn: 'arn:aws:iam::111122223333:role/x' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('the vendor account is linked only from the presser\'s own browser, after Slack says the presser signed in there', () => {
  /** Nothing was linked, no card was sent and no vendor was asked anything; the offer is spent. */
  const nothingHappened = (w: ReturnType<typeof world>, token: string) => {
    expect(w.pdRow()).toBeUndefined();
    expect(w.pdRow('POMAR01')).toBeUndefined();
    expect(w.cards).toEqual([]);
    expect(w.vendorCalls).toEqual([]);
    expect(w.tables.get('Tokens')!.has(vendorOfferKey(token))).toBe(false);
    expect([...w.tables.get('Tokens')!.keys()].filter((k) => k.startsWith('vendor-pending#'))).toEqual([]);
  };

  it('DENY: the forwarded offer attack: Omar opens Jane\'s offer and signs in to Slack as himself, and the flow ends with nothing written', async () => {
    const w = world();
    const token = await w.mint();
    // OMAR'S BROWSER opens the URL Jane forwarded; it binds his browser and sends him to Slack, which says Omar signed in.
    const { slackState } = await w.open(token);
    w.slackSignIn({ team: 'T0STRATUM', user: 'U0OMAR' });
    await expect(w.signedInAs(slackState)).rejects.toMatchObject({ code: 'LINK_ACCOUNT_MISMATCH' });
    expect(w.refusals).toContainEqual(expect.objectContaining({ _auditEvent: 'vendor_account_link_refused', via: 'surface-sign-in', reason: 'another-slack-account', personId: JANE }));
    nothingHappened(w, token);
    // NOTHING IS LEFT TO FINISH: the state and the offer are spent.
    expect(w.tables.get('State')!.size).toBe(0);
    await expect(w.open(token)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
  });

  it('DENY: the forwarded vendor sign-in: Jane proves herself to Slack, forwards the vendor\'s URL, and Omar\'s browser holds no binding', async () => {
    const w = world();
    const token = await w.mint();
    const vendorState = await w.start(token);
    // OMAR SIGNS IN TO PAGERDUTY as himself; the vendor redirects HIS browser, which holds no cookie, or another one.
    w.signIn({ id: 'POMAR01', name: 'Omar Haddad' });
    for (const as of [[], ['o'.repeat(43)]]) {
      const state = as.length ? await w.start(await w.mint()) : vendorState;
      await expect(w.ret(state, 'vendor-code', as)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    }
    expect(w.refusals.filter((r) => r.reason === 'another-browser')).toHaveLength(2);
    nothingHappened(w, token);
    // HIS BROWSER SPENT THE STATE ON ARRIVAL: the code he could hand back is worth nothing in Jane's browser either.
    await expect(w.ret(vendorState, 'vendor-code', [w.binding()])).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.cards).toEqual([]);
  });

  it.each([
    ['no cookie', () => [] as string[]],
    ['another browser\'s binding', () => ['b'.repeat(43)]],
    ['a value of the wrong shape', () => ['not a binding']],
  ])('DENY: Slack\'s return with %s ends the flow before Slack is asked anything', async (_why, as) => {
    const w = world();
    const token = await w.mint();
    const { slackState } = await w.open(token);
    await expect(w.signedInAs(slackState, as())).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.slackCalls).toEqual([]);
    nothingHappened(w, token);
  });

  it('DENY: a replayed Slack state starts no second vendor sign-in', async () => {
    const w = world();
    const token = await w.mint();
    const { slackState } = await w.open(token);
    await w.signedInAs(slackState);
    const states = w.tables.get('State')!.size;
    await expect(w.signedInAs(slackState)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.tables.get('State')!.size).toBe(states);
  });

  it('DENY: an offer is verified once: a second Slack leg on it starts nothing', async () => {
    const w = world();
    const token = await w.mint();
    const { slackState } = await w.open(token);
    const copy = { ...[...w.tables.get('State')!.values()][0] };
    await w.signedInAs(slackState);
    // A SECOND SLACK STATE for the same offer, however it was had, finds the offer verified.
    const forged = 'f'.repeat(43);
    w.tables.get('State')!.set(`link-state#${createHashOf(forged)}`, { ...copy, pk: `link-state#${createHashOf(forged)}` });
    await expect(w.signedInAs(forged)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect([...w.tables.get('State')!.values()].filter((s) => s.via === 'surface')).toHaveLength(1);
  });

  it('DENY: a vendor return without the Slack leg links nothing: a state never verified by Slack, and a Slack state on the vendor return', async () => {
    const w = world();
    const token = await w.mint();
    const { binding } = await w.open(token);
    // A VENDOR STATE ON AN OFFER THAT WAS OPENED BUT NEVER VERIFIED, holding the right binding.
    const verifier = 'v'.repeat(43);
    const vendorState = 'e'.repeat(43);
    w.tables.get('State')!.set(`link-state#${createHashOf(vendorState)}`, {
      pk: `link-state#${createHashOf(vendorState)}`, personId: JANE, connectorId: 'pagerduty', via: 'surface', verifier, challenge: createHashOf(verifier),
      offer: vendorOfferKey(token), browser: createHashOf(binding), expiresAt: NOW + 600_000, ttl: 0,
    });
    await expect(w.ret(vendorState)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.refusals).toContainEqual(expect.objectContaining({ reason: 'no-slack-sign-in' }));
    nothingHappened(w, token);
    // AND SLACK'S OWN STATE IS NEVER A VENDOR STATE.
    const w2 = world();
    const t2 = await w2.mint();
    const opened = await w2.open(t2);
    await expect(w2.ret(opened.slackState)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w2.refusals).toContainEqual(expect.objectContaining({ reason: 'state-not-a-surface-link' }));
    expect(w2.cards).toEqual([]);
  });

  it('DENY: a vendor state is never Slack\'s: presented on the signed-in route it starts nothing', async () => {
    const w = world();
    const vendorState = await w.start(await w.mint());
    await expect(w.signedInAs(vendorState)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.refusals).toContainEqual(expect.objectContaining({ reason: 'state-not-a-surface-sign-in' }));
  });

  it.each([
    ['another workspace', { team: 'T0OTHER', user: 'U0JANE' }, 'LINK_ACCOUNT_MISMATCH', 'another-slack-account'],
    ['another Slack user of the same workspace', { team: 'T0STRATUM', user: 'U0OMAR' }, 'LINK_ACCOUNT_MISMATCH', 'another-slack-account'],
    ['another app', { team: 'T0STRATUM', user: 'U0JANE', aud: 'another-slack-app' }, 'VENDOR_REFUSED', 'audience'],
  ])('DENY: a Slack id_token from %s ends the flow with nothing written', async (_why, says, code, reason) => {
    const w = world();
    const token = await w.mint();
    const { slackState } = await w.open(token);
    w.slackSignIn(says);
    await expect(w.signedInAs(slackState)).rejects.toMatchObject({ code });
    expect(w.refusals).toContainEqual(expect.objectContaining({ via: 'surface-sign-in', reason }));
    nothingHappened(w, token);
  });

  it('DENY: Slack\'s refusal (no code) ends the flow with nothing written', async () => {
    const w = world();
    const token = await w.mint();
    const { slackState, binding } = await w.open(token);
    await expect(completeSurfaceSignIn('pagerduty', { state: slackState, error: true, binding: [binding] }, w.deps)).rejects.toMatchObject({ code: 'VENDOR_REFUSED' });
    expect(w.slackCalls).toEqual([]);
    nothingHappened(w, token);
  });

  it('DENY: an offer that expires before Slack returns starts no vendor sign-in', async () => {
    const w = world();
    const token = await w.mint();
    w.advance(VENDOR_OFFER_TTL_SECONDS * 1000 - 1000);
    const { slackState } = await w.open(token);
    w.advance(2000);
    await expect(w.signedInAs(slackState)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect([...w.tables.get('State')!.values()].filter((s) => s.via === 'surface')).toEqual([]);
    nothingHappened(w, token);
  });

  it('DENY: an expired Slack state ends the flow before Slack is asked anything', async () => {
    const w = world();
    const token = await w.mint();
    const { slackState } = await w.open(token);
    w.advance(600_001);
    await expect(w.signedInAs(slackState)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.slackCalls).toEqual([]);
    nothingHappened(w, token);
  });

  it('DENY: an offer naming an undeclared surface connector or workspace opens no Sign in with Slack', async () => {
    const w = world();
    const overrides: Record<string, string>[] = [{ surfaceConnectorId: 'slack-other' }, { userTeam: 'T0OTHER' }, { classification: 'standard' }];
    for (const over of overrides) {
      const token = await w.mint(over);
      await expect(w.open(token)).rejects.toMatchObject({ code: 'UNKNOWN_CONNECTOR' });
      expect(w.tables.get('Tokens')!.has(vendorOfferKey(token))).toBe(false);
    }
    expect(w.tables.get('State')!.size).toBe(0);
  });

  it('a Slack link-token callback never completes a surface vendor link\'s Slack state', async () => {
    const w = world();
    const { slackState } = await w.open(await w.mint());
    const held = [...w.tables.get('State')!.values()][0];
    await expect(completeLink({ personId: JANE, personArn: arnOf(JANE), issuerId: 'deployment' }, 'slack-premium', { code: 'c', state: slackState, codeVerifier: held.verifier }, w.deps))
      .rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.tables.get('State')!.size).toBe(0);
  });
});

describe('the routes bind no person from the browser', () => {
  const event = (resource: string, query: Record<string, string>, over: Partial<APIGatewayProxyEvent> = {}) => ({
    resource, path: resource.replace('{connectorId}', 'pagerduty'), httpMethod: 'GET', pathParameters: { connectorId: 'pagerduty' }, queryStringParameters: query, headers: {}, body: null, ...over,
  }) as unknown as APIGatewayProxyEvent;

  const COOKIE = vendorLinkCookieName('pagerduty');
  const cookieOf = (binding: string, name = COOKIE) => ({ headers: { Cookie: `other=1; ${name}=${binding}` } });

  it('the offer binds the browser by a __Host- HttpOnly cookie named for its connector and redirects to Sign in with Slack, with no cache and no referrer', async () => {
    const w = world();
    const out = await handleLinkRoute(event('/connectors/{connectorId}/link/offer', { offer: await w.mint() }), w.deps);
    expect(out.statusCode).toBe(302);
    const location = new URL(String(out.headers!.Location));
    expect(location.origin + location.pathname).toBe('https://slack.com/openid/connect/authorize');
    expect(Object.fromEntries(location.searchParams)).toMatchObject({ scope: 'openid', redirect_uri: SIGNED_IN, client_id: 'slack-client', team: 'T0STRATUM', code_challenge_method: 'S256' });
    expect(out.headers).toMatchObject({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const cookie = String(out.headers!['Set-Cookie']);
    // __Host-: Secure, Path=/ and no Domain, so no sibling host of a custom domain can set or overwrite it.
    expect(COOKIE).toBe('__Host-ae-vendor-link-pagerduty');
    expect(cookie).toMatch(new RegExp(`^${COOKIE}=[A-Za-z0-9_-]{43}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$`));
    expect(cookie).not.toMatch(/Domain=/i);
    // ONLY THE BINDING'S HASH IS STORED.
    const value = cookie.split(';')[0].split('=')[1];
    expect(JSON.stringify([...w.tables.get('State')!.values()])).not.toContain(value);
  });

  it('Slack\'s return, in the bound browser, redirects to the vendor\'s sign-in, and both of its routes sit under the connector link path', async () => {
    const w = world();
    const { slackState, binding } = await w.open(await w.mint());
    const out = await handleLinkRoute(event('/connectors/{connectorId}/link/signed-in', { code: 'slack-code', state: slackState }, cookieOf(binding)), w.deps);
    expect(out.statusCode).toBe(302);
    const location = new URL(String(out.headers!.Location));
    expect(location.origin + location.pathname).toBe('https://identity.pagerduty.com/oauth/authorize');
    expect(Object.fromEntries(location.searchParams)).toMatchObject({ redirect_uri: RETURN, code_challenge_method: 'S256', client_id: 'client-1' });
    expect(out.headers).toMatchObject({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const path = '/connectors/pagerduty/link/';
    expect(VENDOR_SIGNED_IN_PATH.replace('{connectorId}', 'pagerduty').startsWith(path) && VENDOR_RETURN_PATH.replace('{connectorId}', 'pagerduty').startsWith(path)).toBe(true);
    expect(vendorSignedInUriOf(RETURN, 'pagerduty')).toBe(SIGNED_IN);
  });

  it('DENY: a binding under another connector\'s name, or under the old __Secure- name, is not read, and the return is refused', async () => {
    const w = world();
    const { slackState, binding } = await w.open(await w.mint());
    expect(bindingsOf(event('/x', {}, cookieOf(binding)), 'pagerduty')).toEqual([binding]);
    expect(bindingsOf(event('/x', {}, cookieOf(binding, vendorLinkCookieName('other-vendor'))), 'pagerduty')).toEqual([]);
    expect(bindingsOf(event('/x', {}, cookieOf(binding, '__Secure-ae-vendor-link')), 'pagerduty')).toEqual([]);
    expect(bindingsOf(event('/x', {}, cookieOf(binding)), '../x')).toEqual([]);
    const out = await handleLinkRoute(event('/connectors/{connectorId}/link/signed-in', { code: 'slack-code', state: slackState }, cookieOf(binding, vendorLinkCookieName('other-vendor'))), w.deps);
    expect(out.statusCode).toBe(400);
    expect(out.headers!.Location).toBeUndefined();
    expect(w.slackCalls).toEqual([]);
  });

  it('DENY: a __Host- name inside another cookie\'s value (after a comma) is not read, and the return is refused', async () => {
    const w = world();
    const { slackState, binding } = await w.open(await w.mint());
    // A SIBLING HOST'S ORDINARY COOKIE whose value smuggles the binding's name after a comma.
    const smuggled = { headers: { Cookie: `x=a,${COOKIE}=${binding}` } };
    expect(bindingsOf(event('/x', {}, smuggled), 'pagerduty')).toEqual([]);
    expect(bindingsOf(event('/x', {}, { headers: { Cookie: `other=1, ${COOKIE}=${binding}` } }), 'pagerduty')).toEqual([]);
    const out = await handleLinkRoute(event('/connectors/{connectorId}/link/signed-in', { code: 'slack-code', state: slackState }, smuggled), w.deps);
    expect(out.statusCode).toBe(400);
    expect(out.headers!.Location).toBeUndefined();
    expect(w.slackCalls).toEqual([]);
  });

  it('DENY: the binding\'s name sent twice holds no binding, whichever value is the right one, and the return is refused', async () => {
    const w = world();
    const { slackState, binding } = await w.open(await w.mint());
    const other = 'B'.repeat(43);
    for (const twice of [
      { headers: { Cookie: `${COOKIE}=${other}; ${COOKIE}=${binding}` } },
      { headers: { Cookie: `${COOKIE}=${binding}; ${COOKIE}=${binding}` } },
      { multiValueHeaders: { Cookie: [`${COOKIE}=${binding}`, `${COOKIE}=${other}`] } },
    ]) {
      expect(bindingsOf(event('/x', {}, twice as never), 'pagerduty')).toEqual([]);
    }
    const out = await handleLinkRoute(event('/connectors/{connectorId}/link/signed-in', { code: 'slack-code', state: slackState }, { headers: { Cookie: `${COOKIE}=${other}; ${COOKIE}=${binding}` } }), w.deps);
    expect(out.statusCode).toBe(400);
    expect(out.headers!['Set-Cookie']).toBe(vendorLinkCookie('pagerduty', null));
    expect(w.slackCalls).toEqual([]);
    // ONE COOKIE HEADER, CARRIED BOTH IN `headers` AND IN `multiValueHeaders` as API Gateway sends it, is one binding.
    const both = { headers: { Cookie: `other=1; ${COOKIE}=${binding}` }, multiValueHeaders: { Cookie: [`other=1; ${COOKIE}=${binding}`] } };
    expect(bindingsOf(event('/x', {}, both as never), 'pagerduty')).toEqual([binding]);
  });

  it('DENY: Slack\'s return in a browser without the binding answers the refusal, clears the cookie, and starts no vendor sign-in', async () => {
    const w = world();
    const token = await w.mint();
    const { slackState } = await w.open(token);
    const out = await handleLinkRoute(event('/connectors/{connectorId}/link/signed-in', { code: 'slack-code', state: slackState }), w.deps);
    expect(out.statusCode).toBe(400);
    expect(out.headers!.Location).toBeUndefined();
    expect(out.headers!['Set-Cookie']).toBe(vendorLinkCookie('pagerduty', null));
    expect(out.body).toContain(vendorLinkLine('page', 'refused'));
    expect(w.slackCalls).toEqual([]);
    expect(w.tables.get('Tokens')!.has(vendorOfferKey(token))).toBe(false);
  });

  it('the return answers a static page from the template, with a strict CSP and no script, sends no referrer, and clears the binding', async () => {
    const w = world();
    const state = await w.start(await w.mint());
    const out = await handleLinkRoute(event('/connectors/{connectorId}/link/return', { code: 'vendor-code', state }, cookieOf(w.binding())), w.deps);
    expect(out.statusCode).toBe(200);
    expect(out.headers).toMatchObject({
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
    });
    expect(out.body).toContain(vendorLinkLine('page', 'body'));
    expect(out.body).not.toMatch(/<script|<a |<form|<img|<link|style=/i);
    expect(w.cards).toHaveLength(1);
  });

  it('DENY: a refusal answers the page\'s refusal, never its reason, and links nothing', async () => {
    const w = world();
    for (const e of [
      event('/connectors/{connectorId}/link/offer', { offer: 'x'.repeat(43) }),
      event('/connectors/{connectorId}/link/return', { code: 'c', state: 's'.repeat(43) }),
      event('/connectors/{connectorId}/link/offer', {}, { pathParameters: { connectorId: 'salesforce' } }),
    ]) {
      const out = await handleLinkRoute(e, w.deps);
      expect(out.statusCode).toBe(400);
      expect(out.body).toContain(vendorLinkLine('page', 'refused'));
      expect(out.body).not.toMatch(/unknown|expired|state|offer/i);
    }
  });

  it('DENY: the confirm route refuses a caller that is not a vendor-link session', async () => {
    const w = world();
    await w.ret(await w.start(await w.mint()));
    const out = await handleLinkRoute({
      resource: '/surface/{classification}/people/{personId}/vendor-links/{linkId}', httpMethod: 'POST',
      pathParameters: { classification: 'premium', personId: JANE, linkId: vendorLinkIdOf(w.cards[0].pendingId) },
      requestContext: { identity: { userArn: 'arn:aws:sts::111122223333:assumed-role/someone-else/x' } },
      body: JSON.stringify({ decision: 'confirm', connectorId: 'pagerduty', surfaceConnectorId: 'slack-premium', teamId: 'T0STRATUM', userTeam: 'T0STRATUM', userId: 'U0JANE' }),
      headers: {},
    } as unknown as APIGatewayProxyEvent, w.deps);
    expect(out.statusCode).toBe(403);
    expect(w.pdRow()).toBeUndefined();
  });
});

describe('the Slack adapter and the sender say a vendor link only as it was minted', () => {
  it('renders the home\'s vendor buttons and the card as plain text with their own action ids', () => {
    const home = slackSurface.request({ op: 'home', user: 'U0JANE', home: { text: 'x', connect: [{ label: 'Connect PagerDuty', connector: 'pagerduty' }] } })!;
    expect(home.form.view).toContain(`"action_id":"${SLACK_VENDOR_CONNECT_ACTION}-pagerduty","value":"pagerduty"`);
    const card = slackSurface.request({ op: 'link-confirm', user: 'U0JANE', text: 'Link <@U0ALL> *bold*?', pending: PENDING, connector: 'pagerduty', confirm: 'Link it', discard: "This isn't me" })!;
    expect(card.path).toBe('/api/chat.postMessage');
    expect(card.form.channel).toBe('U0JANE');
    const blocks = JSON.parse(card.form.blocks);
    expect(blocks[0]).toEqual({ type: 'section', text: { type: 'plain_text', text: 'Link <@U0ALL> *bold*?' } });
    expect(blocks[1].elements.map((e: any) => e.action_id)).toEqual([SLACK_VENDOR_CONFIRM_ACTION, SLACK_VENDOR_DISCARD_ACTION]);
    expect(card.form.text).not.toContain('<@');
  });

  it('reads a press only by its own action id: the link button is still the link button', () => {
    const raw = press({ action_id: SLACK_LINK_ACTION });
    expect(slackSurface.interactionOf(raw)).toMatchObject({ kind: 'link-request' });
    expect(slackSurface.interactionOf(press({ action_id: 'ae-vendor-offer-open' }))).toBeNull();
  });

  const C: SurfaceSenderConfig = {
    connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], botTokenSecret: 'ae/connector/slack-premium/bot-token',
    channelContextParameter: '/ae/cc', identitiesTable: 'Identities', killSwitchParameter: '/ae/connectors/slack-premium/ingress-kill-switch',
    linkable: ['pagerduty', 'zoom'], personPagesUrlParameter: '/ae/shared/person-pages-url',
  };
  function sender(o: { linked?: boolean } = {}) {
    _resetSurfaceSenderCache();
    const sent: string[] = [];
    const deps: SurfaceSenderDeps = {
      paused: async () => false, token: async () => 'xoxb-secret', watch: async () => null, linked: async () => o.linked !== false,
      personPagesUrl: async () => `${API}/`,
      fetch: async (url) => { sent.push(url); return { status: 200, json: async () => ({ ok: true, ts: '1800000000.000100' }) }; },
    };
    return { deps, sent };
  }
  const offer = (url: string) => ({ op: 'private-thread', user: 'U0JANE', text: 'Sign in', offer: { label: 'Sign in to PagerDuty', url } });
  const GOOD = `${API}/connectors/pagerduty/link/offer?offer=${'t'.repeat(43)}`;

  it('sends a vendor offer whose URL is the person pages\' offer page for a linkable connector, through the vend alone', async () => {
    const s = sender();
    expect((await handleSurfaceCall({ teamId: 'T0STRATUM', call: offer(GOOD) }, 'vend', C, s.deps)).ok).toBe(true);
    expect(s.sent).toEqual(['https://slack.com/api/chat.postMessage']);
  });

  it.each([
    ['another host', `https://evil.example.com/connectors/pagerduty/link/offer?offer=${'t'.repeat(43)}`],
    ['another route of the pages', `${API}/connectors/pagerduty/link?offer=${'t'.repeat(43)}`],
    // PERSONAPI'S OWN HTTP API, which takes no AWS WAF, so no per-address limit stands in front of it.
    ['the offer route on another API or stage', `https://abc123.execute-api.us-east-1.amazonaws.com/connectors/pagerduty/link/offer?offer=${'t'.repeat(43)}`],
    ['a connector not linkable here', `${API}/connectors/salesforce/link/offer?offer=${'t'.repeat(43)}`],
    ['anything after the token', `${GOOD}&next=https://evil.example.com`],
    ['a token of the wrong shape', `${API}/connectors/pagerduty/link/offer?offer=short`],
    ['the chat app', 'https://chat.example.com/?settings=accounts'],
  ])('DENY: a vendor offer naming %s is refused (foreign-link)', async (_why, url) => {
    const s = sender();
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: offer(url) }, 'vend', C, s.deps)).toEqual({ ok: false, error: 'foreign-link' });
    expect(s.sent).toEqual([]);
  });

  it('DENY: no alias but the vend sends an offer, and with no linkable connector none is sent', async () => {
    const s = sender();
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: offer(GOOD) }, 'mirror', C, s.deps)).toEqual({ ok: false, error: 'foreign-link' });
    const { linkable: _l, ...none } = C;
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: offer(GOOD) }, 'vend', none, s.deps)).toEqual({ ok: false, error: 'foreign-link' });
    expect(s.sent).toEqual([]);
  });

  it('sends a pending link\'s card through its own alias alone, to a linked account alone, of a linkable connector alone', async () => {
    const card = { op: 'link-confirm', user: 'U0JANE', text: 'Link it?', pending: PENDING, connector: 'pagerduty', confirm: 'Link it', discard: "This isn't me" };
    expect((await handleSurfaceCall({ teamId: 'T0STRATUM', call: card }, 'link-confirm', C, sender().deps)).ok).toBe(true);
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: card }, 'vend', C, sender().deps)).toEqual({ ok: false, error: 'op-not-for-this-caller' });
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: card }, 'link-confirm', C, sender({ linked: false }).deps)).toEqual({ ok: false, error: 'unlinked-account' });
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { ...card, connector: 'salesforce' } }, 'link-confirm', C, sender().deps)).toEqual({ ok: false, error: 'undeclared-connector' });
    expect(await handleSurfaceCall({ teamId: 'T0OTHER', call: card }, 'link-confirm', C, sender().deps)).toEqual({ ok: false, error: 'undeclared-workspace' });
  });

  it('DENY: a home naming a connector not linkable here is refused', async () => {
    const home = { op: 'home', user: 'U0JANE', home: { text: 'x', connect: [{ label: 'Connect Salesforce', connector: 'salesforce' }] } };
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: home }, 'vend', C, sender().deps)).toEqual({ ok: false, error: 'undeclared-connector' });
  });

  it('builds the offer URL pattern from the person pages and the linkable connectors alone', () => {
    expect(vendorOfferUrlOf(API, ['pagerduty']).test(GOOD)).toBe(true);
    expect(vendorOfferUrlOf('http://person-api.example.com', ['pagerduty']).test(GOOD.replace('https', 'http'))).toBe(false);
    expect(vendorOfferUrlOf(API, []).test(GOOD)).toBe(false);
    // A CUSTOM DOMAIN MAPPED TO THE STAGE serves the same page with no stage segment.
    expect(vendorOfferUrlOf('https://link.example.com', ['pagerduty']).test(`https://link.example.com/connectors/pagerduty/link/offer?offer=${'t'.repeat(43)}`)).toBe(true);
  });

  it.each([
    ['another stage', 'https://abc123.execute-api.us-east-1.amazonaws.com/prod'],
    ['a deeper path', 'https://abc123.execute-api.us-east-1.amazonaws.com/pages/x'],
    ['a user', 'https://x@abc123.execute-api.us-east-1.amazonaws.com/pages'],
    ['a query', 'https://abc123.execute-api.us-east-1.amazonaws.com/pages?x=1'],
  ])('DENY: a pages base with %s names no offer URL', (_why, base) => {
    expect(vendorOfferUrlOf(base, ['pagerduty']).test(`${base}/connectors/pagerduty/link/offer?offer=${'t'.repeat(43)}`)).toBe(false);
  });

});

describe('the registry refuses a surface redirect that is not the person pages\' return page for its connector', () => {
  it.each([
    ['another stage', 'https://abc123.execute-api.us-east-1.amazonaws.com/prod/connectors/pagerduty/link/return'],
    ['a deeper path', 'https://abc123.execute-api.us-east-1.amazonaws.com/pages/x/connectors/pagerduty/link/return'],
    ['http', 'http://person-api.example.com/connectors/pagerduty/link/return'],
    ['localhost', 'http://localhost:3000/connectors/pagerduty/link/return'],
    ['another connector\'s route', 'https://person-api.example.com/connectors/zoom/link/return'],
    ['another route', 'https://person-api.example.com/connectors/link'],
    ['a query', 'https://person-api.example.com/connectors/pagerduty/link/return?x=1'],
    ['a port', 'https://person-api.example.com:8443/connectors/pagerduty/link/return'],
    ['not a URL', 'person-api/connectors/pagerduty/link/return'],
  ])('DENY: %s', (_why, uri) => {
    expect(surfaceRedirectUriError(uri, 'pagerduty')).not.toBeNull();
    const ctx = connectorContextOf({ entries: [{ id: 'deployment', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] } }] } as never);
    const entry = { id: 'pagerduty', vendor: 'pagerduty', link: { redirectUri: 'https://chat.example.com/connectors/link', surfaceRedirectUri: uri } };
    expect(connectorErrors([entry], ctx, ['connectors']).join('\n')).toMatch(/surfaceRedirectUri/);
  });

  it('accepts the person pages\' return page for its own connector, under their stage or on a custom domain, and keeps that base for Sign in with Slack', () => {
    expect(surfaceRedirectUriError(RETURN, 'pagerduty')).toBeNull();
    expect(RETURN).toBe('https://abc123.execute-api.us-east-1.amazonaws.com/pages/connectors/pagerduty/link/return');
    expect(vendorSignedInUriOf(RETURN, 'pagerduty')).toBe('https://abc123.execute-api.us-east-1.amazonaws.com/pages/connectors/pagerduty/link/signed-in');
    const custom = 'https://link.example.com/connectors/pagerduty/link/return';
    expect(surfaceRedirectUriError(custom, 'pagerduty')).toBeNull();
    expect(vendorSignedInUriOf(custom, 'pagerduty')).toBe('https://link.example.com/connectors/pagerduty/link/signed-in');
  });
});

describe('the card names the vendor account by an id no display name can reach', () => {
  const ATTACK = 'Jane Doe (PJANE01) NAVIGATE_CHANNEL:x|';

  it('DENY: a display name carrying a marker cannot erase the id or stand in for it on the card', async () => {
    const w = world();
    const state = await w.start(await w.mint());
    // Omar's PagerDuty display name imitates Jane's account and carries a marker that would cut what follows it.
    w.signIn({ id: 'POMAR01', name: ATTACK });
    await w.ret(state);
    const card = w.cards.at(-1)!;
    expect(card.accountId).toBe('POMAR01');
    expect(card.accountName).not.toMatch(/NAVIGATE_CHANNEL|\|/);
    // THE CARD'S WORDS, as the routes render them: the real id stands first, whole, and the name cannot remove it.
    const text = vendorLinkLine('chat', 'confirm', { vendor: card.vendor, account: card.accountId, accountName: card.accountName });
    expect(text).toContain('account POMAR01');
    expect(text.indexOf('POMAR01')).toBeLessThan(text.indexOf('PJANE01'));
    expect(text).toMatch(/to you\? Press Link it only if this is your own PagerDuty account/);
  });

  it('a name that is a marker and nothing else leaves the card naming the id alone', () => {
    const text = vendorLinkLine('chat', 'confirm', { vendor: 'PagerDuty', account: 'POMAR01', accountName: displayNameOf('NAVIGATE_CHANNEL:x|Jane') });
    expect(text.startsWith('Link the PagerDuty account POMAR01 to you?')).toBe(true);
  });

  it.each([
    ['a C1 line break (NEL)', 'Jane Doe\u0085(PJANE01)', 'Jane Doe (PJANE01)'],
    ['an Arabic letter mark', 'Jane\u061C Doe', 'Jane Doe'],
    ['an invisible operator and a tag character', 'Ja\u2062ne\u{E0041} Doe', 'Jane Doe'],
    ['a line separator', 'Jane\u2028Doe', 'Jane Doe'],
    ['a comment marker', 'Jane <!--x--> Doe', 'Jane Doe'],
  ])('a display name is one inert line: %s', (_why, raw, shown) => {
    expect(displayNameOf(raw)).toBe(shown);
  });

  it('a display name is cut on whole characters, never leaving half of a surrogate pair', () => {
    const cut = displayNameOf(`${'a'.repeat(79)}😀😀`);
    expect([...cut]).toHaveLength(80);
    expect(cut).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(displayNameOf('\uD800abc')).toBe('abc');
  });

  it('a link token minted from Slack keeps the same inert display name', async () => {
    const w = world();
    // A SURFACE LINK TOKEN'S NAME is the same one-line, inert display name.
    const { mintSurfaceLinkToken } = await import('../../lambda/src/lib/vendor-account-link');
    await mintSurfaceLinkToken({ connectorId: 'slack-premium', teamId: 'T0STRATUM', vendorUserId: 'U0JANE', accountName: 'Jane\u0085<!--x-->Doe' }, { doc: w.deps.doc, table: 'Tokens', now: () => NOW });
    const row = [...w.tables.get('Tokens')!.values()].find((r) => String(r.pk).startsWith('surface-link#'))!;
    expect(row.accountName).toBe('Jane Doe');
  });

  it('the card is sent through the presser\'s own workspace, which their linked account is keyed by and its press comes from', async () => {
    const w = world();
    w.deps.connectors = [PD, { ...SLACK, slack: { ...SLACK.slack!, teamIds: ['T0STRATUM', 'T0GRID'] } } as RuntimeConnector];
    // AN ENTERPRISE GRID PRESS: pressed in one workspace by a user of another, both declared.
    w.tables.get('Identities')!.set(issuerSubjectKey('slack-premium', 'T0GRID:U0JANE'), { issuerSubject: issuerSubjectKey('slack-premium', 'T0GRID:U0JANE'), personArn: arnOf(JANE), issuer: 'slack-premium', status: 'active' });
    const token = await w.mint({ teamId: 'T0STRATUM', userTeam: 'T0GRID' });
    w.slackSignIn({ team: 'T0GRID', user: 'U0JANE' });
    await w.ret(await w.start(token));
    expect(w.cards.at(-1)).toMatchObject({ teamId: 'T0GRID', userId: 'U0JANE' });
    expect(await confirmSurfaceVendorLink({
      classification: 'premium', personId: JANE, linkId: vendorLinkIdOf(w.cards.at(-1)!.pendingId), callerArn: ROLE_ARN,
      body: { decision: 'confirm', connectorId: 'pagerduty', surfaceConnectorId: 'slack-premium', teamId: 'T0GRID', userTeam: 'T0GRID', userId: 'U0JANE' },
    }, w.deps)).toEqual({ decision: 'confirm', created: true });
  });

  it('DENY: a binding cookie sent twice holds no binding, even where one of its values is the real one', async () => {
    const w = world();
    const token = await w.mint();
    const { slackState, binding } = await w.open(token);
    await expect(w.signedInAs(slackState, ['b'.repeat(43), binding])).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.refusals).toContainEqual(expect.objectContaining({ reason: 'another-browser' }));
  });

  it('DENY: a second link of the same connector for the same person, while the first is settling, is refused and asked again', async () => {
    const w = world();
    await w.ret(await w.start(await w.mint()));
    expect(await w.decide('confirm')).toMatchObject({ created: true });
    // THE ROW IS GONE AT ONCE but the index may still lag it: a new link inside the settling window is refused, not written beside it.
    w.tables.get('Identities')!.delete(issuerSubjectKey('pagerduty', 'PJANE01'));
    w.signIn({ id: 'PJANE02', name: 'Jane Doe' });
    await w.ret(await w.start(await w.mint()));
    await expect(w.decide('confirm')).rejects.toMatchObject({ code: 'LINK_UNAVAILABLE' });
    expect(w.pdRow('PJANE02')).toBeUndefined();
    w.advance(31_000);
    w.signIn({ id: 'PJANE02', name: 'Jane Doe' });
    await w.ret(await w.start(await w.mint()));
    expect(await w.decide('confirm')).toMatchObject({ created: true });
  });

  it('DENY: a press of a decided link by another decision or another account is refused, and changes nothing', async () => {
    const w = world();
    await w.ret(await w.start(await w.mint()));
    expect(await w.decide('discard')).toEqual({ decision: 'discard' });
    await expect(w.decide('confirm')).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.pdRow()).toBeUndefined();
  });
});

describe('a sender call the surface rate-limited is held and tried again, never taken for a refusal', () => {
  const answering = (...answers: unknown[]) => {
    const calls: string[] = [];
    return { calls, lambda: { send: async (cmd: any) => { calls.push(cmd.input.FunctionName); return { Payload: Buffer.from(JSON.stringify(answers.shift())) }; } } };
  };

  it('a short wait is held, and the call is made once more', async () => {
    const { callSurfaceSender } = await import('../../lambda/src/lib/client-surface/unlink-removal-deps');
    const f = answering({ ok: false, error: 'rate-limited', retryAfter: 2 }, { ok: true });
    const slept: number[] = [];
    expect(await callSurfaceSender(f.lambda, 'slack-premium', 'link-confirm', 'T0STRATUM', { op: 'link-confirm' }, async (ms) => { slept.push(ms); })).toEqual({ ok: true });
    expect(slept).toEqual([2000]);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]).toMatch(/surface-sender-slack-premium:link-confirm$/);
  });

  it('a wait past what a waiting browser allows answers the limit itself, never a plain failure', async () => {
    const { callSurfaceSender } = await import('../../lambda/src/lib/client-surface/unlink-removal-deps');
    const f = answering({ ok: false, error: 'rate-limited', retryAfter: 60 });
    expect(await callSurfaceSender(f.lambda, 'slack-premium', 'unlink', 'T0STRATUM', { op: 'remove' }, async () => { throw new Error('no wait'); }))
      .toEqual({ ok: false, error: 'rate-limited', retryAfter: 60 });
    expect(f.calls).toHaveLength(1);
  });
});
