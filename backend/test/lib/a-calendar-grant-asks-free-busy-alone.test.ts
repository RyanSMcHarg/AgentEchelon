/**
 * A CALENDAR GRANT ASKS FOR FREE AND BUSY ALONE, AND A PERSON STARTS ONLY THEIR OWN (DESIGN-MEETING-REQUESTS 1, owner decisions 1 and 2).
 *
 * The `google-calendar` vendor's grant asks `calendar.freebusy` and an entry may name no other scope, so no token this platform holds
 * can read an event's details or write one. The grant is started on the person's own session (`POST /connectors/{id}/grant/start`):
 * the vendor's authorize URL carries the connector's client, a declared redirect URI, the client's S256 challenge and its state.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { connectorErrors, connectorRegistry, GOOGLE_FREEBUSY_SCOPE, VENDORS } from '../../lib/config/connectors';
import { grantAuthorizeUrl, startableGrants, type GrantDeps } from '../../lambda/src/lib/connector-grants';
import { handleGrantRoute } from '../../lambda/src/connector-grant-routes';
import { edgeContext } from '../helpers/edge-context';

const ctx = { issuers: [{ id: 'deployment', classifications: ['customer'] }], isConversational: (c: string) => c === 'customer', grantsFor: (c: string) => [c] };
const REDIRECT = 'https://chat.example.com/connectors/grant';
const CALENDAR = { id: 'owner-calendar', vendor: 'google-calendar', capabilities: ['actForPerson'], grants: { redirectUris: [REDIRECT] } };
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const STATE = 'state-0123456789abcdef';
const OWNER = '0192a000-0000-7000-8000-00000000000a';

const runtime = (entry: Record<string, unknown> = CALENDAR) => connectorRegistry([entry], ctx, ['connectors']).runtime();

describe('the vendor', () => {
  it('asks free and busy alone, offline, and is declared without a scope', () => {
    expect(VENDORS['google-calendar'].grants?.defaultScopes).toEqual([GOOGLE_FREEBUSY_SCOPE]);
    expect(connectorErrors([CALENDAR], ctx, ['connectors'])).toEqual([]);
    const [c] = runtime();
    expect(c.grants?.scopes).toEqual([GOOGLE_FREEBUSY_SCOPE]);
    expect(c.grants?.authorizeParams).toMatchObject({ access_type: 'offline', prompt: 'consent' });
  });

  it.each([
    ['the events scope', 'https://www.googleapis.com/auth/calendar.events'],
    ['the whole calendar', 'https://www.googleapis.com/auth/calendar'],
    ['read-only events', 'https://www.googleapis.com/auth/calendar.readonly'],
  ])('DENY: an entry naming %s is refused at synth', (_what, scope) => {
    const entry = { ...CALENDAR, grants: { redirectUris: [REDIRECT], scopes: [GOOGLE_FREEBUSY_SCOPE, scope] } };
    expect(connectorErrors([entry], ctx, ['connectors']).join('\n')).toMatch(/is not one a google-calendar grant may ask for/);
  });
});

describe('starting a grant', () => {
  it('builds the vendor request from the connector\'s client, the declared redirect, the challenge and the state', () => {
    const [c] = runtime();
    const url = new URL(grantAuthorizeUrl(c, { codeChallenge: CHALLENGE, state: STATE, redirectUri: REDIRECT }, 'client-1'));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false',
      response_type: 'code', client_id: 'client-1', redirect_uri: REDIRECT, scope: GOOGLE_FREEBUSY_SCOPE,
      code_challenge: CHALLENGE, code_challenge_method: 'S256', state: STATE,
    });
  });

  it.each([
    ['a redirect the connector does not declare', { redirectUri: 'https://evil.example.com/connectors/grant' }, /redirect URI is not one/],
    ['no S256 challenge', { codeChallenge: 'short' }, /S256 challenge/],
    ['no state', { state: '' }, /S256 challenge and a state/],
  ])('DENY: %s is refused', (_what, change, error) => {
    const [c] = runtime();
    expect(() => grantAuthorizeUrl(c, { codeChallenge: CHALLENGE, state: STATE, redirectUri: REDIRECT, ...change }, 'client-1')).toThrow(error);
  });

  it('offers only a connector whose vendor names an authorize URL', () => {
    const sf = connectorRegistry([{ id: 'crm', vendor: 'salesforce', capabilities: ['actForPerson'], grants: { redirectUris: [REDIRECT] } }], ctx, ['connectors']).runtime();
    expect(startableGrants([...runtime(), ...sf]).map((c) => c.id)).toEqual(['owner-calendar']);
  });
});

describe('the routes, on the person\'s own session', () => {
  const deps = (held: boolean): GrantDeps => ({
    doc: { send: async () => ({ Item: held ? { personId: OWNER, connectorId: 'owner-calendar', status: 'active' } : undefined }) },
    kms: { send: async () => ({}) },
    table: 't', keyArn: 'k', connectors: runtime(),
    oauthClient: async () => ({ clientId: 'client-1', clientSecret: 'never-sent' }),
  });
  const event = (method: string, resource: string, body?: unknown, connectorId?: string): APIGatewayProxyEvent => ({
    httpMethod: method, resource, path: resource, body: body === undefined ? null : JSON.stringify(body),
    pathParameters: connectorId ? { connectorId } : null, headers: {}, requestContext: { authorizer: edgeContext({ claims: { sub: 'subject-of-owner', token_use: 'id' }, personId: OWNER }) },
  } as unknown as APIGatewayProxyEvent);

  it('lists the grants the person may start, and whether they hold each', async () => {
    const out = await handleGrantRoute(event('GET', '/connectors/grants'), deps(true));
    expect(out.statusCode).toBe(200);
    expect(JSON.parse(out.body)).toEqual({ grants: [{ connectorId: 'owner-calendar', vendor: 'google-calendar', granted: true }] });
  });

  it('answers the authorize URL, and never the client secret', async () => {
    const out = await handleGrantRoute(event('POST', '/connectors/{connectorId}/grant/start', { codeChallenge: CHALLENGE, state: STATE, redirectUri: REDIRECT }, 'owner-calendar'), deps(false));
    expect(out.statusCode).toBe(200);
    expect(new URL(JSON.parse(out.body).authorizeUrl).searchParams.get('client_id')).toBe('client-1');
    expect(out.body).not.toContain('never-sent');
  });

  it('DENY: a start for a redirect the connector does not declare is refused', async () => {
    const out = await handleGrantRoute(event('POST', '/connectors/{connectorId}/grant/start', { codeChallenge: CHALLENGE, state: STATE, redirectUri: 'https://evil.example.com/x' }, 'owner-calendar'), deps(false));
    expect(out.statusCode).toBe(400);
  });
});
