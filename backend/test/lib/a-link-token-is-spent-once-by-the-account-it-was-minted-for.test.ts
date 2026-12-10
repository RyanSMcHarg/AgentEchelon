/**
 * A LINK TOKEN IS SPENT ONCE, BY THE ACCOUNT IT WAS MINTED FOR (integrated edition PLAN, Phase 4a item 3;
 * Sign in with Slack; PLAN 6.2 C9, C10, C15).
 *
 * A Slack account is linked from a link offer its person vend mints from a signed interaction. Opening the offer spends nothing: the
 * person's own pinned session reads it, confirms it, and signs in with Slack; the account written is the one Slack's verified
 * `id_token` names, and only where it is the one the offer was minted for. Against an in-memory token table, state table,
 * `Identities`, access log, and a fake Slack that signs its `id_token` with a real RSA key:
 *
 *  - the flow writes `<connector id>|<team id>:<user id>` for the session's person, with its record and its notice, and the offer is
 *    spent;
 *  - DENY: a victim who opens an attacker's offer signs in to Slack as themselves, so nothing is linked; a forwarded offer the same;
 *    reading or starting spends nothing; "This isn't me" discards; a state replayed, a state started by another AE session, a nonce
 *    or audience or issuer or key that is not this flow's, an expired `id_token`, a wrong PKCE verifier; an offer reused, expired,
 *    for another connector or an undeclared workspace; no pinned session;
 *  - the token is stored by its hash alone, and minting refuses an id of the wrong shape;
 *  - the stack: the token table, its read-and-take grant, the three offer routes and the Slack OAuth client's one holder exist only
 *    where a connector links by a link token.
 */
import { createHash, generateKeyPairSync, sign } from 'crypto';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import {
  SURFACE_LINK_TTL_SECONDS, completeLink, discardLinkToken, linksOf, mintSurfaceLinkToken, peekLinkToken, startSurfaceSignIn, surfaceLinkKey, unlink,
  type VendorLinkDeps,
} from '../../lambda/src/lib/vendor-account-link';
import { issuerSubjectKey } from '../../lambda/src/lib/person-identity';
import { surfaceLinkTableName, type RuntimeConnector } from '../../lib/config/connectors';
import { IdentityStack } from '../../lib/stacks/identity-stack';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
process.env.APP_INSTANCE_ARN = APP;
const JANE = '0192a000-0000-7000-8000-00000000000a';
const OMAR = '0192a000-0000-7000-8000-00000000000b';
const arnOf = (id: string) => `${APP}/user/${id}`;
const pinned = (id: string) => ({ personId: id, personArn: arnOf(id), issuerId: 'deployment' });
const REDIRECT = 'https://chat.example.com/connectors/link';
const SLACK: RuntimeConnector = {
  id: 'slack-premium', vendor: 'slack', capabilities: ['resolveParticipant'], subscribes: [], namespace: 'slack-premium',
  slack: { classification: 'premium', teamIds: ['T0STRATUM', 'T0PARTNER'], appIds: ['A0OPS'], signIn: { redirectUri: REDIRECT } },
} as RuntimeConnector;
const OTHER: RuntimeConnector = { ...SLACK, id: 'slack-standard', namespace: 'slack-standard', slack: { classification: 'standard', teamIds: ['T0STRATUM'], appIds: ['A0STD'], signIn: { redirectUri: REDIRECT } } } as RuntimeConnector;
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

// ── A FAKE SLACK that signs its id_token with a real key ───────────────────────────────────────────────────────────────
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const idTokenOf = (claims: Record<string, unknown>, o: { key?: typeof privateKey; kid?: string; alg?: string } = {}) => {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const head = enc({ alg: o.alg ?? 'RS256', kid: o.kid ?? 'k1', typ: 'JWT' });
  const body = enc(claims);
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), o.key ?? privateKey).toString('base64url')}`;
};

function world(slackSays: (nonce: string) => Record<string, unknown> = (nonce) => ({ team: 'T0STRATUM', user: 'U0JANE', nonce }), token: { key?: typeof privateKey; kid?: string } = {}) {
  const tables = new Map<string, Map<string, Record<string, unknown>>>([['Tokens', new Map()], ['State', new Map()], ['Identities', new Map()]]);
  const audit: Array<Record<string, unknown>> = [];
  const refusals: Array<Record<string, unknown>> = [];
  const notices: string[] = [];
  let now = Date.parse('2026-11-24T12:00:00Z');
  let nonceSeen = '';
  const cond = (name: string) => Object.assign(new Error(name), { name });
  const keyOf = (i: any) => i.Key?.pk ?? i.Key?.issuerSubject ?? i.Item?.pk ?? i.Item?.issuerSubject;
  const doc = {
    async send(cmd: any) {
      const n = cmd.constructor.name;
      const i = cmd.input;
      const table = tables.get(i.TableName)!;
      if (n === 'PutCommand') {
        if (i.ConditionExpression?.startsWith('attribute_not_exists') && table.has(keyOf(i))) throw cond('ConditionalCheckFailedException');
        table.set(keyOf(i), { ...i.Item });
        return {};
      }
      if (n === 'DeleteCommand') {
        const old = table.get(keyOf(i));
        if (i.ConditionExpression === 'personArn = :me' && old?.personArn !== i.ExpressionAttributeValues[':me']) throw cond('ConditionalCheckFailedException');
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
  const deps: VendorLinkDeps & { surfaceLinkTable: string } = {
    doc, stateTable: 'State', identitiesTable: 'Identities', surfaceLinkTable: 'Tokens', connectors: [SLACK, OTHER],
    oauthClient: async () => ({ clientId: 'slack-client', clientSecret: 'slack-secret' }),
    audit: async (line) => { audit.push(line); },
    refusal: async (line) => { refusals.push(line); },
    notifyLinked: async (p) => { notices.push(p.personId); },
    now: () => new Date(now),
    random: (() => { let i = 0; return (n: number) => Buffer.alloc(n, ++i); })(),
    fetch: async (url, init) => {
      if (url === 'https://slack.com/api/openid.connect.token') {
        const s = slackSays(nonceSeen);
        const claims = { iss: 'https://slack.com', aud: 'slack-client', exp: Math.floor(now / 1000) + 300, nonce: s.nonce, 'https://slack.com/user_id': s.user, 'https://slack.com/team_id': s.team, ...(s.extra as object) };
        return { ok: true, status: 200, json: async () => ({ ok: true, id_token: idTokenOf(claims, token) }) };
      }
      if (url === 'https://slack.com/openid/connect/keys') return { ok: true, status: 200, json: async () => ({ keys: [JWK] }) };
      throw new Error(`a call to an undeclared host: ${url} ${init.method}`);
    },
  };
  const mint = (account: Record<string, string> = { connectorId: 'slack-premium', teamId: 'T0STRATUM', vendorUserId: 'U0JANE', accountName: 'Jane Doe' }) =>
    mintSurfaceLinkToken(account as never, { doc, table: 'Tokens', now: () => now });
  /** Start a sign-in on an offer as `who`, and answer the state and the nonce Slack would be given. */
  const start = async (token: string, who = JANE, connectorId = 'slack-premium') => {
    const url = new URL((await startSurfaceSignIn(pinned(who), connectorId, { token, codeChallenge: CHALLENGE }, deps)).authorizeUrl);
    nonceSeen = url.searchParams.get('nonce')!;
    return { state: url.searchParams.get('state')!, nonce: nonceSeen, url };
  };
  const callback = (state: string, who = JANE, verifier = VERIFIER) => completeLink(pinned(who), 'slack-premium', { code: 'slack-code', state, codeVerifier: verifier }, deps);
  return { deps, tables, audit, refusals, notices, mint, start, callback, advance: (ms: number) => { now += ms; } };
}
const ROW = issuerSubjectKey('slack-premium', 'T0STRATUM:U0JANE');

describe('a link offer is linked only by the Slack account it was minted for', () => {
  it('reads the offer, signs in with Slack, and links the account Slack verified for the session\'s person, with its record and notice', async () => {
    const w = world();
    const { token } = await w.mint();
    expect(w.tables.get('Tokens')!.has(surfaceLinkKey(token))).toBe(true);
    expect(JSON.stringify([...w.tables.get('Tokens')!.entries()])).not.toContain(token);
    expect(await peekLinkToken(pinned(JANE), 'slack-premium', { token }, w.deps)).toMatchObject({ teamId: 'T0STRATUM', accountName: 'Jane Doe' });
    const { state, url } = await w.start(token);
    expect(url.origin + url.pathname).toBe('https://slack.com/openid/connect/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ scope: 'openid', client_id: 'slack-client', redirect_uri: REDIRECT, team: 'T0STRATUM', code_challenge: CHALLENGE, code_challenge_method: 'S256' });
    // Reading and starting spent nothing.
    expect(w.tables.get('Tokens')!.size).toBe(1);
    expect(await w.callback(state)).toEqual({ connectorId: 'slack-premium', created: true });
    expect(w.tables.get('Identities')!.get(ROW)).toMatchObject({ personArn: arnOf(JANE), issuer: 'slack-premium', status: 'active' });
    expect(w.audit).toEqual([expect.objectContaining({ _auditEvent: 'vendor_account_linked', personId: JANE, via: 'slack-sign-in' })]);
    expect(w.notices).toEqual([JANE]);
    expect(w.tables.get('Tokens')!.size).toBe(0);
  });

  it('DENY: a victim who opens an attacker\'s offer signs in to Slack as themselves, and nothing is linked', async () => {
    // Mallory's offer, opened by Jane: Slack says Jane's own Slack account signed in.
    const w = world((nonce) => ({ team: 'T0STRATUM', user: 'U0JANE', nonce }));
    const { token } = await w.mint({ connectorId: 'slack-premium', teamId: 'T0STRATUM', vendorUserId: 'U0MALLORY' });
    const { state } = await w.start(token);
    await expect(w.callback(state)).rejects.toMatchObject({ code: 'LINK_ACCOUNT_MISMATCH' });
    expect(w.tables.get('Identities')!.size).toBe(0);
    expect(w.refusals).toContainEqual(expect.objectContaining({ reason: 'another-slack-account' }));
    // The offer is spent all the same.
    expect(w.tables.get('Tokens')!.size).toBe(0);
  });

  it('DENY: a forwarded offer, completed by whoever received it, links nothing', async () => {
    // Jane's own offer forwarded to Omar, who signs in to Slack as himself.
    const w = world((nonce) => ({ team: 'T0STRATUM', user: 'U0OMAR', nonce }));
    const { token } = await w.mint();
    const { state } = await w.start(token, OMAR);
    await expect(w.callback(state, OMAR)).rejects.toMatchObject({ code: 'LINK_ACCOUNT_MISMATCH' });
    expect(w.tables.get('Identities')!.size).toBe(0);
  });

  it('DENY: the same Slack user of another workspace is not the account the offer was minted for', async () => {
    const w = world((nonce) => ({ team: 'T0PARTNER', user: 'U0JANE', nonce }));
    const { state } = await w.start((await w.mint()).token);
    await expect(w.callback(state)).rejects.toMatchObject({ code: 'LINK_ACCOUNT_MISMATCH' });
  });

  it('"This isn\'t me" discards the offer, and it cannot be started after', async () => {
    const w = world();
    const { token } = await w.mint();
    await discardLinkToken(pinned(JANE), 'slack-premium', { token }, w.deps);
    expect(w.tables.get('Tokens')!.size).toBe(0);
    await expect(w.start(token)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
  });

  it('DENY: a state replayed, and a state started by another AE session', async () => {
    const w = world();
    const { state } = await w.start((await w.mint()).token);
    await expect(w.callback(state, OMAR)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    // The state was taken by that attempt: Jane's own return finds nothing.
    await expect(w.callback(state)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.tables.get('Identities')!.size).toBe(0);
  });

  it.each([
    ['a nonce that is not this flow\'s', (n: string) => ({ team: 'T0STRATUM', user: 'U0JANE', nonce: `${n}x` }), {}],
    ['another audience', (n: string) => ({ team: 'T0STRATUM', user: 'U0JANE', nonce: n, extra: { aud: 'another-client' } }), {}],
    ['another issuer', (n: string) => ({ team: 'T0STRATUM', user: 'U0JANE', nonce: n, extra: { iss: 'https://evil.example' } }), {}],
    ['an expired id_token', (n: string) => ({ team: 'T0STRATUM', user: 'U0JANE', nonce: n, extra: { exp: 1 } }), {}],
    ['a key Slack did not publish', (n: string) => ({ team: 'T0STRATUM', user: 'U0JANE', nonce: n }), { key: other.privateKey }],
    ['an unknown key id', (n: string) => ({ team: 'T0STRATUM', user: 'U0JANE', nonce: n }), { kid: 'k9' }],
  ])('DENY: %s links nothing', async (_why, says, token) => {
    const w = world(says, token as never);
    const { state } = await w.start((await w.mint()).token);
    await expect(w.callback(state)).rejects.toMatchObject({ code: 'VENDOR_REFUSED' });
    expect(w.tables.get('Identities')!.size).toBe(0);
  });

  it('DENY: a wrong PKCE verifier links nothing', async () => {
    const w = world();
    const { state } = await w.start((await w.mint()).token);
    await expect(w.callback(state, JANE, 'w'.repeat(43))).rejects.toMatchObject({ code: 'LINK_VERIFIER_REFUSED' });
  });

  it('DENY: an offer expired, for another connector, of an undeclared workspace, malformed, or read with no pinned session', async () => {
    const w = world();
    const { token } = await w.mint();
    await expect(peekLinkToken(null, 'slack-premium', { token }, w.deps)).rejects.toMatchObject({ code: 'LINK_NOT_SIGNED_IN' });
    await expect(peekLinkToken(pinned(JANE), 'slack-standard', { token }, w.deps)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    await expect(peekLinkToken(pinned(JANE), 'slack-premium', { token: 'short' }, w.deps)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    const gone = await w.mint({ connectorId: 'slack-premium', teamId: 'T0GONE', vendorUserId: 'U0JANE' });
    await expect(peekLinkToken(pinned(JANE), 'slack-premium', { token: gone.token }, w.deps)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    w.advance(SURFACE_LINK_TTL_SECONDS * 1000);
    await expect(w.start(token)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
  });

  it('DENY: an account already another person\'s', async () => {
    const w = world();
    w.tables.get('Identities')!.set(ROW, { issuerSubject: ROW, personArn: arnOf(OMAR), issuer: 'slack-premium', status: 'active' });
    const { state } = await w.start((await w.mint()).token);
    await expect(w.callback(state)).rejects.toMatchObject({ code: 'ACCOUNT_ALREADY_LINKED' });
  });

  it('DENY: minting refuses an id of the wrong shape', async () => {
    const w = world();
    await expect(w.mint({ connectorId: 'slack-premium', teamId: 't0lower', vendorUserId: 'U0JANE' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('is listed, and unlinked with its record, as an OAuth link is', async () => {
    const w = world();
    const { state } = await w.start((await w.mint()).token);
    await w.callback(state);
    expect(await linksOf(pinned(JANE), w.deps)).toEqual([
      { connectorId: 'slack-premium', vendor: 'slack', linked: true }, { connectorId: 'slack-standard', vendor: 'slack', linked: false },
    ]);
    expect(await unlink(pinned(JANE), 'slack-premium', w.deps)).toBe(1);
    expect(w.audit.map((l) => l._auditEvent)).toEqual(['vendor_account_linked', 'vendor_account_unlinked']);
  });
});

describe('the stack', () => {
  const synth = (linking: RuntimeConnector[]) => {
    const app = new cdk.App({ context: { [BUNDLING_STACKS]: [] } });
    const stack = new IdentityStack(app, 'Identity', {
      env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: APP, linkingConnectors: linking,
    } as never);
    return Template.fromStack(stack);
  };

  it('holds the token table, its read-and-take grant and the Slack client only where a connector links by a link token', () => {
    const t = synth([SLACK]);
    t.hasResourceProperties('AWS::DynamoDB::Table', { TableName: surfaceLinkTableName('agent-echelon') });
    const policies = JSON.stringify(t.findResources('AWS::IAM::Policy'));
    expect(policies).toContain('ReadAndTakeALinkTokenOnce');
    expect(policies).toContain('slack-premium|*');
    // THE SLACK OAUTH CLIENT HAS ONE HOLDER, the link routes' role.
    expect(policies).toContain('connector/slack-premium/oauth-client');
    expect(policies).toContain('EachSurfaceSendersUnlinkAlone');
    const none = synth([]);
    expect(JSON.stringify(none.toJSON())).not.toContain('surface-link-tokens');
    expect(JSON.stringify(none.toJSON())).not.toContain('ReadAndTakeALinkTokenOnce');
  });
});
