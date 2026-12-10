/**
 * Events about who is in a conversation: a person joined, or a conversation opened, each verified against the
 * conversation before its workflow runs, and the check that a join recap is the room primary's turn for a member.
 */
import { openedValues } from '../event-values.js';
import { resolveChannelSize } from '../channel-size.js';
import { personJoinedWorkflowOf, verifiedJoiners, workflowFor, openedWorkflowOf } from '../event-workflow.js';
import { isCustomerImpact, runProcessOf } from '../event-workflow.js';
import { OPENED_BY_VALUES, incidentFactsOf, factPeopleOf, FACT_ASSIGNEES_VALUE, RECORD_LINK_VALUE } from '../event-workflow.js';
import { RECORD_LINK } from '../connector-fact-record.js';
import type { ConversationOpenedNaming, PersonJoinedNaming } from '../say-through-router.js';
import { MAX_PEOPLE_JOINED } from '../say-through-router.js';
import { isPersonsOwnType, opensWithARun } from '../../../../lib/config/conversation-types';
import { getChannelContext } from '../channel-context-client.js';
import { STATIC_CLASSIFICATION, chimeClient, getBotArn } from './router-env.js';
import { assistantOfBot } from './assistant-index.js';
import { resolveChannelClassificationTag } from './channel-lookup.js';
import { servedWelcomeVersion } from './welcome-load.js';
import { recordConversationProcess, runnerOf } from './workflow-runs.js';
import { runWorkflowFor } from './workflow-engine.js';
import { eventWorkflowOwner } from './workflow-runs.js';


import { joinRecapRefusal } from './join-recap-turn.js';
export { joinRecapRefusal };
/** How many people's `person-joined` runs one naming runs at once. */
const PERSON_JOINED_CONCURRENCY = 5;


/**
 * `person-joined`, VERIFIED BEFORE ANYTHING RUNS (ADR-061 decision 1): the conversation is this router's classification,
 * its primary is one of this classification's assistants, and each person named is a member of the conversation now,
 * read live from the Amazon Chime SDK as that assistant. A person who is not is refused, logged by kind and
 * conversation and never by person, and starts no run. The workflow is the one the primary's served version declares on
 * `person-joined` (`personJoinedWorkflowOf`), in a conversation of a type it declares, with the join recap after its
 * own steps; where it declares none, or none for this type, the platform's `join-recap`. A payload names none.
 *
 * Returns the people whose welcome a run owns, which is every verified person when the version declares a workflow for
 * this type, including one whose run a redelivered naming already claimed: the source then sends them no
 * `memberWelcome` of its own, so a person is welcomed once. With none declared it owns nobody, and each source welcomes
 * as before. `recapped` is every verified person: their run carries the join recap, so no source asks for one of its
 * own, and declaring a workflow never costs a joiner the recap.
 */
export async function handlePersonJoined(req: PersonJoinedNaming): Promise<{ ran: boolean; reason?: string; people: string[]; recapped: string[] }> {
  const refuse = (reason: string) => {
    console.warn('[Router][event] person-joined refused', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason, people: [] as string[], recapped: [] as string[] };
  };
  const channelArn = typeof req?.channelArn === 'string' ? req.channelArn : '';
  const named = Array.isArray(req?.personArns)
    ? [...new Set(req.personArns.filter((p): p is string => typeof p === 'string' && p.includes('/user/')))].slice(0, MAX_PEOPLE_JOINED)
    : [];
  if (req?.event !== 'person-joined' || !channelArn || !named.length) return refuse('malformed');
  if ((await resolveChannelClassificationTag(channelArn)) !== STATIC_CLASSIFICATION) return refuse('not this classification');
  // THE ROOM'S TYPE, from its server-side row: it names the assistant that owns the room's workflows, and selects among them.
  const roomType = (await getChannelContext(channelArn).catch(() => null))?.conversationType;
  // THE ASSISTANT THAT OWNS THE EVENT'S WORKFLOW (ADR-061 decision 2): its version runs, and the run speaks as it.
  const owner = await eventWorkflowOwner(channelArn, '[Router][event]', { ...(roomType ? { conversationType: roomType } : {}) });
  if ('refused' in owner) return refuse(owner.refused);
  const assistant = await assistantOfBot(owner.botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return refuse(assistant.reason);
  const served = await servedWelcomeVersion(assistant.profile.name, channelArn).catch(() => undefined);
  // THE VERSION'S OWN, FOR A TYPE IT DECLARES, ELSE THE PLATFORM'S RECAP: a workflow written for another type leaves the
  // joiner caught up all the same.
  let chosen = personJoinedWorkflowOf(served?.version.eventWorkflows);
  const conversationType = chosen.workflow.types?.length ? roomType : undefined;
  if (chosen.workflow.types?.length && !(conversationType && chosen.workflow.types.includes(conversationType))) {
    chosen = { name: 'join-recap', workflow: workflowFor(undefined, 'join-recap')!, declared: false };
  }
  const { name, workflow: wf, declared } = chosen;
  // THE PERSON IS A MEMBER, read live as the room's primary: the read the join recap's refusal makes.
  const size = await resolveChannelSize(chimeClient, channelArn, owner.botArn);
  if (size.refused || size.unknown) return refuse('the conversation\'s members could not be read');
  const roster = (size.members ?? []).map((m) => ({ arn: m.arn, name: m.name, isBot: m.isBot }));
  const members = verifiedJoiners(named, roster);
  if (members.length < named.length) {
    console.warn('[Router][SecurityEvent] person-joined named people who are not members; no run for them', {
      refused: named.length - members.length, channelArn, classification: STATIC_CLASSIFICATION,
    });
  }
  const who = runnerOf(owner.botArn, assistant.profile.name, served);
  let ran = false;
  for (let i = 0; i < members.length; i += PERSON_JOINED_CONCURRENCY) {
    const results = await Promise.all(members.slice(i, i + PERSON_JOINED_CONCURRENCY).map((personArn) => runWorkflowFor(name, wf, {
      event: 'person-joined', channelArn, eventPerson: personArn, values: {},
    }, who, { ...(conversationType ? { conversationType } : {}), members: roster }).catch((err) => {
      console.warn('[Router][event] a person-joined run failed', { channelArn, err: (err as Error)?.name });
      return { ran: false };
    })));
    ran = ran || results.some((r) => r.ran);
  }
  return { ran, people: declared ? members : [], recapped: members };
}


/**
 * `conversation-opened`, VERIFIED BEFORE ANYTHING RUNS (decision 1): the conversation is this router's
 * classification and its context row records a type an event opens. The workflow is the room primary's, the
 * `conversation-opened` workflow its served version declares for that type (W1); a payload names none. Returns whether a run started, so the
 * creator sends no separate welcome where one did, and the person the run owns, so the creator names them in no
 * `person-joined`.
 */
export async function handleConversationOpened(req: ConversationOpenedNaming): Promise<{ ran: boolean; reason?: string; people?: string[] }> {
  const refuse = (reason: string) => {
    console.warn('[Router][event] conversation-opened refused', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const channelArn = typeof req?.channelArn === 'string' ? req.channelArn : '';
  const personArn = typeof req?.personArn === 'string' && req.personArn.includes('/user/') ? req.personArn : '';
  if (req?.event !== 'conversation-opened' || !channelArn || !personArn) return refuse('malformed');
  if ((await resolveChannelClassificationTag(channelArn)) !== STATIC_CLASSIFICATION) return refuse('not this classification');
  const type = (await getChannelContext(channelArn, { consistent: true }).catch(() => null))?.conversationType;
  if (!type || !opensWithARun(type)) return refuse('no type an event or a workflow opens');
  // THE ASSISTANT THAT OWNS THE EVENT'S WORKFLOW (ADR-061 decision 2): its version runs, and the run speaks as it.
  const owner = await eventWorkflowOwner(channelArn, '[Router][event]', { conversationType: type });
  if ('refused' in owner) return refuse(owner.refused);
  const assistant = await assistantOfBot(owner.botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return refuse(assistant.reason);
  const served = await servedWelcomeVersion(assistant.profile.name, channelArn).catch(() => undefined);
  // THE WORKFLOW THE ROOM'S TYPE SELECTS (W1): the primary's `conversation-opened` workflow whose `types` name it.
  const opened = openedWorkflowOf(served?.version.eventWorkflows, type);
  if (!opened) return { ran: false, reason: 'no workflow' };
  const wf = opened.workflow;
  const label = typeof req.label === 'string' ? req.label.slice(0, 200) : '';
  // WHAT OPENED THE ROOM, as its creator names it: a closed set, so anything else names neither.
  const openedBy = (OPENED_BY_VALUES as readonly unknown[]).includes(req.openedBy) ? req.openedBy as string : '';
  // THE RESOURCE THE OPENING RUN WAS FOR (an incident's alarm), carried on this conversation's run so the opener can tell a
  // repeat of the same event from a new one (`handleRuleEvent`). Only where a workflow opened the conversation.
  const resource = openedBy === 'workflow' && typeof req.resource === 'string' ? req.resource.slice(0, 500) : '';
  // THE OPENING RUN'S PROCESS (P3): the run here inherits it, read where a workflow opened the conversation, or where the creator
  // opened it for an event and named that event's process (DESIGN-PROCESSES section 14.1), so a welcome in a person's own
  // conversation the sign-up form opened takes the form's process.
  const inherited = openedBy === 'workflow' || openedBy === 'event' ? runProcessOf(req.process) : undefined;
  // A CONVERSATION AN OPEN STEP OPENED takes the process, never the hand-off that started the opener's run (`received`).
  if (inherited) delete inherited.received;
  // THE CUSTOMER IMPACT THE OPENING RUN'S TRIAGE RECORDED ON ITS CARD (O27): a closed set, only where a workflow opened it.
  const customerImpact = openedBy === 'workflow' && isCustomerImpact(req.customerImpact) ? req.customerImpact : '';
  // THE INCIDENT'S FACTS (O28): when it started and its Region, each kept only in its own shape, where a workflow opened it.
  const facts = openedBy === 'workflow' ? incidentFactsOf(req.facts) : {};
  // EVERY ASSIGNEE THE OPENING RUN'S CONNECTOR FACT ADMITTED (ADR-069 decision 9), as the creator named them: two or more people of
  // this instance, only where a workflow opened the conversation, or none. An add step admits each against the classification.
  const named = openedBy === 'workflow' && Array.isArray(req.assignees) ? factPeopleOf(req.assignees, process.env.APP_INSTANCE_ARN ?? '') : undefined;
  const assignees = named && named.length >= 2 ? named.join(',') : '';
  // THE RECORD'S OWN LINK THE OPENING RUN HELD, of the safe shape, only where a workflow opened the conversation: what its messages'
  // label links to (`linkedRecordLabel`).
  const recordLink = openedBy === 'workflow' && typeof req.recordLink === 'string' && RECORD_LINK.test(req.recordLink) ? req.recordLink : '';
  // WHAT THE OPENER'S EVENT CARRIED (WT136), only where an opener opened the room: each value both the opener and this workflow
  // declare alike, checked again here against the workflow's own declaration, with the fence naming the person the room is for.
  const received = openedBy === 'event' ? openedValues(wf.receives, req.received, personArn, isPersonsOwnType(type)) : {};
  if (inherited) await recordConversationProcess(channelArn, inherited);
  const out = await runWorkflowFor(opened.name, wf, {
    event: 'conversation-opened', channelArn, eventPerson: personArn, ...(inherited ? { process: inherited } : {}),
    values: { ...received, ...(label ? { label } : {}), ...(openedBy ? { openedBy } : {}), ...(resource ? { resource } : {}), ...(customerImpact ? { customerImpact } : {}), ...facts, ...(assignees ? { [FACT_ASSIGNEES_VALUE]: assignees } : {}), ...(recordLink ? { [RECORD_LINK_VALUE]: recordLink } : {}) },
  }, runnerOf(owner.botArn, assistant.profile.name, served), { conversationType: type });
  // THE PERSON THE OPENING NAMES ARRIVES WITH IT (decision 5, one welcome per arrival): a run that started owns their
  // welcome, so the creator names them in no `person-joined` and they are welcomed once, by this run.
  return { ran: out.ran, ...(out.ran ? { people: [personArn] } : {}) };
}
