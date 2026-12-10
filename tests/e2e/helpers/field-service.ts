/**
 * THE FIELD-SERVICE DEMO, AS ITS E2E SPECS REACH IT (demo/field-service/PLAN.md): the cast's logins, a visit opened by the
 * scheduling system's event on the deployment's own service bus, the two conversations that event opens (the customer's visit at
 * `shared`, the technician's workspace at `field`), and a person's own message or photo, sent with the credential the exchange
 * vended them, as the chat app sends it.
 *
 * EVERY PERSON IS NAMED BY THE RUN, never invented here: the cast secret (`provision-test-users -- --cast field-service-demo`, and
 * `--issuer customers` for the customer, recorded with the customer pool and app client they sign in with), or an environment
 * variable naming an AppInstanceUser ARN, or an Okta sign-in (`FIELD_SERVICE_TECH_USERNAME` and `_PASSWORD`). A value that is
 * absent is '' or undefined, and the spec that needs it skips naming it.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { expect } from '@playwright/test';
import { awsv } from './aws';
import { personUrl } from './api-urls';
import { postAs } from './person-session';
import { idTokenFor } from './person';
import { DEMO_SECRET_NAME } from './demo-credentials';
import { hasCredentialsSecret, readCredentialsSecret, type ProviderSignIn } from './test-credentials';
import type { VendedCredentials } from './admin-api';
import { STACK_PREFIX } from './stack-prefix';

const REGION = process.env.AWS_REGION || 'us-east-1';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const visitEvent = require('../../../backend/scripts/lib/service-visit-event.cjs') as {
  serviceEventBusName: (stackPrefix: string) => string;
  visitAssignedEntry: (a: { instance: string; visitId: string; assignee: string; customer: string; label?: string; eventBusName: string }) => Record<string, string>;
  visitStageEntry: (a: { instance: string; visitId: string; stage: string; fields?: Record<string, unknown>; eventBusName: string }) => Record<string, string>;
};
export { visitEvent };

/** The deployment's own service bus, where alone a visit event opens or reaches anything; the run's principal is a declared publisher. */
export const SERVICE_BUS = visitEvent.serviceEventBusName(STACK_PREFIX);

export const FIELD_SERVICE_RUN = process.env.FIELD_SERVICE_E2E === '1';
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The technician's Okta sign-in, from FIELD_SERVICE_TECH_USERNAME and FIELD_SERVICE_TECH_PASSWORD; undefined where either is absent. */
export function technicianSignIn(): ProviderSignIn | undefined {
  const username = process.env.FIELD_SERVICE_TECH_USERNAME || '';
  const password = process.env.FIELD_SERVICE_TECH_PASSWORD || '';
  return username && password ? { username, password } : undefined;
}

/** One cast login as `provision-test-users` records it; another issuer's person carries that issuer's pool and app client. */
export interface CastLogin {
  email: string; password: string; tier?: string; userArn?: string;
  issuer?: string; cognitoUserPoolId?: string; cognitoClientId?: string;
}
export interface FieldServiceCast {
  cognitoUserPoolId?: string; cognitoClientId?: string;
  dispatcher?: CastLogin; supportLead?: CastLogin; customer?: CastLogin;
}

/** The field-service cast, from the demo secret, or an empty one where the secret is absent. */
export async function fieldServiceCast(): Promise<FieldServiceCast> {
  if (!hasCredentialsSecret(DEMO_SECRET_NAME)) return {};
  try { return await readCredentialsSecret<FieldServiceCast>(DEMO_SECRET_NAME); } catch { return {}; }
}

/** The customer's ID token, signed in through the customer pool's own app client, which the cast recorded beside the login. */
export function customerIdToken(cast: FieldServiceCast): string {
  const c = cast.customer;
  if (!c?.cognitoClientId) throw new Error('the cast records no customer pool client: run provision-test-users -- --cast field-service-demo --issuer customers');
  return idTokenFor(c.email, c.password, c.cognitoClientId);
}

/** Put one event on the service bus as the run's principal, a declared publisher. */
export function putServiceEvent(entry: Record<string, string>): void {
  const file = path.join(os.tmpdir(), `fs-e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.json`);
  fs.writeFileSync(file, JSON.stringify([entry]));
  try {
    const r = awsv(['events', 'put-events', '--entries', `file://${file}`]);
    expect(r?.FailedEntryCount ?? 0, 'the service bus accepted the event').toBe(0);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/** A conversation's tags, as a map. */
export function tagsOf(channelArn: string): Record<string, string> {
  const r = awsv(['chime-sdk-messaging', 'list-tags-for-resource', '--resource-arn', channelArn]);
  return Object.fromEntries(((r?.Tags ?? []) as Array<{ Key: string; Value: string }>).map((t) => [t.Key, t.Value]));
}

/** The conversation named `name` at `classification` among `person`'s memberships, read as that person; '' while there is none. */
export function conversationOf(person: string, name: string, classification: string): string {
  const r = awsv(['chime-sdk-messaging', 'list-channel-memberships-for-app-instance-user', '--app-instance-user-arn', person, '--chime-bearer', person, '--max-results', '50']);
  const named = ((r?.ChannelMemberships ?? []) as Array<{ ChannelSummary?: { Name?: string; ChannelArn?: string } }>)
    .filter((m) => m.ChannelSummary?.Name === name).map((m) => m.ChannelSummary?.ChannelArn ?? '');
  return named.find((arn) => arn && tagsOf(arn).classification === classification) ?? '';
}

/** The members of a conversation, read as one of them. */
export function membersOf(channelArn: string, asArn: string): string[] {
  const r = awsv(['chime-sdk-messaging', 'list-channel-memberships', '--channel-arn', channelArn, '--chime-bearer', asArn, '--max-results', '50']);
  return ((r?.ChannelMemberships ?? []) as Array<{ Member?: { Arn?: string } }>).map((m) => m.Member?.Arn ?? '');
}

/** A message as a person reads it: its words, sender, the people it is targeted to, and its Metadata. */
export interface Read { id: string; content: string; sender: string; target: string[]; metadata: Record<string, any>; at: number }

/** The messages `person` reads in a conversation, oldest first. */
export function messagesAs(person: string, channelArn: string): Read[] {
  const r = awsv(['chime-sdk-messaging', 'list-channel-messages', '--channel-arn', channelArn, '--chime-bearer', person, '--sort-order', 'ASCENDING', '--max-results', '50']);
  return ((r?.ChannelMessages ?? []) as Array<Record<string, any>>).map((m) => {
    let metadata: Record<string, any> = {};
    try { metadata = JSON.parse(m.Metadata || '{}') ?? {}; } catch { metadata = {}; }
    return {
      id: m.MessageId ?? '', content: decodeURIComponent(m.Content ?? ''), sender: m.Sender?.Arn ?? '',
      target: ((m.Target ?? []) as Array<{ MemberArn?: string }>).map((t) => t.MemberArn ?? ''), metadata, at: Date.parse(m.CreatedTimestamp ?? '') || 0,
    };
  });
}

/** Wait until `read` satisfies `done`, or the deadline passes; returns the last value read. */
export async function waitUntil<T>(read: () => T, done: (v: T) => boolean, timeoutMs = 120_000, everyMs = 4_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  let v = read();
  while (!done(v) && Date.now() < until) { await sleep(everyMs); v = read(); }
  return v;
}

/** Messages an assistant posted, as `person` reads them. */
export const fromAssistants = (rows: Read[]): Read[] => rows.filter((m) => m.sender.includes('/bot/'));

/** The run owns what it opened: archived, so the next run's visit is the only one with its name. */
export function archiveOwned(...channelArns: string[]): void {
  for (const arn of channelArns.filter(Boolean)) {
    try { awsv(['chime-sdk-messaging', 'tag-resource', '--resource-arn', arn, '--tags', 'Key=archived,Value=true']); } catch { /* left for reset */ }
  }
}

/**
 * One visit's two conversations, opened by `visit.assigned` on the service bus: the customer's visit at `shared`, and the
 * technician's workspace at `field`, each found among the people's own memberships by the visit's label.
 */
export async function openVisit(a: { instance: string; visitId: string; label: string; assignee: string; customer: string; workspace?: boolean }): Promise<{ visit: string; workspace: string }> {
  putServiceEvent(visitEvent.visitAssignedEntry({ instance: a.instance, visitId: a.visitId, assignee: a.assignee, customer: a.customer, label: a.label, eventBusName: SERVICE_BUS }));
  const visit = await waitUntil(() => conversationOf(a.customer, a.label, 'shared'), Boolean, 180_000);
  const workspace = a.workspace ? await waitUntil(() => conversationOf(a.assignee, a.label, 'field'), Boolean, 180_000) : '';
  return { visit, workspace };
}

/** Put a stage of the visit on the service bus, as the scheduling system or a tracker would. */
export function putVisitStage(instance: string, visitId: string, stage: string, fields?: Record<string, unknown>): void {
  putServiceEvent(visitEvent.visitStageEntry({ instance, visitId, stage, ...(fields ? { fields } : {}), eventBusName: SERVICE_BUS }));
}

function asPerson(creds: VendedCredentials): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, MSYS_NO_PATHCONV: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
  delete env.AWS_PROFILE;
  env.AWS_ACCESS_KEY_ID = creds.accessKeyId ?? creds.AccessKeyId ?? '';
  env.AWS_SECRET_ACCESS_KEY = creds.secretAccessKey ?? creds.SecretAccessKey ?? '';
  env.AWS_SESSION_TOKEN = creds.sessionToken ?? creds.SessionToken ?? '';
  return env;
}

/**
 * An Amazon Chime SDK call made with a person's vended credential, bearing that person, as the chat app makes it. Returns the
 * answer, or the service's refusal, so a refusal is asserted rather than thrown.
 */
export function chimeAsPerson(creds: VendedCredentials, args: string[]): { ok: boolean; body?: any; error?: string } {
  try {
    const out = execFileSync('aws', ['chime-sdk-messaging', ...args, '--region', REGION, '--output', 'json'], { encoding: 'utf8', timeout: 60_000, env: asPerson(creds), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return { ok: true, body: out ? JSON.parse(out) : null };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    return { ok: false, error: String(e.stderr || e.message || err).slice(0, 400) };
  }
}

/** A person's own message, with optional Metadata, sent with their vended credential. */
export function sendAs(creds: VendedCredentials, channelArn: string, bearerArn: string, content: string, metadata?: Record<string, unknown>): { ok: boolean; error?: string } {
  return chimeAsPerson(creds, ['send-channel-message', '--channel-arn', channelArn, '--content', content, '--type', 'STANDARD', '--persistence', 'PERSISTENT', '--chime-bearer', bearerArn,
    ...(metadata ? ['--metadata', JSON.stringify(metadata)] : [])]);
}

const IMAGE_TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };

/**
 * A PHOTO POSTED AS THE PERSON'S OWN ATTACHMENT, the chat app's path: the presigner signs an upload under the person's own key in
 * the conversation, the file is posted to it, and the message carries the attachment in its Metadata.
 */
export async function postPhoto(a: { idToken: string; creds: VendedCredentials; channelArn: string; bearerArn: string; file: string; text: string }): Promise<{ fileKey: string }> {
  const name = path.basename(a.file);
  const fileType = IMAGE_TYPES[path.extname(name).toLowerCase()] ?? 'image/jpeg';
  const conversationId = a.channelArn.split('/channel/')[1] ?? '';
  const signed = await postAs(a.idToken, personUrl('/presigned-url'), { action: 'upload', fileName: name, fileType, conversationId });
  expect(signed.status, `the presigner signed the upload: ${JSON.stringify(signed.body).slice(0, 300)}`).toBe(200);
  const { uploadUrl, fileKey, fields } = signed.body as { uploadUrl: string; fileKey: string; fields?: Record<string, string> };
  const bytes = fs.readFileSync(a.file);
  let uploaded: Response;
  if (fields && typeof fields === 'object') {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    form.append('file', new Blob([bytes], { type: fileType }), name);
    uploaded = await fetch(uploadUrl, { method: 'POST', body: form });
  } else {
    uploaded = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': fileType }, body: bytes });
  }
  expect(uploaded.ok, `the photo was uploaded (${uploaded.status})`).toBe(true);
  const sent = sendAs(a.creds, a.channelArn, a.bearerArn, a.text, { attachment: { fileKey, name, size: bytes.length, type: fileType } });
  expect(sent.ok, `the photo's message was sent: ${sent.error ?? ''}`).toBe(true);
  return { fileKey };
}

/** The demo's staged photos (`demo/field-service/photos/README.md`), from FIELD_SERVICE_PHOTOS_DIR or the demo's own folder. */
export function stagedPhoto(file: string): string {
  const dir = process.env.FIELD_SERVICE_PHOTOS_DIR || path.join(__dirname, '..', '..', '..', 'demo', 'field-service', 'photos');
  const p = path.join(dir, file);
  return fs.existsSync(p) && fs.statSync(p).size > 0 ? p : '';
}
