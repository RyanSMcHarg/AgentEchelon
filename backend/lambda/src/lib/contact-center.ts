/**
 * A CONTACT CENTER ROUTES; THE CONVERSATION STAYS THE PLATFORM'S (DESIGN-AMAZON-CONNECT).
 *
 * An escalation (a person's request, or an assistant's proposal the person confirmed) becomes an Amazon Connect task in the one
 * contact flow the connector declares, and the flow puts it in its queue. The task carries a reference to the conversation (a
 * link that opens the chat app on it, and its id) and never a word of it: the agent reads the conversation by signing in, where
 * their own clearance decides what they see. When Connect connects the task to an agent, the agent's Connect user id is
 * resolved through `Identities` to their AppInstanceUser and admitted against the conversation's classification before they are
 * added; nobody is added by a name.
 *
 * Pure: what a task carries, the key the conversation watches its contact by, and who an agent event may add. The calls
 * (StartTaskContact, the add) are made by their callers.
 */

import { conversationDeepLink } from './notify-directive';
import { CONTACT_CENTER_WATCH_KIND } from '../../../lib/config/conversation-types';

/** The kind of key a conversation watches its contact-center contact by (DESIGN-EVENT-TARGETS section 3). */
export const CONTACT_WATCH_KIND = CONTACT_CENTER_WATCH_KIND;

const CONTACT_ID = /^[0-9a-f-]{36}$/;
const CHANNEL_ID = /^[A-Za-z0-9_-]{1,64}$/;
const AGENT_ARN = /^arn:aws[a-z-]*:connect:[a-z0-9-]*:\d{12}:instance\/([0-9a-f-]{36})\/agent\/([0-9a-f-]{36})$/;

/** The settings a task is started with: the connector's instance, flow and chat app origin (`ContactCenterSettings`). */
export interface ContactCenter {
  instanceArn: string;
  contactFlowId: string;
  appOrigin: string;
}

/**
 * Why a task is asked for: an escalation to a person, a call into a meeting, a caller held on a pending leg, or the callback of a
 * caller whose hold timed out.
 */
export type TaskPurpose = 'escalation' | 'meeting' | 'call' | 'callback';

/**
 * A MEMBER REFERENCE: the person's minted id (a UUID, `mintPersonId`), the one form a task names a person by, so a task never
 * carries a phone number, an address or a name.
 */
const MEMBER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A Twilio call id, the one form a pending leg's reference takes. */
const CALL_ID = /^CA[0-9a-f]{32}$/;

/**
 * The link a task carries: the chat app opened on the conversation, under the agent's own sign-in. It is the platform's one
 * conversation link (`conversationDeepLink`) on the declared https origin, so a task points nowhere but this deployment.
 */
export function conversationLink(appOrigin: string, channelId: string): string {
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(appOrigin)) throw new Error('the chat app origin is an https origin');
  if (!CHANNEL_ID.test(channelId)) throw new Error('a conversation id is a channel id');
  const link = conversationDeepLink(`${appOrigin}/`, channelId);
  if (!link) throw new Error('a conversation id is a channel id');
  return link;
}

/** The instance id an instance ARN names. */
const instanceIdOf = (instanceArn: string): string => instanceArn.split('/').pop() ?? '';

/**
 * THE STARTTASKCONTACT INPUT for one conversation: the declared instance and flow, a name the caller rendered from a template,
 * and references to the conversation alone. No `Description` and no attribute carries the conversation's content, so the task
 * is a pointer to the record and never a copy of it. `clientToken` makes a retried start one task.
 */
export function taskInput(cc: ContactCenter, req: { channelId: string; purpose: TaskPurpose; name: string; clientToken: string; pendingLeg?: string; member?: string }): {
  InstanceId: string; ContactFlowId: string; Name: string; ClientToken: string;
  References: Record<string, { Type: 'URL' | 'STRING'; Value: string }>;
  Attributes: Record<string, string>;
} {
  const name = req.name.trim();
  if (!name || name.length > 512) throw new Error('a task is named by its template, 1 to 512 characters');
  if (!/^[A-Za-z0-9_-]{1,500}$/.test(req.clientToken)) throw new Error('a task start names its client token');
  if (req.pendingLeg !== undefined && !CALL_ID.test(req.pendingLeg)) throw new Error('a pending leg is a call id');
  if (req.member !== undefined && !MEMBER_ID.test(req.member)) throw new Error('a member reference is a person id');
  return {
    InstanceId: instanceIdOf(cc.instanceArn),
    ContactFlowId: cc.contactFlowId,
    Name: name,
    ClientToken: req.clientToken,
    References: {
      conversation: { Type: 'URL', Value: conversationLink(cc.appOrigin, req.channelId) },
      conversationId: { Type: 'STRING', Value: req.channelId },
      // A CALLER HELD FOR AN AGENT: the leg the agent's own leg joins, by its call id alone.
      ...(req.pendingLeg ? { pendingLeg: { Type: 'STRING' as const, Value: req.pendingLeg } } : {}),
      // A CALLBACK: the caller the agent calls back, by their person id alone; the number is read from their issuer at the call.
      ...(req.member ? { member: { Type: 'STRING' as const, Value: req.member } } : {}),
    },
    Attributes: { aeConversationId: req.channelId, aePurpose: req.purpose },
  };
}

/** The key a conversation records for the contact its task started, so the contact's events reach it alone. */
export function contactWatchKey(contactId: string): { kind: string; id: string } {
  if (!CONTACT_ID.test(contactId)) throw new Error('a contact id is a Connect contact id');
  return { kind: CONTACT_WATCH_KIND, id: contactId };
}

/** A contact event, as far as an agent's admission reads it. */
export interface ContactEvent {
  contactId: string;
  eventType: string;
  instanceArn: string;
  agentArn?: string;
}

export interface AgentAdmissionDeps {
  /** The conversation that watches this contact, or undefined: a contact the platform started a task for, and no other. */
  conversationWatching(contactId: string): Promise<string | undefined>;
  /** The AppInstanceUser an agent's Connect user id names under the connector's person issuer, or '' (through `Identities`). */
  personOf(connectUserId: string): Promise<string>;
  /** Whether a person's clearance reaches the conversation's classification now. */
  cleared(personArn: string, channelArn: string): Promise<boolean>;
}

/** Why an agent event adds nobody: each is logged as a refusal, never with a name. */
export type AgentRefusal = 'not-connected' | 'another-instance' | 'unknown-contact' | 'no-agent' | 'nobody' | 'not-cleared';

/**
 * WHO A CONTACT EVENT ADDS TO A CONVERSATION: the agent Connect connected the contact to, when the event is a connection, of the
 * connector's own instance, about a contact the platform started a task for (a conversation watches it), and the agent's
 * Connect user id resolves to a person cleared for that conversation. Anything else adds nobody.
 */
export async function agentAdmission(
  cc: Pick<ContactCenter, 'instanceArn'>, event: ContactEvent, deps: AgentAdmissionDeps,
): Promise<{ add: { personArn: string; channelArn: string } } | { refused: AgentRefusal }> {
  if (event.eventType !== 'CONNECTED_TO_AGENT') return { refused: 'not-connected' };
  if (event.instanceArn !== cc.instanceArn) return { refused: 'another-instance' };
  const channelArn = CONTACT_ID.test(event.contactId) ? await deps.conversationWatching(event.contactId) : undefined;
  if (!channelArn) return { refused: 'unknown-contact' };
  const agent = AGENT_ARN.exec(event.agentArn ?? '');
  if (!agent || agent[1] !== instanceIdOf(cc.instanceArn)) return { refused: 'no-agent' };
  const personArn = await deps.personOf(agent[2]);
  if (!personArn) return { refused: 'nobody' };
  if (!(await deps.cleared(personArn, channelArn).catch(() => false))) return { refused: 'not-cleared' };
  return { add: { personArn, channelArn } };
}

/**
 * WHETHER A CALL LEG MAY BE MADE FOR AN AGENT (Phase 5's legs, DESIGN-TELEPHONY): only for the agent Connect connected to this
 * contact, whose Connect user id resolves to the leg's person, a member of the conversation the contact names and cleared for
 * its classification. Undefined when it may; the reason otherwise.
 */
export function agentLegRefusal(args: {
  contact: { contactId: string; channelArn: string; connectedAgentArn?: string } | undefined;
  legPersonArn: string;
  agentPersonArn: string | undefined;
  isMember: boolean;
  cleared: boolean;
}): 'unknown-contact' | 'not-connected' | 'not-the-agent' | 'not-a-member' | 'not-cleared' | undefined {
  if (!args.contact) return 'unknown-contact';
  if (!args.contact.connectedAgentArn) return 'not-connected';
  if (!args.agentPersonArn || args.agentPersonArn !== args.legPersonArn) return 'not-the-agent';
  if (!args.isMember) return 'not-a-member';
  if (!args.cleared) return 'not-cleared';
  return undefined;
}
