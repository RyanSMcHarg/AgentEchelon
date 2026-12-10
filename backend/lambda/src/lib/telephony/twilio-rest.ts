/**
 * THE TWILIO CONNECTOR'S REST CALLS (DESIGN-TELEPHONY section 2; SPEC-TELEPHONY FR12): the only place the platform asks Twilio to
 * send a text or place a call. Each call is authenticated with the connector's account SID and its one secret, the auth token;
 * neither is logged. Two functions hold the token: the connector's ingress, which verifies each delivery's signature with it, and
 * the connector's sender (`twilio-sender.ts`). Every other function holds an account that names the sender instead
 * (`{ accountSid, sender }`), and each call below is then a typed request the sender checks and makes. A caller reaches these
 * only after its own membership, clearance and consent checks, and after the route or leg it sends on is a key its conversation
 * watches.
 *
 * These calls write nothing on the platform: what was said is the channel message that asked for the send.
 */

/**
 * THE ACCOUNT A CALL IS MADE ON: the token itself (the ingress and the sender), or the connector's sender function, by its ARN or
 * name, which holds the token and makes the call (every other function).
 */
export type TwilioAccount = { accountSid: string; authToken: string } | { accountSid: string; sender: string };

/** The calls a function that does not hold the token asks the connector's sender to make, each a typed request. */
export const SENDER_OPS = ['sendSms', 'createCall', 'endCall', 'sayAndHangUp', 'liveCallSids', 'muteParticipant', 'conferenceMutes', 'verifyCall'] as const;
export type SenderOp = (typeof SENDER_OPS)[number];

/** What the sender answers: the call's result, or the HTTP status of a call that did not succeed (0 for a refused request). */
export type SenderAnswer = { ok: true; result: unknown } | { ok: false; status: number };

type Invoke = (functionName: string, payload: { op: SenderOp; args: unknown }) => Promise<SenderAnswer>;

let lambdaClient: LambdaClient | undefined;
const defaultInvoke: Invoke = async (functionName, payload) => {
  const out = await (lambdaClient ??= new LambdaClient({})).send(new InvokeCommand({ FunctionName: functionName, Payload: Buffer.from(JSON.stringify(payload)) }));
  if (out.FunctionError || !out.Payload) return { ok: false, status: 0 };
  return JSON.parse(Buffer.from(out.Payload).toString('utf8')) as SenderAnswer;
};
let invokeSender: Invoke = defaultInvoke;

/** Tests: replace how the sender is invoked. */
export function __setSenderInvoke(f?: Invoke): void { invokeSender = f ?? defaultInvoke; }

async function viaSender<T>(account: { sender: string }, op: SenderOp, args: unknown): Promise<T> {
  const answer = await invokeSender(account.sender, { op, args });
  if (answer && answer.ok === true) return answer.result as T;
  throw new TwilioCallFailed(Number((answer as { status?: unknown } | undefined)?.status) || 0);
}

const holdsSender = (account: TwilioAccount): account is { accountSid: string; sender: string } => 'sender' in account && !!account.sender;
/** The token, on a function that holds it. A call the sender does not make is refused on a function that does not. */
const tokenOf = (account: TwilioAccount): string => ('authToken' in account ? account.authToken : '');

/**
 * THE ACCOUNT A FUNCTION'S CONFIGURATION NAMES: its connector's sender where the configuration names one, which is every function
 * but the ingress and the sender; otherwise the token, read from its secret.
 */
export async function twilioAccountOf(
  c: { accountSid: string; sender?: string; authTokenSecret?: string },
  secret: (secretId: string) => Promise<string>,
): Promise<TwilioAccount> {
  if (c.sender) return { accountSid: c.accountSid, sender: c.sender };
  if (c.authTokenSecret) return { accountSid: c.accountSid, authToken: await secret(c.authTokenSecret) };
  throw new TwilioCallFailed(0);
}

import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<any>; arrayBuffer?(): Promise<ArrayBuffer> }>;

const API = 'https://api.twilio.com/2010-04-01';
const ACCOUNT_SID = /^AC[0-9a-f]{32}$/;
const E164 = /^\+[1-9]\d{6,14}$/;

/** A Twilio REST call that did not succeed: its HTTP status, never the request. */
export class TwilioCallFailed extends Error {
  constructor(public readonly status: number) { super(`twilio request failed (${status})`); this.name = 'TwilioCallFailed'; }
}

async function post(account: TwilioAccount, path: string, form: Record<string, string>, fetchFn: Fetch): Promise<any> {
  if (!ACCOUNT_SID.test(account.accountSid) || !tokenOf(account)) throw new TwilioCallFailed(0);
  const res = await fetchFn(`${API}/Accounts/${account.accountSid}/${path}`, {
    method: 'POST',
    headers: {
      Authorization: authHeader(account),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(form).toString(),
  });
  if (!res.ok) throw new TwilioCallFailed(res.status);
  return res.json();
}

const defaultFetch: Fetch = (url, init) => fetch(url, init) as never;

/**
 * What a function that holds no token names for the sender to check a send against (`twilio-sender.ts`): the conversation, the
 * member, and for a text the notice kind. The sender reads the member's number itself, so `to` never reaches it.
 */
export interface SenderScope { room: string; member?: string; kind?: string }

/** SEND ONE TEXT from a deployment number to a recipient's number. Returns Twilio's message id. */
export async function sendSms(
  account: TwilioAccount, a: { from: string; to: string; body: string; statusCallback?: string; on?: SenderScope }, fetchFn: Fetch = defaultFetch,
): Promise<string> {
  if (!E164.test(a.from) || !E164.test(a.to) || !a.body) throw new TwilioCallFailed(0);
  if (holdsSender(account)) {
    if (!a.on?.member || !a.on.kind) throw new TwilioCallFailed(0);
    return viaSender<string>(account, 'sendSms', { from: a.from, body: a.body, room: a.on.room, member: a.on.member, kind: a.on.kind });
  }
  const out = await post(account, 'Messages.json', {
    From: a.from, To: a.to, Body: a.body, ...(a.statusCallback ? { StatusCallback: a.statusCallback } : {}),
  }, fetchFn);
  return String(out?.sid ?? '');
}

/**
 * PLACE ONE CALL LEG from a deployment number to a party's number, answered by the TwiML at `twimlUrl` (the leg's consent
 * prompt, served by IngressApi). Returns Twilio's call id, which is the leg's id.
 */
export async function createCall(
  account: TwilioAccount, a: { from: string; to: string; twimlUrl: string; statusCallback: string; on?: SenderScope }, fetchFn: Fetch = defaultFetch,
): Promise<string> {
  if (!E164.test(a.from) || !E164.test(a.to) || !/^https:\/\//.test(a.twimlUrl) || !/^https:\/\//.test(a.statusCallback)) throw new TwilioCallFailed(0);
  // THE SENDER BUILDS THE LEG'S ROUTES AND READS THE NUMBER ITSELF: a caller names the conversation, the member and the pool number.
  if (holdsSender(account)) {
    if (!a.on?.member) throw new TwilioCallFailed(0);
    return viaSender<string>(account, 'createCall', { from: a.from, room: a.on.room, member: a.on.member });
  }
  const out = await post(account, 'Calls.json', {
    From: a.from, To: a.to, Url: a.twimlUrl, StatusCallback: a.statusCallback,
    StatusCallbackEvent: 'initiated ringing answered completed',
  }, fetchFn);
  return String(out?.sid ?? '');
}

const RECORDING_SID = /^RE[0-9a-f]{32}$/;
function authHeader(account: TwilioAccount): string {
  return `Basic ${Buffer.from(`${account.accountSid}:${tokenOf(account)}`).toString('base64')}`;
}

/**
 * CALL A NUMBER BEING VERIFIED AND SAY ITS CODE, through the connector's sender (`verifyCall`): the caller names the visit whose
 * claimed registration holds the number, the account that claimed it, and the line to say. The sender reads the number from that
 * registration itself, never from the request. Returns Twilio's call id.
 */
export async function callToVerify(account: TwilioAccount, a: { visit: string; member: string; line: string }): Promise<string> {
  if (!holdsSender(account) || !a.visit || !a.member || !a.line) throw new TwilioCallFailed(0);
  return viaSender<string>(account, 'verifyCall', a);
}

/**
 * PLACE ONE CALL THAT ONLY SAYS SOMETHING: the TwiML rides the request (`Twiml`), so nothing on the platform answers the call and
 * no leg is watched. The sender alone makes it, for a number it read from its own records.
 */
export async function callSaying(account: TwilioAccount, a: { from: string; to: string; twiml: string }, fetchFn: Fetch = defaultFetch): Promise<string> {
  if (!E164.test(a.from) || !E164.test(a.to) || !a.twiml || holdsSender(account)) throw new TwilioCallFailed(0);
  const out = await post(account, 'Calls.json', { From: a.from, To: a.to, Twiml: a.twiml }, fetchFn);
  return String(out?.sid ?? '');
}

/** ANSWER ONE LIVE LEG WITH NEW TWIML (a leg sent to leave a voicemail). */
export async function redirectCall(account: TwilioAccount, callSid: string, twiml: string, fetchFn: Fetch = defaultFetch): Promise<void> {
  if (!/^CA[0-9a-f]{32}$/.test(callSid) || !twiml) throw new TwilioCallFailed(0);
  await post(account, `Calls/${callSid}.json`, { Twiml: twiml }, fetchFn);
}

/**
 * READ ONE RECORDING'S AUDIO (a voicemail), by its id on this account alone: the URL is built here from the account and the id,
 * never taken from a webhook, so a delivery cannot point the read anywhere else.
 */
export async function fetchRecording(account: TwilioAccount, recordingSid: string, fetchFn: Fetch = defaultFetch): Promise<Uint8Array> {
  if (!ACCOUNT_SID.test(account.accountSid) || !tokenOf(account) || !RECORDING_SID.test(recordingSid)) throw new TwilioCallFailed(0);
  const res = await fetchFn(`${API}/Accounts/${account.accountSid}/Recordings/${recordingSid}.mp3`, { method: 'GET', headers: { Authorization: authHeader(account) } });
  if (!res.ok || !res.arrayBuffer) throw new TwilioCallFailed(res.status);
  return new Uint8Array(await res.arrayBuffer());
}

/** DELETE ONE RECORDING (and its transcription) from the account, once the conversation holds it. */
export async function deleteRecording(account: TwilioAccount, recordingSid: string, fetchFn: Fetch = defaultFetch): Promise<void> {
  if (!ACCOUNT_SID.test(account.accountSid) || !tokenOf(account) || !RECORDING_SID.test(recordingSid)) throw new TwilioCallFailed(0);
  const res = await fetchFn(`${API}/Accounts/${account.accountSid}/Recordings/${recordingSid}.json`, { method: 'DELETE', headers: { Authorization: authHeader(account) } });
  // A recording already gone is deleted as far as the conversation is concerned.
  if (!res.ok && res.status !== 404) throw new TwilioCallFailed(res.status);
}

/** END ONE CALL LEG. Through the sender, `room` is the conversation the leg belongs to, which the sender checks on its records. */
export async function endCall(account: TwilioAccount, callSid: string, fetchFn: Fetch = defaultFetch, room?: string): Promise<void> {
  if (!/^CA[0-9a-f]{32}$/.test(callSid)) throw new TwilioCallFailed(0);
  if (holdsSender(account)) {
    if (!room) throw new TwilioCallFailed(0);
    await viaSender(account, 'endCall', { callSid, room });
    return;
  }
  await post(account, `Calls/${callSid}.json`, { Status: 'completed' }, fetchFn);
}

/**
 * SAY ONE LINE ON A CONVERSATION'S LIVE LEG, THEN HANG IT UP (a held caller's timed-out hold), asked of the connector's sender. The
 * request names the conversation, the leg and the words; the sender builds the TwiML from the words itself (a `<Say>` and a
 * `<Hangup/>`, nothing else) and answers only a leg the conversation's records hold, so a caller never supplies TwiML. A function
 * that holds the token answers its own legs with `redirectCall`.
 */
export async function sayAndHangUpCall(account: TwilioAccount, a: { room: string; callSid: string; line: string }): Promise<void> {
  if (!/^CA[0-9a-f]{32}$/.test(a.callSid) || !a.room || !a.line) throw new TwilioCallFailed(0);
  if (!holdsSender(account)) throw new TwilioCallFailed(0);
  await viaSender(account, 'sayAndHangUp', { room: a.room, callSid: a.callSid, line: a.line });
}

/**
 * THE CALLS THE ACCOUNT CARRIES NOW, by call id: its calls in progress and ringing, read from the account itself. Each status is read
 * as one page of up to a thousand calls, more than any cap a deployment declares.
 */
export async function liveCallSids(account: TwilioAccount, fetchFn: Fetch = defaultFetch): Promise<string[]> {
  if (holdsSender(account)) {
    const sids = await viaSender<unknown>(account, 'liveCallSids', {});
    if (!Array.isArray(sids)) throw new TwilioCallFailed(0);
    return sids.filter((sid): sid is string => typeof sid === 'string' && /^CA[0-9a-f]{32}$/.test(sid));
  }
  if (!ACCOUNT_SID.test(account.accountSid) || !tokenOf(account)) throw new TwilioCallFailed(0);
  const sids: string[] = [];
  for (const status of ['in-progress', 'ringing']) {
    const res = await fetchFn(`${API}/Accounts/${account.accountSid}/Calls.json?Status=${status}&PageSize=1000`, { method: 'GET', headers: { Authorization: authHeader(account) } });
    if (!res.ok) throw new TwilioCallFailed(res.status);
    const calls = (await res.json())?.calls;
    if (!Array.isArray(calls)) throw new TwilioCallFailed(0);
    for (const c of calls) if (typeof c?.sid === 'string' && /^CA[0-9a-f]{32}$/.test(c.sid)) sids.push(c.sid);
  }
  return sids;
}

/**
 * MUTE OR UNMUTE ONE PARTICIPANT OF A CONFERENCE (a host's control of a phone participant): the conference found on this account by
 * its name, while it is in progress, then the participant, named by its call id, updated. A conference not in progress, or a
 * participant not in it, is refused by Twilio and throws.
 */
export async function muteParticipant(
  account: TwilioAccount, a: { conference: string; callSid: string; muted: boolean; room?: string }, fetchFn: Fetch = defaultFetch,
): Promise<void> {
  if (!ACCOUNT_SID.test(account.accountSid) || !/^CA[0-9a-f]{32}$/.test(a.callSid) || !/^call-[0-9a-f]{24}$/.test(a.conference)) throw new TwilioCallFailed(0);
  // THE SENDER NAMES THE CONFERENCE ITSELF, from the conversation, and mutes only a leg the conversation's records hold.
  if (holdsSender(account)) {
    if (!a.room) throw new TwilioCallFailed(0);
    await viaSender(account, 'muteParticipant', { room: a.room, callSid: a.callSid, muted: a.muted });
    return;
  }
  if (!tokenOf(account)) throw new TwilioCallFailed(0);
  const res = await fetchFn(`${API}/Accounts/${account.accountSid}/Conferences.json?FriendlyName=${encodeURIComponent(a.conference)}&Status=in-progress`, { method: 'GET', headers: { Authorization: authHeader(account) } });
  if (!res.ok) throw new TwilioCallFailed(res.status);
  const sid = String((await res.json())?.conferences?.[0]?.sid ?? '');
  if (!/^CF[0-9a-f]{32}$/.test(sid)) throw new TwilioCallFailed(404);
  await post(account, `Conferences/${sid}/Participants/${a.callSid}.json`, { Muted: a.muted ? 'true' : 'false' }, fetchFn);
}

/**
 * WHICH PARTICIPANTS OF A CONFERENCE ARE MUTED NOW, by call id (a host's call view reads it as it opens): the conference found on this
 * account by its name while it is in progress, then its participants, each by its call id. A conference not in progress has no
 * participant, so nothing is muted.
 */
export async function conferenceMutes(account: TwilioAccount, conference: string, fetchFn: Fetch = defaultFetch, room?: string): Promise<Record<string, boolean>> {
  if (!ACCOUNT_SID.test(account.accountSid) || !/^call-[0-9a-f]{24}$/.test(conference)) throw new TwilioCallFailed(0);
  if (holdsSender(account)) {
    if (!room) throw new TwilioCallFailed(0);
    const mutes = await viaSender<unknown>(account, 'conferenceMutes', { room });
    if (!mutes || typeof mutes !== 'object' || Array.isArray(mutes)) throw new TwilioCallFailed(0);
    return Object.fromEntries(Object.entries(mutes).filter(([sid, m]) => /^CA[0-9a-f]{32}$/.test(sid) && typeof m === 'boolean')) as Record<string, boolean>;
  }
  if (!tokenOf(account)) throw new TwilioCallFailed(0);
  const res = await fetchFn(`${API}/Accounts/${account.accountSid}/Conferences.json?FriendlyName=${encodeURIComponent(conference)}&Status=in-progress`, { method: 'GET', headers: { Authorization: authHeader(account) } });
  if (!res.ok) throw new TwilioCallFailed(res.status);
  const sid = String((await res.json())?.conferences?.[0]?.sid ?? '');
  if (!sid) return {};
  if (!/^CF[0-9a-f]{32}$/.test(sid)) throw new TwilioCallFailed(0);
  const out = await fetchFn(`${API}/Accounts/${account.accountSid}/Conferences/${sid}/Participants.json?PageSize=100`, { method: 'GET', headers: { Authorization: authHeader(account) } });
  if (!out.ok) throw new TwilioCallFailed(out.status);
  const participants = (await out.json())?.participants;
  if (!Array.isArray(participants)) throw new TwilioCallFailed(0);
  const mutes: Record<string, boolean> = {};
  for (const p of participants) if (typeof p?.call_sid === 'string' && /^CA[0-9a-f]{32}$/.test(p.call_sid)) mutes[p.call_sid] = p.muted === true;
  return mutes;
}
