/**
 * A PHONE CALL ON THE ACCOUNT'S EXISTING PSTN AUDIO, TAKEN INTO THE DEPLOYMENT'S MEETINGS (DESIGN-ASSISTANT-MEETINGS C.2.1).
 *
 * The SIP media application invokes its endpoint for every event of a call, and the endpoint answers with actions. This is
 * that answer, as a function of the event and the call's own `TransactionAttributes`, which carry the call's state from one
 * event to the next, so the flow keeps no store of its own (tenet D8):
 *
 *  1. A call arrives. The caller's number is read from the `X-Original-Caller` header the carrier's leg sets, and looked up
 *     among the verified numbers of the callers' pool. One person: the call is theirs. Several: the caller chooses by a
 *     keypad digit, the only thing the flow ever matches (tenet D11). None, or a withheld number: a conversation of the
 *     deployment's declared phone-call type is opened for the answerer, and the call rings there the same way, so every caller
 *     reaches a person.
 *     BEFORE A CALLER IS TAKEN AS A PERSON, the person is checked now (`reaches`): still a member of their own conversation, and
 *     their current clearance still reaching the classification. A person who is not, or whose reading fails, is never offered
 *     and never joined as themselves: the call goes the way of a caller no number names, so it still reaches someone.
 *     A NUMBER IS NOT YET A VERIFIED IDENTITY. Caller-ID can be spoofed, and the verification a caller is to pass before being
 *     taken as the person (a one-time code by SMS or email, a personal PIN, a call back, an approval on a signed-in device) is
 *     planned and not built (DESIGN-ASSISTANT-MEETINGS C.2.1, "Caller verification").
 *  2. The person's own conversation starts its meeting through the classification's run entry, which rings its members, the
 *     answerer among them. The caller joins that meeting at once, as their own attendee (their AppInstanceUser id, tenet
 *     D1), so whoever answers in the app finds them there, and a phone and a browser are one meeting.
 *  3. While the call rings, the flow looks for the answerer among the meeting's attendees at each pause. Someone joined: the
 *     caller is told and the flow lets the meeting carry the call. Nobody in `ringSeconds`: the caller leaves the meeting and
 *     records a voicemail, which is kept under the conversation it belongs to and published as an event.
 *
 * BEFORE ANYTHING RINGS, the deployment's call limits admit the call (`admit`): calls a number makes in an hour, calls at once,
 * and the minutes the hour has carried, with an operator's switch that stops every call. A limit that cannot be read refuses
 * (a spend limit fails closed). A call admitted gives its place back, and its minutes are counted, when it ends (`release`).
 *
 * Every line the caller hears is the deployment's own (`pstnAudio.lines`). No caller is left in silence (tenet D5): a step that
 * fails says the deployment's `unavailable` line and ends the call. A number is never written to a log.
 */

export interface SmaParticipant {
  CallId: string;
  ParticipantTag?: string;
  From?: string;
  To?: string;
  Status?: string;
  SipHeaders?: Record<string, string>;
}

export interface SmaEvent {
  InvocationEventType: string;
  CallDetails: {
    TransactionId: string;
    TransactionAttributes?: Record<string, string>;
    SipMediaApplicationId?: string;
    Participants: SmaParticipant[];
  };
  ActionData?: { Type?: string; ReceivedDigits?: string; ErrorType?: string; Parameters?: Record<string, unknown> };
}

export interface SmaAction { Type: string; Parameters: Record<string, unknown> }
export interface SmaResponse { SchemaVersion: '1.0'; Actions: SmaAction[]; TransactionAttributes?: Record<string, string> }

export interface CallLines {
  language: string; voice: string;
  greeting: string; stillRinging: string; connected: string; whichPerson: string;
  leaveMessage: string; messageTaken: string; unavailable: string;
}

/** A person a number belongs to: their person id and the name they are offered by when a number has several. */
export interface Callee { personId: string; name: string }

export interface CallFlowDeps {
  lines: CallLines;
  ringSeconds: number;
  voicemailSeconds: number;
  voicemailBucket: string;
  /** The classification the call is taken in, which names the voicemail's key. */
  classification: string;
  /** The person a call is for: whose arrival in the meeting answers it. */
  answerer: string;
  now: () => number;
  /** The people whose verified number this is (E.164), at most a handful. */
  peopleWithNumber: (number: string) => Promise<Callee[]>;
  /** Whether the call may be taken now: undefined when it may, else the limit that refuses it. Fails closed. */
  admit: (number: string | undefined) => Promise<string | undefined>;
  /** An admitted call ended: its place given back and its minutes counted. */
  release: (minutes: number) => Promise<void>;
  /** A conversation of the deployment's phone-call type, opened for the answerer, for a caller no person's number names. */
  openCallConversation?: () => Promise<string | undefined>;
  /**
   * Whether the person may be taken as the caller now: still a member of their own conversation (`channelArn`) and still cleared
   * for the classification. `'reaches'` only on both; any other answer, a failed read included, takes the call as unknown.
   */
  reaches: (personId: string, channelArn: string) => Promise<'reaches' | 'not-a-member' | 'not-cleared' | 'unread'>;
  /** The person's own conversation, where their call's meeting runs. Undefined where the classification declares none. */
  ownConversationOf: (personId: string) => string | undefined;
  /** Starts (or finds) the conversation's meeting through the run entry, which rings its members. `startedBy` is a person id. */
  startMeeting: (channelArn: string, startedBy: string) => Promise<{ meetingId: string; meetingConversationArn: string } | { refused: string }>;
  /** The caller's attendee in the meeting: their join token. `externalId` is their person id, or the call's own for an unknown caller. */
  attend: (meetingId: string, externalId: string) => Promise<{ attendeeId: string; joinToken: string }>;
  /** The person ids of the meeting's attendees now. */
  attendees: (meetingId: string) => Promise<string[]>;
  /** Takes the caller out of the meeting before a voicemail, so the recording hears only them. */
  leave: (meetingId: string, attendeeId: string) => Promise<void>;
  /** Tells the deployment a voicemail was left: where it is kept, whose conversation it belongs to, how long it ran. */
  voicemailLeft: (v: { key: string; channelArn?: string; personId?: string; transactionId: string }) => Promise<void>;
  log: (code: string, fields?: Record<string, string | number>) => void;
}

/** How often, in seconds, the flow looks for the answerer while the call rings. */
export const RING_PAUSE_SECONDS = 3;
/** Every how many pauses the caller hears `stillRinging`. */
export const STILL_RINGING_EVERY = 3;
/** The most people a number is offered between by a keypad digit. */
export const MOST_CHOICES = 4;
const E164 = /^\+[1-9]\d{6,14}$/;

const speech = (d: CallFlowDeps, body: string) => ({ Text: `<speak>${body}</speak>`, Engine: 'neural', LanguageCode: d.lines.language, TextType: 'ssml', VoiceId: d.lines.voice });
const escape = (s: string) => s.replace(/[<>&"']/g, ' ');
const say = (d: CallFlowDeps, callId: string, body: string): SmaAction => ({ Type: 'Speak', Parameters: { CallId: callId, ...speech(d, body) } });
const pause = (d: CallFlowDeps, callId: string, line?: string): SmaAction => say(d, callId, `${line ? `${line} ` : ''}<break time="${RING_PAUSE_SECONDS}s"/>`);
const hangup = (callId: string, code = 0): SmaAction => ({ Type: 'Hangup', Parameters: { CallId: callId, SipResponseCode: String(code) } });
const answer = (Actions: SmaAction[], TransactionAttributes?: Record<string, string>): SmaResponse => ({ SchemaVersion: '1.0', Actions, ...(TransactionAttributes ? { TransactionAttributes } : {}) });

/** The caller's leg: the one the carrier brought in. */
function legA(e: SmaEvent): SmaParticipant | undefined {
  return e.CallDetails.Participants.find((p) => p.ParticipantTag === 'LEG-A') ?? e.CallDetails.Participants[0];
}

/** The number the carrier says called, from its SIP header, or undefined. Never the SIP From, which names the carrier. */
export function callerNumberOf(p: SmaParticipant | undefined): string | undefined {
  const h = p?.SipHeaders ?? {};
  const raw = h['X-Original-Caller'] ?? h['x-original-caller'];
  const n = typeof raw === 'string' ? raw.trim() : '';
  return E164.test(n) ? n : undefined;
}

/** The ending: the deployment's `unavailable` line, then the call ends. */
function unavailable(d: CallFlowDeps, callId: string, code: string, attrs: Record<string, string> = {}): SmaResponse {
  d.log(code);
  return answer([say(d, callId, escape(d.lines.unavailable)), hangup(callId)], { ...attrs, stage: 'ended' });
}

/** The voicemail: the caller hears the deployment's line and records up to `voicemailSeconds`, under its conversation. */
function voicemail(d: CallFlowDeps, e: SmaEvent, callId: string, attrs: Record<string, string>): SmaResponse {
  const where = attrs.channelArn ? attrs.channelArn.split('/channel/')[1] ?? 'unknown' : 'unknown';
  const key = `voicemail/${d.classification}/${where}/${e.CallDetails.TransactionId}.wav`;
  return answer([
    say(d, callId, escape(d.lines.leaveMessage)),
    {
      Type: 'RecordAudio',
      Parameters: {
        CallId: callId, DurationInSeconds: d.voicemailSeconds, SilenceDurationInSeconds: 5, SilenceThreshold: 100,
        RecordingTerminators: ['#'], RecordingDestination: { Type: 'S3', BucketName: d.voicemailBucket, Prefix: key },
      },
    },
  ], { ...attrs, stage: 'voicemail', voicemailKey: key });
}

/** Opens the person's own meeting and joins the caller to it. */
async function connect(d: CallFlowDeps, e: SmaEvent, callId: string, personId: string, attrs: Record<string, string>): Promise<SmaResponse> {
  const channelArn = d.ownConversationOf(personId);
  if (!channelArn) return unavailable(d, callId, 'NO_OWN_CONVERSATION', attrs);
  // CHECKED AGAIN HERE, after a choice: the person chosen by a keypad digit is held to the same reading as one matched alone.
  const now = await d.reaches(personId, channelArn).catch(() => 'unread' as const);
  if (now !== 'reaches') {
    d.log('NOT_TAKEN_AS_PERSON', { reason: now });
    return connectUnknown(d, e, callId, attrs);
  }
  return ring(d, e, callId, { ...attrs, channelArn, personId }, personId, personId);
}

/** A caller no person's number names: a phone-call conversation opened for the answerer, which rings the same way. */
async function connectUnknown(d: CallFlowDeps, e: SmaEvent, callId: string, attrs: Record<string, string>): Promise<SmaResponse> {
  const channelArn = d.openCallConversation ? await d.openCallConversation() : undefined;
  if (!channelArn) {
    d.log('NO_CALL_CONVERSATION');
    return voicemail(d, e, callId, attrs);
  }
  return ring(d, e, callId, { ...attrs, channelArn }, d.answerer, `pstn-${e.CallDetails.TransactionId}`.slice(0, 64));
}

/** Starts the conversation's meeting, which rings its members, and joins the caller to it at once. */
async function ring(d: CallFlowDeps, e: SmaEvent, callId: string, attrs: Record<string, string>, startedBy: string, externalId: string): Promise<SmaResponse> {
  const started = await d.startMeeting(attrs.channelArn, startedBy);
  if ('refused' in started) {
    // A meeting that could not start still takes a message, kept under the conversation.
    d.log('MEETING_REFUSED', { refused: started.refused });
    return voicemail(d, e, callId, attrs);
  }
  const { attendeeId, joinToken } = await d.attend(started.meetingId, externalId);
  d.log('CALLER_JOINING', { meetingId: started.meetingId });
  return answer([
    say(d, callId, escape(d.lines.greeting)),
    { Type: 'JoinChimeMeeting', Parameters: { CallId: callId, JoinToken: joinToken, MeetingId: started.meetingId } },
  ], { ...attrs, stage: 'ringing', meetingId: started.meetingId, attendeeId, since: String(d.now()), pauses: '0' });
}

/** One event of the call, answered. */
export async function takeCall(e: SmaEvent, d: CallFlowDeps): Promise<SmaResponse> {
  const leg = legA(e);
  const callId = leg?.CallId ?? '';
  const attrs = { ...(e.CallDetails.TransactionAttributes ?? {}) };
  try {
    switch (e.InvocationEventType) {
      case 'NEW_INBOUND_CALL': return await arrived(d, e, callId);
      case 'ACTION_SUCCESSFUL': return await stepDone(d, e, callId, attrs);
      case 'ACTION_FAILED': {
        d.log('ACTION_FAILED', { action: e.ActionData?.Type ?? '', error: e.ActionData?.ErrorType ?? '' });
        // The caller hung up first: nobody is left to hear anything, and the HANGUP event that follows ends the call.
        if (e.ActionData?.ErrorType === 'CallAlreadyDisconnected') return answer([]);
        // A recording that failed still ends kindly; anything else that failed while ringing goes to voicemail once.
        if (attrs.stage === 'ringing') return voicemail(d, e, callId, attrs);
        return unavailable(d, callId, 'STEP_FAILED');
      }
      case 'HANGUP': {
        d.log('HUNG_UP', { stage: attrs.stage ?? 'none' });
        if (attrs.admittedAt) {
          const minutes = Math.max(1, Math.ceil((d.now() - Number(attrs.admittedAt)) / 60000));
          await d.release(minutes).catch(() => d.log('RELEASE_FAILED'));
        }
        return answer([]);
      }
      default:
        return answer([]);
    }
  } catch (err) {
    d.log('FAILED', { stage: attrs.stage ?? 'arrival', error: (err as Error).name ?? 'Error' });
    return unavailable(d, callId, 'FAILED', attrs);
  }
}

async function arrived(d: CallFlowDeps, e: SmaEvent, callId: string): Promise<SmaResponse> {
  const number = callerNumberOf(legA(e));
  // THE LIMITS FIRST: a refused call ends with the deployment's line and holds no place (it was never admitted).
  const refused = await d.admit(number);
  if (refused) return unavailable(d, callId, `REFUSED_${refused.toUpperCase()}`);
  const admitted = { admittedAt: String(d.now()) };
  if (!number) {
    d.log('NO_CALLER_NUMBER');
    return connectUnknown(d, e, callId, admitted);
  }
  // ONLY PEOPLE WHO REACH THEIR OWN CONVERSATION NOW are offered: a person removed or no longer cleared is never named to a caller.
  const matched = (await d.peopleWithNumber(number)).slice(0, MOST_CHOICES);
  const people: Callee[] = [];
  for (const p of matched) {
    const own = d.ownConversationOf(p.personId);
    if (own && (await d.reaches(p.personId, own).catch(() => 'unread' as const)) === 'reaches') people.push(p);
  }
  d.log('CALLER_LOOKED_UP', { matches: matched.length, reaching: people.length });
  if (people.length === 0) return connectUnknown(d, e, callId, admitted);
  if (people.length === 1) return connect(d, e, callId, people[0].personId, admitted);
  const prompt = people.map((p, i) => escape(d.lines.whichPerson.replace('{digit}', String(i + 1)).replace('{name}', p.name))).join(' <break time="300ms"/> ');
  return answer([{
    Type: 'SpeakAndGetDigits',
    Parameters: {
      CallId: callId, InputDigitsRegex: `^[1-${people.length}]$`, SpeechParameters: speech(d, prompt), FailureSpeechParameters: speech(d, prompt),
      MinNumberOfDigits: 1, MaxNumberOfDigits: 1, Repeat: 3, InBetweenDigitsDurationInMilliseconds: 5000, RepeatDurationInMilliseconds: 10000,
    },
  }], { ...admitted, stage: 'choosing', choices: people.map((p) => p.personId).join(',') });
}

async function stepDone(d: CallFlowDeps, e: SmaEvent, callId: string, attrs: Record<string, string>): Promise<SmaResponse> {
  switch (attrs.stage) {
    case 'choosing': {
      const choices = (attrs.choices ?? '').split(',').filter(Boolean);
      const picked = Number(e.ActionData?.ReceivedDigits ?? '');
      const personId = Number.isInteger(picked) && picked >= 1 ? choices[picked - 1] : undefined;
      const kept: Record<string, string> = attrs.admittedAt ? { admittedAt: attrs.admittedAt } : {};
      return personId ? connect(d, e, callId, personId, kept) : connectUnknown(d, e, callId, kept);
    }
    case 'ringing': {
      const meetingId = attrs.meetingId ?? '';
      const here = await d.attendees(meetingId);
      if (here.includes(d.answerer)) {
        d.log('ANSWERED', { meetingId });
        return answer([say(d, callId, escape(d.lines.connected))], { ...attrs, stage: 'connected' });
      }
      const elapsed = (d.now() - Number(attrs.since ?? d.now())) / 1000;
      if (elapsed >= d.ringSeconds) {
        d.log('NOT_ANSWERED', { meetingId, seconds: Math.round(elapsed) });
        if (attrs.attendeeId) await d.leave(meetingId, attrs.attendeeId).catch(() => d.log('LEAVE_FAILED', { meetingId }));
        return voicemail(d, e, callId, attrs);
      }
      const pauses = Number(attrs.pauses ?? '0') + 1;
      const line = pauses % STILL_RINGING_EVERY === 0 ? escape(d.lines.stillRinging) : undefined;
      return answer([pause(d, callId, line)], { ...attrs, pauses: String(pauses) });
    }
    case 'voicemail': {
      if (e.ActionData?.Type !== 'RecordAudio') return answer([]);
      await d.voicemailLeft({ key: attrs.voicemailKey ?? '', channelArn: attrs.channelArn, personId: attrs.personId, transactionId: e.CallDetails.TransactionId })
        .catch(() => d.log('VOICEMAIL_NOT_PUBLISHED'));
      return answer([say(d, callId, escape(d.lines.messageTaken)), hangup(callId)], { ...attrs, stage: 'ended' });
    }
    // Connected, or ended: the meeting carries the call, and nothing more is said.
    default:
      return answer([]);
  }
}
