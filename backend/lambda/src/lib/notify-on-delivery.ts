/**
 * THE NOTIFICATION BRIDGE: reach the people who are not in the room (ADR-041, SPEC-NOTIFICATION-BRIDGE).
 *
 * An assistant message whose `Metadata` carries a `notify` directive is fanned out to the
 * conversation's members over the requested transport. Email is the only transport wired today; SMS
 * and voice arrive on the same fan-out.
 *
 * ── WHY IT RUNS HERE AND NOT IN THE CHANNEL FLOW ─────────────────────────────────────────────────
 *
 * It used to run in the flow's assistant pass, awaited in front of `ChannelFlowCallback`. The comment
 * above it said "never blocks the callback", which was true of its FAILURES, because the catch
 * swallowed them, and false of its LATENCY, because the callback was strictly downstream of the
 * awaited call. Inside that call: one `chime:ListTagsForResource` paid even in the conversations that
 * will send nothing, a paginated `chime:ListChannelMemberships`, then one `cognito-idp:AdminGetUser`
 * per recipient and one SES send per recipient, both serial. So everybody in the room waited to see
 * the assistant's message while the platform looked up and emailed people who were not there.
 *
 * AND IT COULD COST THE TURN, NOT ONLY MILLISECONDS. A fan-out slow enough to carry the flow past its
 * 35 second deadline leaves the message to `FallbackAction: CONTINUE`, which delivers it UNPROCESSED -
 * with the raw Amazon Lex envelope rather than the unwrapped text the assistant pass computed. That
 * failure direction argues for the move independently of the milliseconds, and nothing measures the
 * milliseconds.
 *
 * ── THE TRIGGER IS THE DELIVERED MESSAGE ─────────────────────────────────────────────────────────
 *
 * The Kinesis mirror carries `Metadata` intact and carries the message as it was STORED, which is the
 * unwrapped text the flow released - the same string the fan-out used to build by unwrapping the
 * envelope itself. So the stream hands this rule everything the directive needs, and the recipient
 * list is still resolved LIVE at send time (tenet D7): membership is current state, so it is read from
 * the Amazon Chime SDK rather than carried on the trigger, where it could only be stale.
 *
 * ── THE CONTRACT ─────────────────────────────────────────────────────────────────────────────────
 *
 * Like every stream consumer, it never throws: a throw on the stream stalls the shard for every message
 * behind it. `fanOutChannelNotification` already collects its own send failures rather than throwing,
 * so the try/catch covers the reads around them.
 *
 * AND IT IS COUNTED (ADR-041 decision 7, ADR-032 tenet 6). A side effect nobody can see failing is
 * indistinguishable from one that is not running, and this one had no metric on either path: the flow
 * logged the result object and moved on. Moving a silent failure to the stream without counting it
 * would only move it somewhere quieter.
 */

import { appInstanceArnOf, principalFromArn, userArnFor } from './person-arn.js';
import { isTurnVia, readRelayedMessage } from './relayed-message.js';
import { transcriberClassificationOf } from './meeting-transcriber.js';
import { conversationClassificationOf } from './email-clearance.js';
import { chimeMessagingClient, serviceAdminArn } from './chime/clients.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DeliveryTaken, readSecret, takeOnce } from './guest-abuse.js';
import { smsFanOutConfigFromEnv } from './telephony/sms-fan-out.js';

let relayMessaging: ReturnType<typeof chimeMessagingClient> | undefined;

/** The conversation's own classification, from its tag, read through one messaging client for the function. Replaceable for a test. */
export let relayClassificationCheck = (channelArn: string): Promise<string | undefined> =>
  conversationClassificationOf((relayMessaging ??= chimeMessagingClient({})) as never, channelArn, '[notify-on-delivery]');
export function setRelayClassificationCheckForTest(f: typeof relayClassificationCheck): void { relayClassificationCheck = f; }

/** How long a stream record's send stays taken: past the stream's 24-hour retention, so no redelivery of it sends again. */
export const NOTIFY_ONCE_TTL_SECONDS = 26 * 3600;

let onceDoc: DynamoDBDocumentClient | undefined;
let onceSecrets: SecretsManagerClient | undefined;

/**
 * TAKE ONE TRANSPORT'S SEND FOR ONE STREAM RECORD, ONCE (`takeOnce`, rows `notify-once#`): a conditional write keyed by the salted
 * hash of the message id and the transport, expiring after `NOTIFY_ONCE_TTL_SECONDS`. True for the first take alone. A record
 * delivered twice, or a batch retried, finds its send taken and places no second call and sends no second text. Fails closed:
 * a message without an id, a store that is not configured or cannot answer, or a salt that cannot be read takes nothing, and so
 * sends nothing.
 */
export let takeDeliveryOnce = async (messageId: string | undefined, transport: 'sms' | 'call'): Promise<boolean> => {
  if (!messageId) return false;
  const salt = smsFanOutConfigFromEnv(process.env.TWILIO_SMS)?.saltSecret;
  try {
    await takeOnce((onceDoc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}))), {
      table: process.env.NOTIFY_ONCE_TABLE || '',
      salt: salt ? await readSecret({ secretId: salt }, { secrets: (onceSecrets ??= new SecretsManagerClient({})), now: Date.now() }) : '',
      once: `${transport}:${messageId}`, ttlSeconds: NOTIFY_ONCE_TTL_SECONDS, now: Date.now(), prefix: 'notify-once',
    });
    return true;
  } catch (e) {
    if (e instanceof DeliveryTaken) return false;
    console.warn('[notify-on-delivery] the send could not be taken once; nothing is sent:', (e as Error)?.name);
    return false;
  }
};
export function setTakeDeliveryOnceForTest(f: typeof takeDeliveryOnce): void { takeDeliveryOnce = f; }
import { callChannelNotification, parseNotifyDirective, fanOutChannelNotification, mentionedMemberIds, textChannelNotification, type SurfaceLinkFor } from './channel-notify.js';
import { addressesTheRoom } from './flow-bypass.js';
import { emitEmfMetric } from './emf-metrics.js';
import type { MessageStreamEvent } from './message-stream-event.js';
import { decodeContent } from './chime/history.js';
// Which directories a contact may be read from is the directory's configuration (the trusted-issuer
// registry, `TRUSTED_ISSUERS`, read by `lib/membership-source.ts`), not this module's.
import { trustedIssuers } from './trusted-issuers.js';


/** EMF namespace. One metric name per outcome, so an alarm needs no log-metric-filter. */
const METRIC_NAMESPACE = 'AgentEchelon/Notifications';


/**
 * What one fan-out reached, skipped and failed to reach, on the EMF embedded-metric format.
 *
 * DIMENSIONLESS, and deliberately: dimension sets are distinct metrics in CloudWatch, so an alarm
 * over a dimensionless series that nothing publishes can never fire, and the Notifications stack's
 * `NotificationFailuresAlarm` watches exactly that series. A zero is not emitted, because a count of nothing is not a
 * measurement of anything and every message in the deployment would carry three of them.
 *
 * Exported so the emitter is exercised for real rather than through a fan-out that would have to
 * reach AWS to produce a number. Never throws: an instrument that can fail the thing it measures is
 * worse than no instrument.
 */
export function recordNotificationOutcome(outcome: {
  emailed: number;
  skipped: number;
  failed: number;
}): void {
  try {
    for (const [metricName, value] of [
      ['Emailed', outcome.emailed],
      ['Skipped', outcome.skipped],
      ['Failed', outcome.failed],
    ] as const) {
      if (!value) continue;
      emitEmfMetric({
        namespace: METRIC_NAMESPACE,
        metrics: [{ name: metricName, unit: 'Count' }],
        dimensionSets: [[]],
        properties: { [metricName]: value },
      });
    }
  } catch {
    // Measurement must never cost the notification.
  }
}

/**
 * What one SMS fan-out texted, skipped and failed to reach, beside email's outcomes in the same namespace and read by the
 * console's SMS view (`analytics-aurora/channel-health.ts`). Named apart from email's (`Texted`, not `Emailed`), so the
 * email failure alarm watches email alone. A zero is not emitted. Never throws.
 */
export function recordTextOutcome(outcome: { texted: number; skipped: number; failed: number }): void {
  try {
    for (const [metricName, value] of [
      ['Texted', outcome.texted],
      ['TextSkipped', outcome.skipped],
      ['TextFailed', outcome.failed],
    ] as const) {
      if (!value) continue;
      emitEmfMetric({
        namespace: METRIC_NAMESPACE,
        metrics: [{ name: metricName, unit: 'Count' }],
        dimensionSets: [[]],
        properties: { [metricName]: value },
      });
    }
  } catch {
    // Measurement must never cost the text.
  }
}

/** Why a message was not fanned out. Every branch names itself, so a quiet path is still legible. */
export type NotifySkipReason =
  | 'not-a-new-message'
  | 'no-channel'
  | 'no-sender'
  | 'person-mentions-no-one'
  | 'transcript-line'
  | 'no-directive';

export type NotifyDecision =
  | { notify: false; reason: NotifySkipReason }
  | { notify: true; channelArn: string; senderArn: string; messageText: string; personSent: boolean; privateMessage: boolean;
      /** The stream record's message id, the key its text and its call are each taken once by (`takeDeliveryOnce`). */
      messageId?: string;
      directive: NonNullable<ReturnType<typeof parseNotifyDirective>>;
      /** A relayed turn's relay classification, checked against the conversation's tag before anything is sent. */
      relayedBy?: string;
      /** Who posted it: the relay for a relayed message, never the person it is attributed to. */
      postedBy: string };

/**
 * Everything decidable from the record alone, and nothing that needs a lookup.
 *
 * SEPARATE FROM THE FAN-OUT ON PURPOSE. This runs on every message in the deployment, so it must be
 * pure, cheap and testable without AWS; the reads run on the handful that get through. The order is
 * the cost order: the free checks that reject ordinary traffic come first, and `parseNotifyDirective`
 * (a JSON parse) comes last.
 */
export function decideNotify(event: MessageStreamEvent): NotifyDecision {
  // An UPDATE is not a new notification. The flow's assistant pass ran on an updated bot message as
  // well as a created one, so an assistant that posted a directive-carrying acknowledgment and then
  // wrote its answer over it could fan out twice. The stream says which event this is, so the rule
  // that could not be stated there is stated here.
  if (event.EventType !== 'CREATE_CHANNEL_MESSAGE') return { notify: false, reason: 'not-a-new-message' };

  const p = event.Payload || {};
  if (!p.ChannelArn) return { notify: false, reason: 'no-channel' };

  let senderArn = p.Sender?.Arn || '';
  const postedBy = senderArn;
  if (!senderArn) return { notify: false, reason: 'no-sender' };

  // The STORED text. The flow unwrapped the Amazon Lex envelope before releasing, so what the stream
  // carries is already the text a reader with no unwrapper can read.
  const messageText = decodeContent(p.Content || '');

  // A PERSON'S MESSAGE EMAILS ONLY WHO IT ADDRESSES. Their Metadata is theirs to write, so it needs a delimited mention or
  // `@all` or `@humans` to address anyone, and the fan-out reaches only those members (`channel-notify.ts`). An
  // assistant's message is written by the platform and keeps every shape it had. Checked before the
  // directive parse, because it rejects most of the people's traffic for less.
  // A MEETING'S TRANSCRIPT LINE notifies nobody: it is the transcriber's post of what was said, never a message to anyone.
  // A RELAYED TEXT OR EMAIL REPLY IS ITS PERSON'S MESSAGE (`relayedTurnOf`): it notifies as theirs, from their id, so the fan-out
  // never reaches back to them; the relay's classification is checked against the conversation's tag before a send.
  let relayedBy: string | undefined;
  if (principalFromArn(senderArn)?.kind === 'transcriber') {
    const relayClassification = transcriberClassificationOf(senderArn) ?? '';
    const relayed = readRelayedMessage(p as never, relayClassification);
    const app = appInstanceArnOf(p.ChannelArn);
    if (!relayed || !isTurnVia(relayed.via) || !app) return { notify: false, reason: 'transcript-line' };
    senderArn = userArnFor(app, relayed.speaker);
    relayedBy = relayClassification;
  }
  const personSent = !senderArn.includes('/bot/');
  if (personSent && !mentionedMemberIds(messageText).length && !addressesTheRoom(messageText)) return { notify: false, reason: 'person-mentions-no-one' };

  const directive = parseNotifyDirective(p.Metadata);
  if (!directive) return { notify: false, reason: 'no-directive' };

  return { notify: true, channelArn: p.ChannelArn, ...(p.MessageId ? { messageId: p.MessageId } : {}), senderArn, messageText, personSent, privateMessage: [p.Target, p.Targets].some((t) => Array.isArray(t) && t.length > 0), directive, postedBy, ...(relayedBy && { relayedBy }) };
}

/**
 * Fan a delivered assistant message out over its requested transports.
 *
 * Every exit is a no-op and almost every message takes one: `decideNotify` rejects ordinary traffic
 * without a single call.
 */
export async function notifyOnDelivery(
  event: MessageStreamEvent,
  deps: { text?: typeof textChannelNotification; call?: typeof callChannelNotification; surfaceLink?: SurfaceLinkFor } = {},
): Promise<void> {
  const decision = decideNotify(event);
  if (!decision.notify) return;
  // A RELAYED MESSAGE COUNTS AS ITS PERSON'S ONLY FROM THE RELAY OF THE CONVERSATION'S OWN CLASSIFICATION.
  if (decision.relayedBy) {
    const own = await relayClassificationCheck(decision.channelArn).catch(() => undefined);
    if (own !== decision.relayedBy) {
      console.warn('[notify-on-delivery] a relayed message from relay of another classification notifies nobody');
      return;
    }
  }

  // WITHOUT A DIRECTORY THAT HOLDS CONTACTS THERE IS NOBODY TO RESOLVE: no trusted issuer reads a pool or
  // keeps a contact copy (C5), so there is no contact lookup and no send.
  if (!trustedIssuers().some((t) => t.directory !== 'none')) {
    console.log('[notify-on-delivery] no trusted issuer holds contacts; the notification bridge is off', {
      channelArn: decision.channelArn,
    });
    return;
  }

  // THE SMS SELECTOR: a person's own message that asks for SMS is texted to the members it mentions (`textChannelNotification`).
  // Each transport is taken once per stream record before it sends (`takeDeliveryOnce`): a record delivered twice texts once.
  if (decision.directive.notify.sms && !(await takeDeliveryOnce(decision.messageId, 'sms'))) {
    console.log(JSON.stringify({ _auditEvent: 'sms_not_sent', channelArn: decision.channelArn, reason: 'not-taken-once' }));
  } else if (decision.directive.notify.sms) {
    try {
      const texted = await (deps.text ?? textChannelNotification)({
        channelArn: decision.channelArn, bearerArn: serviceAdminArn(), senderArn: decision.senderArn, messageText: decision.messageText,
        directive: decision.directive, personSent: decision.personSent, privateMessage: decision.privateMessage,
      });
      console.log('[notify-on-delivery] sms fan-out', { texted: texted.texted.length, skipped: texted.skipped.length, failed: texted.failed.length, refused: texted.refused });
      recordTextOutcome({ texted: texted.texted.length, skipped: texted.skipped.length, failed: texted.failed.length });
    } catch (e) {
      console.warn('[notify-on-delivery] sms fan-out failed (non-fatal):', (e as Error)?.name);
      recordTextOutcome({ texted: 0, skipped: 0, failed: 1 });
    }
  }

  // THE CALL SELECTOR: a person's own message that asks for a call places one, to the one member it mentions (`callChannelNotification`).
  // A relayed message is never a request to call: the relay's line is what a person said elsewhere, not what they asked here.
  // A record delivered twice places one call: the call is taken once per stream record before `placeCall` runs.
  if (decision.directive.notify.call && !decision.relayedBy && !(await takeDeliveryOnce(decision.messageId, 'call'))) {
    console.log(JSON.stringify({ _auditEvent: 'call_not_placed', channelArn: decision.channelArn, reason: 'not-taken-once' }));
  } else if (decision.directive.notify.call && !decision.relayedBy) {
    try {
      const call = await (deps.call ?? callChannelNotification)({
        channelArn: decision.channelArn, senderArn: decision.senderArn, messageText: decision.messageText,
        directive: decision.directive, personSent: decision.personSent, privateMessage: decision.privateMessage,
      });
      console.log(JSON.stringify({ _auditEvent: call.placed ? 'call_placed' : 'call_not_placed', channelArn: decision.channelArn, ...(call.placed ? {} : { reason: call.refused }) }));
    } catch (e) {
      console.warn('[notify-on-delivery] call placing failed (non-fatal):', (e as Error)?.name);
    }
  }

  try {
    const res = await fanOutChannelNotification({
      channelArn: decision.channelArn,
      // THE SERVICE ADMIN BEARS THE MEMBERSHIP READ that decides who is reached, by its exact ARN, whoever posted the
      // message: an assistant, a person or a relay. No role bears a person (tenet D1), and the members listed are the ones
      // the poster's own read listed.
      bearerArn: serviceAdminArn(),
      senderArn: decision.senderArn,
      personSent: decision.personSent,
      privateMessage: decision.privateMessage,
      messageText: decision.messageText,
      directive: decision.directive,
      // A PERSON WHO WORKS ON A CLIENT SURFACE is sent the conversation's surface channel, where it is bound (`SurfaceLinkFor`).
      ...(deps.surfaceLink ? { deps: { surfaceLink: deps.surfaceLink } } : {}),
    });
    console.log('[notify-on-delivery] notify fan-out', res);
    recordNotificationOutcome({
      emailed: res.emailed.length,
      skipped: res.skipped.length,
      failed: res.failed.length,
    });
  } catch (e) {
    // Swallowed, like every stream consumer. A notification that fails must not fail the turn, and on this
    // seam the turn is already over - but a throw would stall the shard for the messages behind it.
    console.warn('[notify-on-delivery] notify fan-out failed (non-fatal):', e);
    recordNotificationOutcome({ emailed: 0, skipped: 0, failed: 1 });
  }
}
