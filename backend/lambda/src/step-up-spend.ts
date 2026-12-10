/**
 * SPEND A SIGN-IN LINK (DESIGN-CONNECTOR-PERSON-MESSAGES section 7): `POST /step-up/spend` with `{ token }` on `PersonApi`, behind
 * the edge authorizer, served by the proposals function (`proposals-api.ts`). In this order, each refusing alone:
 *  1. the caller is an ordinary signed-in person, the edge's (`callerPerson`): nobody unsigned spends a link, and a guest, a host
 *     assertion and an assistant's session resolve to nobody;
 *  2. the link is read, live, for the person it was issued for (`readStepUpLink`): an expired, spent or unknown link, or another
 *     person's, answers the same refusal;
 *  3. the caller still reaches the conversation it names (`callerReachesConversation`, bearing them, clearance read live), checked
 *     before anything is spent, so a refusal leaves the link unspent;
 *  4. the link is spent once, and only by the person it was issued for (`consumeStepUpLink`, a conditional update naming
 *     them): another person's attempt leaves it unspent, and an expired, spent or unknown link answers the same refusal;
 * The answer is the conversation and the decision as the person sent it. Nothing is applied here: the chat app puts the decision
 * in the conversation's composer, and the person's own send is the decision, a message of their own session (tenet D1), as a
 * `request_person` proposal's confirm is. The route the refused turn came by is stepped up by `link` for the window, so the
 * person's next decision there applies; an email route never is.
 */
import { callerPerson } from './lib/auth.js';
import { callerReachesConversation, refusalAnswer } from './lib/conversation-access.js';
import { responder, originsFrom, DEV_ORIGIN, type HttpResult } from './lib/http-response.js';
import { chimeMessagingClient } from './lib/chime/clients.js';
import { userArnFor } from './lib/person-arn.js';
import { abuseTableStepUpStore, consumeStepUpLink, readStepUpLink, type SpentLink, type StepUpStore } from './lib/relayed-step-up.js';

type Sender = { send(command: unknown): Promise<any> };

/** The route a sign-in link is spent on. */
export const STEP_UP_SPEND_ROUTE = '/step-up/spend';

const http = responder({ origin: { allow: originsFrom(process.env.ALLOWED_ORIGIN, DEV_ORIGIN) }, methods: 'POST,OPTIONS' });
const refuse = (status: number, code: string, message: string): HttpResult => http.error(status, message, undefined, code);

export interface StepUpSpendDeps {
  /** The step-up rows; by default the abuse-controls table `STEP_UP_TABLE` names. */
  store?: StepUpStore;
  messaging?: Sender;
  appInstanceArn?: string;
  now?: () => number;
}

let defaultMessaging: Sender | null = null;

function tokenOf(event: any): string {
  try {
    const raw = typeof event?.body === 'string' ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : event?.body;
    const parsed = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : {};
    return parsed && typeof parsed.token === 'string' ? parsed.token : '';
  } catch {
    return '';
  }
}

export async function spendStepUp(event: any, d: StepUpSpendDeps = {}): Promise<HttpResult> {
  const caller = await callerPerson(event);
  if (!caller || caller.source !== 'edge') return refuse(401, 'UNAUTHENTICATED', 'a sign-in link is spent by the signed-in person it was sent to');
  const appInstanceArn = d.appInstanceArn ?? process.env.APP_INSTANCE_ARN ?? '';
  const table = process.env.STEP_UP_TABLE || '';
  const store = d.store ?? (table ? abuseTableStepUpStore(table) : undefined);
  if (!store || !appInstanceArn) return refuse(500, 'SERVER_MISCONFIG', 'sign-in links are not configured');
  const callerArn = caller.personArn ?? userArnFor(appInstanceArn, caller.personId);
  const token = tokenOf(event);
  const now = (d.now ?? Date.now)();
  const refused = () => {
    console.log(JSON.stringify({ _auditEvent: 'step_up_link_refused' }));
    return refuse(403, 'STEP_UP_REFUSED', 'this link is not yours, has expired or was already used');
  };
  // THE LINK IS READ, THE REACH CHECKED, AND ONLY THEN THE LINK SPENT: a person who no longer reaches the conversation it names leaves
  // it unspent, so nothing is consumed on a refusal.
  let link: SpentLink | null = null;
  try {
    link = await readStepUpLink(store, token, callerArn, now);
  } catch (err) {
    console.error('[StepUp] a sign-in link could not be read', { err: (err as Error)?.name });
    return refuse(503, 'UNAVAILABLE', 'the link could not be checked just now');
  }
  if (!link) return refused();
  const access = await callerReachesConversation(event, link.room, {
    appInstanceArn, client: d.messaging ?? (defaultMessaging ??= chimeMessagingClient({}) as unknown as Sender), liveTags: true,
  });
  if (!access.ok) {
    const { statusCode, body } = refusalAnswer(access);
    return refuse(statusCode, body.code, body.error);
  }
  let spent: SpentLink | null = null;
  try {
    spent = await consumeStepUpLink(store, token, callerArn, now);
  } catch (err) {
    console.error('[StepUp] a sign-in link could not be spent', { err: (err as Error)?.name });
    return refuse(503, 'UNAVAILABLE', 'the link could not be checked just now');
  }
  // SPENT AS IT WAS READ: a link spent meanwhile, or one whose conversation is not the one just checked, is refused.
  if (!spent || spent.room !== link.room) return refused();
  console.log(JSON.stringify({ _auditEvent: 'step_up_link_spent', decision: spent.decision, via: spent.via ?? null }));
  return http.respond(200, {
    channelArn: spent.room, decision: spent.decision,
    ...(spent.pending ? { pending: spent.pending } : {}),
  });
}
