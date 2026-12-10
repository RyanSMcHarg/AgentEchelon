/**
 * A SIGNED-IN PERSON'S EMAIL PREFERENCES (B9, M-7): `GET` and `POST /email/preferences/mine`.
 *
 * The chat app's preferences screen reads and changes the same `<personId>#notices` item an email's own
 * preference link does (`email-preferences.ts`, `lib/notice-preferences.ts`), so a mute set in either place
 * is the one a send obeys. This route is behind sign-in, where the link's page is reached by a token:
 *
 *  - `GET` answers every kind in `NOTICE_KINDS` with whether it is muted, and each transactional kind as
 *    always sent, plus whether every stoppable kind is muted at once (`email:*`);
 *  - `POST { kind, muted }` mutes or unmutes one kind, or every kind with `kind: '*'`, and answers the
 *    preferences after the change. A transactional kind is refused: it is sent whatever is muted;
 *  - WHERE THE DEPLOYMENT TEXTS (a twilio connector, `SMS_CONSENT`), `GET` also answers whether the person's issuer holds a
 *    number for them and whether they consented to texts at it, and `POST { sms: true | false }` records or withdraws that
 *    consent (SPEC-TELEPHONY FR17, SPEC-NOTIFICATION-BRIDGE FR19): the time, this surface and the key of the wording they were shown, keyed by the salted hash
 *    of the number their issuer holds now (`numberHash`), never the number. The number is read at the request and never kept
 *    or answered, so the screen never shows it. `POST { calls: true | false }` records or withdraws the consent to be called
 *    from a conversation at that number, the same way and apart: consent to texts is never consent to calls (SPEC-TELEPHONY FR14).
 *
 * TWO LAYERS (tenet D3). The person is the caller the edge authorizer resolved (`callerPersonArn`), never a
 * field of the request, so a person changes only their own preferences. This function's role writes only
 * `<personId>#notices` items of the user-profile table, and only their `muted`, `personArn` and `updatedAt`
 * attributes, with `smsConsent` where the deployment texts (`notification-stack.ts`), so it cannot read or change a profile,
 * a contact copy or a token.
 *
 * A guest and a host assertion resolve to nobody here (`callerPerson`): they
 * have no account whose mail they manage.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { callerPersonArn } from './lib/auth.js';
import { readSecret } from './lib/guest-abuse.js';
import { defaultDirectory } from './lib/membership-source.js';
import { numberHash } from './lib/telephony/telephony-keys.js';
import { responder, originsFrom, DEV_ORIGIN, requestOrigin, type HttpResult } from './lib/http-response.js';
import {
  ALL_KINDS, NOTICE_KINDS, isMuted, isNoticeKind, isTransactional, readNoticePreferences, recordSmsConsent, setNoticeMute,
  withdrawSmsConsent, type NoticeKind, type NoticePreferences,
} from './lib/notice-preferences.js';
import { loadProfileRegistry } from '../../lib/profile-registry';

type Sender = { send(command: unknown): Promise<any> };

export const PREFERENCES_MINE_ROUTE = '/email/preferences/mine';

const http = responder({ origin: { allow: originsFrom(process.env.ALLOWED_ORIGIN, DEV_ORIGIN) }, methods: 'GET,POST,OPTIONS' });

/** One kind, as the screen shows it. */
export interface NoticeKindView {
  kind: NoticeKind;
  /** Sent whatever the person has muted: an invitation, a claim, a reply receipt. */
  transactional: boolean;
  /** Whether it is stopped, by its own mute or by the mute of every kind. Always false for a transactional kind. */
  muted: boolean;
}

/** Texts, where the deployment sends them: whether the person's issuer holds a number for them, and whether they consented at it. */
export interface SmsConsentView {
  /** The person's issuer holds a number for them now. Without one, nothing is texted and there is nothing to consent to. */
  available: boolean;
  /** A consent is recorded for that number. */
  consented: boolean;
}

export interface NoticePreferencesView {
  /** Every kind the platform emails, in `NOTICE_KINDS` order. */
  kinds: NoticeKindView[];
  /** Whether every stoppable kind is muted at once. */
  allMuted: boolean;
  /** Present only where the deployment texts. */
  sms?: SmsConsentView;
  /** Calls from a conversation, at the same number, present only where the deployment texts and calls. */
  calls?: SmsConsentView;
}

/** Where a consent to texts is given, recorded with it. */
export const SMS_CONSENT_SURFACE = 'chat-settings';
/** The key of the wording the chat app shows beside the consent (`smsPreferences.consent` in its locale files), recorded with it. */
export const SMS_CONSENT_WORDING = 'smsPreferences.consent';
/** The key of the wording the chat app shows beside the consent to calls, recorded with it. */
export const CALL_CONSENT_WORDING = 'smsPreferences.callConsent';

/**
 * The view of a person's stored preferences. Pure. `smsNumberHash` is the hash of the number their issuer holds now: `undefined`
 * where the deployment does not text, `null` where it holds none.
 */
export function preferencesView(prefs: NoticePreferences, smsNumberHash?: string | null): NoticePreferencesView {
  const all = isMuted(prefs, 'email', ALL_KINDS);
  return {
    kinds: (Object.keys(NOTICE_KINDS) as NoticeKind[]).map((kind) => {
      const transactional = isTransactional(kind);
      return { kind, transactional, muted: !transactional && (all || isMuted(prefs, 'email', kind)) };
    }),
    allMuted: all,
    ...(smsNumberHash === undefined ? {} : {
      sms: { available: !!smsNumberHash, consented: !!smsNumberHash && !!prefs.smsConsent?.[smsNumberHash]?.at },
      calls: { available: !!smsNumberHash, consented: !!smsNumberHash && !!prefs.callConsent?.[smsNumberHash]?.at },
    }),
  };
}

/** Texts, where the deployment sends them. */
export interface SmsConsentDeps {
  /** The salted hash of the number the person's issuer holds for them now, or `null` when it holds none. */
  numberHashOf(personArn: string): Promise<string | null>;
}

export interface PreferencesMineDeps {
  doc: Sender;
  table: string;
  now(): Date;
  /** Absent where the deployment does not text: no SMS view is answered and an SMS change is refused. */
  sms?: SmsConsentDeps | null;
}

/** `SMS_CONSENT` (written by the stack where a twilio connector is declared): the secret holding the salt numbers are hashed with. */
export function smsConsentDepsFromEnv(raw: string | undefined = process.env.SMS_CONSENT): SmsConsentDeps | null {
  if (!raw) return null;
  let saltSecret: unknown;
  try { saltSecret = (JSON.parse(raw) as { saltSecret?: unknown }).saltSecret; } catch { return null; }
  if (typeof saltSecret !== 'string' || !saltSecret) return null;
  const secretId = saltSecret;
  let secrets: SecretsManagerClient | undefined;
  return {
    async numberHashOf(personArn) {
      // The number the person's issuer holds now, read at the request and never kept (DESIGN-TELEPHONY section 7).
      const contact = await defaultDirectory().contactFor(personArn, 'sms');
      if (!contact) return null;
      const salt = await readSecret({ secretId }, { secrets: (secrets ??= new SecretsManagerClient({})), now: Date.now() });
      try {
        return numberHash(salt, contact.address);
      } catch {
        // A number held in a form no text can go to is no number to consent at.
        return null;
      }
    },
  };
}

let defaults: PreferencesMineDeps | null = null;
const depsOf = (): PreferencesMineDeps => (defaults ??= {
  doc: DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' })),
  table: process.env.NOTICE_PREFERENCES_TABLE || '',
  now: () => new Date(),
  sms: smsConsentDepsFromEnv(),
});

function bodyOf(event: APIGatewayProxyEvent): Record<string, unknown> | null {
  if (!event.body) return null;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export async function handlePreferencesMine(event: APIGatewayProxyEvent, deps: PreferencesMineDeps = depsOf()): Promise<HttpResult> {
  const origin = requestOrigin(event);
  const method = (event.httpMethod || 'GET').toUpperCase();
  if (method === 'OPTIONS') return http.empty(204, origin);
  if (method !== 'GET' && method !== 'POST') return http.error(405, `${method} not supported`, origin);
  const personArn = await callerPersonArn(event);
  if (!personArn) return http.error(401, 'this sign-in names no person', origin, 'NO_PERSON');
  if (!deps.table) return http.error(503, 'email preferences are not configured on this deployment', origin, 'NOT_CONFIGURED');

  // THE NUMBER'S HASH IS READ APART FROM EVERYTHING ELSE: a directory or salt read that fails leaves the email preferences
  // answered and changed as asked, with no texts or calls view, and refuses only a change to a phone route.
  let smsUnreadable = false;
  const smsHash = deps.sms
    ? await deps.sms.numberHashOf(personArn).catch((err: unknown) => {
      console.warn('[notice-preferences-api] the number on record could not be read', { err: (err as Error)?.name || 'error' });
      smsUnreadable = true;
      return undefined;
    })
    : undefined;

  const phoneRoute = bodyOf(event)?.sms !== undefined ? 'sms' as const : bodyOf(event)?.calls !== undefined ? 'call' as const : undefined;
  if (method === 'POST' && phoneRoute) {
    // A CONSENT TO TEXTS OR TO CALLS, GIVEN OR WITHDRAWN, for the number the person's issuer holds now and for nothing else.
    const consent = phoneRoute === 'sms' ? bodyOf(event)?.sms : bodyOf(event)?.calls;
    if (typeof consent !== 'boolean') return http.error(400, 'say whether you consent', origin, 'INVALID_REQUEST');
    if (!deps.sms) return http.error(404, 'this deployment sends no texts', origin, 'SMS_NOT_OFFERED');
    if (smsUnreadable) return http.error(503, 'the number on your account could not be read; try again', origin, 'NUMBER_UNREADABLE');
    if (!smsHash) return http.error(409, 'your account holds no phone number to text', origin, 'NO_NUMBER');
    if (consent) {
      await recordSmsConsent(deps.doc, deps.table, {
        personArn, numberHash: smsHash, surface: SMS_CONSENT_SURFACE, wording: phoneRoute === 'sms' ? SMS_CONSENT_WORDING : CALL_CONSENT_WORDING, now: deps.now(), route: phoneRoute,
      });
    } else {
      await withdrawSmsConsent(deps.doc, deps.table, { personArn, numberHash: smsHash, now: deps.now(), route: phoneRoute });
    }
    console.log('[notice-preferences-api] a consent on a phone route was changed', { route: phoneRoute, consent });
  } else if (method === 'POST') {
    const body = bodyOf(event);
    const kind = body?.kind;
    const muted = body?.muted;
    if (typeof muted !== 'boolean' || (kind !== ALL_KINDS && !isNoticeKind(kind))) {
      return http.error(400, 'name a kind of notice (or "*") and whether it is muted', origin, 'INVALID_REQUEST');
    }
    if (kind !== ALL_KINDS && isTransactional(kind as NoticeKind)) {
      return http.error(400, `${String(kind)} is always sent and cannot be muted`, origin, 'TRANSACTIONAL');
    }
    await setNoticeMute(deps.doc, deps.table, {
      personArn, route: 'email', kind: kind as NoticeKind | typeof ALL_KINDS, muted, now: deps.now(),
    });
    console.log('[notice-preferences-api] a preference was changed', { kind, muted });
  }

  const prefs = await readNoticePreferences(deps.doc, deps.table, personArn);
  // An unreadable item is not "nothing muted": say so rather than show a person mail they stopped as on.
  if (!prefs) return http.error(503, 'your email preferences could not be read', origin, 'UNREADABLE');
  return http.respond(200, preferencesView(prefs, smsHash), origin);
}

export const handler = async (event: APIGatewayProxyEvent): Promise<HttpResult> => {
  // The deployment's set, read at runtime from the rows its stacks publish (lib/profile-registry.ts).
  await loadProfileRegistry();
  try {
    return await handlePreferencesMine(event);
  } catch (err) {
    console.error('[notice-preferences-api] the request failed', { err: (err as Error)?.name || 'error' });
    return http.error(500, 'the preferences could not be changed', requestOrigin(event));
  }
};

/** Test seam. */
export function __setPreferencesMineDepsForTests(d: PreferencesMineDeps | null): void {
  defaults = d;
}
