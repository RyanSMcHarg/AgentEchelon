/**
 * THE SMS SELECTOR OF THE NOTIFICATION FAN-OUT (SPEC-NOTIFICATION-BRIDGE FR16; DESIGN-TELEPHONY section 3): a channel message,
 * already posted, sent on as a text to the members it addresses. The channel message is the record; the text is only its copy on
 * another transport, so nothing here stores what was said.
 *
 * FOR EACH RECIPIENT, IN ORDER, EACH REFUSING ALONE (a recipient whose number or reads fail is recorded `failed`, and the rest
 * are still texted):
 *  1. the number the person's issuer holds for them now (`Directory.contactFor(arn, 'sms')`), read at send time and never kept;
 *  2. consent for that number (`mayNotify(..., 'sms', ...)`), keyed by its salted hash: none, or a muted kind, sends nothing;
 *  3. the route: the pool number this conversation texts this person from, claimed as a key the conversation watches, naming the
 *     member (`allocateSmsRoute`); a pool with no free number, or a room at its key bound, sends nothing;
 *  4. the send, through the connector's REST call, from that pool number.
 * Who may be addressed (live members, cleared for the conversation's classification, never from a person's own target list) is
 * decided by the caller, `channel-notify.ts`, exactly as for email.
 *
 * A deployment with no `twilio` connector has no `TWILIO_SMS` configuration, and every text is refused.
 */
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { readSecret } from '../guest-abuse.js';
import { personIdFromArn } from '../person-arn.js';
import type { Directory } from '../membership-source.js';
import { mayNotify, type NoticeKind, type NoticePreferences } from '../notice-preferences.js';
import { numberHash } from './telephony-keys.js';
import { allocateSmsRoute, type Allocation, type RouteStore } from './sms-routes.js';
import { sendSms, twilioAccountOf, type SenderScope, type TwilioAccount } from './twilio-rest.js';

/** The fan-out's Twilio settings, from `TWILIO_SMS` (written by the stack that wires the fan-out). */
export interface SmsFanOutConfig {
  connectorId: string;
  accountSid: string;
  /** The deployment's own pool numbers, in the order they are tried. */
  numbers: string[];
  /** The one classification this connector carries texts for. */
  classification: string;
  /**
   * The connector's sender (`twilio-sender.ts`), by its ARN: every function but the ingress sends through it and holds no token.
   * `authTokenSecret` is the ingress's alone.
   */
  sender?: string;
  authTokenSecret?: string;
  saltSecret: string;
}

export function smsFanOutConfigFromEnv(raw: string | undefined = process.env.TWILIO_SMS): SmsFanOutConfig | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as SmsFanOutConfig;
    const ok = typeof c.connectorId === 'string' && /^AC[0-9a-f]{32}$/.test(c.accountSid) && Array.isArray(c.numbers) && c.numbers.length > 0
      && c.numbers.every((n) => typeof n === 'string' && /^\+[1-9]\d{6,14}$/.test(n)) && typeof c.classification === 'string' && !!c.classification
      && (typeof c.sender === 'string' || typeof c.authTokenSecret === 'string') && typeof c.saltSecret === 'string';
    return ok ? c : null;
  } catch {
    return null;
  }
}

export interface SmsFanOutDeps {
  config?: SmsFanOutConfig | null;
  directory: Directory;
  preferences(personArn: string): Promise<NoticePreferences | null>;
  /** The connector's salt (and, on the ingress alone, its auth token). */
  secret?(secretId: string): Promise<string>;
  /** Whether a room that holds a key no longer does. */
  released(room: string): Promise<boolean>;
  allocate?(a: Parameters<typeof allocateSmsRoute>[0], released: (room: string) => Promise<boolean>, store?: RouteStore): Promise<Allocation>;
  send?(account: TwilioAccount, a: { from: string; to: string; body: string; on: SenderScope }): Promise<string>;
}

export interface SmsFanOutResult { texted: string[]; skipped: string[]; failed: string[]; refused?: 'not-configured' | 'other-classification' }

let secrets: SecretsManagerClient | undefined;

/**
 * TEXT THE MESSAGE TO EACH PERSON, from the pool number this conversation holds for them. `classification` is the conversation's,
 * read from its immutable tag by the caller: a connector carries texts for its own classification alone.
 */
export async function textPeople(
  a: { channelArn: string; classification: string; personArns: string[]; text: string; kind: NoticeKind },
  d: SmsFanOutDeps,
): Promise<SmsFanOutResult> {
  const c = d.config === undefined ? smsFanOutConfigFromEnv() : d.config;
  const everyone = a.personArns.map((arn) => personIdFromArn(arn) || arn);
  if (!c) return { texted: [], skipped: everyone, failed: [], refused: 'not-configured' };
  if (c.classification !== a.classification) return { texted: [], skipped: everyone, failed: [], refused: 'other-classification' };
  const secret = d.secret ?? ((id: string) => readSecret({ secretId: id }, { secrets: (secrets ??= new SecretsManagerClient({})), now: Date.now() }));
  const [salt, account] = await Promise.all([secret(c.saltSecret), twilioAccountOf(c, secret)]);
  const allocate = d.allocate ?? allocateSmsRoute;
  const send = d.send ?? sendSms;
  const out: SmsFanOutResult = { texted: [], skipped: [], failed: [] };
  for (const arn of [...new Set(a.personArns)]) {
    const who = personIdFromArn(arn) || arn;
    // EACH RECIPIENT REFUSES ALONE: a number held in a form no text can go to, or a read that failed, is that person's failure,
    // recorded in `failed` for the caller's own record, and every other recipient is still texted.
    try {
      const outcome = await textOne(arn);
      out[outcome].push(who);
    } catch (err) {
      console.warn('[sms-fan-out] a recipient could not be texted', { err: (err as Error)?.name || 'error' });
      out.failed.push(who);
    }
  }
  return out;

  async function textOne(arn: string): Promise<'texted' | 'skipped' | 'failed'> {
    const contact = await d.directory.contactFor(arn, 'sms');
    if (!contact) return 'skipped';
    const hash = numberHash(salt, contact.address);
    const allowed = mayNotify(await d.preferences(arn), 'sms', a.kind, { numberHash: hash });
    if (!allowed.ok) {
      console.log('[sms-fan-out] not texted: no consent for this route', { reason: allowed.reason });
      return 'skipped';
    }
    const route = await allocate({ room: a.channelArn, classification: c!.classification, member: arn, recipientHash: hash, pool: c!.numbers }, d.released);
    if (!route.ok) {
      console.warn('[sms-fan-out] not texted: no route', { reason: route.reason });
      return 'skipped';
    }
    try {
      // THE SENDER CHECKS THE SAME FACTS ON ITS OWN READS: the number on record, its consent and this route, for this room and member.
      await send(account, { from: route.poolNumber, to: contact.address, body: a.text, on: { room: a.channelArn, member: arn, kind: a.kind } });
      return 'texted';
    } catch (err) {
      console.warn('[sms-fan-out] a text failed', { err: (err as Error)?.name });
      return 'failed';
    }
  }
}
