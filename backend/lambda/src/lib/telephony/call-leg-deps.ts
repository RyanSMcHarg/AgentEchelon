/**
 * THE CALL RECEIVERS' DEPLOYED DEPENDENCIES (\`call-legs.ts\`), from \`TWILIO_ROUTES\`, the same configuration the \`sms\` receiver
 * reads: the connector's classification and pool, the salt, a leg's watch item read by its key, the leg's consent and release
 * through the conversation store's own helpers, the conversation's liveness and membership, and the one send as the
 * classification's relay. Absent configuration builds nothing, and the call kinds are refused after verification.
 */
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { chimeMessagingClient } from '../chime/clients.js';
import { readSecret } from '../guest-abuse.js';
import { templateLine } from '../message-lines.js';
import { postRelayed, relayMembership } from '../relayed-message.js';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { addWatchedRef, claimRefWatch, claimRefWatchOnce, consentToRefWatch, refWatchOf, releaseRefWatch } from '../channel-context-client.js';
import { relaysOf } from '../../../../lib/config/conversation-types';
import { CALL_ROUTE_ROW_ATTRIBUTES } from '../../../../lib/config/connectors';
import { MAX_WATCHED_REFS } from '../../../../lib/config/event-openers';
import { defaultDirectory, type Directory } from '../membership-source.js';
import { personReaches } from '../email-clearance.js';
import { mayNotify, readNoticePreferences, type NoticePreferences } from '../notice-preferences.js';
import { closedToTelephony, roomReleasedKey } from './route-liveness.js';
import { smsFanOutConfigFromEnv } from './sms-fan-out.js';
import { CALL_LEG_KIND, numberHash } from './telephony-keys.js';
import type { CallLegDeps, CallRecordDeps, InboundCallDeps, PlaceCallDeps, VoicemailDeps } from './call-legs.js';
import type { HeldCallDeps } from './held-calls.js';
import { resolveSmsRoute } from './sms-routes.js';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { sendChannelMessage } from '../chime/send.js';
import { transcriberArnFor, turnMetadata } from '../meeting-transcriber.js';
import { callTranscriptArnOf } from '../transcript-conversation.js';
import { CALL_RECORD_ALIAS, type CallRecordRequest } from '../call-record-callers.js';
import { S3Client } from '@aws-sdk/client-s3';
import { putPersonFile } from '../conversation-files.js';
import { personIdFromArn } from '../person-arn.js';
import { conferenceMutes, deleteRecording, endCall, fetchRecording, muteParticipant, redirectCall, sayAndHangUpCall, twilioAccountOf, type TwilioAccount } from './twilio-rest.js';
import { conferenceNameOf } from './call-legs.js';
import { readChannelContext } from '../channel-context-client.js';
import { callLimitGate, callLimitsOf, watchedLiveLegs, type CallLimitConfig, type CallLimitGate } from './call-limits.js';
import { liveCallSids } from './twilio-rest.js';
import { refWatchKey } from '../event-workflow.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DeliveryTaken, laterStackParameter, takeOnce } from '../guest-abuse.js';
import { stepUpDepsFromConfig } from './sms-receiver-deps.js';
import type { CallStepUpDeps } from './call-legs.js';

/**
 * A CALL'S ONE-TIME CODE AS DEPLOYED: the same rows, number on record and send as a text's (`stepUpDepsFromConfig`), with the call's
 * own lines from the `step-up-code` template: its `call` text and what the caller hears.
 */
function callStepUpDeps(c: Parameters<typeof stepUpDepsFromConfig>[0], secrets: SecretsManagerClient): CallStepUpDeps | undefined {
  const sms = stepUpDepsFromConfig(c, { secrets, ssm: (ssm ??= new SSMClient({})), doc: (limitDoc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}))) });
  if (!sms) return undefined;
  return {
    store: sms.store,
    numberOnRecord: sms.numberOnRecord,
    send: sms.send,
    codeText: (code) => templateLine('step-up-code', {}, { form: 'call', values: { code } }),
    prompt: (form) => templateLine('step-up-code', {}, { form }),
  };
}

/** The rendered line of each name a call speaks or posts: a template, or one of its sections. */
export function callLine(name: Parameters<CallLegDeps['line']>[0]): string {
  const [template, form] = name.split('.');
  return templateLine(template, {}, form ? { form } : {});
}

/**
 * LEAVING A VOICEMAIL, from `TWILIO_ROUTES` (FR6): the caller's leg answered anew through the connector's REST call, the recording
 * read from the account by its id, kept in the attachments bucket under the caller's own upload prefix of the conversation
 * (`personUploadsPrefix`, keyed by the classification), posted by the relay with its file, and deleted from the account.
 */
function voicemailDeps(
  c: { accountSid?: string; authTokenSecret?: string; attachmentsBucketArn?: string },
  classification: string,
  secret: (id: string) => Promise<string>,
  messaging: { send(command: unknown): Promise<any> },
): VoicemailDeps | undefined {
  const bucket = (c.attachmentsBucketArn ?? '').replace(/^arn:aws[a-z-]*:s3:::/, '');
  if (!c.accountSid || !c.authTokenSecret || !bucket || bucket.includes('/')) return undefined;
  const accountSid = c.accountSid;
  const authTokenSecret = c.authTokenSecret;
  const account = async (): Promise<TwilioAccount> => ({ accountSid, authToken: await secret(authTokenSecret) });
  let s3: S3Client | undefined;
  return {
    redirect: async (callSid, twiml) => { await redirectCall(await account(), callSid, twiml); return true; },
    fetch: async (recordingSid) => fetchRecording(await account(), recordingSid),
    store: async ({ room, memberArn, recordingSid, bytes }) => {
      const name = `voicemail-${recordingSid}.mp3`;
      const fileKey = await putPersonFile((s3 ??= new S3Client({})), {
        bucket, classification, conversationId: room.split('/channel/')[1] ?? '', personId: personIdFromArn(memberArn) ?? '',
        fileName: name, body: bytes, contentType: 'audio/mpeg',
      });
      return fileKey ? { fileKey, name, size: bytes.byteLength, type: 'audio/mpeg' } : null;
    },
    postFile: async (a) => {
      await postRelayed(messaging, { channelArn: a.room, classification, memberArn: a.memberArn, via: 'call', text: a.text, requestToken: a.requestToken, attachment: a.attachment });
    },
    discard: async (recordingSid) => deleteRecording(await account(), recordingSid),
  };
}

let lambdaClient: LambdaClient | undefined;
let ssm: SSMClient | undefined;

/**
 * THE CALL'S RECORD, from `TWILIO_ROUTES` (DESIGN-TELEPHONY section 4): a line posted into the call's transcript conversation
 * bearing the classification's transcriber, with the transcript marker naming the member and the call; and the router of the
 * classification asked through its `call-record` alias, the one path this function may invoke it by, found by the router's
 * own published ARN. Absent the parameter, nothing is asked and a call's lines are posted nowhere.
 */
export function callRecordDeps(
  c: { appInstanceArn: string; classification: string; routerArnParameter?: string },
  messaging: { send(command: unknown): Promise<any> },
): CallRecordDeps | undefined {
  if (!c.routerArnParameter) return undefined;
  const parameter = c.routerArnParameter;
  const bearer = transcriberArnFor(c.appInstanceArn, c.classification);
  let routerArn = '';
  const router = async (): Promise<string> => {
    if (routerArn) return routerArn;
    const out = await (ssm ??= new SSMClient({})).send(new GetParameterCommand({ Name: parameter }));
    const arn = (out.Parameter?.Value ?? '').trim();
    if (!/^arn:aws[a-z-]*:lambda:[^:]+:\d{12}:function:[A-Za-z0-9_-]+$/.test(arn)) throw new Error('the router\'s published ARN is not a function');
    return (routerArn = arn);
  };
  return {
    line: async (a) => {
      const speaker = personIdFromArn(a.memberArn);
      if (!speaker) return false;
      try {
        await sendChannelMessage(messaging as never, {
          ChannelArn: callTranscriptArnOf(a.room, a.callId),
          ChimeBearer: bearer,
          Content: encodeURIComponent(a.text),
          Metadata: turnMetadata({ speaker, at: a.at, text: a.text, resultIds: [] }, a.callId),
          ClientRequestToken: a.requestToken,
        });
        return true;
      } catch (err) {
        console.warn('[call-legs] a line was not taken by the call\'s transcript conversation', { err: (err as Error).name });
        return false;
      }
    },
    ask: async (a) => {
      const request: CallRecordRequest = { aeCall: { event: a.event, room: a.room, callId: a.callId } };
      const res = await (lambdaClient ??= new LambdaClient({})).send(new InvokeCommand({
        FunctionName: `${await router()}:${CALL_RECORD_ALIAS}`,
        InvocationType: a.wait ? 'RequestResponse' : 'Event',
        Payload: Buffer.from(JSON.stringify(request)),
      }));
      if (!a.wait) return true;
      if (res.FunctionError || !res.Payload) return false;
      return (JSON.parse(Buffer.from(res.Payload).toString('utf8')) as { ok?: boolean })?.ok === true;
    },
  };
}

/**
 * A LEG'S HANG-UP FOR CONVERSATION MANAGEMENT (`releaseTelephonyKeys`), from `TWILIO_HANGUP`: the account of the twilio
 * connector that carries this classification's calls, and its auth token read at the hang-up. Undefined where no connector
 * carries the classification's calls.
 */
/**
 * A HOST'S CONTROL OF A PHONE PARTICIPANT ON CONVERSATION MANAGEMENT (`call-host-controls.ts`), from `TWILIO_HANGUP`: the leg muted
 * in the conversation's conference, named from the conversation with the connector's salt, through the account's REST call.
 */
export function legMuteFromEnv(classification: string, env: NodeJS.ProcessEnv = process.env): ((room: string, callSid: string, muted: boolean) => Promise<void>) | undefined {
  const c = hangUpConfigOf(classification, env);
  if (!c?.saltSecret) return undefined;
  const { saltSecret } = c;
  const secrets = new SecretsManagerClient({});
  const read = (secretId: string) => readSecret({ secretId }, { secrets, now: Date.now() });
  return async (room, callSid, muted) => muteParticipant(
    await twilioAccountOf(c, read), { conference: conferenceNameOf(await read(saltSecret), room), callSid, muted, room },
  );
}

/** WHICH OF THE CONVERSATION'S PHONE PARTICIPANTS ARE MUTED NOW (`call-host-controls.ts`), from `TWILIO_HANGUP`, read as `legMuteFromEnv` mutes. */
export function legMutesFromEnv(classification: string, env: NodeJS.ProcessEnv = process.env): ((room: string) => Promise<Record<string, boolean>>) | undefined {
  const c = hangUpConfigOf(classification, env);
  if (!c?.saltSecret) return undefined;
  const { saltSecret } = c;
  const secrets = new SecretsManagerClient({});
  const read = (secretId: string) => readSecret({ secretId }, { secrets, now: Date.now() });
  return async (room) => conferenceMutes(await twilioAccountOf(c, read), conferenceNameOf(await read(saltSecret), room), undefined, room);
}

export function legHangUpFromEnv(classification: string, env: NodeJS.ProcessEnv = process.env): ((callSid: string, room: string) => Promise<void>) | undefined {
  const c = hangUpConfigOf(classification, env);
  if (!c) return undefined;
  const secrets = new SecretsManagerClient({});
  return async (callSid, room) => endCall(await twilioAccountOf(c, (secretId) => readSecret({ secretId }, { secrets, now: Date.now() })), callSid, undefined, room);
}

/**
 * A CLASSIFICATION'S CONNECTOR ON CONVERSATION MANAGEMENT, from `TWILIO_HANGUP`: its account, its sender (which holds the token, so
 * this function holds none) and its salt. Undefined where the classification carries no calls.
 */
function hangUpConfigOf(classification: string, env: NodeJS.ProcessEnv): { accountSid: string; sender?: string; authTokenSecret?: string; saltSecret?: string } | undefined {
  let all: Record<string, { accountSid?: string; sender?: string; authTokenSecret?: string; saltSecret?: string }>;
  try { all = JSON.parse(env.TWILIO_HANGUP || ''); } catch { return undefined; }
  const c = all?.[classification];
  if (!c?.accountSid || !(c.sender || c.authTokenSecret)) return undefined;
  return { ...c, accountSid: c.accountSid };
}

let limitDoc: DynamoDBDocumentClient | undefined;

/**
 * THE CONNECTOR'S SPEND LIMITS AS DEPLOYED (`call-limits.ts`): its breaker's parameter and the abuse-controls table read through
 * SSM, and the account's live calls read with its auth token, each counted only where its `call-leg` key of this classification is
 * watched. Undefined where the configuration names no limits' parameters.
 */
export function callLimitGateOf(c: Partial<CallLimitConfig> | undefined, account: () => Promise<TwilioAccount>, classification: string): CallLimitGate | undefined {
  if (!c?.connectorId || !c.breakerParameter || !c.abuseTableParameter) return undefined;
  const params = (ssm ??= new SSMClient({}));
  const abuseTableParameter = c.abuseTableParameter;
  return callLimitGate({ connectorId: c.connectorId, breakerParameter: c.breakerParameter, abuseTableParameter, ...(c.limits ? { limits: c.limits } : {}) }, {
    parameter: async (name) => (await params.send(new GetParameterCommand({ Name: name }))).Parameter?.Value ?? '',
    table: () => laterStackParameter(params, abuseTableParameter),
    doc: (limitDoc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}))) as never,
    liveLegs: async () => watchedLiveLegs({
      liveCallSids: async () => liveCallSids(await account()),
      watched: async (sid) => !!(await refWatchOf(refWatchKey(classification, CALL_LEG_KIND, sid), { strict: true })),
    }),
  });
}

/** One day: a number that calls again inside it is not told again. */
export const CALL_NOT_RECOGNIZED_WINDOW_SECONDS = 86_400;

/**
 * A CALL INTO SUPPORT, from `TWILIO_ROUTES` (`receiveInbound`): the caller's route read by its key, their consent to calls read from
 * their notice preferences by the number's salted hash, the conversation's type from the store no member writes, the leg's key
 * listed and claimed through the conversation store's own helpers, an unknown caller's hash taken once in the abuse-controls
 * table, and the router asked through its `call-record` alias. Undefined unless the connector's classification declares a contact
 * center and every reading is configured.
 */
function inboundCallDeps(
  c: { classification?: string; saltSecret?: string; preferencesTable?: string; abuseTableParameter?: string; notRecognizedWindowSeconds?: number; contactCenter?: boolean },
  record: CallRecordDeps,
  secret: (id: string) => Promise<string>,
): InboundCallDeps | undefined {
  const { classification, saltSecret, preferencesTable, abuseTableParameter } = c;
  if (!c.contactCenter || !classification || !saltSecret || !preferencesTable || !abuseTableParameter) return undefined;
  const doc = (limitDoc ??= DynamoDBDocumentClient.from(new DynamoDBClient({})));
  return {
    contactCenter: true,
    resolve: (a) => resolveSmsRoute({ classification, to: a.to, fromHash: a.fromHash }),
    consentedToCalls: async (memberArn, hash) => mayNotify(await readNoticePreferences(doc as never, preferencesTable, memberArn), 'call', 'conversation', { numberHash: hash }).ok,
    relaysCall: typeRelaysCall,
    addToList: (room, ref) => addWatchedRef(room, ref, MAX_WATCHED_REFS),
    claim: (watchKey, watch) => claimRefWatch(watchKey, watch, roomReleasedKey),
    notRecognized: async (fromHash) => {
      const now = Date.now();
      const [table, salt] = await Promise.all([laterStackParameter((ssm ??= new SSMClient({})), abuseTableParameter), secret(saltSecret)]);
      try {
        await takeOnce(doc as never, { table, salt, once: `call-not-recognized:${fromHash}`, ttlSeconds: c.notRecognizedWindowSeconds ?? CALL_NOT_RECOGNIZED_WINDOW_SECONDS, now });
        return true;
      } catch (err) {
        if (err instanceof DeliveryTaken) return false;
        throw err;
      }
    },
    route: (a) => record.ask({ event: 'inbound', room: a.room, callId: a.callId, wait: true }),
  };
}

export function callLegDepsFromEnv(env: NodeJS.ProcessEnv = process.env): CallLegDeps | null {
  let c: {
    classification?: string; numbers?: string[]; appInstanceArn?: string; saltSecret?: string; accountSid?: string; authTokenSecret?: string;
    attachmentsBucketArn?: string; routerArnParameter?: string; limits?: Partial<CallLimitConfig>;
    preferencesTable?: string; abuseTableParameter?: string; notRecognizedWindowSeconds?: number; contactCenter?: boolean;
  };
  try { c = JSON.parse(env.TWILIO_ROUTES || ''); } catch { return null; }
  if (!c?.classification || !Array.isArray(c.numbers) || !c.appInstanceArn || !c.saltSecret) return null;
  const classification = c.classification;
  const saltSecret = c.saltSecret;
  const secrets = new SecretsManagerClient({});
  const messaging = chimeMessagingClient({}) as unknown as { send(command: unknown): Promise<any> };
  const voicemail = voicemailDeps(c, classification, (secretId) => readSecret({ secretId }, { secrets, now: Date.now() }), messaging);
  const record = callRecordDeps({ appInstanceArn: c.appInstanceArn, classification, routerArnParameter: c.routerArnParameter }, messaging);
  const inbound = record ? inboundCallDeps(c, record, (secretId) => readSecret({ secretId }, { secrets, now: Date.now() })) : undefined;
  // A CALL INTO SUPPORT IS STEPPED UP BY A CODE before it is routed (`askForCode`); without it, no such call is answered.
  const stepUp = inbound ? callStepUpDeps(c, secrets) : undefined;
  const accountSid = c.accountSid;
  const authTokenSecret = c.authTokenSecret;
  const limits = accountSid && authTokenSecret
    ? callLimitGateOf(c.limits, async () => ({ accountSid, authToken: await readSecret({ secretId: authTokenSecret }, { secrets, now: Date.now() }) }), classification)
    : undefined;
  return {
    ...(limits ? { limits } : {}),
    // THE CALL ENDS WHOLE (`endCallWhole`): the room's listed legs are read, and each other leg of the call hung up.
    legsOf: async (room) => (await readChannelContext(room, { consistent: true, fields: ['watchedRefs'] }))?.watchedRefs ?? [],
    ...(accountSid && authTokenSecret ? {
      hangUp: async (callSid: string) => endCall({ accountSid, authToken: await readSecret({ secretId: authTokenSecret }, { secrets, now: Date.now() }) }, callSid),
    } : {}),
    ...(voicemail ? { voicemail } : {}),
    ...(record ? { record } : {}),
    ...(inbound ? { inbound } : {}),
    ...(stepUp ? { stepUp } : {}),
    classification,
    pool: c.numbers,
    salt: () => readSecret({ secretId: saltSecret }, { secrets, now: Date.now() }),
    holderOf: (watchKey) => refWatchOf(watchKey, { strict: true }),
    closed: (room) => closedToTelephony(room, classification),
    isMember: async (room, memberArn) => (await relayMembership(messaging, { channelArn: room, classification, memberArn })) === 'member',
    isCleared: async (memberArn) => (await personReaches(defaultDirectory(), memberArn, classification)) === 'cleared',
    consent: (watchKey, room, member, attribute) => consentToRefWatch(watchKey, room, member, attribute),
    post: async (a) => {
      await postRelayed(messaging, { channelArn: a.room, classification, memberArn: a.memberArn, via: 'call', text: a.text, requestToken: a.requestToken });
    },
    release: (watchKey, room, ref) => releaseRefWatch(watchKey, room, ref),
    line: callLine,
  };
}

/**
 * Whether the conversation's type, read from the store no member writes, relays `call`. False for a row without a type, or one that
 * could not be read. The type is the one field read (`CALL_ROUTE_ROW_ATTRIBUTES`), which is all the ingress's grant admits.
 */
export async function typeRelaysCall(room: string): Promise<boolean> {
  const row = await readChannelContext(room, { fields: CALL_ROUTE_ROW_ATTRIBUTES }).catch(() => null);
  return relaysOf(row?.conversationType).includes('call');
}

/** The bridge's call settings, from `TWILIO_CALLS` (written beside `TWILIO_SMS` by the stack that wires the fan-out). */
export interface CallPlacingConfig {
  /** The SSM parameter the Connectors stack publishes the IngressApi URL under, read at each call. */
  ingressUrlParameter: string;
  /** How long a caller into support is held for an agent, on the router of a classification a contact center routes (`holdMinutes`). */
  holdMinutes?: number;
  /** The connector's spend limits (`call-limits.ts`): its breaker's parameter, the abuse-controls table's, and what it declares. */
  limits?: Partial<CallLimitConfig>;
}

let ssmClient: SSMClient | undefined;

/**
 * WHAT PLACING A CALL NEEDS ON THE NOTIFICATION BRIDGE (`placeCall`), for a conversation of `classification`: the twilio
 * connector's account, pool and secrets from `TWILIO_SMS`, the IngressApi URL read from SSM at the call (`TWILIO_CALLS`), each
 * party's number from their issuer at the call, their consent to calls by that number's salted hash, and the leg's watch key
 * claimed and listed through the conversation store's own helpers. Null where either configuration is absent, or the connector
 * carries another classification: nothing is dialed.
 */
export async function placeCallDepsFromEnv(
  classification: string,
  io: { directory: Directory; preferences(personArn: string): Promise<NoticePreferences | null> },
  env: NodeJS.ProcessEnv = process.env,
): Promise<PlaceCallDeps | null> {
  const sms = smsFanOutConfigFromEnv(env.TWILIO_SMS);
  let calls: Partial<CallPlacingConfig>;
  try { calls = JSON.parse(env.TWILIO_CALLS || '') as Partial<CallPlacingConfig>; } catch { return null; }
  if (!sms || sms.classification !== classification || typeof calls.ingressUrlParameter !== 'string' || !calls.ingressUrlParameter) return null;
  const secrets = new SecretsManagerClient({});
  const secret = (secretId: string) => readSecret({ secretId }, { secrets, now: Date.now() });
  const out = await (ssmClient ??= new SSMClient({})).send(new GetParameterCommand({ Name: calls.ingressUrlParameter }));
  const base = (out.Parameter?.Value ?? '').replace(/\/+$/, '');
  if (!/^https:\/\/[^\s?#]+$/.test(base)) return null;
  const messaging = chimeMessagingClient({}) as unknown as { send(command: unknown): Promise<any> };
  const limits = callLimitGateOf(calls.limits, () => twilioAccountOf(sms, secret), classification);
  return {
    ...(limits ? { limits } : {}),
    classification,
    pool: sms.numbers,
    salt: () => secret(sms.saltSecret),
    holderOf: (watchKey) => refWatchOf(watchKey, { strict: true }),
    closed: (room) => closedToTelephony(room, classification),
    isMember: async (room, memberArn) => (await relayMembership(messaging, { channelArn: room, classification, memberArn })) === 'member',
    isCleared: async (memberArn) => (await personReaches(io.directory, memberArn, classification)) === 'cleared',
    consent: (watchKey, room, member) => consentToRefWatch(watchKey, room, member),
    post: async (a) => {
      await postRelayed(messaging, { channelArn: a.room, classification, memberArn: a.memberArn, via: 'call', text: a.text, requestToken: a.requestToken });
    },
    release: (watchKey, room, ref) => releaseRefWatch(watchKey, room, ref),
    line: callLine,
    account: () => twilioAccountOf(sms, secret),
    url: (kind) => `${base}/twilio/${sms.connectorId}/${kind}`,
    numberOf: async (memberArn) => (await io.directory.contactFor(memberArn, 'sms'))?.address ?? null,
    consentedToCalls: async (memberArn, number) =>
      mayNotify(await io.preferences(memberArn), 'call', 'conversation', { numberHash: numberHash(await secret(sms.saltSecret), number) }).ok,
    addToList: (room, ref) => addWatchedRef(room, ref, MAX_WATCHED_REFS),
    claim: (watchKey, watch) => claimRefWatch(watchKey, watch, roomReleasedKey),
  };
}

/**
 * THE ROUTER'S HOLD ON A CALLER INTO SUPPORT (`held-calls.ts`), from `TWILIO_SMS` and `TWILIO_CALLS` as its classification's stack
 * writes them where a contact center routes its calls (`contactCenterCallWiring`): the declared hold, and the connector's account
 * read at each use. Null where either is absent or names another classification: no hold is scheduled and no leg is touched.
 */
export function routerCallsFromEnv(classification: string, env: NodeJS.ProcessEnv = process.env): { holdMinutes: number; account(): Promise<TwilioAccount> } | null {
  const sms = smsFanOutConfigFromEnv(env.TWILIO_SMS);
  let calls: Partial<CallPlacingConfig>;
  try { calls = JSON.parse(env.TWILIO_CALLS || '') as Partial<CallPlacingConfig>; } catch { return null; }
  if (!sms || sms.classification !== classification) return null;
  const holdMinutes = callLimitsOf({ holdMinutes: calls.holdMinutes }).holdMinutes;
  const secrets = new SecretsManagerClient({});
  return { holdMinutes, account: () => twilioAccountOf(sms, (secretId) => readSecret({ secretId }, { secrets, now: Date.now() })) };
}

/**
 * ENDING A HELD CALL ON THE ROUTER (`endHeldCall`): a leg's watch item and the room's list read through the conversation store's own
 * helpers, the leg answered anew or ended through the connector's REST calls, released by its key, and its timed-out hold claimed once
 * on its own item. The room's liveness, the call's end card and the callback's task are the router's own, passed in.
 */
export function heldCallDepsFromEnv(
  classification: string,
  io: Pick<HeldCallDeps, 'closed' | 'postEnd' | 'requestCallback'>,
  env: NodeJS.ProcessEnv = process.env,
): HeldCallDeps | null {
  const calls = routerCallsFromEnv(classification, env);
  if (!calls) return null;
  return {
    ...io,
    classification,
    holderOf: (watchKey) => refWatchOf(watchKey, { strict: true }),
    legsOf: async (room) => (await readChannelContext(room, { consistent: true, fields: ['watchedRefs'] }))?.watchedRefs ?? [],
    // THE ROUTER HOLDS NO TOKEN: the line is said and the leg ended by its connector's sender, through the router's alias.
    sayAndHangUp: async (callSid, room, line) => { await sayAndHangUpCall(await calls.account(), { room, callSid, line }); return true; },
    hangUp: async (callSid, room) => endCall(await calls.account(), callSid, undefined, room),
    release: (watchKey, room, ref) => releaseRefWatch(watchKey, room, ref),
    claimTimeout: (watchKey, room, member) => claimRefWatchOnce(watchKey, room, member, 'timedOutAt'),
    line: () => callLine('call-hold.callback'),
  };
}
