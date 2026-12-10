/**
 * THE TWILIO CONNECTOR'S SENDER (DESIGN-TELEPHONY section 2): the one function, beside the connector's ingress, that holds the
 * connector's auth token. Every other function that texts, calls, hangs up or mutes on the connector's account invokes this one
 * through its own alias (`twilio-sender-callers.ts`) with a typed request and holds no token. What a caller names is a conversation
 * and a member; the sender reads everything a send reaches from the platform's own records, so a caller's compromise reaches no
 * number, no call and no conversation the records do not already give it.
 *
 * WHAT IT CHECKS, before the token is read:
 *  1. The alias the invoke arrived on serves the operation (`aliasServes`); an invoke that names no alias serves none.
 *  2. Its kill switch is not paused and can be read. While paused it refuses everything but a hang-up, which only ends spend.
 *  3. A TEXT (`sendSms`) goes from a pool number to the member's number on record, read here from their issuer
 *     (`Directory.contactFor`), never from the request: only where the member's consent to texts of that kind is recorded for the
 *     salted hash of that number (`mayNotify`), and the conversation watches that pool number's route for that hash naming that
 *     member (`sms-route`). Its body is the caller's, at most 1,600 characters: the sender bounds where a text goes and how many go,
 *     never what it says, so a caller's compromise texts only a member who consented and whose route names that conversation. The
 *     connector's texts in the hour are counted and capped (`textsPerHour`); one is counted only after every other check passed
 *     and before the token is read, and given back where the text did not go out (the token unread, or Twilio refused it).
 *  4. A CALL LEG (`createCall`) rings the member's number on record only where their consent to calls is recorded for its hash, and
 *     only while the connector's spend limits allow one more leg: the breaker closed, the hour's minutes under the limit, and the
 *     watched legs in progress under the cap (`call-limits.ts`). Its TwiML and status callbacks are built here on this connector's
 *     own IngressApi routes. The leg is recorded as placed for that conversation, so that conversation may end it.
 *  5. A HANG-UP OR A MUTE (`endCall`, `muteParticipant`) acts only on a leg the platform's records give to the asking conversation:
 *     the leg's watch item names it, or this sender placed the leg for it. A LINE SAID BEFORE A HANG-UP (`sayAndHangUp`) is held to
 *     the same leg check, and its TwiML is built here from the words alone: one `<Say>` of at most 500 characters (`MAX_LINE`), then
 *     `<Hangup/>`, so a caller never supplies TwiML and nothing is dialed. A conference is named here from the conversation with the
 *     salt (`conferenceNameOf`), never taken from the request.
 *  6. A VERIFICATION CALL (`verifyCall`, the `verify` alias alone) rings the number a claimed registration holds, read here from that
 *     registration (`Tokens`, the `registration` kind alone), and only for the account that claimed it, while the registration is
 *     unexpired and its number not yet verified. The person asked for it in the app, which is the consent to this one call. It says
 *     one line of at most `MAX_LINE` characters and hangs up: its TwiML rides the request, so no leg is watched or recorded. One
 *     number is called at most `VERIFY_CALLS_PER_NUMBER_PER_DAY` times a day, and only while the connector's breaker and concurrent-call cap allow one more call;
 *     the day's count is taken after those are checked, and given back where the token could not be read or Twilio refused the call. Its minutes are not
 *     counted against the hour's limit (the call is not a watched leg); the registration writer bounds these calls itself:
 *     the deployment's destinations and its calls a day.
 * Each limit, record or switch that cannot be read refuses. A refusal is answered `{ ok: false, status: 0, refused }` and nothing
 * is called. The token is never logged or returned.
 *
 * Invoked only through its aliases; it has no route and no event source.
 */
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { addToCounter, laterStackParameter, readSecret, recordExpiring, requireNotPaused, takeUnderLimit } from './lib/guest-abuse.js';
import {
  TwilioCallFailed, callSaying, conferenceMutes, createCall, endCall, liveCallSids, muteParticipant, redirectCall, sendSms,
  type SenderAnswer, type SenderOp, type TwilioAccount,
} from './lib/telephony/twilio-rest.js';
import { VERIFY_CALLS_PER_NUMBER_PER_DAY, aliasServes, placedLegKey, textsKey, verifyCallsKey } from './lib/telephony/twilio-sender-callers.js';
import { tokenKey } from './lib/tokens.js';
export { placedLegKey, textsKey };
import { invokedAliasOf } from './lib/profile-direct-callers.js';
import { CALL_LEG_KIND, CALL_SID, SMS_ROUTE_KIND, numberHash, smsRouteId } from './lib/telephony/telephony-keys.js';
import { refWatchKey } from './lib/event-workflow.js';
import { NOTICE_KINDS, mayNotify, readNoticePreferences, type NoticeKind, type NoticePreferences } from './lib/notice-preferences.js';
import { callLimitGate, callLimitsOf, watchedLiveLegs, type CallLimitConfig, type CallLimitGate } from './lib/telephony/call-limits.js';
import { conferenceNameOf, sayAndHangUp } from './lib/telephony/call-legs.js';
import { refWatchOf } from './lib/channel-context-client.js';
import { defaultDirectory } from './lib/membership-source.js';
import { isPersonOf, personIdFromArn } from './lib/person-arn.js';
import { loadProfileRegistry } from '../../lib/profile-registry';

/** The sender's settings, from `TWILIO_SENDER` (written by the Connectors stack, one sender per twilio connector). */
export interface SenderConfig {
  connectorId: string;
  accountSid: string;
  authTokenSecret: string;
  numbers: string[];
  ingressUrlParameter: string;
  /** The one classification this connector carries texts and calls for: the key family its routes and legs are watched under. */
  classification: string;
  appInstanceArn: string;
  /** The connector's salt, which hashes a number for its consent and its route and names a conversation's conference. */
  saltSecret: string;
  /** The sender's own kill switch: `{"paused": true}` refuses everything but a hang-up. */
  killSwitchParameter: string;
  /** The user-profile table, whose `<personId>#notices` items hold each member's consent. */
  preferencesTable: string;
  /** The spend limits (`call-limits.ts`): the breaker, the abuse-controls table's parameter, and what the connector declares. */
  limits: CallLimitConfig;
  /** The `Tokens` table, whose claimed registrations hold the numbers a verification call rings. Absent: no verification call. */
  registrationsTable?: string;
  /** The one number a verification call is placed from, never one of `numbers`. Absent: no verification call. */
  verificationNumber?: string;
}

/** What a claimed registration says about the number its account is verifying. */
export interface NumberToVerify { number: string }

/** The legs this sender placed, each with the conversation it was placed for. */
export interface PlacedLegs {
  record(callSid: string, room: string): Promise<void>;
  /** The conversation the leg was placed for, or undefined. Throws when the record cannot be read. */
  roomOf(callSid: string): Promise<string | undefined>;
}

export interface SenderDeps {
  config: SenderConfig;
  /** The connector's token, read from its secret. */
  token(): Promise<string>;
  /** The IngressApi URL, no trailing slash. */
  ingressUrl(): Promise<string>;
  /** Throws while the kill switch is paused or cannot be read. */
  notPaused(): Promise<void>;
  salt(): Promise<string>;
  /** The number the member's issuer holds for them now, or null. */
  numberOf(memberArn: string): Promise<string | null>;
  preferences(memberArn: string): Promise<NoticePreferences | null>;
  /** A watched key's holder, or null; throws when the store cannot be read. */
  holderOf(watchKey: string): Promise<{ room: string; classification: string; member?: string } | null>;
  /** The connector's call limits, counting the legs in progress through the account itself. */
  limits(account: () => Promise<TwilioAccount>): Pick<CallLimitGate, 'refusal'>;
  /** Take one text from the connector's hour; false once the hour holds `textsPerHour`. Throws when it cannot be counted. */
  takeText(nowMs: number): Promise<boolean>;
  /** Give back the text `takeText` took at `nowMs`, where Twilio refused it, so a text never sent spends none of the hour. */
  giveText?(nowMs: number): Promise<void>;
  /**
   * The number the visit's registration holds for the account that claimed it, while it is claimed by that account, unexpired and
   * not yet verified; null otherwise. Throws when the registration cannot be read.
   */
  numberToVerify?(visit: string, member: string): Promise<string | null>;
  /** Take one verification call from the number's day; false once the day holds `VERIFY_CALLS_PER_NUMBER_PER_DAY`. Throws when it cannot be counted. */
  takeVerifyCall?(numberHash: string, nowMs: number): Promise<boolean>;
  /** Give back the call `takeVerifyCall` took, where Twilio refused it, so a call never placed spends none of the number's day. */
  giveVerifyCall?(numberHash: string, nowMs: number): Promise<void>;
  placed: PlacedLegs;
  now?: () => number;
  rest?: Partial<{
    sendSms: typeof sendSms; createCall: typeof createCall; endCall: typeof endCall; liveCallSids: typeof liveCallSids;
    muteParticipant: typeof muteParticipant; conferenceMutes: typeof conferenceMutes; redirectCall: typeof redirectCall;
    callSaying: typeof callSaying;
  }>;
}

export type SenderRefusal = { ok: false; status: 0; refused: string };
const refused = (why: string): SenderRefusal => ({ ok: false, status: 0, refused: why });
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const CHANNEL_ID = /^[A-Za-z0-9-]{1,128}$/;
const USER_ID = /^[A-Za-z0-9._@:-]{1,256}$/;

/** The longest line the sender says on a leg before it hangs up. */
export const MAX_LINE = 500;

/** How long the record of a placed leg lets its conversation end it, in seconds. */
export const PLACED_LEG_TTL_SECONDS = 3_600;


/**
 * A SEND ALREADY COUNTED: the token is read, then the send made. Where nothing went out (the token could not be read, or
 * Twilio refused the send with `TwilioCallFailed`), its count is given back and the failure rethrown. Any other failure keeps the
 * count, since the text or call may have gone out.
 */
async function sendOnCounted<T>(
  account: () => Promise<TwilioAccount>, send: (a: TwilioAccount) => Promise<T>, giveBack: (() => Promise<void>) | undefined,
): Promise<T> {
  const give = async () => {
    await giveBack?.().catch((e) => console.error('[twilio-sender] an unsent request\'s count could not be given back; it stays spent', { err: (e as Error)?.name || 'error' }));
  };
  let acct: TwilioAccount;
  try { acct = await account(); } catch (err) { await give(); throw err; }
  try {
    return await send(acct);
  } catch (err) {
    if (err instanceof TwilioCallFailed) await give();
    throw err;
  }
}

/** Answer one typed request that arrived through `alias`, after every check above. */
export async function answerSenderRequest(event: unknown, alias: string, d: SenderDeps): Promise<SenderAnswer | SenderRefusal> {
  if (!isObject(event) || !str(event.op) || !isObject(event.args ?? {})) return refused('not a request');
  const op = event.op as SenderOp;
  if (!aliasServes(alias, op)) return refused('not an operation this caller makes');
  const args = (event.args ?? {}) as Record<string, unknown>;
  const c = d.config;
  const rest = { sendSms, createCall, endCall, liveCallSids, muteParticipant, conferenceMutes, redirectCall, callSaying, ...(d.rest ?? {}) };
  const account = async (): Promise<TwilioAccount> => ({ accountSid: c.accountSid, authToken: await d.token() });
  const channels = `${c.appInstanceArn}/channel/`;
  const roomOk = (room: unknown): room is string => str(room) && room.startsWith(channels) && CHANNEL_ID.test(room.slice(channels.length));
  const memberOk = (member: unknown): member is string => str(member) && isPersonOf(member, c.appInstanceArn) && USER_ID.test(personIdFromArn(member) ?? '');
  /** Whether the leg belongs to the asking conversation by the platform's own records. */
  const legOf = async (room: string, callSid: string): Promise<boolean> => {
    const held = await d.holderOf(refWatchKey(c.classification, CALL_LEG_KIND, callSid));
    if (held && held.room === room && held.classification === c.classification) return true;
    return (await d.placed.roomOf(callSid)) === room;
  };
  try {
    if (op !== 'endCall') {
      try { await d.notPaused(); } catch { return refused('paused'); }
    }
    switch (op) {
      case 'sendSms': {
        const { room, member, from, body, kind } = args;
        if (!roomOk(room) || !memberOk(member) || !str(from) || !c.numbers.includes(from) || !str(body) || body.length > 1600) return refused('malformed');
        if (!str(kind) || !Object.prototype.hasOwnProperty.call(NOTICE_KINDS, kind)) return refused('malformed');
        const to = await d.numberOf(member);
        if (!to) return refused('no number on record');
        const hash = numberHash(await d.salt(), to);
        if (!mayNotify(await d.preferences(member), 'sms', kind as NoticeKind, { numberHash: hash }).ok) return refused('no consent');
        const routeId = smsRouteId(from, hash);
        const route = routeId ? await d.holderOf(refWatchKey(c.classification, SMS_ROUTE_KIND, routeId)) : null;
        if (!route || route.room !== room || route.member !== member || route.classification !== c.classification) return refused('no route');
        // THE COUNT IS TAKEN LAST, after every check and before the token is read; a text that did not go out gives it back.
        const at = (d.now ?? Date.now)();
        if (!(await d.takeText(at))) return refused('over-limit:texts-per-hour');
        const giveText = d.giveText ? () => d.giveText!(at) : undefined;
        return { ok: true, result: await sendOnCounted(account, (a) => rest.sendSms(a, { from, to, body }), giveText) };
      }
      case 'createCall': {
        const { room, member, from } = args;
        if (!roomOk(room) || !memberOk(member) || !str(from) || !c.numbers.includes(from)) return refused('malformed');
        const to = await d.numberOf(member);
        if (!to) return refused('no number on record');
        const hash = numberHash(await d.salt(), to);
        if (!mayNotify(await d.preferences(member), 'call', 'conversation', { numberHash: hash }).ok) return refused('no consent');
        const limit = await d.limits(account).refusal(1);
        if (limit) return refused(`over-limit:${limit}`);
        const base = await d.ingressUrl();
        if (!base) return refused('no ingress');
        const route = (kind: string) => `${base}/twilio/${c.connectorId}/${kind}`;
        const sid = await rest.createCall(await account(), { from, to, twimlUrl: route('voice'), statusCallback: route('status') });
        // A LEG WHOSE PLACEMENT CANNOT BE RECORDED IS ENDED: its conversation could not end it otherwise.
        try {
          await d.placed.record(sid, room);
        } catch {
          await rest.endCall(await account(), sid).catch(() => undefined);
          return refused('unrecorded');
        }
        return { ok: true, result: sid };
      }
      case 'endCall': {
        const { room, callSid } = args;
        if (!roomOk(room) || !str(callSid) || !CALL_SID.test(callSid)) return refused('malformed');
        if (!(await legOf(room, callSid))) return refused('not the conversation\'s leg');
        await rest.endCall(await account(), callSid);
        return { ok: true, result: null };
      }
      case 'sayAndHangUp': {
        const { room, callSid, line } = args;
        if (!roomOk(room) || !str(callSid) || !CALL_SID.test(callSid) || !str(line) || line.length > MAX_LINE) return refused('malformed');
        if (!(await legOf(room, callSid))) return refused('not the conversation\'s leg');
        await rest.redirectCall(await account(), callSid, sayAndHangUp(line));
        return { ok: true, result: null };
      }
      case 'liveCallSids':
        return { ok: true, result: await rest.liveCallSids(await account()) };
      case 'muteParticipant': {
        const { room, callSid, muted } = args;
        if (!roomOk(room) || !str(callSid) || !CALL_SID.test(callSid) || typeof muted !== 'boolean') return refused('malformed');
        if (!(await legOf(room, callSid))) return refused('not the conversation\'s leg');
        await rest.muteParticipant(await account(), { conference: conferenceNameOf(await d.salt(), room), callSid, muted });
        return { ok: true, result: null };
      }
      case 'conferenceMutes': {
        const { room } = args;
        if (!roomOk(room)) return refused('malformed');
        return { ok: true, result: await rest.conferenceMutes(await account(), conferenceNameOf(await d.salt(), room)) };
      }
      case 'verifyCall': {
        const { visit, member, line } = args;
        if (!roomOk(visit) || !memberOk(member) || !str(line) || line.length > MAX_LINE) return refused('malformed');
        if (!d.numberToVerify || !d.takeVerifyCall || !c.verificationNumber || c.numbers.includes(c.verificationNumber)) return refused('not configured');
        const to = await d.numberToVerify(visit, member);
        if (!to) return refused('no number to verify');
        // THE CONNECTOR'S LIMITS FIRST: a call the breaker or the concurrent cap refuses spends none of the number's day.
        const limit = await d.limits(account).refusal(1);
        if (limit) return refused(`over-limit:${limit}`);
        const hash = numberHash(await d.salt(), to);
        const at = (d.now ?? Date.now)();
        if (!(await d.takeVerifyCall(hash, at))) return refused('over-limit:verify-calls-per-day');
        const from = c.verificationNumber;
        const giveCall = d.giveVerifyCall ? () => d.giveVerifyCall!(hash, at) : undefined;
        return { ok: true, result: await sendOnCounted(account, (a) => rest.callSaying(a, { from, to, twiml: sayAndHangUp(line) }), giveCall) };
      }
      default:
        return refused('not an operation');
    }
  } catch (err) {
    if (err instanceof TwilioCallFailed) return { ok: false, status: err.status };
    console.error('[twilio-sender] a request failed', { op, err: (err as Error)?.name || 'error' });
    return refused('unanswered');
  }
}

export function senderConfigFromEnv(raw: string | undefined = process.env.TWILIO_SENDER): SenderConfig | null {
  try {
    const c = JSON.parse(raw || '') as SenderConfig;
    const ok = str(c.connectorId) && /^AC[0-9a-f]{32}$/.test(c.accountSid) && str(c.authTokenSecret) && str(c.ingressUrlParameter)
      && Array.isArray(c.numbers) && c.numbers.length > 0 && c.numbers.every((n) => str(n) && /^\+[1-9]\d{6,14}$/.test(n))
      && str(c.classification) && str(c.appInstanceArn) && c.appInstanceArn.startsWith('arn:') && str(c.saltSecret)
      && str(c.killSwitchParameter) && str(c.preferencesTable) && isObject(c.limits)
      && (c.registrationsTable === undefined || str(c.registrationsTable))
      && (c.verificationNumber === undefined || (str(c.verificationNumber) && /^\+[1-9]\d{6,14}$/.test(c.verificationNumber)))
      && str(c.limits.breakerParameter) && str(c.limits.abuseTableParameter) && c.limits.connectorId === c.connectorId;
    return ok ? c : null;
  } catch {
    return null;
  }
}

let deps: SenderDeps | null | undefined;

function deployedDeps(): SenderDeps | null {
  const config = senderConfigFromEnv();
  if (!config) return null;
  const secrets = new SecretsManagerClient({});
  const ssm = new SSMClient({});
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const table = () => laterStackParameter(ssm, config.limits.abuseTableParameter);
  const { textsPerHour } = callLimitsOf(config.limits.limits);
  return {
    config,
    token: () => readSecret({ secretId: config.authTokenSecret }, { secrets, now: Date.now() }),
    ingressUrl: async () => {
      const out = await ssm.send(new GetParameterCommand({ Name: config.ingressUrlParameter }));
      const base = (out.Parameter?.Value ?? '').replace(/\/+$/, '');
      return /^https:\/\/[^\s?#]+$/.test(base) ? base : '';
    },
    notPaused: () => requireNotPaused(ssm, config.killSwitchParameter),
    salt: () => readSecret({ secretId: config.saltSecret }, { secrets, now: Date.now() }),
    numberOf: async (memberArn) => (await defaultDirectory().contactFor(memberArn, 'sms'))?.address ?? null,
    // AN UNREADABLE PREFERENCES ITEM IS NO CONSENT (`mayNotify` refuses `null`).
    preferences: (memberArn) => readNoticePreferences(doc as never, config.preferencesTable, memberArn),
    holderOf: (watchKey) => refWatchOf(watchKey, { strict: true }),
    limits: (account) => callLimitGate(config.limits, {
      parameter: async (name) => (await ssm.send(new GetParameterCommand({ Name: name }))).Parameter?.Value ?? '',
      table,
      doc: doc as never,
      liveLegs: () => watchedLiveLegs({
        liveCallSids: async () => liveCallSids(await account()),
        watched: async (sid) => !!(await refWatchOf(refWatchKey(config.classification, CALL_LEG_KIND, sid), { strict: true })),
      }),
    }),
    takeText: async (nowMs) => takeUnderLimit(doc as never, {
      table: await table(), pk: textsKey(config.connectorId, nowMs), field: 'texts', max: textsPerHour, expiresAt: Math.floor(nowMs / 1000) + 2 * 3600,
    }),
    giveText: async (nowMs) => addToCounter(doc as never, {
      table: await table(), pk: textsKey(config.connectorId, nowMs), field: 'texts', by: -1, expiresAt: Math.floor(nowMs / 1000) + 2 * 3600,
    }),
    numberToVerify: async (visit, member) => {
      if (!config.registrationsTable) return null;
      const item = (await doc.send(new GetCommand({ TableName: config.registrationsTable, Key: { pk: tokenKey('registration', visit) }, ConsistentRead: true }))).Item;
      const nowS = Math.floor(Date.now() / 1000);
      if (!item || item.kind !== 'registration' || item.status !== 'claimed' || item.claimedBy !== member || !(Number(item.expiresAt) > nowS)) return null;
      return typeof item.phone === 'string' && /^\+[1-9]\d{6,14}$/.test(item.phone) ? item.phone : null;
    },
    takeVerifyCall: async (hash, nowMs) => takeUnderLimit(doc as never, {
      table: await table(), pk: verifyCallsKey(config.connectorId, hash, nowMs), field: 'calls', max: VERIFY_CALLS_PER_NUMBER_PER_DAY, expiresAt: Math.floor(nowMs / 1000) + 2 * 86_400,
    }),
    giveVerifyCall: async (hash, nowMs) => addToCounter(doc as never, {
      table: await table(), pk: verifyCallsKey(config.connectorId, hash, nowMs), field: 'calls', by: -1, expiresAt: Math.floor(nowMs / 1000) + 2 * 86_400,
    }),
    placed: {
      record: async (callSid, room) => recordExpiring(doc as never, {
        table: await table(), pk: placedLegKey(config.connectorId, callSid), field: 'room', value: room, expiresAt: Math.floor(Date.now() / 1000) + PLACED_LEG_TTL_SECONDS,
      }),
      roomOf: async (callSid) => {
        const item = (await doc.send(new GetCommand({ TableName: await table(), Key: { pk: placedLegKey(config.connectorId, callSid) }, ConsistentRead: true }))).Item;
        return item && Number(item.ttl) >= Math.floor(Date.now() / 1000) && typeof item.room === 'string' ? item.room : undefined;
      },
    },
  };
}

export const handler = async (event: unknown, context?: { invokedFunctionArn?: string }): Promise<SenderAnswer | SenderRefusal> => {
  // The deployment's registry is loaded before a member's contact is read through the directory, which reads it.
  await loadProfileRegistry();
  const alias = invokedAliasOf(context?.invokedFunctionArn);
  if (!alias) {
    console.error('[twilio-sender] invoked other than through a caller\'s alias; refusing');
    return refused('no alias');
  }
  if (deps === undefined) deps = deployedDeps();
  if (!deps) {
    console.error('[twilio-sender] TWILIO_SENDER is not configured; refusing');
    return refused('not configured');
  }
  const answer = await answerSenderRequest(event, alias, deps);
  if (!answer.ok && 'refused' in answer) console.log(JSON.stringify({ _auditEvent: 'twilio_sender_refused', connectorId: deps.config.connectorId, alias, refused: answer.refused }));
  return answer;
};
