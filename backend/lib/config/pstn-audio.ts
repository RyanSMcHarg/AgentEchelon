/**
 * CHIME SDK PSTN AUDIO ON EXISTING RESOURCES (`pstnAudio` in deploy.config.json, the `pstn-audio` capability;
 * DESIGN-ASSISTANT-MEETINGS C.2.1).
 *
 * A deployment whose account already holds an Amazon Chime SDK SIP media application names it here, and its calls reach
 * the deployment's own meetings: a known caller joins a meeting in their own conversation, which rings its members, and a
 * caller nobody answers leaves a voicemail. Nothing here creates a PSTN Audio resource: AWS placed PSTN Audio in
 * maintenance mode on 2026-09-29 and no longer onboards new customers, so the deployment reuses what the account holds and
 * changes one setting on it (the application's endpoint), by an operator script (`scripts/pstn-audio-switch.mjs`).
 *
 * A deployment that declares none stands up nothing (tenet D10). Every line a caller hears is the deployment's own, in its
 * own language (tenet D11); the only thing matched is a keypad digit.
 */
import { CONVERSATION_TYPES, getConversationTypeConfig, ownConversationTypeOf } from './conversation-types';
import { contextJson } from './context-json';

/** The lines a caller hears, in the deployment's language. `{name}` and `{digit}` are filled in where a line names them. */
export interface PstnAudioLines {
  /** The language the lines are spoken in, as Amazon Polly names it (`en-US`). */
  language: string;
  /** The Amazon Polly neural voice the lines are spoken in (`Joanna`). */
  voice: string;
  /** Said once, as the caller joins the meeting. Where the meeting may be recorded, the deployment says so here. */
  greeting: string;
  /** Said now and then while the call rings in the app. */
  stillRinging: string;
  /** Said when someone has joined the caller. */
  connected: string;
  /** Asked when a number belongs to several people: one `{digit}` and `{name}` per person, said in turn. */
  whichPerson: string;
  /** Said before a voicemail is recorded. */
  leaveMessage: string;
  /** Said after a voicemail is recorded, before the call ends. */
  messageTaken: string;
  /** Said when the call cannot be taken, before it ends. */
  unavailable: string;
  /** What a call from a number no person holds is about: the subject of the phone-call conversation it opens. */
  unknownCaller?: string;
}

/** The limits a call passes before anything rings (defaults: 5 calls a number an hour, 5 at once, 60 minutes an hour). */
export interface PstnAudioLimits { callsPerNumberPerHour?: number; concurrentCalls?: number; callMinutesPerHour?: number }

export interface PstnAudioConfig {
  /** The existing SIP media application whose calls reach this deployment (its id, from the account). */
  sipMediaApplicationId: string;
  /** The classification whose conversations take the calls. One per deployment for now. */
  classification: string;
  /** Where a caller's number is looked up: the issuer (its registry id) and the Cognito pool that holds the verified number. */
  callers: { issuer: string; pool: string };
  /** The person a call is for: their person id (AppInstanceUser id), a member of every conversation a call opens a meeting in. */
  answerer: string;
  /** How long a call rings in the app before the caller is offered voicemail, in seconds. Default 30. */
  ringSeconds?: number;
  /** The longest voicemail, in seconds. Default 120. */
  voicemailSeconds?: number;
  lines: PstnAudioLines;
  /**
   * THE CONVERSATION TYPE A CALLER NO NUMBER NAMES RINGS IN: a type of the classification whose `owner` role has one holder, the
   * answerer, opened by the classification's typed creator for each such call. Absent: such a caller is offered voicemail.
   */
  callConversationType?: string;
  limits?: PstnAudioLimits;
}

export const DEFAULT_RING_SECONDS = 30;
export const DEFAULT_VOICEMAIL_SECONDS = 120;
export const PSTN_LINE_KEYS = ['greeting', 'stillRinging', 'connected', 'whichPerson', 'leaveMessage', 'messageTaken', 'unavailable'] as const;

const SMA_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const POOL_ID = /^[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]+$/;
const LANGUAGE = /^[a-z]{2,3}-[A-Z]{2}$/;
const VOICE = /^[A-Z][A-Za-z]{1,30}$/;
/** SSML is built around each line, so a line carries no markup of its own. */
const LINE = /^[^<>&]{1,400}$/;

/** Every problem with the declaration; empty when it is well formed or absent. */
export function pstnAudioErrors(given: unknown, classifications: readonly string[]): string[] {
  if (given === undefined || given === null || given === '') return [];
  const raw = contextJson(given);
  const at = 'pstnAudio';
  if (typeof raw !== 'object' || Array.isArray(raw)) return [`${at} is an object`];
  const c = raw as Partial<PstnAudioConfig>;
  const errors: string[] = [];
  if (typeof c.sipMediaApplicationId !== 'string' || !SMA_ID.test(c.sipMediaApplicationId)) errors.push(`${at}.sipMediaApplicationId is an existing SIP media application's id`);
  if (typeof c.classification !== 'string' || !classifications.includes(c.classification)) errors.push(`${at}.classification is one of the deployment's classifications (${classifications.join(', ')})`);
  else if (!ownConversationTypeOf(c.classification)) errors.push(`${at}.classification "${c.classification}" declares no conversation of a person's own ({person} pattern), so a call has nowhere to open its meeting`);
  if (!c.callers || typeof c.callers.issuer !== 'string' || !c.callers.issuer || typeof c.callers.pool !== 'string' || !POOL_ID.test(c.callers.pool)) errors.push(`${at}.callers names the issuer and the Cognito pool a caller's number is looked up in`);
  if (typeof c.answerer !== 'string' || !PERSON_ID.test(c.answerer)) errors.push(`${at}.answerer is the person id a call is for`);
  if (c.ringSeconds !== undefined && (!Number.isInteger(c.ringSeconds) || c.ringSeconds < 10 || c.ringSeconds > 120)) errors.push(`${at}.ringSeconds is a whole number from 10 to 120`);
  if (c.voicemailSeconds !== undefined && (!Number.isInteger(c.voicemailSeconds) || c.voicemailSeconds < 10 || c.voicemailSeconds > 300)) errors.push(`${at}.voicemailSeconds is a whole number from 10 to 300`);
  if (c.callConversationType !== undefined) {
    const t = getConversationTypeConfig(String(c.callConversationType));
    if (!t || !(t.classifications as readonly string[] | undefined)?.includes(String(c.classification))) errors.push(`${at}.callConversationType is a conversation type of ${String(c.classification)}`);
    else if (!t.participants?.participantRoles?.owner) errors.push(`${at}.callConversationType declares an owner role, the person an unknown caller rings`);
  }
  if (c.limits !== undefined) {
    const l = c.limits as Record<string, unknown>;
    if (typeof l !== 'object' || l === null) errors.push(`${at}.limits is an object`);
    else for (const [k, v] of Object.entries(l)) {
      if (!['callsPerNumberPerHour', 'concurrentCalls', 'callMinutesPerHour'].includes(k)) errors.push(`${at}.limits.${k} is not a limit`);
      else if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 10000) errors.push(`${at}.limits.${k} is a whole number from 1 to 10000`);
    }
  }
  const lines = c.lines as Partial<PstnAudioLines> | undefined;
  if (!lines || typeof lines !== 'object') errors.push(`${at}.lines holds the lines a caller hears, in the deployment's language`);
  else {
    if (typeof lines.language !== 'string' || !LANGUAGE.test(lines.language)) errors.push(`${at}.lines.language is an Amazon Polly language code such as en-US`);
    if (typeof lines.voice !== 'string' || !VOICE.test(lines.voice)) errors.push(`${at}.lines.voice is an Amazon Polly neural voice such as Joanna`);
    for (const k of PSTN_LINE_KEYS) {
      const v = lines[k];
      if (typeof v !== 'string' || !LINE.test(v)) errors.push(`${at}.lines.${k} is one line of plain text, without < > or &`);
    }
    if (lines.unknownCaller !== undefined && (typeof lines.unknownCaller !== 'string' || !LINE.test(lines.unknownCaller))) errors.push(`${at}.lines.unknownCaller is one line of plain text, without < > or &`);
    if (typeof lines.whichPerson === 'string' && !(lines.whichPerson.includes('{digit}') && lines.whichPerson.includes('{name}'))) errors.push(`${at}.lines.whichPerson names {digit} and {name}`);
  }
  return errors;
}

/** The declaration, or undefined when absent. Call `pstnAudioErrors` first. */
export function parsePstnAudio(given: unknown): PstnAudioConfig | undefined {
  const raw = given === undefined || given === null || given === '' ? undefined : contextJson(given);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as PstnAudioConfig) : undefined;
}

/** The conversation type a call opens its meeting in: the classification's own conversation of a person. */
export function pstnConversationType(classification: string): string | undefined {
  const type = ownConversationTypeOf(classification);
  return type && CONVERSATION_TYPES[type] ? type : undefined;
}
