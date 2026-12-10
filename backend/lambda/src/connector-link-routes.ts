/**
 * A PERSON LINKS THEIR OWN VENDOR ACCOUNT (P-13), on `PersonApi` behind the edge authorizer, present only where a declared
 * connector declares `link` (`connectors-stack.ts`):
 *
 *   GET    /connectors/links                                                       the linkable connectors, and whether each is linked
 *   POST   /connectors/{connectorId}/link            { codeChallenge }             start: 200 { authorizeUrl, expiresAt }
 *   POST   /connectors/{connectorId}/link/callback   { code, state, codeVerifier } complete: 200 { linked: true }
 *   POST   /connectors/{connectorId}/link/token/peek    { token }                  what a link offer is for, unspent: 200 { teamId, accountName }
 *   POST   /connectors/{connectorId}/link/token/start   { token, codeChallenge }   confirmed: 200 { authorizeUrl } (Sign in with Slack)
 *   POST   /connectors/{connectorId}/link/token/discard { token }                  "This isn't me": 204
 *   DELETE /connectors/{connectorId}/link                                          unlink: 204
 *
 * The person is the caller the edge resolved from their own sign-in (`callerPerson`, source `edge`): never a console session, a
 * guest, a host assertion, or anything in the body. What each step checks is in `lib/vendor-account-link.ts`.
 *
 * A VENDOR ACCOUNT LINKED FROM A CLIENT SURFACE'S APP HOME (integrated edition PLAN, Phase 4b step 1), only where a client surface
 * connector and a connector declaring `link.surfaceRedirectUri` are both declared. No AgentEchelon session is in the browser, so these
 * routes bind no person from it:
 *
 *   GET  /connectors/{connectorId}/link/offer?offer=<token>   unauthenticated: the offer started once, the browser bound by a cookie,
 *                                                             302 to Sign in with Slack
 *   GET  /connectors/{connectorId}/link/signed-in             unauthenticated, Slack's redirect: the presser's own Slack account, in
 *                                                             the bound browser, then 302 to the vendor's sign-in
 *   GET  /connectors/{connectorId}/link/return                unauthenticated, the vendor's redirect, in the bound browser: a pending link and its card
 *                                                             on the surface; a static page that says to confirm there
 *   POST /surface/{classification}/people/{personId}/vendor-links/{linkId}
 *                                                             IAM, the classification's vendor-link role alone: confirm or discard
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { removeUnlinkedAccount } from './lib/client-surface/unlink-removal.js';
import { callSurfaceSender, unlinkRemovalDeps } from './lib/client-surface/unlink-removal-deps.js';
import {
  SURFACE_VENDOR_LINK_PATH, VENDOR_OFFER_PATH, VENDOR_OFFER_QUERY, VENDOR_RETURN_PATH, VENDOR_SIGNED_IN_PATH, runtimeConnectors,
} from '../../lib/config/connectors';
import { callerPerson } from './lib/auth.js';
import { originsFrom, requestOrigin, responder } from './lib/http-response.js';
import { recordAccess, recordRefusal } from './lib/access-log.js';
import { oauthClient } from './lib/connectors/secrets.js';
import {
  completeLink, completeSurfaceSignIn, completeSurfaceVendorLink, confirmSurfaceVendorLink, discardLinkToken, linksOf, peekLinkToken, startLink, startSurfaceSignIn,
  startSurfaceVendorLink, unlink, vendorLinkCookie, vendorLinkCookieName, VendorLinkRefused, type PinnedPerson, type VendorLinkDeps,
} from './lib/vendor-account-link.js';
import { templateLine } from './lib/message-lines.js';
import { shippedMessageTemplate } from './lib/shipped-message-templates.js';
import { escapeHtml } from './lib/notification.js';
import { invokeTransactionalMail } from './lib/transactional-mail.js';
// The deployment's set, read at runtime from the rows its stacks publish, before the handler runs.
import { withProfileRegistry } from '../../lib/profile-registry';

const http = responder({
  origin: { allow: originsFrom(process.env.ALLOWED_ORIGIN, '', { trim: true, dropEmpty: true }), fallback: '' },
  methods: 'GET,POST,DELETE,OPTIONS',
});

const MAX_BODY = 8192;

/** The pinned person: a person's own sign-in through the edge, resolved through an active `Identities` row. */
export async function pinnedPersonOf(event: APIGatewayProxyEvent): Promise<PinnedPerson | null> {
  const person = await callerPerson(event);
  if (!person || person.source !== 'edge' || !person.issuer || !person.personArn) return null;
  return { personId: person.personId, personArn: person.personArn, issuerId: person.issuer.id };
}

/** The shipped template a vendor link started from a client surface speaks from (ADR-062): never fixed English. */
const VENDOR_LINK_TEMPLATE = 'surface-vendor-link';
/** A line of it, in the form the route decided, with the vendor's name and the account where the line names them. */
export const vendorLinkLine = (section: 'chat' | 'page', form: string, values: Record<string, string> = {}): string => templateLine(VENDOR_LINK_TEMPLATE, {}, { section, form, values });

/**
 * THE PAGE THE VENDOR'S SIGN-IN RETURNS TO: static words from the template, no script, no style, no link, no form and no resource, under
 * a CSP that allows none of them, never framed, never cached and sending no referrer.
 */
export function vendorLinkPage(statusCode: number, form: 'body' | 'refused', setCookie?: string): APIGatewayProxyResult {
  const language = shippedMessageTemplate(VENDOR_LINK_TEMPLATE).language ?? 'en';
  const title = escapeHtml(vendorLinkLine('page', 'title'));
  const body = escapeHtml(vendorLinkLine('page', form));
  return {
    statusCode,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      ...(setCookie ? { 'Set-Cookie': setCookie } : {}),
    },
    body: `<!doctype html><html lang="${escapeHtml(language)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body><h1>${title}</h1><p>${body}</p></body></html>`,
  };
}

/** A sign-in, started: a redirect that is never cached and sends no referrer, the offer's token left behind, with the binding it sets. */
const redirectTo = (location: string, setCookie?: string): APIGatewayProxyResult => ({
  statusCode: 302,
  headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex', ...(setCookie ? { 'Set-Cookie': setCookie } : {}) },
  body: '',
});

/**
 * The one value the browser sent under this connector's binding cookie name, or none. The `Cookie` header's pairs are separated by `;`
 * alone (RFC 6265), so a comma is part of a value and a `__Host-` name inside another cookie's value is never read. A name the browser
 * sent more than once (a second cookie of that name from anywhere but `PersonApi`'s own host) holds no binding, and the flow ends. Each
 * `Cookie` header is read once: from `multiValueHeaders` where the event carries it, else from `headers`. None for a connector id of
 * another shape.
 */
export function bindingsOf(event: APIGatewayProxyEvent, connectorId: string): string[] {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(connectorId)) return [];
  const name = vendorLinkCookieName(connectorId);
  const multi: string[] = [];
  for (const [k, v] of Object.entries(event.multiValueHeaders ?? {})) if (k.toLowerCase() === 'cookie' && Array.isArray(v)) multi.push(...v.filter((x): x is string => typeof x === 'string'));
  const single: string[] = [];
  for (const [k, v] of Object.entries(event.headers ?? {})) if (k.toLowerCase() === 'cookie' && typeof v === 'string') single.push(v);
  const raw = multi.length ? multi : single;
  if (raw.length > 8) return [];
  const found: string[] = [];
  for (const header of raw) {
    for (const pair of header.split(';')) {
      const at = pair.indexOf('=');
      if (at > 0 && pair.slice(0, at).trim() === name) found.push(pair.slice(at + 1).trim());
    }
  }
  return found.length === 1 ? found : [];
}

/**
 * A POST'S BODY, the one parse every POST route here makes: one JSON object within `MAX_BODY`, or why not (its status and words), which
 * each route answers through its own responder.
 */
function bodyOf(event: APIGatewayProxyEvent): { body: Record<string, unknown> } | { status: 400 | 413; error: string } {
  if ((event.body?.length ?? 0) > MAX_BODY) return { status: 413, error: 'the body is too large' };
  try {
    const parsed = JSON.parse(event.body || '{}') as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return { body: parsed as Record<string, unknown> };
  } catch {
    return { status: 400, error: 'the body is not a JSON object' };
  }
}

/** One query value, a single short string, or undefined. */
const queryOf = (event: APIGatewayProxyEvent, name: string): string | undefined => {
  const v = event.queryStringParameters?.[name];
  return typeof v === 'string' && v.length <= 4096 ? v : undefined;
};

/**
 * THE ROUTES A CLIENT SURFACE'S VENDOR LINK TAKES, which bind no person from the browser: the offer's start and the vendor's return,
 * unauthenticated, each answering a static page or a redirect and never the reason it refused; and the IAM-authorized confirm route.
 * Undefined for any other route.
 */
async function handleSurfaceVendorRoute(event: APIGatewayProxyEvent, route: string, deps: VendorLinkDeps): Promise<APIGatewayProxyResult | undefined> {
  const connectorId = String(event.pathParameters?.connectorId || '');
  if (route === VENDOR_OFFER_PATH || route === VENDOR_SIGNED_IN_PATH || route === VENDOR_RETURN_PATH) {
    // THE BINDING IS CLEARED wherever the flow ends: on the vendor's return, and on any refusal.
    const clear = /^[a-z][a-z0-9-]{0,31}$/.test(connectorId) ? vendorLinkCookie(connectorId, null) : undefined;
    if (event.httpMethod !== 'GET') return vendorLinkPage(405, 'refused');
    const returned = { code: queryOf(event, 'code'), state: queryOf(event, 'state'), ...(event.queryStringParameters?.error !== undefined ? { error: true } : {}), binding: bindingsOf(event, connectorId) };
    try {
      if (route === VENDOR_OFFER_PATH) {
        // THE BROWSER THAT OPENED THE OFFER IS BOUND, and goes to Sign in with Slack first.
        const started = await startSurfaceVendorLink(connectorId, { offer: queryOf(event, VENDOR_OFFER_QUERY) }, deps);
        return redirectTo(started.authorizeUrl, vendorLinkCookie(started.connectorId, started.binding));
      }
      if (route === VENDOR_SIGNED_IN_PATH) return redirectTo((await completeSurfaceSignIn(connectorId, returned, deps)).authorizeUrl);
      await completeSurfaceVendorLink(connectorId, returned, deps);
      return vendorLinkPage(200, 'body', clear);
    } catch (err) {
      if (!(err instanceof VendorLinkRefused)) console.error('[connector-link-routes] a surface vendor link failed', { err: (err as Error)?.name });
      return vendorLinkPage(err instanceof VendorLinkRefused && err.status < 500 ? 400 : 503, 'refused', clear);
    }
  }
  if (route === SURFACE_VENDOR_LINK_PATH) {
    const json = (statusCode: number, body: Record<string, unknown>): APIGatewayProxyResult => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) });
    if (event.httpMethod !== 'POST') return json(405, { error: 'method not allowed' });
    const read = bodyOf(event);
    if ('error' in read) return json(read.status, { error: read.error, code: 'BAD_REQUEST' });
    const { body } = read;
    const p = event.pathParameters ?? {};
    const callerArn = String((event.requestContext as { identity?: { userArn?: string | null } } | undefined)?.identity?.userArn ?? '');
    try {
      const out = await confirmSurfaceVendorLink({ classification: String(p.classification ?? ''), personId: String(p.personId ?? ''), linkId: String(p.linkId ?? ''), callerArn, body }, deps);
      return json(200, { decision: out.decision, ...(out.created !== undefined ? { created: out.created } : {}) });
    } catch (err) {
      if (err instanceof VendorLinkRefused) return json(err.status, { error: err.message, code: err.code });
      throw err;
    }
  }
  return undefined;
}

export async function handleLinkRoute(event: APIGatewayProxyEvent, deps: VendorLinkDeps & { surfaceLinkTable?: string }): Promise<APIGatewayProxyResult> {
  // A CLIENT SURFACE'S VENDOR LINK binds no person from the browser, so its routes are decided before any sign-in is read.
  const surfaceRoute = await handleSurfaceVendorRoute(event, String(event.resource || ''), deps);
  if (surfaceRoute) return surfaceRoute;
  const origin = requestOrigin(event);
  const pinned = await pinnedPersonOf(event);
  if (!pinned) return http.error(401, 'a vendor account is linked only from your own sign-in', origin, 'LINK_NOT_SIGNED_IN');
  const connectorId = String(event.pathParameters?.connectorId || '');
  // The route the gateway matched (its template), or the path as a fallback: told apart by how it ends.
  const route = String(event.resource || event.path || '');
  const isLinks = /\/connectors\/links$/.test(route);
  const isCallback = /\/link\/callback$/.test(route);
  const tokenStep = /\/link\/token\/(peek|start|discard)$/.exec(route)?.[1];
  const isLink = !isCallback && !tokenStep && /\/link$/.test(route);
  try {
    if (event.httpMethod === 'GET' && isLinks) return http.respond(200, { connectors: await linksOf(pinned, deps) }, origin);
    if (event.httpMethod === 'DELETE' && isLink) {
      await unlink(pinned, connectorId, deps);
      return http.empty(204, origin);
    }
    if (event.httpMethod !== 'POST') return http.error(405, 'method not allowed', origin);
    const read = bodyOf(event);
    if ('error' in read) return http.error(read.status, read.error, origin, 'BAD_REQUEST');
    const { body } = read;
    if (isLink) return http.respond(200, await startLink(pinned, connectorId, body.codeChallenge, deps), origin);
    // A LINK OFFER IS NEVER SPENT BY OPENING IT: read, confirmed by the person, then completed by Sign in with Slack, or discarded.
    if (tokenStep === 'peek') return http.respond(200, await peekLinkToken(pinned, connectorId, { token: body.token }, deps), origin);
    if (tokenStep === 'start') return http.respond(200, await startSurfaceSignIn(pinned, connectorId, { token: body.token, codeChallenge: body.codeChallenge }, deps), origin);
    if (tokenStep === 'discard') {
      await discardLinkToken(pinned, connectorId, { token: body.token }, deps);
      return http.empty(204, origin);
    }
    if (isCallback) {
      await completeLink(pinned, connectorId, { code: body.code, state: body.state, codeVerifier: body.codeVerifier }, deps);
      return http.respond(200, { linked: true }, origin);
    }
    return http.error(404, 'no such route', origin);
  } catch (err) {
    if (err instanceof VendorLinkRefused) return http.error(err.status, err.message, origin, err.code);
    throw err;
  }
}

let defaults: (VendorLinkDeps & { surfaceLinkTable?: string }) | null = null;
function defaultDeps(): VendorLinkDeps & { surfaceLinkTable?: string } {
  if (defaults) return defaults;
  const region = process.env.AWS_REGION || 'us-east-1';
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const lambda = new LambdaClient({});
  defaults = {
    doc,
    stateTable: process.env.LINK_STATE_TABLE || '',
    surfaceLinkTable: process.env.SURFACE_LINK_TABLE || undefined,
    identitiesTable: process.env.IDENTITIES_TABLE || '',
    connectors: runtimeConnectors(process.env.CONNECTORS),
    oauthClient: (id) => oauthClient(id),
    audit: (line) => recordAccess(line, { doc }),
    refusal: (line) => recordRefusal(line, { doc }),
    // EVERY NEW LINK IS TOLD TO ITS PERSON, by a transactional email to the address on record, where notifications are declared.
    notifyLinked: (pinned, connector) => invokeTransactionalMail({ mail: 'account-linked', personArn: pinned.personArn, vendor: connector.vendor }),
    // AN UNLINKED CLIENT SURFACE ACCOUNT LEAVES THE PERSON'S BOUND CHANNELS AT ONCE.
    onUnlinked: (pinned, connector, subject) => removeUnlinkedAccount(pinned.personArn, connector.id, subject, unlinkRemovalDeps(doc, connector.slack?.classification ?? '')),
    resourcePrefix: process.env.CONNECTOR_SECRET_PREFIX || undefined,
    // A PENDING VENDOR LINK'S CARD, through the surface connector's sender's `link-confirm` alias alone, to the offer's account alone.
    // A RATE-LIMITED CARD is held for the surface's wait, within the browser's patience, and tried once more (`callSurfaceSender`).
    sendLinkConfirm: async (card) => {
      const answer = await callSurfaceSender(lambda, card.surfaceConnectorId, 'link-confirm', card.teamId, {
        op: 'link-confirm', user: card.userId, pending: card.pendingId, connector: card.connectorId,
        // THE ACCOUNT'S ID AND ITS DISPLAY NAME AS TWO VALUES, each cleaned by its own type: the name never reaches the id.
        text: vendorLinkLine('chat', 'confirm', { vendor: card.vendor, account: card.accountId, ...(card.accountName ? { accountName: card.accountName } : {}) }),
        confirm: vendorLinkLine('chat', 'linkIt'), discard: vendorLinkLine('chat', 'notMe'),
      });
      return answer.ok === true;
    },
  };
  return defaults;
}

export const handler = withProfileRegistry((event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => handleLinkRoute(event, defaultDeps()));
