/**
 * A CLASSIFICATION'S PHONE ENTRY (DESIGN-ASSISTANT-MEETINGS C.2.1, `pstn-audio`): the call flow (`lib/pstn-audio/call-flow.ts`)
 * on the services it runs on. The dispatcher, the SIP media application's endpoint, invokes it for each event of a call and
 * returns its answer.
 *
 * It acts in its own classification alone: the conversations it opens a meeting in are that classification's own conversations
 * of a person, started through that classification's run entry (`MEETING_RUN_FUNCTION`), and a caller is looked up in the one pool
 * the deployment names. It posts nothing and reads no message. A number is never logged, and never stored: the per-number limit
 * counts a keyed hash of it.
 *
 * THE LIMITS (`admit`, `release`) are rows of the deployment's shared abuse-controls table under the `pstn-` prefix, which is all
 * this function may touch there: calls a number made this hour, calls in progress, and minutes carried this hour; and an operator's
 * switch in SSM (`PSTN_BREAKER_PARAM`, value `open`) that refuses every call. A reading that fails refuses the call. A call that
 * ends without its HANGUP event keeps its place until the row expires, two hours on, which errs toward refusing.
 */
import { createHmac } from 'crypto';
import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { poolAdapter } from './lib/issuer-seams.js';
import { ChimeSDKMeetingsClient, CreateAttendeeCommand, DeleteAttendeeCommand, ListAttendeesCommand } from '@aws-sdk/client-chime-sdk-meetings';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { takeCall, type Callee, type CallFlowDeps, type CallLines, type SmaEvent, type SmaResponse } from './lib/pstn-audio/call-flow.js';
import { ownConversationArnOf } from './lib/visit-landing.js';
import { resolvePerson } from './lib/person-identity.js';
import { loadProfileRegistry } from '../../lib/profile-registry';
import { personIdFromArn, userArnFor } from './lib/person-arn.js';
import { chimeMessagingClient } from './lib/chime/clients.js';
import { relayMembership } from './lib/relayed-message.js';
import { personReaches } from './lib/email-clearance.js';
import { defaultDirectory } from './lib/membership-source.js';

const meetings = new ChimeSDKMeetingsClient({});
const lambda = new LambdaClient({});
const bus = new EventBridgeClient({});
const ddb = new DynamoDBClient({});
const ssm = new SSMClient({});
const messaging = chimeMessagingClient();

/** The limits a deployment declares (`pstnAudio.limits`), the shipped values as the defaults. */
export interface PstnLimits { callsPerNumberPerHour: number; concurrentCalls: number; callMinutesPerHour: number }
export const DEFAULT_PSTN_LIMITS: PstnLimits = { callsPerNumberPerHour: 5, concurrentCalls: 5, callMinutesPerHour: 60 };
/** Every row this function writes begins here (its IAM grant's `dynamodb:LeadingKeys`). */
export const PSTN_ROW_PREFIX = 'pstn-';
const ROW_TTL_SECONDS = 2 * 3600;
const hourOf = (at: number) => new Date(at).toISOString().slice(0, 13).replace(/[-T]/g, '');
/** A number as its row names it: a keyed hash, so the table never holds a number. */
const numberKey = (n: string | undefined, classification: string) => (n ? createHmac('sha256', `pstn-audio:${classification}`).update(n).digest('hex').slice(0, 32) : 'withheld');

async function add(pk: string, by: number): Promise<number> {
  const res = await ddb.send(new UpdateItemCommand({
    TableName: env('PSTN_ABUSE_TABLE'), Key: { pk: { S: pk } },
    UpdateExpression: 'ADD #c :by SET #t = :ttl', ExpressionAttributeNames: { '#c': 'count', '#t': 'ttl' },
    ExpressionAttributeValues: { ':by': { N: String(by) }, ':ttl': { N: String(Math.floor(Date.now() / 1000) + ROW_TTL_SECONDS) } },
    ReturnValues: 'UPDATED_NEW',
  }));
  return Number(res.Attributes?.count?.N ?? '0');
}

async function read(pk: string): Promise<number> {
  const res = await ddb.send(new GetItemCommand({ TableName: env('PSTN_ABUSE_TABLE'), Key: { pk: { S: pk } }, ConsistentRead: true }));
  return Number(res.Item?.count?.N ?? '0');
}

async function breakerOpen(): Promise<boolean> {
  try {
    const p = await ssm.send(new GetParameterCommand({ Name: env('PSTN_BREAKER_PARAM') }));
    return (p.Parameter?.Value ?? '').trim().toLowerCase() === 'open';
  } catch (err) {
    if ((err as Error).name === 'ParameterNotFound') return false;
    throw err;
  }
}

/** Whether a call may be taken now: undefined, or the limit that refuses it. Each reading that fails refuses. */
export async function admitCall(number: string | undefined, classification: string, limits: PstnLimits, now = Date.now()): Promise<string | undefined> {
  try {
    if (await breakerOpen()) return 'breaker-open';
    if (await read(`pstn-minutes#${classification}#${hourOf(now)}`) >= limits.callMinutesPerHour) return 'minutes';
    if (await add(`pstn-number#${classification}#${numberKey(number, classification)}#${hourOf(now)}`, 1) > limits.callsPerNumberPerHour) return 'number';
    if (await add(`pstn-live#${classification}`, 1) > limits.concurrentCalls) {
      await add(`pstn-live#${classification}`, -1).catch(() => undefined);
      return 'concurrent';
    }
    return undefined;
  } catch (err) {
    log('LIMITS_UNREADABLE', { error: (err as Error).name ?? 'Error' });
    return 'unreadable';
  }
}

/** An admitted call ended: its place given back, its minutes counted into the hour it ended in. */
export async function releaseCall(classification: string, minutes: number, now = Date.now()): Promise<void> {
  const live = await add(`pstn-live#${classification}`, -1);
  if (live < 0) await add(`pstn-live#${classification}`, -live);
  await add(`pstn-minutes#${classification}#${hourOf(now)}`, minutes);
}

/** Where a voicemail is told: the default bus, under the capability's own source. */
export const VOICEMAIL_SOURCE = 'agentechelon.pstn-audio';
export const VOICEMAIL_DETAIL_TYPE = 'voicemail-left';

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`pstn-audio: ${name} is not set`);
  return v;
};

const log = (code: string, fields: Record<string, string | number> = {}): void => {
  console.log(JSON.stringify({ pstnAudio: code, classification: process.env.PSTN_CLASSIFICATION, ...fields }));
};

/**
 * WHETHER A PERSON MAY BE TAKEN AS THE CALLER NOW (tenets P4, D3): a member of their own conversation, read bearing the
 * classification's relay as every path that acts for a person without their bearer reads it (`relayMembership`), and their
 * current clearance through each issuer they sign in with (`personReaches`). Nothing that cannot be read admits.
 */
export async function personReachesOwnConversation(
  personId: string, channelArn: string, classification: string,
  io: { membership?: typeof relayMembership; cleared?: (personArn: string) => Promise<string> } = {},
): Promise<'reaches' | 'not-a-member' | 'not-cleared' | 'unread'> {
  const personArn = userArnFor(env('APP_INSTANCE_ARN'), personId);
  try {
    const member = await (io.membership ?? relayMembership)(messaging, { channelArn, classification, memberArn: personArn });
    if (member === 'not-a-member') return 'not-a-member';
    if (member !== 'member') return 'unread';
  } catch {
    return 'unread';
  }
  const cleared = await (io.cleared ?? ((arn) => personReaches(defaultDirectory(), arn, classification)))(personArn).catch(() => 'clearance-unresolved');
  return cleared === 'cleared' ? 'reaches' : cleared === 'not-cleared' ? 'not-cleared' : 'unread';
}

/** The people whose verified number this is, in the callers' pool, as person ids with the name each is offered by. */
async function peopleWithNumber(number: string): Promise<Callee[]> {
  const pool = env('PSTN_CALLER_POOL');
  const issuer = env('PSTN_CALLER_ISSUER');
  // THROUGH THE POOL ADAPTER, the one place a pool is read (`clearance-has-one-provider-seam.test.ts`).
  const records = await poolAdapter(pool).byPhone(number);
  const out: Callee[] = [];
  for (const u of records) {
    const attr = (name: string) => u.attributes[name];
    // A NUMBER ON RECORD IS ONE THE POOL MARKS VERIFIED: an unverified number names nobody.
    // AND AN ACCOUNT THE POOL HAS DISABLED names nobody either: a person turned off is not reached by phone.
    if (!u.enabled || attr('phone_number') !== number || attr('phone_number_verified') !== 'true') continue;
    const sub = u.subject || attr('sub');
    const personArn = sub ? await resolvePerson(issuer, sub) : null;
    const personId = personIdFromArn(personArn);
    if (personId) out.push({ personId, name: attr('given_name') ?? attr('name') ?? '' });
  }
  return out;
}

export function liveDeps(): CallFlowDeps {
  const classification = env('PSTN_CLASSIFICATION');
  const limits: PstnLimits = { ...DEFAULT_PSTN_LIMITS, ...(process.env.PSTN_LIMITS ? JSON.parse(process.env.PSTN_LIMITS) as Partial<PstnLimits> : {}) };
  const callType = process.env.PSTN_CALL_CONVERSATION_TYPE;
  return {
    admit: (number) => admitCall(number, classification, limits),
    release: (minutes) => releaseCall(classification, minutes),
    // A CALLER NO NUMBER NAMES rings the answerer in a conversation of the declared phone-call type, opened by the classification's
    // typed creator for the type's one `owner` (`forRole`), named for the call from the deployment's own line.
    ...(callType ? {
      openCallConversation: async () => {
        const lines = JSON.parse(env('PSTN_LINES')) as CallLines & { unknownCaller?: string };
        const res = await lambda.send(new InvokeCommand({
          FunctionName: env('PSTN_TYPED_CREATOR'),
          Payload: Buffer.from(JSON.stringify({ detail: { conversationType: callType, forRole: 'owner', ...(lines.unknownCaller ? { topicLabel: lines.unknownCaller } : {}) } })),
        }));
        if (res.FunctionError) { log('CALL_CONVERSATION_FAILED', { error: res.FunctionError }); return undefined; }
        const out = JSON.parse(Buffer.from(res.Payload ?? new Uint8Array()).toString() || '{}') as { ok?: boolean; channelArn?: string };
        return out.ok && out.channelArn ? out.channelArn : undefined;
      },
    } : {}),
    lines: JSON.parse(env('PSTN_LINES')) as CallLines,
    ringSeconds: Number(env('PSTN_RING_SECONDS')),
    voicemailSeconds: Number(env('PSTN_VOICEMAIL_SECONDS')),
    voicemailBucket: env('PSTN_VOICEMAIL_BUCKET'),
    classification,
    answerer: env('PSTN_ANSWERER'),
    now: () => Date.now(),
    peopleWithNumber,
    reaches: (personId, channelArn) => personReachesOwnConversation(personId, channelArn, classification),
    ownConversationOf: (personId) => ownConversationArnOf(env('APP_INSTANCE_ARN'), classification, personId),
    startMeeting: async (channelArn, startedBy) => {
      const res = await lambda.send(new InvokeCommand({
        FunctionName: env('MEETING_RUN_FUNCTION'),
        Payload: Buffer.from(JSON.stringify({ channelArn, startedBy, ringSeconds: Number(env('PSTN_RING_SECONDS')) })),
      }));
      if (res.FunctionError) return { refused: 'RUN_FAILED' };
      const out = JSON.parse(Buffer.from(res.Payload ?? new Uint8Array()).toString() || '{}') as { ok?: boolean; code?: string; meetingId?: string; meetingConversationArn?: string };
      return out.ok && out.meetingId ? { meetingId: out.meetingId, meetingConversationArn: out.meetingConversationArn ?? '' } : { refused: out.code ?? 'REFUSED' };
    },
    attend: async (meetingId, externalId) => {
      const res = await meetings.send(new CreateAttendeeCommand({ MeetingId: meetingId, ExternalUserId: externalId }));
      if (!res.Attendee?.AttendeeId || !res.Attendee.JoinToken) throw new Error('no attendee');
      return { attendeeId: res.Attendee.AttendeeId, joinToken: res.Attendee.JoinToken };
    },
    attendees: async (meetingId) => {
      const ids: string[] = [];
      let NextToken: string | undefined;
      do {
        const res = await meetings.send(new ListAttendeesCommand({ MeetingId: meetingId, NextToken }));
        for (const a of res.Attendees ?? []) if (a.ExternalUserId) ids.push(a.ExternalUserId);
        NextToken = res.NextToken;
      } while (NextToken);
      return ids;
    },
    leave: async (meetingId, attendeeId) => {
      await meetings.send(new DeleteAttendeeCommand({ MeetingId: meetingId, AttendeeId: attendeeId }));
    },
    voicemailLeft: async (v) => {
      await bus.send(new PutEventsCommand({
        Entries: [{
          Source: VOICEMAIL_SOURCE, DetailType: VOICEMAIL_DETAIL_TYPE,
          Detail: JSON.stringify({ classification, bucket: env('PSTN_VOICEMAIL_BUCKET'), ...v }),
        }],
      }));
    },
    log,
  };
}

export async function handler(event: SmaEvent): Promise<SmaResponse> {
  // The call reads the classification registry (the caller's conversation, its type), so it is loaded before the first read.
  await loadProfileRegistry();
  return takeCall(event, liveDeps());
}
