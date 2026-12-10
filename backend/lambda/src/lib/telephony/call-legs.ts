/**
 * A CALL FROM A CONVERSATION, AS TWO LEGS THE CONVERSATION WATCHES (DESIGN-TELEPHONY section 4; SPEC-TELEPHONY FR1, FR3, FR4, FR5,
 * FR7, FR18).
 *
 * A call between two members is two legs, each a Twilio call from the deployment's own number to one member's number, joined in
 * one conference, so neither phone shows the other's number. Each leg is a key its conversation watches (`call-leg`, id the
 * provider's call id), on the room's own list (`addWatchedRef`) and on its watch item, which names the room, the classification
 * and the member (`claimRefWatch`). The leg is watched before the call can be answered: the `voice` receiver refuses a call
 * whose id no conversation watches, so a leg whose claim did not land is hung up, and placing it ends it.
 *
 * WHAT EACH RECEIVER DOES, once `twilio-ingress.ts` has run every control:
 *  - `voice`: the leg's call is answered with the consent prompt (`<Gather>`, the `call-consent` template) only while the key is a
 *    watched leg, its conversation is open in this classification and its member is a member now; anything else hangs up and
 *    posts nothing. A `1` records the leg's consent on its watch item, posts `call-started` under the member, asks the
 *    classification's router to open the call's transcript conversation (`started`), and joins the conference with the leg's
 *    own inbound track transcribed, labeled by the leg. Any other answer hangs up untranscribed;
 *  - `transcription`: a final segment of a leg that consented, while its conversation is open and its member a member, is posted
 *    into THE CALL'S TRANSCRIPT CONVERSATION, as a meeting's line is (DESIGN-ASSISTANT-MEETINGS C.9.1): by the classification's
 *    transcriber, with the transcript marker naming the member and the call (`readTranscriptLine` reads it), never into the
 *    conversation itself. A line the transcript conversation does not take asks the router to open it, then is posted once more.
 *    A segment of a leg with no consent, of an unknown leg, or after the conversation closed, posts nothing;
 *  - `status`: a leg's terminal status posts `call-ended` under its member when the leg had consented, asks the router for the
 *    call's ended card and its summary turn (`ended`), and releases the leg. A
 *    callee's leg that was never answered sends its caller, while the caller's leg is live and consented, to leave a voicemail
 *    (FR6): the caller's leg is marked `voicemailAt` and answered with the `call-voicemail` prompt and a `<Record>`;
 *  - `voicemail`: the recording of a marked leg is read from the connector's account by its id, kept as an attachment of the
 *    conversation (`attachments/<classification>/<conversation>/<caller>/`), and posted by the relay under the caller with the
 *    `call-voicemail` line; its transcription is posted under the caller the same way. Then the recording is deleted from the
 *    account and the leg released, so nothing outside the channel holds the voicemail.
 *
 * WHO POSTS (tenet D1): the classification's transcriber, which is also its relay: the one identity that only posts what a
 * person said elsewhere, with the member attributed in metadata. `call-started`, `call-ended` and a voicemail are relayed into
 * the conversation (`relayed-message.ts`); every transcript line goes into the call's transcript conversation with the
 * transcript marker (`meeting-transcriber.ts`). The member is named by the leg's own watch item, never by a number. The
 * Amazon Chime SDK channel is the record: nothing here keeps a line anywhere else.
 *
 * A CALL INTO SUPPORT FROM A KNOWN NUMBER (SPEC-TELEPHONY FR5, DESIGN-AMAZON-CONNECT CC11): a call Twilio delivers as `inbound` on a
 * leg no conversation watches is resolved through the conversation's `sms-route` key, from the pool number called and the salted
 * hash of the caller's number. It is answered only while that conversation is open, its member a member, their consent to calls
 * recorded for that number, its type relays `call`, its classification declares a contact center, and the spend limits allow one
 * more leg. Then the call is a `call-leg` key naming the member, answered with the consent prompt; on the member's `1` the
 * classification's router is asked to route it (`inbound`, which re-checks every fact and the member's clearance, and starts the
 * contact-center task), and only then is the call transcribed and held in the conversation's conference (`call-hold`) until an
 * agent joins. A caller no route names hears `call-not-recognized` at most once per number hash in the window, and nothing is
 * opened or posted.
 */
import { createHmac } from 'crypto';
import type { ReceiverAnswer, VerifiedDelivery } from '../../twilio-ingress.js';
import { single } from './twilio-signature.js';
import { CALL_LEG_KIND, CALL_SID, callLegId, callLegRef, numberHash } from './telephony-keys.js';
import { createCall, endCall, type TwilioAccount } from './twilio-rest.js';
import { refWatchKey } from '../event-workflow.js';
import { TURN_CONTENT_BUDGET, turnRequestToken } from '../meeting-transcriber.js';
import { splitIntoChunks } from '../chime/send.js';
import { legMinutes, type CallLimitGate, type CallLimitRefusal } from './call-limits.js';
import { personIdFromArn } from '../person-arn.js';
import { issueStepUpCode, verifyStepUpCode, type StepUpRoute, type StepUpStore } from '../relayed-step-up.js';

/** A leg's watch item: its room, classification and member, and when the member consented on this leg. */
export interface LegHolder { room: string; classification: string; member?: string; consentedAt?: string; peer?: string; voicemailAt?: string }

/** A conversation's file, as a message's `attachment` names it. */
export interface CallAttachment { fileKey: string; name: string; size: number; type: string }

/** What leaving a voicemail reads and writes, beside the receivers' dependencies. Absent, an unanswered leg ends the call. */
export interface VoicemailDeps {
  /** Answer a live leg with new TwiML. */
  redirect(callSid: string, twiml: string): Promise<boolean>;
  /** The recording's audio, read from the connector's account by its id alone. */
  fetch(recordingSid: string): Promise<Uint8Array>;
  /** Keep the audio as the caller's file of the conversation, keyed by its classification; the attachment, or null. */
  store(a: { room: string; memberArn: string; recordingSid: string; bytes: Uint8Array }): Promise<CallAttachment | null>;
  /** Post a line with its file under the member, as the classification's relay, via `call`. */
  postFile(a: { room: string; memberArn: string; text: string; requestToken: string; attachment: CallAttachment }): Promise<void>;
  /** Delete the recording from the connector's account. */
  discard(recordingSid: string): Promise<void>;
}

/**
 * THE CALL'S RECORD IN A MEETING'S SHAPE (DESIGN-TELEPHONY section 4): its lines in its own transcript conversation, and its
 * ended card and summary turn in the conversation it was placed from, each asked of the classification's router.
 */
export interface CallRecordDeps {
  /**
   * Post one line into the call's transcript conversation, as the classification's transcriber, attributed to the member by
   * the transcript marker. False where the conversation does not take it (not opened yet, or the member not in it).
   */
  line(a: { room: string; callId: string; memberArn: string; text: string; at: number; requestToken: string }): Promise<boolean>;
  /**
   * Ask the classification's router: the call `started` (its transcript conversation opened, its people the legs' members), or
   * `ended` (its ended card and summary turn). `wait` answers once the router has; otherwise it is asked without waiting.
   */
  ask(a: { event: 'started' | 'ended' | 'inbound'; room: string; callId: string; wait?: boolean }): Promise<boolean>;
}

/** What placing and receiving a call reads and writes, injected so every rule is testable whole. */
export interface CallLegDeps {
  classification: string;
  /** The connector's own numbers; a call is placed from the first. */
  pool: readonly string[];
  /** The salt a conference name is derived with. */
  salt(): Promise<string>;
  /** The leg's watch item, or null; throws when the store cannot be read. */
  holderOf(watchKey: string): Promise<LegHolder | null>;
  /** Why the room is closed to telephony, or undefined while it is open in this classification. */
  closed(room: string): Promise<string | undefined>;
  /** Whether the member is a member of the room now; throws when it cannot be read. */
  isMember(room: string, memberArn: string): Promise<boolean>;
  /** Whether the member is cleared for this classification now, read from their issuer; false when it cannot be read. */
  isCleared(memberArn: string): Promise<boolean>;
  /** Record the member's consent (or, with `voicemailAt`, a voicemail) on the leg's watch item, only while it names this room and member. */
  consent(watchKey: string, room: string, memberArn: string, attribute?: 'consentedAt' | 'voicemailAt'): Promise<boolean>;
  /** Post a line under the member, as the classification's relay, via `call`. */
  post(a: { room: string; memberArn: string; text: string; requestToken: string }): Promise<void>;
  /** Release the leg: its watch item while it names this room, and its key from the room's own list. */
  release(watchKey: string, room: string, ref: string): Promise<boolean>;
  /** The lines a call speaks and posts, rendered from the deployment's templates. */
  line(name: 'call-consent' | 'call-consent.declined' | 'call-started' | 'call-ended' | 'call-voicemail' | 'call-voicemail.prompt' | 'call-hold' | 'call-hold.callback' | 'call-not-recognized'): string;
  voicemail?: VoicemailDeps;
  /** The call's transcript conversation and card. Absent, a call's lines are posted nowhere. */
  record?: CallRecordDeps;
  /** The keys the room lists now (`watchedRefs`), so the call's other legs are found from the room. */
  legsOf?(room: string): Promise<string[]>;
  /** End one live leg through the connector (`endCall`). */
  hangUp?(callSid: string): Promise<void>;
  /** The deployment's spend limits on calls (`call-limits.ts`): refused before a new call, charged at each leg's end. */
  limits?: CallLimitGate;
  /** A call into support from a known number. Absent, an inbound call on an unwatched leg is hung up. */
  inbound?: InboundCallDeps;
  /** The one-time code a call into support is stepped up with before it is routed. Absent, such a call is never routed. */
  stepUp?: CallStepUpDeps;
}

/**
 * WHAT A CALL'S ONE-TIME CODE READS AND SENDS (DESIGN-CONNECTOR-PERSON-MESSAGES section 7): the step-up rows, the member's number on
 * record read now, one text from the pool number to it, and the lines: the code's text and what the caller hears.
 */
export interface CallStepUpDeps {
  store: StepUpStore;
  /** The member's number on record, read from their issuer now, or undefined. */
  numberOnRecord(memberArn: string): Promise<string | undefined>;
  /** Send one text from the pool number to the number on record. */
  send(a: { from: string; to: string; body: string }): Promise<void>;
  /** The `step-up-code` text carrying the code, for a call (its `call` section). */
  codeText(code: string): string;
  /** What the caller hears: asked for the code, told it was wrong, or told the call cannot continue. */
  prompt(form: 'ask' | 'wrong' | 'refused'): string;
}

/** What answering a call into support reads and writes (`receiveInbound`). */
export interface InboundCallDeps {
  /** The route's room and member, from the pool number called and the hash of the caller's number, or null (`resolveSmsRoute`). */
  resolve(a: { to: string; fromHash: string }): Promise<{ room: string; member: string } | null>;
  /** Whether the member's consent to calls is recorded for this number hash. */
  consentedToCalls(memberArn: string, numberHash: string): Promise<boolean>;
  /** Whether the conversation's type, read from the store no member writes, relays `call`. */
  relaysCall(room: string): Promise<boolean>;
  /** Whether this classification declares a contact center its calls are routed by. */
  contactCenter: boolean;
  /** Add the leg's key to the room's own list. */
  addToList(room: string, ref: string): Promise<'added' | 'present' | 'full' | 'failed'>;
  /** Claim the leg's watch item for the room and the member: the room on success. */
  claim(watchKey: string, watch: { room: string; classification: string; member: string }): Promise<string | null>;
  /** Take an unknown caller's number hash once for the window: true the first time, false inside it. Throws when unanswered. */
  notRecognized(fromHash: string): Promise<boolean>;
  /**
   * Ask the classification's router to route the consented call (`inbound`): it re-reads every fact, checks the member's clearance,
   * starts the contact-center task and watches its contact. True once it has.
   */
  route(a: { room: string; callId: string }): Promise<boolean>;
}

/** What placing a call needs beside the receivers' dependencies. */
export interface PlaceCallDeps extends CallLegDeps {
  account(): Promise<TwilioAccount>;
  /** The IngressApi URL of a delivery kind of this connector (`<base>/twilio/<connector>/<kind>`). */
  url(kind: 'voice' | 'status'): string;
  /** The number the member's issuer holds for them now, read at the call and never kept, or null. */
  numberOf(memberArn: string): Promise<string | null>;
  /** Whether the member's consent to calls is recorded for the salted hash of this number (`mayNotify(..., 'call', ...)`). */
  consentedToCalls(memberArn: string, number: string): Promise<boolean>;
  /** Add the leg's key to the room's own list. */
  addToList(room: string, ref: string): Promise<'added' | 'present' | 'full' | 'failed'>;
  /** Claim the leg's watch item for the room and the member: the room on success, else null or the room holding it. */
  claim(watchKey: string, watch: { room: string; classification: string; member: string; peer?: string }): Promise<string | null>;
  create?: typeof createCall;
  end?: typeof endCall;
}

const HANGUP = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const TERMINAL = new Set(['completed', 'busy', 'failed', 'no-answer', 'canceled']);
/** The terminal statuses of a leg nobody answered. */
const UNANSWERED = new Set(['busy', 'failed', 'no-answer']);
const RECORDING_SID = /^RE[0-9a-f]{32}$/;

/** This connector's route of another kind, named from the signed URL of the delivery in hand. */
export function siblingUrl(d: VerifiedDelivery, kind: 'voice' | 'status' | 'transcription' | 'voicemail'): string {
  return d.url && /^https:\/\/[^?#]+\/(sms|voice|status|transcription|voicemail)$/.test(d.url) ? d.url.replace(/\/[a-z]+$/, `/${kind}`) : '';
}

/** The call a leg belongs to, by the id of its first leg: the caller's own, or the peer a callee's leg names. */
export const callIdOf = (callSid: string, holder: Pick<LegHolder, 'peer'>): string => holder.peer ?? callSid;

const legKeyOf = (classification: string, callSid: string): { watchKey: string; ref: string } | null => {
  const id = callLegId(callSid);
  return id ? { watchKey: refWatchKey(classification, CALL_LEG_KIND, id), ref: callLegRef(id) } : null;
};

/** The conference both legs of a room's call join: derived from the room with the connector's salt, never the room itself. */
export function conferenceNameOf(salt: string, room: string): string {
  return `call-${createHmac('sha256', salt).update(`conference:${room}`).digest('hex').slice(0, 24)}`;
}

/** The consent prompt: one digit, and the declined line when none or another is pressed. Posted back to the same URL. */
export function consentTwiml(prompt: string, declined: string): string {
  return '<?xml version="1.0" encoding="UTF-8"?><Response>'
    + `<Gather input="dtmf" numDigits="1" timeout="10" method="POST"><Say>${esc(prompt)}</Say></Gather>`
    + `<Say>${esc(declined)}</Say><Hangup/></Response>`;
}

/** The consented leg joins the room's conference, its own inbound track transcribed and labeled by the leg. */
export function joinTwiml(a: { leg: string; conference: string; transcriptionUrl: string }): string {
  return '<?xml version="1.0" encoding="UTF-8"?><Response>'
    + `<Start><Transcription name="${esc(a.leg)}" statusCallbackUrl="${esc(a.transcriptionUrl)}" track="inbound_track" inboundTrackLabel="${esc(a.leg)}" partialResults="false"/></Start>`
    + `<Dial><Conference startConferenceOnEnter="true" endConferenceOnExit="true">${esc(a.conference)}</Conference></Dial></Response>`;
}

/**
 * The caller leaves a voicemail: the leg's live transcription stops (the recording's own transcription is posted once), the prompt
 * is said, and the message is recorded, its recording and its transcription each delivered to the `voicemail` route.
 */
export function voicemailTwiml(a: { leg: string; prompt: string; voicemailUrl: string }): string {
  return '<?xml version="1.0" encoding="UTF-8"?><Response>'
    + `<Stop><Transcription name="${esc(a.leg)}"/></Stop><Say>${esc(a.prompt)}</Say>`
    + `<Record maxLength="120" playBeep="true" timeout="5" recordingStatusCallback="${esc(a.voicemailUrl)}" recordingStatusCallbackEvent="completed" transcribe="true" transcribeCallback="${esc(a.voicemailUrl)}"/>`
    + '<Hangup/></Response>';
}

/**
 * A CALLER HELD FOR AN AGENT: their own inbound track transcribed, the `call-hold` line said, and the conversation's conference
 * joined without starting it, so they wait there until the agent's leg starts it. Their leaving ends it.
 */
export function holdTwiml(a: { leg: string; conference: string; transcriptionUrl: string; hold: string }): string {
  return '<?xml version="1.0" encoding="UTF-8"?><Response>'
    + `<Start><Transcription name="${esc(a.leg)}" statusCallbackUrl="${esc(a.transcriptionUrl)}" track="inbound_track" inboundTrackLabel="${esc(a.leg)}" partialResults="false"/></Start>`
    + `<Say>${esc(a.hold)}</Say>`
    + `<Dial><Conference startConferenceOnEnter="false" endConferenceOnExit="true" waitUrl="">${esc(a.conference)}</Conference></Dial></Response>`;
}

/**
 * THE CODE ASKED BY KEYPAD: six digits gathered and posted back to the same route, and the refused line with a hang-up when none
 * is entered, so an absent code routes nothing.
 */
export function codeGatherTwiml(prompt: string, refused: string): string {
  return '<?xml version="1.0" encoding="UTF-8"?><Response>'
    + `<Gather input="dtmf" numDigits="6" timeout="20" method="POST"><Say>${esc(prompt)}</Say></Gather>`
    + `<Say>${esc(refused)}</Say><Hangup/></Response>`;
}

/** A line said, then the call hung up. */
export const sayAndHangUp = (line: string): string => `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${esc(line)}</Say><Hangup/></Response>`;

const E164 = /^\+[1-9]\d{6,14}$/;

/** Whether a delivery is a call the carrier delivered to one of this connector's numbers, as Twilio signed it. */
const isInboundCall = (d: VerifiedDelivery, deps: CallLegDeps): boolean =>
  single(d.params, 'Direction') === 'inbound' && deps.pool.includes(single(d.params, 'To') ?? '') && E164.test(single(d.params, 'From') ?? '');

/**
 * A CALL INTO SUPPORT ON A LEG NO CONVERSATION WATCHES YET: resolved through the caller's route, every fact read live, then the leg
 * claimed for the member and answered with the consent prompt. Anything else hangs up and opens and posts nothing; an unknown
 * caller hears `call-not-recognized` once per number hash in the window.
 */
async function receiveInbound(d: VerifiedDelivery, callSid: string, deps: CallLegDeps & { inbound: InboundCallDeps }): Promise<ReceiverAnswer> {
  const io = deps.inbound;
  const refuse = (reason: string, twiml = HANGUP): ReceiverAnswer => {
    console.log(JSON.stringify({ _auditEvent: 'twilio_inbound_call_refused', connectorId: d.connectorId, reason }));
    return { twiml };
  };
  const fromHash = numberHash(await deps.salt(), single(d.params, 'From') ?? '');
  const route = await io.resolve({ to: single(d.params, 'To') ?? '', fromHash });
  if (!route) {
    // NOTHING IS OPENED OR POSTED: the caller is told once in the window, and only the hash is kept, under its TTL.
    const told = await io.notRecognized(fromHash).catch(() => false);
    return refuse('no-route', told ? sayAndHangUp(deps.line('call-not-recognized')) : HANGUP);
  }
  const closed = await deps.closed(route.room);
  if (closed) return refuse(`conversation-${closed}`);
  if (!(await deps.isMember(route.room, route.member))) return refuse('not-a-member');
  if (!(await deps.isCleared(route.member).catch(() => false))) return refuse('not-cleared');
  if (!(await io.consentedToCalls(route.member, fromHash).catch(() => false))) return refuse('no-consent');
  if (!io.contactCenter || !(await io.relaysCall(route.room).catch(() => false))) return refuse('not-routed');
  // A CALL INTO SUPPORT IS STEPPED UP BEFORE IT IS ROUTED: without the code's dependencies it is never answered.
  if (!deps.stepUp) return refuse('no-step-up');
  const limit = deps.limits ? await deps.limits.refusal(1) : undefined;
  if (limit) return refuse(`over-limit-${limit}`);
  const key = legKeyOf(deps.classification, callSid);
  if (!key) return refuse('malformed');
  const added = await io.addToList(route.room, key.ref);
  if (added === 'full' || added === 'failed') return refuse(`list-${added}`);
  if ((await io.claim(key.watchKey, { room: route.room, classification: deps.classification, member: route.member })) !== route.room) {
    await deps.release(key.watchKey, route.room, key.ref).catch(() => false);
    return refuse('unavailable');
  }
  return { twiml: consentTwiml(deps.line('call-consent'), deps.line('call-consent.declined')) };
}

/** Whether a leg's key, as its watch item says, may still carry the call: open conversation, its member a member now and cleared for it now. */
async function liveLeg(callSid: string, deps: CallLegDeps): Promise<{ holder: LegHolder & { member: string }; watchKey: string; ref: string; why?: undefined } | { why: string }> {
  if (!CALL_SID.test(callSid)) return { why: 'malformed' };
  const key = legKeyOf(deps.classification, callSid);
  if (!key) return { why: 'malformed' };
  const holder = await deps.holderOf(key.watchKey);
  if (!holder || holder.classification !== deps.classification || !holder.member) return { why: 'unknown-leg' };
  const closed = await deps.closed(holder.room);
  if (closed) return { why: `conversation-${closed}` };
  if (!(await deps.isMember(holder.room, holder.member))) return { why: 'not-a-member' };
  if (!(await deps.isCleared(holder.member).catch(() => false))) return { why: 'not-cleared' };
  return { holder: holder as LegHolder & { member: string }, ...key };
}

/** THE `voice` RECEIVER: the consent prompt for a live leg, then the conference on its `1`; a hang-up for anything else. */
export async function receiveVoice(d: VerifiedDelivery, deps: CallLegDeps): Promise<ReceiverAnswer> {
  const callSid = single(d.params, 'CallSid') ?? '';
  const leg = await liveLeg(callSid, deps);
  const inbound = deps.inbound && isInboundCall(d, deps) ? deps.inbound : undefined;
  if (leg.why === 'unknown-leg' && inbound && single(d.params, 'Digits') === undefined) return receiveInbound(d, callSid, { ...deps, inbound });
  if (leg.why !== undefined) {
    console.log(JSON.stringify({ _auditEvent: 'twilio_call_refused', connectorId: d.connectorId, reason: leg.why }));
    return { twiml: HANGUP };
  }
  const digits = single(d.params, 'Digits');
  const routed = inbound !== undefined && !leg.holder.peer;
  // THE CODE, ENTERED BY KEYPAD on a call into support whose consent is recorded: checked, and only a correct one routes the call.
  if (routed && leg.holder.consentedAt && digits !== undefined) return enterCode(d, callSid, leg, inbound, digits, deps);
  if (digits === undefined) return { twiml: consentTwiml(deps.line('call-consent'), deps.line('call-consent.declined')) };
  if (digits !== '1') {
    console.log(JSON.stringify({ _auditEvent: 'twilio_call_declined', connectorId: d.connectorId }));
    return { twiml: `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${esc(deps.line('call-consent.declined'))}</Say><Hangup/></Response>` };
  }
  // CONSENT IS RECORDED BEFORE ANYTHING IS TRANSCRIBED: on the leg's watch item, and in the conversation as its `call-started` line.
  if (!(await deps.consent(leg.watchKey, leg.holder.room, leg.holder.member))) return { twiml: HANGUP };
  // A CALL INTO SUPPORT ASKS FOR THE CODE BEFORE ANYTHING ELSE: sent outbound to the member's number on record, never to the
  // caller's number, and entered by keypad. No contact-center task is started until it is right (`enterCode`).
  if (routed) return askForCode(d, callSid, leg, deps);
  return connectLeg(d, callSid, leg, false, deps);
}

type LiveLeg = { holder: LegHolder & { member: string }; watchKey: string; ref: string };

/** The call's route for its step-up: the transport, the conversation and the member the leg names. */
const callRoute = (leg: LiveLeg): StepUpRoute => ({ via: 'call', room: leg.holder.room, member: leg.holder.member });

/** Refuse a call into support at its step-up: the refused line, the leg released, and no task. */
async function refuseAtStepUp(d: VerifiedDelivery, leg: LiveLeg, deps: CallLegDeps & { stepUp?: CallStepUpDeps }, reason: string): Promise<ReceiverAnswer> {
  console.log(JSON.stringify({ _auditEvent: 'twilio_inbound_call_refused', connectorId: d.connectorId, reason }));
  await deps.release(leg.watchKey, leg.holder.room, leg.ref).catch(() => false);
  return { twiml: deps.stepUp ? sayAndHangUp(deps.stepUp.prompt('refused')) : HANGUP };
}

/** SEND THE CODE to the member's number on record from the pool number called, and ask for it by keypad. */
async function askForCode(d: VerifiedDelivery, callSid: string, leg: LiveLeg, deps: CallLegDeps): Promise<ReceiverAnswer> {
  const su = deps.stepUp;
  const from = single(d.params, 'To') ?? '';
  if (!su || !deps.pool.includes(from)) return refuseAtStepUp(d, leg, deps, 'no-step-up');
  const onRecord = await su.numberOnRecord(leg.holder.member).catch(() => undefined);
  if (!onRecord) return refuseAtStepUp(d, leg, deps, 'no-number-on-record');
  try {
    const code = await issueStepUpCode(su.store, callRoute(leg), Date.now(), { pending: callSid });
    if (!code) return refuseAtStepUp(d, leg, deps, 'no-code');
    await su.send({ from, to: onRecord, body: su.codeText(code) });
  } catch {
    return refuseAtStepUp(d, leg, deps, 'code-not-sent');
  }
  console.log(JSON.stringify({ _auditEvent: 'twilio_call_step_up_required', connectorId: d.connectorId }));
  return { twiml: codeGatherTwiml(su.prompt('ask'), su.prompt('refused')) };
}

/**
 * CHECK THE CODE ENTERED BY KEYPAD (`verifyStepUpCode`): a wrong one is asked again, the third wrong one burns it, and a burned or
 * absent code refuses the call with the templated line and no task. A correct one routes the call to the contact center.
 */
async function enterCode(d: VerifiedDelivery, callSid: string, leg: LiveLeg, inbound: InboundCallDeps, digits: string, deps: CallLegDeps): Promise<ReceiverAnswer> {
  const su = deps.stepUp;
  if (!su) return refuseAtStepUp(d, leg, deps, 'no-step-up');
  const checked = await verifyStepUpCode(su.store, callRoute(leg), digits, Date.now()).catch(() => ({ outcome: 'none' as const }));
  console.log(JSON.stringify({ _auditEvent: 'twilio_call_step_up', connectorId: d.connectorId, outcome: checked.outcome }));
  if (checked.outcome === 'wrong') return { twiml: codeGatherTwiml(su.prompt('wrong'), su.prompt('refused')) };
  if (checked.outcome !== 'stepped-up' || checked.pending !== callSid) return refuseAtStepUp(d, leg, deps, `code-${checked.outcome}`);
  return connectLeg(d, callSid, leg, true, deps, inbound);
}

/**
 * THE CONSENTED LEG JOINS: a call into support is routed first (the router re-reads every fact and the member's clearance and starts
 * the contact-center task; refused, the leg is hung up and released and nothing is posted), then `call-started` is posted, the
 * transcript conversation asked for, and the leg held for an agent or joined to the conference.
 */
async function connectLeg(d: VerifiedDelivery, callSid: string, leg: LiveLeg, routed: boolean, deps: CallLegDeps, inbound?: InboundCallDeps): Promise<ReceiverAnswer> {
  if (routed && !(await inbound!.route({ room: leg.holder.room, callId: callSid }).catch(() => false))) {
    console.log(JSON.stringify({ _auditEvent: 'twilio_inbound_call_refused', connectorId: d.connectorId, reason: 'not-routed-by-the-router' }));
    await deps.release(leg.watchKey, leg.holder.room, leg.ref).catch(() => false);
    return { twiml: HANGUP };
  }
  await deps.post({ room: leg.holder.room, memberArn: leg.holder.member, text: deps.line('call-started'), requestToken: `call-started-${callSid}` });
  // THE CALL'S TRANSCRIPT CONVERSATION IS OPENED FROM ITS FIRST CONSENT, without holding the leg's answer for it.
  await deps.record?.ask({ event: 'started', room: leg.holder.room, callId: callIdOf(callSid, leg.holder) }).catch(() => false);
  const transcriptionUrl = siblingUrl(d, 'transcription');
  if (!transcriptionUrl) return { twiml: HANGUP };
  const conference = conferenceNameOf(await deps.salt(), leg.holder.room);
  if (routed) return { twiml: holdTwiml({ leg: callSid, conference, transcriptionUrl, hold: deps.line('call-hold') }) };
  return { twiml: joinTwiml({ leg: callSid, conference, transcriptionUrl }) };
}

/**
 * THE `transcription` RECEIVER: a final segment of a consented, live leg, posted into the call's transcript conversation under
 * its member. Anything else posts nothing, and nothing is posted into the conversation the call was placed from.
 */
export async function receiveTranscription(d: VerifiedDelivery, deps: CallLegDeps): Promise<ReceiverAnswer> {
  if (single(d.params, 'TranscriptionEvent') !== 'transcription-content' || single(d.params, 'Final') !== 'true') return {};
  const callSid = single(d.params, 'CallSid') ?? '';
  const leg = await liveLeg(callSid, deps);
  if (leg.why !== undefined) {
    console.log(JSON.stringify({ _auditEvent: 'twilio_transcription_refused', connectorId: d.connectorId, reason: leg.why }));
    // A MEMBER NO LONGER CLEARED stops hearing the call too: their leg is ended, not only their lines withheld.
    if (leg.why === 'not-cleared' && deps.hangUp) await deps.hangUp(callSid).catch(() => undefined);
    return {};
  }
  if (!leg.holder.consentedAt) {
    console.log(JSON.stringify({ _auditEvent: 'twilio_transcription_refused', connectorId: d.connectorId, reason: 'no-consent' }));
    return {};
  }
  let text = '';
  try { text = String((JSON.parse(single(d.params, 'TranscriptionData') ?? '{}') as { transcript?: unknown }).transcript ?? ''); } catch { return {}; }
  const sequence = single(d.params, 'SequenceId') ?? '';
  if (!text.trim() || !/^\d{1,9}$/.test(sequence)) return {};
  const record = deps.record;
  const speaker = personIdFromArn(leg.holder.member);
  if (!record || !speaker) return {};
  const callId = callIdOf(callSid, leg.holder);
  const at = Date.parse(single(d.params, 'Timestamp') ?? '') || Date.now();
  // ONE REQUEST TOKEN PER SEGMENT, from the call, the speaker and the leg's own sequence, as a meeting's turn is tokened: a
  // segment delivered twice, or posted again after the open, is one line. A segment longer than one message holds is posted
  // as consecutive lines within the budget, as a meeting's turn is (`mergeTurns`), each part its own token.
  const lines = splitIntoChunks(text, TURN_CONTENT_BUDGET).map((part, i) => ({
    room: leg.holder.room, callId, memberArn: leg.holder.member, text: part, at,
    requestToken: turnRequestToken(callId, { speaker, resultIds: i === 0 ? [callSid, sequence] : [callSid, sequence, `part-${i}`] }),
  }));
  const postAll = async (): Promise<boolean> => {
    for (const l of lines) if (!(await record.line(l).catch(() => false))) return false;
    return true;
  };
  if (await postAll()) return {};
  if (!(await record.ask({ event: 'started', room: leg.holder.room, callId, wait: true }).catch(() => false))) {
    console.log(JSON.stringify({ _auditEvent: 'twilio_transcription_refused', connectorId: d.connectorId, reason: 'no-transcript-conversation' }));
    return {};
  }
  await postAll();
  return {};
}

/** THE `status` RECEIVER: a leg's end posts `call-ended` under its member when it had consented, and releases the leg. */
export async function receiveStatus(d: VerifiedDelivery, deps: CallLegDeps): Promise<ReceiverAnswer> {
  const callSid = single(d.params, 'CallSid') ?? '';
  if (!TERMINAL.has(single(d.params, 'CallStatus') ?? '')) return {};
  const key = CALL_SID.test(callSid) ? legKeyOf(deps.classification, callSid) : null;
  if (!key) return {};
  const holder = await deps.holderOf(key.watchKey);
  if (!holder || holder.classification !== deps.classification) return {};
  // EVERY LEG'S MINUTES COUNT AGAINST THE HOUR'S LIMIT, once: the leg is released below, so a repeat finds no watched leg.
  await deps.limits?.charge(legMinutes(single(d.params, 'CallDuration'))).catch(() => console.warn('[call-legs] a leg\'s minutes were not counted'));
  const leg = await liveLeg(callSid, deps);
  if (leg.why === undefined && leg.holder.consentedAt) {
    await deps.post({ room: leg.holder.room, memberArn: leg.holder.member, text: deps.line('call-ended'), requestToken: `call-ended-${callSid}` });
    // THE CALL ENDS WITH ITS FIRST LEG TO LEAVE (each leg ends the conference on exit): its ended card and summary are asked
    // once per leg, and the router posts the card once per call. A caller leaving a voicemail is asked at the voicemail's
    // transcription instead (`receiveVoicemail`), so the summary turn reads it.
    if (!leg.holder.voicemailAt) await deps.record?.ask({ event: 'ended', room: leg.holder.room, callId: callIdOf(callSid, leg.holder) }).catch(() => false);
  }
  // THE CALL ENDS WHOLE when its first leg ends, or a leg that was on it: every other leg of the call is hung up, so a party still
  // ringing never answers into a call nobody else is on. An unanswered callee's end sends its caller to voicemail instead.
  if (!holder.peer || holder.consentedAt) await endCallWhole(callSid, holder, deps);
  // A CALLER LEAVING A VOICEMAIL KEEPS THEIR LEG until the voicemail is posted (`receiveVoicemail`), or the member leaves or the
  // conversation archives, which release every key it holds.
  if (holder.voicemailAt) return {};
  if (UNANSWERED.has(single(d.params, 'CallStatus') ?? '') && !holder.consentedAt && holder.peer) await toVoicemail(d, holder, deps);
  if (!(await deps.release(key.watchKey, holder.room, key.ref))) console.warn('[call-legs] a leg was not released; it is refused at use');
  return {};
}

/**
 * END EVERY OTHER LEG OF A CALL: each `call-leg` key the room lists whose item names this room and this call (the call's first
 * leg, or a leg naming it as its peer). Each is hung up and released, so it is ended once: a repeat finds no key. A leg leaving a
 * voicemail is the caller's, kept until the voicemail is posted. Best-effort: a leg left live is refused by every receiver once
 * its key is released.
 */
async function endCallWhole(callSid: string, holder: LegHolder, deps: CallLegDeps): Promise<void> {
  if (!deps.legsOf || !deps.hangUp) return;
  const callId = callIdOf(callSid, holder);
  const refs = await deps.legsOf(holder.room).catch(() => [] as string[]);
  for (const ref of refs) {
    const other = ref.startsWith(`${CALL_LEG_KIND}#`) ? ref.slice(CALL_LEG_KIND.length + 1) : '';
    if (!CALL_SID.test(other) || other === callSid) continue;
    const key = legKeyOf(deps.classification, other);
    const h = key ? await deps.holderOf(key.watchKey).catch(() => null) : null;
    if (!key || !h || h.room !== holder.room || h.classification !== deps.classification || h.voicemailAt) continue;
    if (other !== callId && h.peer !== callId) continue;
    await deps.hangUp(other).catch(() => console.warn('[call-legs] a leg of an ended call could not be hung up; its key is released'));
    if (!(await deps.release(key.watchKey, holder.room, key.ref))) console.warn('[call-legs] a leg of an ended call was not released; it is refused at use');
  }
}

/** SEND THE CALLER OF AN UNANSWERED LEG TO LEAVE A VOICEMAIL: only while their own leg is live, in the same room, and consented. */
async function toVoicemail(d: VerifiedDelivery, unanswered: LegHolder, deps: CallLegDeps): Promise<void> {
  const voicemailUrl = siblingUrl(d, 'voicemail');
  if (!deps.voicemail || !unanswered.peer || !voicemailUrl) return;
  const caller = await liveLeg(unanswered.peer, deps);
  if (caller.why !== undefined || caller.holder.room !== unanswered.room || !caller.holder.consentedAt || caller.holder.voicemailAt) return;
  if (!(await deps.consent(caller.watchKey, caller.holder.room, caller.holder.member, 'voicemailAt'))) return;
  const redirected = await deps.voicemail.redirect(unanswered.peer, voicemailTwiml({ leg: unanswered.peer, prompt: deps.line('call-voicemail.prompt'), voicemailUrl })).catch(() => false);
  if (!redirected) console.warn('[call-legs] a caller could not be sent to leave a voicemail');
}

/**
 * THE `voicemail` RECEIVER: a recording, or its transcription, of a leg marked to leave a voicemail, while its conversation is open
 * and its member a member. The recording is kept as the caller's file of the conversation and posted under them; the
 * transcription is posted under them; then the recording is deleted from the account and the leg released. Each post carries a
 * request token from the recording's id, so a delivery taken twice, or the recording read on both deliveries, posts once.
 */
export async function receiveVoicemail(d: VerifiedDelivery, deps: CallLegDeps): Promise<ReceiverAnswer> {
  const callSid = single(d.params, 'CallSid') ?? '';
  const recordingSid = single(d.params, 'RecordingSid') ?? '';
  const vm = deps.voicemail;
  if (!vm || !RECORDING_SID.test(recordingSid)) return {};
  const leg = await liveLeg(callSid, deps);
  if (leg.why !== undefined || !leg.holder.consentedAt || !leg.holder.voicemailAt) {
    console.log(JSON.stringify({ _auditEvent: 'twilio_voicemail_refused', connectorId: d.connectorId, reason: leg.why ?? 'not-a-voicemail' }));
    return {};
  }
  const { room, member } = leg.holder;
  const transcription = single(d.params, 'TranscriptionStatus');
  if (transcription === undefined && single(d.params, 'RecordingStatus') !== 'completed') return {};
  // THE RECORDING, ON EITHER DELIVERY: whichever arrives first keeps it in the conversation, and the other posts nothing new.
  const bytes = await vm.fetch(recordingSid);
  const attachment = await vm.store({ room, memberArn: member, recordingSid, bytes });
  if (!attachment) return {};
  await vm.postFile({ room, memberArn: member, text: deps.line('call-voicemail'), requestToken: `voicemail-${recordingSid}`, attachment });
  if (transcription === undefined) return {};
  const text = (single(d.params, 'TranscriptionText') ?? '').trim();
  const callId = callIdOf(callSid, leg.holder);
  if (transcription === 'completed' && text) {
    await deps.post({ room, memberArn: member, text, requestToken: `voicemail-text-${recordingSid}` });
    // THE VOICEMAIL'S SUMMARY (owner decision 3): its transcription is a line of the call's transcript conversation too, so the
    // call's end runs the meeting's summary turn on it, and the owning assistant's card says it, never the caller.
    await voicemailLine(deps, { room, callId, memberArn: member, text, recordingSid });
  }
  // THE CALL ENDED WITH ITS VOICEMAIL: its card and summary are asked once the transcription has landed, or failed.
  await deps.record?.ask({ event: 'ended', room, callId }).catch(() => false);
  await vm.discard(recordingSid);
  if (!(await deps.release(leg.watchKey, room, leg.ref))) console.warn('[call-legs] a voicemail leg was not released; it is refused at use');
  return {};
}

/** The voicemail's transcription as one line of the call's transcript conversation, opened first where it is not yet. */
async function voicemailLine(deps: CallLegDeps, a: { room: string; callId: string; memberArn: string; text: string; recordingSid: string }): Promise<void> {
  const record = deps.record;
  const speaker = personIdFromArn(a.memberArn);
  if (!record || !speaker) return;
  const lines = splitIntoChunks(a.text, TURN_CONTENT_BUDGET).map((part, i) => ({
    room: a.room, callId: a.callId, memberArn: a.memberArn, text: part, at: Date.now(),
    requestToken: turnRequestToken(a.callId, { speaker, resultIds: i === 0 ? ['voicemail', a.recordingSid] : ['voicemail', a.recordingSid, `part-${i}`] }),
  }));
  const postAll = async (): Promise<boolean> => {
    for (const l of lines) if (!(await record.line(l).catch(() => false))) return false;
    return true;
  };
  if (await postAll()) return;
  if (await record.ask({ event: 'started', room: a.room, callId: a.callId, wait: true }).catch(() => false)) await postAll();
}

export type PlaceCall =
  | { ok: true; legs: [string, string] }
  | { ok: false; reason: 'same-person' | 'closed' | 'not-a-member' | 'not-cleared' | 'no-number' | 'no-consent' | 'no-pool' | 'list-full' | 'unavailable' | 'dial-failed' }
  | { ok: false; reason: 'over-limit'; limit: CallLimitRefusal };

/**
 * PLACE A CALL FROM A CONVERSATION between two of its members (FR1): both must be members now, the conversation open in the
 * connector's classification, and each one's consent to calls recorded for the number their issuer holds now: a number without
 * it is never dialed. The caller's leg is placed first, then the callee's, each from the deployment's number and each watched
 * for its member before it can be answered. A leg whose watch does not land is ended, and so is the other.
 */
export async function placeCall(a: { room: string; callerArn: string; calleeArn: string }, deps: PlaceCallDeps): Promise<PlaceCall> {
  if (a.callerArn === a.calleeArn) return { ok: false, reason: 'same-person' };
  if (await deps.closed(a.room)) return { ok: false, reason: 'closed' };
  for (const m of [a.callerArn, a.calleeArn]) if (!(await deps.isMember(a.room, m))) return { ok: false, reason: 'not-a-member' };
  for (const m of [a.callerArn, a.calleeArn]) if (!(await deps.isCleared(m).catch(() => false))) return { ok: false, reason: 'not-cleared' };
  const from = deps.pool[0];
  if (!from) return { ok: false, reason: 'no-pool' };
  const numbers = await Promise.all([deps.numberOf(a.callerArn), deps.numberOf(a.calleeArn)]);
  if (!numbers[0] || !numbers[1]) return { ok: false, reason: 'no-number' };
  for (const [i, m] of [a.callerArn, a.calleeArn].entries()) {
    if (!(await deps.consentedToCalls(m, numbers[i]!).catch(() => false))) return { ok: false, reason: 'no-consent' };
  }
  // THE DEPLOYMENT'S SPEND LIMITS, before anything is dialed: a call over a limit, or whose limit cannot be read, is not placed.
  const limit = deps.limits ? await deps.limits.refusal(2) : undefined;
  if (limit) return { ok: false, reason: 'over-limit', limit };
  const account = await deps.account();
  const create = deps.create ?? createCall;
  const end = deps.end ?? endCall;
  const placed: string[] = [];
  const listed: Array<{ watchKey: string; ref: string }> = [];
  // A CALL THAT CANNOT BE PLACED WHOLE IS ENDED WHOLE: each placed leg is ended, and each listed key released, so no half call rings.
  const undo = async (reason: Exclude<Extract<PlaceCall, { ok: false }>['reason'], 'over-limit'>): Promise<PlaceCall> => {
    for (const sid of placed) await end(account, sid, undefined, a.room).catch(() => undefined);
    for (const k of listed) await deps.release(k.watchKey, a.room, k.ref).catch(() => false);
    return { ok: false, reason };
  };
  for (const [i, member] of [a.callerArn, a.calleeArn].entries()) {
    let sid: string;
    try {
      sid = await create(account, { from, to: numbers[i]!, twimlUrl: deps.url('voice'), statusCallback: deps.url('status'), on: { room: a.room, member } });
    } catch {
      return undo('dial-failed');
    }
    placed.push(sid);
    const key = legKeyOf(deps.classification, sid);
    if (!key) return undo('dial-failed');
    const added = await deps.addToList(a.room, key.ref);
    if (added === 'full') return undo('list-full');
    if (added === 'failed') return undo('unavailable');
    listed.push(key);
    // THE CALLEE'S LEG NAMES THE CALLER'S AS ITS PEER, so a leg nobody answers finds the caller who may leave a voicemail.
    const peer = i === 1 ? placed[0] : undefined;
    if ((await deps.claim(key.watchKey, { room: a.room, classification: deps.classification, member, ...(peer ? { peer } : {}) })) !== a.room) return undo('unavailable');
  }
  return { ok: true, legs: placed as [string, string] };
}
