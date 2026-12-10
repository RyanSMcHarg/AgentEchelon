/**
 * THE CONSOLE'S MEETING REQUESTS (`answer-meeting-requests`, DESIGN-MEETING-REQUESTS 3 and 4): the waiting and accepted requests,
 * an accept or decline of a waiting one, and a cancel or a move of either, and the free starts a move offers, asked of the meeting scheduler through its `console` alias, the one qualifier that lists and answers.
 *
 * An answer is a person's, from a console session, recorded under their id, at the revision they were shown; the scheduler
 * re-reads the calendar for an accept and is idempotent on the request.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { requireAdmin } from './lib/auth.js';
import { responder, originsFrom, requestOrigin, DEV_ORIGIN } from './lib/http-response.js';
import { withProfileRegistry } from '../../lib/profile-registry';

type Sender = { send(command: unknown): Promise<any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

const http = responder({ origin: { allow: originsFrom(process.env.ALLOWED_ORIGINS, DEV_ORIGIN) }, methods: 'GET,POST,OPTIONS' });
const ID = /^[0-9a-f-]{36}$/i;

export interface AdminMeetingRequestsDeps {
  lambda?: Sender;
  /** The scheduler's `console` alias, qualified. */
  scheduler?: string;
}

let defaultLambda: Sender | null = null;

function fieldOf(body: string | null | undefined, field: 'revision' | 'start'): string {
  try {
    const parsed = body ? JSON.parse(body) : null;
    return parsed && typeof parsed[field] === 'string' ? parsed[field] : '';
  } catch {
    return '';
  }
}

export async function handleAdminMeetingRequests(event: APIGatewayProxyEvent, d: AdminMeetingRequestsDeps = {}): Promise<APIGatewayProxyResult> {
  const origin = requestOrigin(event);
  if (event.httpMethod === 'OPTIONS') return http.empty(200, origin);
  const gate = await requireAdmin(event);
  if ('statusCode' in gate) return gate;
  const fn = d.scheduler ?? process.env.MEETING_SCHEDULER_CONSOLE ?? '';
  if (!fn) return http.respond(503, { error: 'meeting requests are not configured on this deployment', code: 'MEETINGS_UNAVAILABLE' }, origin);
  const path = event.resource || event.path || '';
  const decision = event.httpMethod !== 'POST' ? undefined : /\/accept$/.test(path) ? 'accept' : /\/decline$/.test(path) ? 'decline' : /\/cancel$/.test(path) ? 'cancel' : /\/move$/.test(path) ? 'move' : undefined;
  if (event.httpMethod === 'POST' && !decision) return http.respond(404, { error: 'not found' }, origin);
  const requestId = event.pathParameters?.requestId || '';
  const revision = decision ? fieldOf(event.body, 'revision') : '';
  // A MOVE NAMES ITS NEW START, which the scheduler checks is free on a fresh read.
  const start = decision === 'move' ? fieldOf(event.body, 'start') : '';
  if (decision) {
    if (!ID.test(requestId)) return http.respond(400, { error: 'requestId names one request', code: 'ANSWER_INVALID' }, origin);
    if (!gate.claims.personId) return http.respond(403, { error: 'an answer is made by a person, from a console session', code: 'NOT_A_PERSON' }, origin);
    if (!ID.test(revision)) return http.respond(400, { error: 'an answer names the revision of the request it was shown', code: 'ANSWER_INVALID' }, origin);
    if (decision === 'move' && !Number.isFinite(Date.parse(start))) return http.respond(400, { error: 'a move names its new start', code: 'ANSWER_INVALID' }, origin);
  }
  // THE OWNER'S FREE STARTS for a move: the same read the person's turn makes, for the length and days asked.
  const starts = event.httpMethod === 'GET' && /\/starts$/.test(path);
  const q = event.queryStringParameters ?? {};
  const payload = decision === 'cancel' ? { op: 'cancel', requestId, revision, actor: gate.claims.personId }
    : decision === 'move' ? { op: 'move', requestId, revision, start, actor: gate.claims.personId }
    : decision ? { op: 'answer', requestId, revision, decision, actor: gate.claims.personId }
    : starts ? { op: 'starts', length: Number(q.length), ...(q.from ? { from: q.from } : {}), ...(q.days ? { days: Number(q.days) } : {}) } : { op: 'list' };
  try {
    const invoked = await (d.lambda ?? (defaultLambda ??= new LambdaClient({}))).send(new InvokeCommand({
      FunctionName: fn, InvocationType: 'RequestResponse', Payload: new TextEncoder().encode(JSON.stringify(payload)),
    }));
    if (invoked?.FunctionError) throw new Error(String(invoked.FunctionError));
    const answer = JSON.parse(new TextDecoder().decode(invoked?.Payload)) as { status?: number; body?: unknown; code?: unknown };
    if (decision) {
      const code = (answer.body as { code?: unknown } | undefined)?.code;
      console.log(JSON.stringify({ _auditEvent: `admin_meeting_request_${decision}`, actor: gate.claims.actor, requestId, revision, status: answer.status, ...(typeof code === 'string' ? { code } : {}) }));
    }
    if (typeof answer.status !== 'number') return http.respond(502, { error: 'the scheduler did not answer', code: 'MEETINGS_UNAVAILABLE' }, origin);
    return http.respond(answer.status, answer.body ?? {}, origin);
  } catch (err) {
    console.error('[admin-meeting-requests] the scheduler could not answer', { name: (err as Error)?.name });
    return http.respond(503, { error: 'the meeting requests could not be read or answered', code: 'MEETINGS_UNAVAILABLE' }, origin);
  }
}

export const handler = withProfileRegistry((event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => handleAdminMeetingRequests(event));
