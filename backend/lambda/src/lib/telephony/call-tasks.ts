/**
 * A contact center's tasks, started by the router of the classification whose escalations and calls it routes
 * (DESIGN-AMAZON-CONNECT CC4, CC6, CC11): an escalation's task, a held caller's task and a timed-out caller's callback,
 * each watched by its conversation, and the gate an agent's own leg is placed behind.
 */
import { ChannelMessageType, ChannelMessagePersistenceType } from '@aws-sdk/client-chime-sdk-messaging';
import { sendInParts } from '../chime/send.js';
import { resolveChannelSize } from '../channel-size.js';
import { defaultDirectory } from '../membership-source.js';
import { personReaches } from '../email-clearance.js';
import { refKey } from '../../../../lib/config/event-openers';
import { primaryAssistantOf } from '../conversation-primary.js';
import { CALL_SID } from './telephony-keys.js';
import { placeCallDepsFromEnv, routerCallsFromEnv } from './call-leg-deps.js';
import { placeAgentLeg, type AgentLegGateDeps } from './held-calls.js';
import { ConnectClient, StartTaskContactCommand } from '@aws-sdk/client-connect';
import { CONTACT_WATCH_KIND, contactWatchKey, taskInput, type ContactCenter } from '../contact-center.js';
import { readNoticePreferences } from '../notice-preferences.js';
import { botMessageMetadata } from '../bot-message-attribution.js';
import { templateLine } from '../message-lines.js';
import { refWatchKey } from '../event-workflow.js';
import { createTaskDeadlineSchedule } from '../event-deadlines.js';
import { putChannelContext, refWatchOf, claimRefWatch, readChannelContext } from '../channel-context-client.js';
import { personIdFromArn } from '../person-arn.js';
import { STATIC_CLASSIFICATION, chimeClient } from '../router/router-env.js';
import { speakingAs } from '../router/router-notices.js';
import { releaseDocOf } from '../router/router-env.js';
import { deadlineWiringFor } from '../router/deadlines.js';



/**
 * THE CONTACT CENTER THIS CLASSIFICATION'S ESCALATIONS ARE ROUTED BY (DESIGN-AMAZON-CONNECT, CC6), as its stack names it
 * (`CONTACT_CENTER`): the declared instance, its one flow and the chat app origin. Only the stack of the classification the
 * connector declares names one, and only that router's role holds the task grant (`contactCenterTaskStatements`).
 */
export function contactCenterOf(raw: string | undefined): ContactCenter | undefined {
  try {
    const cc = JSON.parse(raw || 'null') as Partial<ContactCenter> | null;
    return cc && typeof cc.instanceArn === 'string' && typeof cc.contactFlowId === 'string' && typeof cc.appOrigin === 'string'
      ? { instanceArn: cc.instanceArn, contactFlowId: cc.contactFlowId, appOrigin: cc.appOrigin } : undefined;
  } catch { return undefined; }
}

let connectClient: ConnectClient | null = null;


/**
 * START THE ESCALATION'S CONTACT-CENTER TASK (CC4, CC6): a task in the declared flow carrying a link to this conversation and
 * its id, and no content (`taskInput`), named from a template; then the conversation watches the contact's id, so the contact's
 * events (the agent connected, the contact ended) reach it alone. One task per conversation and quarter hour (`ClientToken`), so a
 * repeated `/person` routes once. Nothing where no contact center is declared for this classification.
 */
export async function startEscalationTask(channelArn: string, deps: {
  start?: (input: ReturnType<typeof taskInput>) => Promise<{ ContactId?: string }>;
  watch?: (channelArn: string, kind: string, id: string) => Promise<void>;
  now?: () => number;
} = {}): Promise<string | undefined> {
  const cc = contactCenterOf(process.env.CONTACT_CENTER);
  if (!cc) return undefined;
  const channelId = channelArn.split('/channel/')[1] ?? '';
  const window = Math.floor((deps.now ?? Date.now)() / 900_000);
  const input = taskInput(cc, { channelId, purpose: 'escalation', name: templateLine('contact-center-task-name'), clientToken: `esc-${channelId}-${window}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 500) });
  const start = deps.start ?? (async (i) => { connectClient = connectClient ?? new ConnectClient({}); return connectClient.send(new StartTaskContactCommand(i)); });
  const contactId = (await start(input)).ContactId;
  if (!contactId) return undefined;
  const key = contactWatchKey(contactId);
  await (deps.watch ?? watchKey)(channelArn, key.kind, key.id);
  console.log(JSON.stringify({ _auditEvent: 'escalation_task_started', classification: STATIC_CLASSIFICATION }));
  return contactId;
}


/**
 * START A HELD CALLER'S CONTACT-CENTER TASK (CC11): the same task as an escalation's, carrying the conversation's link and id and the
 * pending leg's call id as a STRING reference, and no content; one task per call (`ClientToken`). The conversation then watches the
 * contact, its watch item naming the caller and their pending leg, so the agent's own leg is placed only beside that leg.
 */
export async function startCallTask(channelArn: string, call: { callId: string; member: string }, deps: {
  start?: (input: ReturnType<typeof taskInput>) => Promise<{ ContactId?: string }>;
  watch?: (channelArn: string, kind: string, id: string, holder?: { member: string; peer: string }) => Promise<void>;
  schedule?: (channelArn: string, callId: string) => Promise<boolean>;
} = {}): Promise<string | undefined> {
  const cc = contactCenterOf(process.env.CONTACT_CENTER);
  if (!cc || !CALL_SID.test(call.callId)) return undefined;
  // THE HOLD IS TIMED BEFORE THE TASK IS STARTED (CC11): a `call-hold` deadline at the connector's declared hold, so no caller is
  // held unbounded. A hold that cannot be timed routes nothing, and the caller's leg is hung up.
  if (!(await (deps.schedule ?? scheduleCallHold)(channelArn, call.callId))) return undefined;
  const channelId = channelArn.split('/channel/')[1] ?? '';
  const input = taskInput(cc, { channelId, purpose: 'call', name: templateLine('contact-center-task-name'), clientToken: `call-${call.callId}`, pendingLeg: call.callId });
  const start = deps.start ?? (async (i) => { connectClient = connectClient ?? new ConnectClient({}); return connectClient.send(new StartTaskContactCommand(i)); });
  const contactId = (await start(input)).ContactId;
  if (!contactId) return undefined;
  const key = contactWatchKey(contactId);
  await (deps.watch ?? watchKey)(channelArn, key.kind, key.id, { member: call.member, peer: call.callId });
  console.log(JSON.stringify({ _auditEvent: 'call_task_started', classification: STATIC_CLASSIFICATION }));
  return contactId;
}


/**
 * A CALLER WHOSE HOLD TIMED OUT IS CALLED BACK (CC11): a second task in the declared flow, its purpose `callback`, carrying the
 * conversation's link and id and the caller's person id, and no content and no number; one task per call (`ClientToken`). The
 * conversation watches its contact with no held leg on it, so the agent Connect connects is added by the same contact-center path
 * and no leg is dialed for them: the agent calls the caller back from the conversation by the outbound call path (`placeCall`),
 * which the agent confirms and which reads the caller's consent. The room is told from `call-callback`, its `failed` form where no
 * task was started. Nothing where no contact center is declared for this classification.
 */
export async function startCallbackTask(channelArn: string, caller: { callId: string; member: string }, deps: {
  start?: (input: ReturnType<typeof taskInput>) => Promise<{ ContactId?: string }>;
  watch?: (channelArn: string, kind: string, id: string) => Promise<void>;
  tell?: (channelArn: string, callId: string, started: boolean) => Promise<void>;
} = {}): Promise<string | undefined> {
  const cc = contactCenterOf(process.env.CONTACT_CENTER);
  const member = personIdFromArn(caller.member);
  if (!cc || !CALL_SID.test(caller.callId) || !member) return undefined;
  const tell = deps.tell ?? tellCallback;
  const channelId = channelArn.split('/channel/')[1] ?? '';
  let contactId: string | undefined;
  try {
    const input = taskInput(cc, { channelId, purpose: 'callback', name: templateLine('contact-center-callback-task-name'), clientToken: `callback-${caller.callId}`, member });
    const start = deps.start ?? (async (i) => { connectClient = connectClient ?? new ConnectClient({}); return connectClient.send(new StartTaskContactCommand(i)); });
    contactId = (await start(input)).ContactId;
    if (contactId) {
      const key = contactWatchKey(contactId);
      await (deps.watch ?? watchKey)(channelArn, key.kind, key.id);
    }
  } catch (err) {
    console.warn('[Router][call] the callback task could not be started', { errName: (err as Error)?.name });
    contactId = undefined;
  }
  await tell(channelArn, caller.callId, !!contactId).catch((err) => console.warn('[Router][call] the room could not be told of the callback', { errName: (err as Error)?.name }));
  if (contactId) console.log(JSON.stringify({ _auditEvent: 'callback_task_started', classification: STATIC_CLASSIFICATION }));
  return contactId;
}


/** The template the room is told from when a held caller's hold timed out. */
export const CALL_CALLBACK = 'call-callback';


/** Tell the room, as its primary assistant, once per call (its request token), whether the callback was requested. */
async function tellCallback(room: string, callId: string, started: boolean): Promise<void> {
  const primary = await primaryAssistantOf(room, chimeClient, '[Router][call]');
  if (primary.classification !== STATIC_CLASSIFICATION) throw new Error('the primary assistant is another classification');
  const text = templateLine(CALL_CALLBACK, {}, started ? {} : { form: 'failed' });
  if (!text) throw new Error('the callback line rendered nothing');
  // THE TEMPLATE'S TEXT GOES THROUGH THE ONE SPLITTER, encoded as every message is, so a team's wording never reaches the
  // room cut or misread.
  await speakingAs({ botArn: primary.botArn, channelArn: room, purpose: 'call-card' }, () => sendInParts(chimeClient, {
    ChannelArn: room,
    text,
    Type: ChannelMessageType.STANDARD,
    Persistence: ChannelMessagePersistenceType.PERSISTENT,
    ChimeBearer: primary.botArn,
    ClientRequestToken: `call-callback-${callId}`,
    Metadata: botMessageMetadata({ classification: STATIC_CLASSIFICATION }),
  }));
}


/**
 * THE HELD CALLER'S DEADLINE (CC11): one `call-hold` schedule per call, on this classification's own group, at the hold the connector
 * declares (`telephony.limits.holdMinutes`). True once it is created or already there; false where this router holds no call
 * configuration or the schedule could not be created.
 */
async function scheduleCallHold(channelArn: string, callId: string): Promise<boolean> {
  const calls = routerCallsFromEnv(STATIC_CLASSIFICATION);
  const wiring = deadlineWiringFor(channelArn);
  if (!calls || !wiring) return false;
  try {
    await createTaskDeadlineSchedule(wiring, { kind: 'call-hold', channelArn, callId }, new Date(Date.now() + calls.holdMinutes * 60_000));
    return true;
  } catch (err) {
    console.warn('[Router][call] the hold could not be timed; the call is not routed', { errName: (err as Error)?.name });
    return false;
  }
}


/** The template the room is told from when a connected agent has no leg of the held call. */
export const CALL_AGENT_NO_LEG = 'call-agent-no-leg';


/**
 * WHAT THE CONNECTED AGENT'S LEG READS ON THIS ROUTER (`connectAgentLeg`): the contact's watch item by its key, the added role's
 * holding on the conversation's own row, the room's membership as the run's assistant reads it, the agent's clearance from their
 * issuers, and the dial through the connector's account this classification's stack names (`placeCallDepsFromEnv`), with the
 * agent's number read from their issuer at the call and their consent to calls read from their notice preferences.
 */
export function agentLegGateDeps(a: { role: string; botArn: string; send: (room: string) => Promise<void> }): AgentLegGateDeps {
  const isMember = async (room: string, personArn: string): Promise<boolean> => {
    const size = await resolveChannelSize(chimeClient, room, a.botArn);
    if (size.refused || size.unknown) throw new Error('the conversation\'s members could not be read');
    return (size.members ?? []).some((m) => m.arn === personArn);
  };
  return {
    classification: STATIC_CLASSIFICATION,
    contactWatch: (contactId) => refWatchOf(refWatchKey(STATIC_CLASSIFICATION, CONTACT_WATCH_KIND, contactId), { strict: true }),
    holds: async (room, personArn) => {
      const id = personIdFromArn(personArn);
      return !!id && !!(await readChannelContext(room, { consistent: true }))?.participantRoles?.[a.role]?.[id];
    },
    isMember,
    cleared: async (personArn) => (await personReaches(defaultDirectory(), personArn, STATIC_CLASSIFICATION)) === 'cleared',
    place: async (p) => {
      const table = process.env.USER_PROFILE_TABLE || '';
      const doc = releaseDocOf();
      const placing = table ? await placeCallDepsFromEnv(STATIC_CLASSIFICATION, {
        directory: defaultDirectory(),
        preferences: (personArn) => readNoticePreferences(doc as never, table, personArn),
      }) : null;
      if (!placing) return { ok: false, reason: 'unavailable' };
      return placeAgentLeg(p, { ...placing, isMember });
    },
    tellNoLeg: a.send,
  };
}


/**
 * THIS CONVERSATION WATCHES A KEY, both records written, as a process's conversation watches its process (`watchProcess`). A held
 * caller's contact names the caller and their pending leg on its watch item (`holder`).
 */
async function watchKey(channelArn: string, kind: string, id: string, holder?: { member: string; peer: string }): Promise<void> {
  const ref = refKey(kind, id);
  const row = await readChannelContext(channelArn, { consistent: true });
  if (!row?.watchedRefs?.includes(ref)) await putChannelContext(channelArn, { watchedRefs: [...(row?.watchedRefs ?? []), ref] });
  await claimRefWatch(refWatchKey(STATIC_CLASSIFICATION, kind, id), { room: channelArn, classification: STATIC_CLASSIFICATION, ...(holder ?? {}) }, async () => false);
}
