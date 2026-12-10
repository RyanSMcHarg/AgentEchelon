/**
 * A decision on a relayed turn (a text or an email reply) is taken only where its route is stepped up; otherwise the
 * person is told to make it in the app.
 */
import { abuseTableStepUpStore, relayedDecisionAllowed, type Decision, type StepUpStore } from '../relayed-step-up.js';
import { templateLine, type VersionWords } from '../message-lines.js';
import { type LexEvent, type LexResponse, formatLexResponse } from '../lex-envelope.js';
import { claimsRelayed, relayedViaOf } from './turn-request.js';


/** THE STEP-UP ROWS THIS ROUTER READS AND WRITES (the abuse-controls table). Replaceable for a test. */
let stepUpStore: () => StepUpStore | undefined = () => (process.env.ABUSE_CONTROLS_TABLE ? abuseTableStepUpStore(process.env.ABUSE_CONTROLS_TABLE) : undefined);

export function setStepUpStoreForTest(store: StepUpStore | undefined): void { stepUpStore = () => store; }


/**
 * A RELAYED TURN TAKES A DECISION ONLY STEPPED UP (`relayed-step-up.ts`, DESIGN-CONNECTOR-PERSON-MESSAGES section 7). Answers
 * undefined where the turn may decide: a typed turn, which says nothing of a relay, or a relayed one whose very decision a correct
 * code released on its route (transport, conversation, member), which this turn spends, so the release applies once. A turn that says it was relayed by a transport this function does not carry, or says so
 * on an entry other than the flow's, is refused (`claimsRelayed`). Otherwise nothing is applied and the person is told from the `relayed-decision-step-up` template to make it in the app. An
 * unanswered store refuses. The sign-in link itself is minted and sent where the relayed message came in, to the person's own
 * address on record and never into the conversation: a text's by the `sms` receiver (`stepUpOnText`), an email reply's by the
 * notification bridge (`stepUpLinkOnDelivery`).
 */
export async function relayedDecisionRefusal(
  event: LexEvent,
  channelArn: string,
  decision: Decision,
  words: VersionWords,
  now: number = Date.now(),
): Promise<LexResponse | undefined> {
  const via = relayedViaOf(event);
  if (!via && !claimsRelayed(event)) return undefined;
  const member = event.requestAttributes?.['CHIME.sender.arn'] || '';
  const store = stepUpStore();
  // A TURN THAT SAYS IT WAS RELAYED BY A TRANSPORT THIS FUNCTION DOES NOT CARRY is never stepped up: no route of it can be.
  // THE DECISION AS POSTED, the flow's transcript decoded: a release names the words the code was sent for.
  let text = event.inputTranscript ?? '';
  try { text = decodeURIComponent(text); } catch { /* malformed encoding: the raw form, which names no release */ }
  if (via && member && (await relayedDecisionAllowed(store, { via, room: channelArn, member, text }, now))) {
    console.log(JSON.stringify({ _auditEvent: 'relayed_decision', decision, via, assurance: 'stepped-up' }));
    return undefined;
  }
  console.log(JSON.stringify({ _auditEvent: 'relayed_decision_refused', decision, via: via ?? 'not-carried' }));
  return formatLexResponse(event, [{ contentType: 'PlainText', content: templateLine('relayed-decision-step-up', words) }]);
}
