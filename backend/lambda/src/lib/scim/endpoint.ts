/**
 * THE SCIM 2.0 RECEIVER (ADR-070 decision 0): `ANY /scim/v2/{issuer}/{proxy+}` on the person API, with no JWT authorizer, served by the
 * credential exchange (`credential-exchange.ts`) so `Identities` keeps its one writer, as the guest routes are. An identity
 * provider's provisioning pushes the people it assigns and the groups it is told to push; this verifies the request, answers it
 * through the protocol (`lib/scim/receiver.ts`) over the issuer's store (`lib/scim/store.ts`), and admits each person it creates.
 *
 *  - **Only a SCIM issuer is served:** the path's issuer must be a registry entry declaring `directory: 'scim'`. Any other is 404.
 *  - **The provider is verified by a bearer token it holds,** compared in constant time against `<instance>/idp/<issuer>/scim-token`,
 *    whose one holder this is. A missing or wrong token is 401 and nothing is read; a token that cannot be read refuses.
 *  - **A person is admitted as the credential exchange admits them** (`mintOrResolvePerson`), so they exist at assignment.
 *  - **A change is told as one event** on the default bus, `ae.directory` / `Directory groups changed`, naming the AgentEchelon
 *    groups the moved provider groups translate to, so each classification's group membership reconcile moves its rooms at once.
 */
import { createHash, timingSafeEqual, randomBytes } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { handleScimRequest, SCIM_MAX_BODY_BYTES, type ScimResponse } from './receiver.js';
import { dynamoScimStore } from './store.js';
import { trustedIssuers } from '../trusted-issuers.js';
import { mintOrResolvePerson, PersonNotActive } from '../person-identity.js';
import { isTranslation } from '../../../../lib/config/issuers';

export const DIRECTORY_EVENT_SOURCE = 'ae.directory';
export const DIRECTORY_GROUPS_CHANGED = 'Directory groups changed';
/** A token read once serves this long, so a rotated token takes effect within it. */
const TOKEN_CACHE_MS = 5 * 60_000;
const ISSUER_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const secrets = new SecretsManagerClient({});
const events = new EventBridgeClient({});
const tokens = new Map<string, { digest: Buffer; at: number }>();

const digest = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

/** The issuer's token, as a digest, read through its one secret. Throws when it cannot be read. */
async function tokenDigest(issuer: string): Promise<Buffer> {
  const hit = tokens.get(issuer);
  if (hit && Date.now() - hit.at < TOKEN_CACHE_MS) return hit.digest;
  const prefix = process.env.SCIM_TOKEN_PREFIX || '';
  const value = (await secrets.send(new GetSecretValueCommand({ SecretId: `${prefix}${issuer}/scim-token` }))).SecretString ?? '';
  if (value.length < 32) throw new Error('the SCIM token is shorter than 32 characters; refusing every request');
  const d = digest(value);
  tokens.set(issuer, { digest: d, at: Date.now() });
  return d;
}

/** Whether the request's bearer token is the issuer's, in constant time over digests of equal length. */
export function bearerMatches(header: string | undefined, expected: Buffer): boolean {
  const m = /^Bearer\s+(\S{1,512})$/i.exec(header ?? '');
  return !!m && timingSafeEqual(digest(m[1]), expected);
}

interface HttpEvent {
  /** Payload 1.0, as the exchange's integration sends it; 2.0's method is read too. */
  httpMethod?: string;
  requestContext?: { http?: { method?: string } };
  pathParameters?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined>;
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
}

const reply = (r: ScimResponse) => ({
  statusCode: r.status,
  headers: { 'Content-Type': 'application/scim+json', 'Cache-Control': 'no-store' },
  ...(r.body === undefined ? {} : { body: JSON.stringify(r.body) }),
});
const refused = (status: number, detail: string) => reply({ status, body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: String(status), detail } });

export async function scimRequest(event: HttpEvent) {
  const issuerId = event.pathParameters?.issuer ?? '';
  const entry = ISSUER_ID.test(issuerId) ? trustedIssuers().find((t) => t.id === issuerId && t.directory === 'scim') : undefined;
  if (!entry) return refused(404, 'no such SCIM endpoint');

  // VERIFIED BEFORE ANYTHING IS READ: no store, no admission, no event for a request without the provider's token.
  let expected: Buffer;
  try {
    expected = await tokenDigest(entry.id);
  } catch (err) {
    console.error('[scim][SecurityEvent] the SCIM token could not be read; refusing', { issuer: entry.id, err: (err as Error)?.name });
    return refused(503, 'the receiver cannot verify requests now');
  }
  const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  if (!bearerMatches(headers.authorization, expected)) {
    console.warn('[scim][SecurityEvent] a request without the provider\'s token was refused', { issuer: entry.id });
    return { ...refused(401, 'unauthorized'), headers: { 'Content-Type': 'application/scim+json', 'WWW-Authenticate': 'Bearer' } };
  }

  const raw = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '';
  if (Buffer.byteLength(raw, 'utf8') > SCIM_MAX_BODY_BYTES) return refused(413, 'the request is too large');
  let body: unknown;
  try {
    body = raw ? JSON.parse(raw) : undefined;
  } catch {
    return refused(400, 'the body is not JSON');
  }

  // THE PROVIDER GROUPS THAT HOLD MEMBERS, and what each translates to here.
  const map = 'groups' in entry.clearance && isTranslation(entry.clearance.groups) ? entry.clearance.groups.map : {};
  const translate = (groups: string[]): string[] => [...new Set(groups.flatMap((g) => {
    const to = (map as Record<string, string | string[]>)[g];
    return to === undefined ? [] : Array.isArray(to) ? to : [to];
  }))];
  const table = process.env.SCIM_TABLE || '';
  if (!table) return refused(503, 'the receiver has no store');

  const response = await handleScimRequest({
    method: (event.httpMethod ?? event.requestContext?.http?.method ?? 'GET').toUpperCase(),
    path: `/${event.pathParameters?.proxy ?? ''}`,
    query: event.queryStringParameters ?? {},
    body,
  }, {
    mapped: new Set(Object.keys(map)),
    store: dynamoScimStore(doc, table, entry.id),
    admit: async (subject, name) => {
      try {
        const p = await mintOrResolvePerson({ issuer: entry.id, subject, name }, { actor: `scim:${entry.id}` });
        console.log(JSON.stringify({ _auditEvent: 'scim_person_admitted', issuer: entry.id, personArn: p.personArn, created: p.created }));
      } catch (err) {
        if (err instanceof PersonNotActive) throw Object.assign(new Error('this person may not be admitted'), { scimStatus: 409 });
        throw err;
      }
    },
    changed: async ({ groups, subjects }) => {
      const aeGroups = translate(groups);
      if (!aeGroups.length && !subjects.length) return;
      await events.send(new PutEventsCommand({ Entries: [{
        Source: DIRECTORY_EVENT_SOURCE, DetailType: DIRECTORY_GROUPS_CHANGED,
        Detail: JSON.stringify({ issuer: entry.id, groups: aeGroups, subjects: subjects.slice(0, 200) }),
      }] }));
    },
    newGroupId: () => `g-${randomBytes(16).toString('hex')}`,
  }).catch((err: Error & { scimStatus?: number }) => {
    if (err.scimStatus) return { status: err.scimStatus, body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: String(err.scimStatus), detail: err.message } };
    throw err;
  });
  return reply(response);
}
