/**
 * THE RECEIVER OF EACH TWILIO DELIVERY KIND (DESIGN-TELEPHONY sections 3 to 5): what a verified delivery does, once
 * `twilio-ingress.ts` has run every control. Each receiver resolves the delivery to a conversation through a watched key
 * (`sms-route`, `call-leg`) and posts into it through the one send. A text on a key no conversation watches is DROPPED: it
 * opens nothing and is posted nowhere. A kind with no receiver here is refused after verification and changes nothing.
 *
 * THE `sms` RECEIVER (an inbound text becomes a channel message, before anything else happens):
 *  1. the text is read only when it is to a pool number of this connector, from an E.164 number, with a Twilio message id;
 *  2. the key is built from what Twilio signed, the `To` number and the salted hash of `From` (`resolveSmsRoute`); the number is
 *     never looked up anywhere, and never written;
 *  3. a key no conversation watches, a conversation closed to telephony (gone, archived, another classification), or a member who
 *     is no longer a member, posts NOTHING anywhere and opens nothing (FR5, FR16). The sender gets ONE reply, the
 *     `sms-not-recognized` template, at most once per number hash in the rate window (`notRecognized` takes the hash once with
 *     a TTL, and that hash is all that is kept); a repeat inside the window gets no reply;
 *  4. a carrier opt-out (`OptOutType` `STOP`, a field Twilio signs, not a phrase) withdraws the member's SMS consent for that number;
 *  5. otherwise the text is posted into the conversation through the one send, ATTRIBUTED TO THE MEMBER in metadata, with a request
 *     token derived from Twilio's message id, so a delivery taken twice posts once.
 *
 * WHO POSTS IT (tenet D1): the classification's transcriber, the identity that only ever posts what a person said elsewhere,
 * attributed to them in metadata (`meeting-transcriber.ts`). Posting AS the member would need this function to hold a credential
 * that can bear any person of the classification, which D1 forbids. The member is named by the route's own watch item, never by
 * the number.
 *
 * The `voice`, `status` and `transcription` receivers are `call-legs.ts`.
 */
import type { ReceiverAnswer, TwilioReceivers, VerifiedDelivery } from '../../twilio-ingress.js';
import { single } from './twilio-signature.js';
import { numberHash } from './telephony-keys.js';
import { emitEmfMetric } from '../emf-metrics.js';
import { receiveStatus, receiveTranscription, receiveVoice, receiveVoicemail, type CallLegDeps } from './call-legs.js';
import { codeAfterSpend, decisionOfText, issueStepUpCode, mintStepUpDeepLink, verifyStepUpCode, type StepUpMethod, type StepUpRoute, type StepUpStore } from '../relayed-step-up.js';

/** The relayed message's marker and metadata, one module for every transport (`../relayed-message.ts`). */
export { RELAYED_MARKER, relayedMetadata } from '../relayed-message.js';


const E164 = /^\+[1-9]\d{6,14}$/;
const MESSAGE_SID = /^(SM|MM)[0-9a-f]{32}$/;

export interface SmsReceiverDeps {
  classification: string;
  /** The connector's own pool numbers. */
  pool: readonly string[];
  salt(): Promise<string>;
  /** The route's room and member, or null; throws when the store cannot be read. */
  resolve(a: { classification: string; to: string; fromHash: string }): Promise<{ room: string; member: string } | null>;
  /** Why the room is closed to telephony, or undefined while it is open in this classification. */
  closed(room: string): Promise<string | undefined>;
  /** Whether the member is a member of the room now; throws when it cannot be read. */
  isMember(room: string, memberArn: string): Promise<boolean>;
  /**
   * Whether the member's clearance now reaches this classification, read through their issuers; false where it does not or cannot
   * be read. A text from a member no longer cleared is not posted, as an email reply from them is not.
   */
  isCleared(memberArn: string): Promise<boolean>;
  /** Post the text into the room, attributed to the member, marked stepped up where its route is. */
  post(a: { room: string; memberArn: string; text: string; requestToken: string; assurance?: 'stepped-up'; method?: StepUpMethod }): Promise<void>;
  /**
   * Whether an unrouted sender may be told once: takes the number hash for the rate window and answers true, or false when it
   * was taken inside the window. Throws when the store cannot answer, so an unanswered take sends no reply.
   */
  notRecognized(fromHash: string): Promise<boolean>;
  /** The `sms-not-recognized` line, rendered in the deployment's language from its template family. */
  notRecognizedText(): string;
  /** Withdraw the member's SMS consent for the number hash. */
  optOut(a: { memberArn: string; numberHash: string }): Promise<void>;
  /** The one-time code step-up (`relayed-step-up.ts`). Absent, a decision a text tries is refused by the router alone. */
  stepUp?: SmsStepUpDeps;
}

/** WHAT THE `sms` RECEIVER'S ONE-TIME CODE STEP-UP READS AND SENDS (DESIGN-CONNECTOR-PERSON-MESSAGES section 7). */
export interface SmsStepUpDeps {
  store: StepUpStore;
  /** Whether the text is a decision the router takes only stepped up: the whole-message commands, never a phrase. */
  isDecision(text: string): boolean;
  /** The decision as the platform names it (`decisionCommandOf`): a declared command, never the inbound text's own words. */
  decisionLabel(text: string): string | undefined;
  /** Take the member's code send once for the rate window (`takeOnce`): false inside it. Throws where the store cannot answer. */
  limit(memberArn: string): Promise<boolean>;
  /** The member's number on record, read from their issuer now (`Directory.contactFor(arn, 'sms')`), or undefined. */
  numberOnRecord(memberArn: string): Promise<string | undefined>;
  /** Send one text from the pool number to the number on record. */
  send(a: { from: string; to: string; body: string }): Promise<void>;
  /**
   * The `step-up-code` line, carrying the code, the one decision it approves as the platform names it (so a member who did not
   * send it can tell, and a spoofed text puts none of its own words in front of them), and, where one was minted, the sign-in link (its `link` section). Nothing else of the conversation: the
   * link names only its token.
   */
  codeText(code: string, link: string | undefined, decision: string): string;
  /** This deployment's chat app origin, which a sign-in link opens. Absent, the text carries the code alone. */
  appUrl?: string;
}

/**
 * THE ONE-TIME CODE ON A ROUTED TEXT. Answers `consumed` where the text was a code, which is never posted: a code entered while the
 * route holds a live one is checked (three wrong burn it), and a correct one releases the one decision it was sent for, once, and
 * posts it marked stepped up. Every other decision is posted as the person's words (the router refuses it, having no release for
 * it) and a code naming that decision is sent OUTBOUND to the member's number on record, at most once per member in the rate
 * window, never to the inbound From. No text inherits a step-up from another. A code is taken only from the number on record: six
 * digits from any other `From` are consumed unchecked, so they neither release nor count against the member's code. Six digits that
 * follow a code issued on the route within its life are consumed too, once it is spent or burned, and a redelivery of the very
 * entry that spent it posts the released decision again (`codeAfterSpend`), so a post that failed is retried by Twilio's retry.
 */
export async function stepUpOnText(
  a: { to: string; from: string; room: string; member: string; text: string; requestToken: string; connectorId: string },
  deps: Pick<SmsReceiverDeps, 'post'> & { stepUp: SmsStepUpDeps },
  now: number,
): Promise<{ consumed: boolean; assurance?: 'stepped-up'; method?: StepUpMethod }> {
  const su = deps.stepUp;
  const route: StepUpRoute = { via: 'sms', room: a.room, member: a.member };
  const body = a.text.trim();
  if (/^\d{6}$/.test(body)) {
    // A CODE COMES BACK FROM THE NUMBER IT WAS SENT TO: a guess from any other number, or where the number on record cannot be
    // read, is consumed without a check, so it spends no attempt of the member's live code.
    const onRecord = await su.numberOnRecord(a.member).catch(() => undefined);
    if (!onRecord || onRecord !== a.from) {
      console.log(JSON.stringify({ _auditEvent: 'twilio_sms_step_up', connectorId: a.connectorId, outcome: 'not-from-number-on-record' }));
      return { consumed: true };
    }
    // A CHECK THAT COULD NOT ANSWER CONSUMES THE TEXT: six digits are never posted as the member's words because a store failed.
    const checked = await verifyStepUpCode(su.store, route, body, now).catch(() => ({ outcome: 'unanswered' as const }));
    const postReleased = (pending: string) =>
      deps.post({ room: a.room, memberArn: a.member, text: pending, requestToken: `${a.requestToken}-stepped-up`, assurance: 'stepped-up', method: 'code' });
    if (checked.outcome !== 'none') {
      console.log(JSON.stringify({ _auditEvent: 'twilio_sms_step_up', connectorId: a.connectorId, outcome: checked.outcome }));
      // A POST THAT THROWS leaves the delivery unprocessed, so Twilio delivers the code text again and the branch below posts it.
      if (checked.outcome === 'stepped-up' && checked.pending) await postReleased(checked.pending);
      return { consumed: true };
    }
    // SIX DIGITS THAT FOLLOW A CODE ISSUED ON THE ROUTE ARE AN ENTRY OF IT, never the member's words, even once that code is spent.
    // A redelivered entry of the very code that was spent posts the decision it released again, under the same request token, so
    // a post that failed is made once; a read that cannot answer consumes the text.
    const after = await codeAfterSpend(su.store, route, body, now).catch(() => ({ recent: true, pending: undefined }));
    if (after.recent) {
      console.log(JSON.stringify({ _auditEvent: 'twilio_sms_step_up', connectorId: a.connectorId, outcome: after.pending ? 'released-again' : 'no-live-code' }));
      if (after.pending) await postReleased(after.pending);
      return { consumed: true };
    }
  }
  if (su.isDecision(body)) {
    let sent = false;
    if (await su.limit(a.member).catch(() => false)) {
      const onRecord = await su.numberOnRecord(a.member).catch(() => undefined);
      if (onRecord) {
        const code = await issueStepUpCode(su.store, route, now, { pending: body });
        // THE SIGN-IN LINK rides the same text, to the same number on record: bound to the decision, the conversation and the
        // member, spent once and only after the member's own sign-in (`consumeStepUpLink`). A link that cannot be minted leaves
        // the code alone.
        const decision = decisionOfText(body);
        const link = code && decision && su.appUrl
          ? await mintStepUpDeepLink(su.store, { room: a.room, person: a.member, decision, via: 'sms', pending: body, appUrl: su.appUrl }, now).catch(() => undefined)
          : undefined;
        const label = su.decisionLabel(body);
        if (code && label) { await su.send({ from: a.to, to: onRecord, body: su.codeText(code, link, label) }); sent = true; }
      }
    }
    console.log(JSON.stringify({ _auditEvent: 'twilio_sms_step_up_required', connectorId: a.connectorId, codeSent: sent }));
  }
  return { consumed: false };
}

/** TwiML that answers the sender with one text, escaped. */
export function messageTwiml(text: string): string {
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${esc}</Message></Response>`;
}

/**
 * One inbound text's outcome, counted as an EMF line (`AgentEchelon/TextReplies`), the SMS twin of the email reply outcomes the
 * console's SMS view reads. Never throws: measurement never costs the text.
 */
export function countTextReply(outcome: 'Posted' | 'Unrouted' | 'OptOut' | 'Refused'): void {
  try {
    emitEmfMetric({ namespace: 'AgentEchelon/TextReplies', metrics: [{ name: outcome, unit: 'Count' }], dimensionSets: [[]], properties: { [outcome]: 1 } });
  } catch {
    // Measurement never costs the text.
  }
}

/** THE `sms` RECEIVER. Answers empty TwiML for a routed text, and the one `sms-not-recognized` reply for an unrouted one. */
export async function receiveSms(d: VerifiedDelivery, deps: SmsReceiverDeps): Promise<ReceiverAnswer> {
  const to = single(d.params, 'To') ?? '';
  const from = single(d.params, 'From') ?? '';
  const sid = single(d.params, 'MessageSid') ?? '';
  const text = single(d.params, 'Body') ?? '';
  if (!E164.test(to) || !E164.test(from) || !MESSAGE_SID.test(sid) || !deps.pool.includes(to)) {
    console.log(JSON.stringify({ _auditEvent: 'twilio_sms_refused', connectorId: d.connectorId, code: 'malformed' }));
    countTextReply('Refused');
    return {};
  }
  const requestToken = `sms-${sid}`;
  const fromHash = numberHash(await deps.salt(), from);
  const unrouted = async (reason: string): Promise<ReceiverAnswer> => {
    // DROPPED: nothing is opened, posted or kept but the rate window's hash. A carrier opt-out is never answered.
    const replied = single(d.params, 'OptOutType') ? false : await deps.notRecognized(fromHash).catch(() => false);
    console.log(JSON.stringify({ _auditEvent: 'twilio_sms_unrouted', connectorId: d.connectorId, reason, replied }));
    countTextReply('Unrouted');
    const line = replied ? deps.notRecognizedText() : '';
    return line ? { twiml: messageTwiml(line) } : {};
  };
  const route = await deps.resolve({ classification: deps.classification, to, fromHash });
  if (!route) return unrouted('no-route');
  const closed = await deps.closed(route.room);
  if (closed) return unrouted(`conversation-${closed}`);
  if (!(await deps.isMember(route.room, route.member))) return unrouted('not-a-member');
  if (single(d.params, 'OptOutType') === 'STOP') {
    await deps.optOut({ memberArn: route.member, numberHash: fromHash });
    console.log(JSON.stringify({ _auditEvent: 'twilio_sms_opt_out', connectorId: d.connectorId }));
    countTextReply('OptOut');
    return {};
  }
  if (!text.trim()) return {};
  // A CARRIER OPT-OUT IS TAKEN ABOVE FROM ANY MEMBER; ANYTHING SAID IS POSTED ONLY FROM ONE STILL CLEARED.
  if (!(await deps.isCleared(route.member).catch(() => false))) return unrouted('not-cleared');
  const step = deps.stepUp
    ? await stepUpOnText({ to, from, room: route.room, member: route.member, text, requestToken, connectorId: d.connectorId }, { post: deps.post, stepUp: deps.stepUp }, Date.now())
    : { consumed: false };
  if (step.consumed) return {};
  await deps.post({ room: route.room, memberArn: route.member, text, requestToken, ...(step.assurance ? { assurance: step.assurance, method: step.method } : {}) });
  countTextReply('Posted');
  return {};
}

/**
 * The Lambda's receivers. The `sms` receiver and the call receivers (`voice`, `status`, `transcription`, `voicemail`, `call-legs.ts`) are present
 * only where their deployed dependencies are configured; until then, the kind is refused after verification.
 */
export function twilioReceivers(smsDeps?: SmsReceiverDeps | null, callDeps?: CallLegDeps | null): TwilioReceivers {
  return {
    ...(smsDeps ? { sms: (d: VerifiedDelivery) => receiveSms(d, smsDeps) } : {}),
    ...(callDeps ? {
      voice: (d: VerifiedDelivery) => receiveVoice(d, callDeps),
      status: (d: VerifiedDelivery) => receiveStatus(d, callDeps),
      transcription: (d: VerifiedDelivery) => receiveTranscription(d, callDeps),
      ...(callDeps.voicemail ? { voicemail: (d: VerifiedDelivery) => receiveVoicemail(d, callDeps) } : {}),
    } : {}),
  };
}
