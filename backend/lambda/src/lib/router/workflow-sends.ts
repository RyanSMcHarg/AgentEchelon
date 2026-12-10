/**
 * A workflow run's sends: a step's message said in the conversation that opened the run, in the conversations it opened,
 * or by voice on the conversation's call.
 */
import { fencedForSend } from '../event-values.js';
import { ChimeSDKMessagingClient, ChannelMessageType, ChannelMessagePersistenceType, GetChannelMessageCommand, UpdateChannelMessageCommand } from '@aws-sdk/client-chime-sdk-messaging';
import type { RunTrigger } from '../task-tracking.js';
import { CHIME_CONTENT_MAX, CHIME_METADATA_MAX, sendChannelMessage, sendInParts } from '../chime/send.js';
import { resolveChannelSize } from '../channel-size.js';
import { conversationRef, notifyDirective, withinMetadataCap } from '../notify-directive.js';
import { readChannelTags } from '../channel-classification.js';
import { withTurnDeclaration, type TurnDeclaration } from '../turn-declaration.js';
import { botMessageMetadata } from '../bot-message-attribution.js';
import { resolveTemplateFields, type VariableValue, type VersionVariable } from '../variables.js';
import { turnCallSite } from '../context-sources-runtime.js';
import { MEETING_LINK_VALUE, conversationKey, workflowSendEmailKind, type EventTransition, type SendJoin, type SendStep, type WorkflowEvent } from '../event-workflow.js';
import { vendorJoinLink } from '../connectors/vendors.js';
import { refKey } from '../../../../lib/config/event-openers';
import { sha256Of, type ReleaseAddress } from '../release.js';
import { type RunProcess } from '../event-workflow.js';
import { CHILD_LINK_VALUE } from '../event-workflow.js';
import { type TaskCard } from '../workflow-task.js';
import { eventDispatchId } from '../event-dispatch-id.js';
import { loadNamedTemplate } from '../message-template-selection.js';
import { chooseLanguage } from '../message-language.js';
import { claimStatusMessage, forgetStatusMessage, readChannelContext, readStatusMessage, recordStatusMessage, releaseStatusClaim, rewriteStatusMessage, type ChannelContext, type StatusSaid } from '../channel-context-client.js';
import { STATUS_LINK_VALUES, STATUS_MESSAGE_HINT, nextStatusStage, statusDashboardLink, statusLinks, statusWritten } from './status-message.js';
import type { ParsedTemplate } from '../document-template.js';
import { appInstanceArnOf, botArnFor, botIdFromArn, isPersonArn, personIdFromArn } from '../person-arn.js';
import { openedConversation, openerConversation } from '../held-run.js';
import { liveBotArnsForClassification } from '../default-agents.js';
import { STATIC_CLASSIFICATION, chimeClient, routerRoleChimeClient } from './router-env.js';
import { resolveAsyncProcessorArn } from './assistant-index.js';
import { routerVariables, routerHolds } from './router-templates.js';
import { speakingAs, sendLanguages } from './router-notices.js';
import { roomRefusal } from './channel-lookup.js';
import { invokeAsync } from './dispatch.js';
import { connectorSendersOf, recordRunMessageProcess, renderRunWritten, tryThrice } from './workflow-runs.js';


/**
 * ONE PLATFORM SEND (ADR-061 decision 2): the step's message template, selected for the assistant that says it,
 * rendered with no model call, posted as that assistant on a speak session, to the room or targeted at each person.
 * Declared a `notification` turn and carrying its workflow, step and event, never the rendered values.
 */
/**
 * Each person as the composer writes a mention, `@<Name|id>`: how a message the room reads addresses several people.
 * Undefined when the classification boundary refused the roster read, and then nothing is said.
 */
async function mentionsOf(channelArn: string, botArn: string, people: readonly string[]): Promise<string | undefined> {
  const size = await resolveChannelSize(chimeClient, channelArn, botArn).catch(() => null);
  if (size?.refused) return undefined;
  const names = new Map((size?.members ?? []).map((m) => [m.arn, m.name]));
  return people.map((arn) => `@<${(names.get(arn) || personIdFromArn(arn) || '').replace(/[<>|\n]/g, ' ').trim()}|${personIdFromArn(arn)}>`).join(' ');
}


/**
 * A conversation's own row, as a send beyond the run's own conversation reads its link: up to three times while it fails
 * (`tryThrice`, as the tell to an opener reads the same link).
 */
const readLinkRow = (channelArn: string): ReturnType<typeof readChannelContext> =>
  tryThrice(() => readChannelContext(channelArn, { consistent: true }));


/**
 * A ROW OR A CONVERSATION'S TAGS THAT COULD NOT BE READ, even tried again: an operational failure, never a refusal and never a
 * SecurityEvent, since it says nothing about the link. The step is already claimed, so the send is not lost silently: it is
 * logged as an error and answered `false`, so the step records `failed` and the run goes on by the step's failure edge.
 */
function linkUnreadable(step: string, what: string, err: string): false {
  console.error('[Router][event-workflow] a send beyond this conversation could not read its link; nothing is said and the step takes its failure edge', { step, what, err });
  return false;
}


/** A conversation's tags, read up to three times while the read fails (`tryThrice`); the failure's name where it still fails. */
async function readTagsForSend(channelArn: string): Promise<{ tags: Record<string, string | undefined> } | { unreadable: string }> {
  try {
    return { tags: await tryThrice(() => readChannelTags(chimeClient, channelArn)) };
  } catch (err) {
    return { unreadable: (err as Error)?.name || 'read failed' };
  }
}


/**
 * A SEND IN THE CONVERSATION THAT OPENED THIS ONE (DESIGN-PROCESSES O24): the parent the opened conversation's server-side row
 * records (`parentRef`, the link `tellOpener` reads), never a value from an event or a message, and only where it is this
 * classification's, by its immutable tag, and not archived. The assistant says it there as itself, to the room, written, with
 * this conversation's link; Amazon Chime SDK membership decides, so an assistant that is not a member there is refused
 * (`refused`). No parent recorded, or one of another classification, is refused the same way, and nothing is said. A row or
 * tags that could not be read, even tried again, is a failure (`linkUnreadable`), never a refusal.
 */
export async function sayInOpener(args: Parameters<typeof sayWorkflowSend>[0]): Promise<boolean | 'refused'> {
  const found = await openerConversation(args.channelArn, readLinkRow);
  if ('unreadable' in found) return linkUnreadable(args.step, 'this conversation', found.unreadable);
  if ('refused' in found) {
    console.warn('[Router][event-workflow] the send names the conversation that opened this one, and none is recorded; nothing is said', { step: args.step });
    return 'refused';
  }
  const parent = found.arn;
  const read = await readTagsForSend(parent);
  if ('unreadable' in read) return linkUnreadable(args.step, 'the conversation that opened this one', read.unreadable);
  const closed = roomRefusal(read.tags);
  if (closed) {
    console.warn('[Router][event-workflow] the conversation that opened this one is not posted to; nothing is said', { step: args.step, reason: closed });
    return 'refused';
  }
  const out = await sayWorkflowSendOutcome({
    ...args, channelArn: parent, to: [], mentions: [], fallback: true,
    values: { ...args.values, [CHILD_LINK_VALUE]: `?${conversationRef(args.channelArn.split('/').pop() || args.channelArn)}` },
  });
  if (out === 'refused') console.warn('[Router][event-workflow] the assistant is not a member of the conversation that opened this one; nothing is said', { step: args.step });
  return out === 'posted' ? true : out === 'refused' ? 'refused' : false;
}


/**
 * SAY A RUN'S TEMPLATE IN THE CONVERSATION ITS OWN `open` STEP OPENED (DESIGN-PROCESSES O33): read from the link the open step
 * handed back (`conversation_link`), and said only where that conversation's own row names this one as the conversation that
 * opened it, at the same classification. The assistant posts as itself and Amazon Chime SDK membership decides, so where it is
 * not a member the post is refused, as is a run that opened nothing. A row or tags that could not be read, even tried again,
 * is a failure (`linkUnreadable`), never a refusal and never a SecurityEvent.
 */
export async function sayInOpened({ openTypes, ...args }: Parameters<typeof sayWorkflowSend>[0] & { openTypes: string[] }): Promise<boolean | 'refused'> {
  // A RUN THAT WENT ON FROM A TASK OPENED BEFORE ITS OPEN STEP (a resolve, O15) holds values from before the link was handed
  // back; the conversation's own row lists the children it opened, so the newest one of a type this run's open steps declare
  // is the one it opened. Either way the child's own row must name this conversation as its parent, below.
  let link: string | undefined = args.values[CHILD_LINK_VALUE];
  if (link === undefined) {
    try {
      link = await newestOpenedLink(args.channelArn, openTypes);
    } catch (err) {
      return linkUnreadable(args.step, 'this conversation', (err as Error)?.name || 'read failed');
    }
  }
  const found = await openedConversation(args.channelArn, link, readLinkRow);
  if ('unreadable' in found) return linkUnreadable(args.step, 'the conversation this run opened', found.unreadable);
  if ('refused' in found) {
    if (found.refused === 'opened-none') console.warn('[Router][event-workflow] the send names the conversation this run opened, and it opened none; nothing is said', { step: args.step });
    else console.warn('[Router][event-workflow][SecurityEvent] the conversation the run names was not opened from this one; nothing is said', { step: args.step });
    return 'refused';
  }
  const child = found.arn;
  const read = await readTagsForSend(child);
  if ('unreadable' in read) return linkUnreadable(args.step, 'the conversation this run opened', read.unreadable);
  const closed = roomRefusal(read.tags);
  if (closed) {
    console.warn('[Router][event-workflow] the conversation this run opened is not posted to; nothing is said', { step: args.step, reason: closed });
    return 'refused';
  }
  const out = await sayWorkflowSendOutcome({
    ...args, channelArn: child, to: [], mentions: [], fallback: true,
    values: { ...args.values, [CHILD_LINK_VALUE]: `?${conversationRef(args.channelArn.split('/').pop() || args.channelArn)}` },
  });
  if (out === 'refused') console.warn('[Router][event-workflow] the assistant is not a member of the conversation this run opened; nothing is said', { step: args.step });
  return out === 'posted' ? true : out === 'refused' ? 'refused' : false;
}


/** The link to the newest child this conversation's row lists of one of the given types, or undefined; throws where unreadable. */
async function newestOpenedLink(channelArn: string, types: string[]): Promise<string | undefined> {
  if (!types.length) return undefined;
  const children = (await readLinkRow(channelArn))?.children ?? [];
  const newest = children.filter((c) => types.includes(c.typeKey)).sort((a, b) => b.openedAt.localeCompare(a.openedAt))[0];
  return newest ? `?${conversationRef(newest.channelId)}` : undefined;
}


/**
 * A CALL'S JOIN LINK, as a send that starts a call carries it (`SendStep.join`): the run's call link, where it is of the join-link shape
 * of a vendor this router sends through (`VENDOR_JOIN_LINKS`, `CONNECTOR_SENDERS`) and the record it names (Zoom's meeting number) is
 * one this conversation's own row watches under a connector of that vendor, as the create that made it recorded it. Undefined for any
 * other value, so no URL a run merely holds becomes a button or an email's link.
 */
export async function callJoinLink(
  channelArn: string, link: string | undefined,
  deps: { senders?: () => Record<string, { vendor: string }>; row?: (arn: string) => Promise<Pick<ChannelContext, 'watchedRefs'> | null> } = {},
): Promise<string | undefined> {
  const senders = (deps.senders ?? connectorSendersOf)();
  const named = vendorJoinLink(link, [...new Set(Object.values(senders).map((s) => s.vendor))]);
  if (!named || !link) return undefined;
  const row = await (deps.row ?? ((arn: string) => readChannelContext(arn, { consistent: true })))(channelArn).catch(() => null);
  const watched = row?.watchedRefs ?? [];
  return Object.entries(senders).some(([connector, s]) => s.vendor === named.vendor && watched.includes(refKey(connector, named.id))) ? link : undefined;
}


/** Say a run's message template (`sayWorkflowSendOutcome`): true when it was posted. */
/**
 * POST A RELEASED TEXT AS IT WAS APPROVED (DESIGN-PROCESSES section 13): one message, its content the text unchanged (a release is
 * bounded to fit one), no model call and no template, its Metadata naming the release (the classification it came from, its id
 * and the text's hash) so the message reads as an approved release and the archive can tell it from the assistant's own words.
 */
export async function postReleasedText(args: { channelArn: string; botArn: string; assistant: string; text: string; address: ReleaseAddress; process?: RunProcess }, client: Pick<ChimeSDKMessagingClient, 'send'> = chimeClient): Promise<boolean> {
  try {
    const metadata = {
      ...JSON.parse(botMessageMetadata({ agentType: args.assistant, classification: STATIC_CLASSIFICATION, turnKind: 'notification' })),
      release: { from: args.address.from, id: args.address.id, sha256: sha256Of(args.text) },
    };
    const sent = await speakingAs({ botArn: args.botArn, channelArn: args.channelArn, purpose: 'event' }, () => sendInParts(client, {
      ChannelArn: args.channelArn,
      text: args.text,
      Type: ChannelMessageType.STANDARD,
      Persistence: ChannelMessagePersistenceType.PERSISTENT,
      ChimeBearer: args.botArn,
      Metadata: JSON.stringify(metadata),
    }));
    await recordRunMessageProcess(sent, args.channelArn, args.process);
    return true;
  } catch (err) {
    console.error('[Router][release] the released text could not be posted', { errName: (err as Error)?.name });
    return false;
  }
}


/** How long a refused send waits before it is tried once more. */
export const DENIED_SEND_RETRY_MS = 3000;

/** The service's own words for an error, bounded, for the log an operator reads when a send did not go out. */
export function errorMessageOf(err: unknown): string {
  return String((err as Error)?.message ?? '').slice(0, 400);
}

/**
 * A SEND THE SERVICE REFUSED (`AccessDeniedException`) BEFORE ANY PART OF IT WENT OUT IS TRIED ONCE MORE, after a short wait. The same
 * assistant, posting to the same conversation on the same session, has been refused once and allowed on the next post (dev,
 * 2026-12-09: an approval card refused 21 seconds after the same session posted there), so a refusal is not taken as final on its
 * first answer. The second refusal is final, and the error goes to the caller. A part already posted is never posted again: the
 * work runs on a client that counts what it sent, and a refusal after a part went out is not retried.
 */
export async function deniedOnceRetried<T, C extends { send: (...a: never[]) => Promise<unknown> }>(
  post: (client: C) => Promise<T>,
  opts: { client: C; step?: string; wait?: (ms: number) => Promise<void> },
): Promise<T> {
  let posted = 0;
  const counting = new Proxy(opts.client, {
    get(target, prop, receiver) {
      if (prop !== 'send') return Reflect.get(target, prop, receiver);
      return async (...a: never[]) => { const r = await target.send(...a); posted++; return r; };
    },
  });
  try {
    return await post(counting);
  } catch (err) {
    if ((err as Error)?.name !== 'AccessDeniedException' || posted > 0) throw err;
    console.warn('[Router][event-workflow] a send was refused; it is tried once more', { step: opts.step, message: errorMessageOf(err) });
    await (opts.wait ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(DENIED_SEND_RETRY_MS);
    return post(counting);
  }
}

export async function sayWorkflowSend(args: Parameters<typeof sayWorkflowSendOutcome>[0]): Promise<boolean> {
  return (await sayWorkflowSendOutcome(args)) === 'posted';
}


/**
 * SAY A RUN'S MESSAGE TEMPLATE: `posted`, `refused` where the Amazon Chime SDK refused the assistant the conversation (it is
 * not a member there), or `failed` where it could not be said.
 */
async function sayWorkflowSendOutcome(args: {
  channelArn: string; botArn: string; assistant: string; workflow: string; event: WorkflowEvent; step: string;
  template: string; values: Record<string, string>; to: string[]; runKey: string; transitions: EventTransition[];
  mentions?: string[]; variables?: Readonly<Record<string, VersionVariable>>; fallback?: boolean;
  /** The people a room send pings (`ping`), as AppInstanceUser ARNs the run resolved from its declared sources. */
  ping?: readonly string[];
  /** The values the event carries by source (`eventSourceValues`), resolved like any other source. */
  eventValues?: Readonly<Record<string, VariableValue>>;
  /** A task step's card (ADR-063 decision 2), on the message only its addressee receives. */
  taskCard?: TaskCard;
  /** The email this send carries, where the event's own rule does not decide it: a task step's `task` notice. */
  emailKind?: 'task' | 'conversation';
  /** The email goes to the room: the message addresses `@humans`, and the bridge reads its members. */
  emailRoom?: boolean;
  /** Where the email's button leads: the conversation's meeting window (`meeting`), else the conversation. */
  emailLink?: 'meeting';
  /** The send starts a call (`SendStep.join`): its join link rides the message, which emails the room and rings on surfaces as declared. */
  join?: SendJoin;
  /** What the one addressee is asked for (`SendStep.asks`), which their surface offers beside the message. */
  asks?: SendStep['asks'];
  /** What the message declares it is (a drift offer, and the message it answers), read by the archive. */
  declare?: TurnDeclaration;
  /** The run's edition (WT60): the version it started on and its workflow's hash, which the archive projects. */
  edition?: { originConfigId?: string; workflowHash?: string; trigger?: RunTrigger };
  /** Platform Metadata the message carries as well: a meeting step's notice is the meeting's started card. */
  cardMetadata?: Record<string, unknown>;
  /** The run's process, which the message's out-of-band record carries (SPEC-PROCESSES P8). */
  process?: RunProcess;
  /** The conversation's status message, at this stage (or `keep`): posted once, rewritten in place after (`status-message.ts`). */
  status?: string;
  /** When the connector fact that started the run was published (the receiver's record): an older fact never moves the status back. */
  factAt?: string;
}): Promise<'posted' | 'refused' | 'failed'> {
  // EVERY SEND IS FENCED (WT137), whichever step made it: a value a person typed reaches only them, or their own conversation.
  args = { ...args, values: fencedForSend(args.values, { to: args.to }) };
  try {
    // THE TEMPLATE LEARNS ITS AUDIENCE (ADR-060 decision 3): a stored one this send's readers may not read is passed
    // over; a field it binds to the version's variables or a source is resolved here, and the run's own values stand.
    const held = routerVariables(args.variables);
    const resolver = { ...held, values: { ...held.values, ...(args.eventValues ?? {}) } };
    // A TARGET IS ONE PERSON (the Amazon Chime SDK fixes it at one member). Several people are addressed by mention, in a
    // message the room reads, so the template is held to what the room may read.
    const onePerson = args.to.length === 1 ? args.to : [];
    const audience = onePerson.length ? 'addressed' as const : 'room' as const;
    const template = await loadNamedTemplate({ classification: STATIC_CLASSIFICATION, assistant: args.assistant, name: args.template }, 'message', undefined,
      { lookup: resolver.lookup, audience, mentions: args.mentions ?? [], holds: routerHolds(resolver, args.channelArn, audience) });
    if (!template) {
      console.warn('[Router][event-workflow] the send names no message template this assistant can say', { template: args.template, step: args.step });
      return 'failed';
    }
    // THE READER'S LANGUAGE (ADR-062 decision 4), read only when the template has a choice to make: a written variant,
    // or a `voice` fill. One person reads a targeted send, so their preferred language comes first; the room reads the
    // conversation's. Each is a declared tag from a record, never a judgement on text.
    const languages = (template.variants || template.fill === 'voice') ? await sendLanguages(args.channelArn, onePerson) : {};
    const choice = chooseLanguage(template, { audience, ...languages });
    // THE CONVERSATION'S STATUS MESSAGE (`status-message.ts`): its stage's form of the template, said with the links recorded before
    // this send and the ones this run holds; posted once, rewritten in place after.
    if (args.status) return await sayStatusMessage({ ...args, status: args.status }, choice.written, resolver, audience);
    // A SEND THAT DECLARES WHAT IT IS (a drift offer) IS ALWAYS WRITTEN: its declaration rides the written text, so it is said here.
    // SO IS ONE THAT CARRIES A TASK'S CARD, OR A CALL'S JOIN LINK: each rides the written message, and a voiced one would arrive without it.
    if (template.fill === 'voice' && !choice.targetWritten && !args.fallback && !args.declare && !args.taskCard && !args.join && args.to.length <= 1) {
      // NO VARIANT IS WRITTEN FOR THE READER: the assistant says it in its own voice, which is a model call on its own
      // session, so the processor renders it and posts the written text if the render does not hold. THE EVENT'S OWN
      // VALUES TRAVEL RESOLVED (an invitation's reason, for one): the resolver says each only where its trust and this
      // send's readers allow, here where the router holds them, and the processor renders them as data.
      const eventResolved = resolveTemplateFields(choice.written.fields ?? {}, { ...resolver, site: { callSite: turnCallSite(undefined, args.channelArn), audience, section: 'chat' } });
      const handed = await dispatchVoiceSend({ ...args, values: { ...eventResolved, ...args.values }, target: choice.target, writtenLanguage: choice.writtenLanguage });
      if (handed) return 'posted';
      console.warn('[Router][event-workflow] a voice send could not be handed to the processor; its written text is said', { step: args.step });
    }
    const { rendered, content: said } = await renderRunWritten({ written: choice.written, resolver, audience, channelArn: args.channelArn, to: onePerson, values: args.values });
    if (!said) return 'failed';
    // ADDRESSED: several people a send is for, or the people a room send pings, by mentions built from their member ids alone.
    // A CALL'S START (`join`) carries its join link only where the run's call link is one (`callJoinLink`); otherwise it is said as written.
    const joinUrl = args.join ? await callJoinLink(args.channelArn, args.values[MEETING_LINK_VALUE]) : undefined;
    if (args.join && !joinUrl) console.warn('[Router][event-workflow] the call link is not a join link this conversation watches; the send carries no join link', { step: args.step });
    const joinEmail = !!joinUrl && args.join?.email === true;
    const emailRoom = args.emailRoom || joinEmail;
    const addressees = args.to.length > 1 ? args.to : !args.to.length && !args.status ? (args.ping ?? []).filter((arn) => isPersonArn(arn)) : [];
    // A ROOM EMAIL ADDRESSES `@humans`, and the people a call's start pings are still mentioned beside it.
    const mentions = (!args.emailRoom || joinEmail) && addressees.length ? await mentionsOf(args.channelArn, args.botArn, addressees) : '';
    if (mentions === undefined) return 'failed';
    const addressed = emailRoom ? `@humans ${mentions ? `${mentions} ` : ''}${said}` : mentions ? `${mentions} ${said}` : said;
    const content = args.declare ? withTurnDeclaration(addressed, args.declare) : addressed;
    const metadata = {
      ...JSON.parse(botMessageMetadata(
        { agentType: args.assistant, classification: STATIC_CLASSIFICATION, turnKind: 'notification' },
        onePerson.length ? { targetedSender: onePerson[0] } : undefined,
      )),
      ...(args.cardMetadata ?? {}),
      eventStep: { workflow: args.workflow, step: args.step, event: args.event, outcome: 'posted' },
      // THE RUN'S MOVES REACH THE ARCHIVE ON ITS MESSAGES (ADR-061 rule 11), as a task's transitions do.
      eventRun: { runKey: args.runKey, transitions: args.transitions, ...(args.edition ?? {}) },
      // A PERSON ADDED TO A CONVERSATION THEY DID NOT OPEN IS EMAILED THE SEND ADDRESSED TO THEM (ADR-061 decision 3),
      // as the `memberWelcome` notice the run replaces emailed them: a `conversation-shared` notice they can mute, its
      // subject the template's own `email.subject`, sent by the notification bridge off the message stream.
      // A TASK STEP'S CARD, which only its addressee receives (ADR-063 decision 2): ids and declared names, never words.
      ...(args.taskCard && args.to.length === 1 ? { task: args.taskCard } : {}),
      // A CALL'S JOIN LINK, which a surface renders as the message's join button, and `ring` where the surface rings its members.
      ...(joinUrl ? { join: { url: joinUrl, ...(args.join?.ring ? { ring: true } : {}) } } : {}),
      // A PHOTO ASKED OF ONE PERSON: carried only on a message targeted to that one person.
      ...(args.asks && onePerson.length === 1 ? { asks: args.asks } : {}),
      ...(() => {
        const kind = joinEmail ? 'conversation' as const : args.emailKind && (args.to.length || emailRoom) ? args.emailKind : workflowSendEmailKind(args.event, args.to);
        if (!kind) return {};
        const subject = rendered.ok ? (rendered.sections['email.subject'] ?? '').trim() : '';
        const body = rendered.ok && rendered.sections['email.body']?.trim() ? { body: rendered.sections['email.body'].trim() } : {};
        return notifyDirective({ ...(subject ? { subject } : {}), ...(emailRoom || args.to.length > 1 ? {} : { targets: args.to, kind }), conversationId: conversationKey(args.channelArn),
          // A MEETING'S EMAIL IS ITS OWN WORDS AND BUTTON: the chat line's link is relative to the app, so the email says its `email.body`.
          ...(args.emailLink ? { link: args.emailLink, ...body } : {}),
          // A CALL'S EMAIL IS ITS OWN WORDS, AND ITS BUTTON JOINS THE CALL.
          ...(joinEmail && !args.emailLink ? { link: 'join' as const, joinUrl, ...body } : {}) });
      })(),
    };
    // ONE RESPONSE, IN AS MANY PARTS AS IT NEEDS (`sendInParts`), every part to the send's audience. The first part
    // carries the directive, so a person is emailed once. The Metadata stays within the service's cap: an email's own
    // words give way first (`withinMetadataCap`), and the email is still sent.
    const sent = await deniedOnceRetried((client) => speakingAs({ botArn: args.botArn, channelArn: args.channelArn, purpose: 'event' }, () => sendInParts(client, {
      ChannelArn: args.channelArn,
      text: content,
      Type: ChannelMessageType.STANDARD,
      Persistence: ChannelMessagePersistenceType.PERSISTENT,
      ChimeBearer: args.botArn,
      Metadata: JSON.stringify(withinMetadataCap(metadata, CHIME_METADATA_MAX)),
      ...(onePerson.length && { Target: onePerson.map((MemberArn) => ({ MemberArn })) }),
    })), { client: chimeClient, step: args.step });
    await recordRunMessageProcess(sent, args.channelArn, args.process);
    return 'posted';
  } catch (err) {
    console.error('[Router][event-workflow] a send could not be posted', { step: args.step, errName: (err as Error)?.name, message: errorMessageOf(err) });
    return (err as Error)?.name === 'ForbiddenException' ? 'refused' : 'failed';
  }
}


/**
 * HAND A `voice` SEND TO THE PROCESSOR (ADR-062 decision 4): the template's name, the run's values and the languages
 * the order chose, through `invokeAsync`, as an agent step is handed over. The processor reads the template by name
 * through the same selection, so a payload never carries words.
 */
async function dispatchVoiceSend(args: {
  channelArn: string; botArn: string; assistant: string; workflow: string; event: WorkflowEvent; step: string;
  template: string; values: Record<string, string>; to: string[]; runKey: string; transitions: EventTransition[];
  mentions?: string[]; target: string; writtenLanguage: string;
  /** The run's edition (WT60) and what started it (WT118), carried to the message the processor posts. */
  edition?: { originConfigId?: string; workflowHash?: string; trigger?: RunTrigger };
  /** The run's process, which the message's out-of-band record carries (SPEC-PROCESSES P8). */
  process?: RunProcess;
}): Promise<boolean> {
  const processorArn = await resolveAsyncProcessorArn(STATIC_CLASSIFICATION);
  if (!processorArn) return false;
  return invokeAsync(processorArn, {
    channelArn: args.channelArn,
    // ONE TURN PER EVENT, STEP AND GROUP: a `fromRole: template` send says one template to each group of people
    // (`templatesForPeople`), so the template is the group's discriminator, and the event keeps two events that share a
    // natural key apart.
    correlationId: eventDispatchId('voice', [args.event, args.runKey.split('#').slice(1, -1).join('-') || conversationKey(args.channelArn), args.step, args.template, botIdFromArn(args.botArn)]),
    userMessage: '',
    userContent: '',
    classification: STATIC_CLASSIFICATION,
    botArn: args.botArn,
    trigger: 'event_step',
    triggerAtMs: Date.now(),
    voiceSend: {
      runKey: args.runKey, workflow: args.workflow, step: args.step, event: args.event, template: args.template,
      values: args.values, to: args.to, ...(args.mentions ? { mentions: args.mentions } : {}),
      target: args.target, writtenLanguage: args.writtenLanguage, transitions: args.transitions,
      ...(args.edition?.originConfigId ? { origin: { configId: args.edition.originConfigId } } : {}),
      ...(args.edition?.workflowHash ? { workflowHash: args.edition.workflowHash } : {}),
      ...(args.edition?.trigger ? { runTrigger: args.edition.trigger } : {}),
      ...(args.process ? { process: args.process } : {}),
    },
  });
}


/** How many times a status send reads the row again after another send moved it, and how long it waits before each read. */
export const STATUS_WRITE_ATTEMPTS = 5;
export const STATUS_WRITE_BACKOFF_MS = 200;


/**
 * THE CONVERSATION'S STATUS MESSAGE (`status-message.ts`; integrated edition PLAN, Phase 4b step 7): the stage's form of the template,
 * with the links recorded before and the ones this run holds, posted once by its claimant and rewritten in place after, as the
 * assistant that posted it (the Amazon Chime SDK lets only a message's sender update it). One message, never in parts: a status that
 * would not fit one is not said. Its Metadata hints that it is the status message, for the mirror to confirm against the row.
 *
 *  - ONE WRITER AT A TIME, BY REVISION: a rewrite is recorded only over the revision it read, and one that lost the race reads the row
 *    again, so two sends at once never drop each other's links; a send that finds the first post claimed waits for it and rewrites.
 *  - THE ROW'S STAGE AND LINKS WIN, NEVER ITS WORDS: a rewrite whose update may have reached the message after a later one's renders the
 *    template again at the row's latest stage and checked links, and says that. The row records no words, so no writer of it decides
 *    what the assistant says.
 *  - A STAGE IS NEVER MOVED BACK BY AN OLDER FACT (`nextStatusStage`).
 *  - A STATUS AN ADMIN REDACTED IS NEVER SAID AGAIN, and one that was deleted is posted anew.
 *  - A POST THAT FAILED GIVES ITS CLAIM BACK, so the next status send posts at once rather than after the claim goes stale.
 */
async function sayStatusMessage(
  args: Parameters<typeof sayWorkflowSendOutcome>[0] & { status: string },
  written: ParsedTemplate, resolver: ReturnType<typeof routerVariables>, audience: 'room' | 'addressed',
): Promise<'posted' | 'refused' | 'failed'> {
  const now = new Date().toISOString();
  // THE LINKS READ BEFORE, kept where the row was read again with none: a deleted status message's links go on its successor.
  let carried: Record<string, string> = {};
  // A LINK IS SAID ONLY OF THE LINK SHAPE: the run's own value under a link's name is dropped, and only the checked links stand.
  const values = Object.fromEntries(Object.entries(args.values).filter(([k]) => !(STATUS_LINK_VALUES as readonly string[]).includes(k)));
  // THE STATUS AT A STAGE AND ITS CHECKED LINKS, with the conversation's own dashboard, rendered from the template alone; undefined where
  // the template has no form for the stage or the words would not fit one message.
  const render = async (stage: string, links: Record<string, string>): Promise<string | undefined> => {
    const staged = statusWritten(written, stage);
    if (!staged) return undefined;
    const { content } = await renderRunWritten({ written: staged, resolver, audience, channelArn: args.channelArn, to: [], values: { ...values, ...links, ...statusDashboardLink(args.channelArn) } });
    return content && encodeURIComponent(content).length <= CHIME_CONTENT_MAX ? content : undefined;
  };
  for (let attempt = 0; attempt < STATUS_WRITE_ATTEMPTS; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, STATUS_WRITE_BACKOFF_MS * attempt));
    const record = await readStatusMessage(args.channelArn);
    const { stage, stageAt } = nextStatusStage(args.status, record, args.factAt, now);
    if (!statusWritten(written, stage)) {
      console.warn('[Router][event-workflow] the status template has no form for the stage; nothing is said', { step: args.step, stage });
      return 'failed';
    }
    const links = { ...carried, ...statusLinks(record?.values), ...statusLinks(args.values) };
    carried = links;
    const content = await render(stage, links);
    if (!content) return 'failed';
    const metadata = JSON.stringify(withinMetadataCap({
      ...JSON.parse(botMessageMetadata({ agentType: args.assistant, classification: STATIC_CLASSIFICATION, turnKind: 'notification' })),
      [STATUS_MESSAGE_HINT]: true,
      eventStep: { workflow: args.workflow, step: args.step, event: args.event, outcome: 'posted' },
      eventRun: { runKey: args.runKey, transitions: args.transitions, ...(args.edition ?? {}) },
    }, CHIME_METADATA_MAX));
    const said = { stageAt };
    const out = record?.messageId
      ? await rewriteStatus(args, { ...record, messageId: record.messageId }, stage, links, said, content, metadata, render)
      : await postStatus(args, stage, links, said, content, metadata);
    if (out !== 'again') return out;
  }
  console.warn('[Router][event-workflow] the status message kept moving under this send; nothing more is said', { step: args.step });
  return 'failed';
}

/**
 * The assistant that posted the status message, which alone may update it; this run's assistant where the row records no assistant
 * of this classification. The row is a store value, so what it names is spoken as only where it is this run's own bot or one of the
 * live assistants this classification declares (`liveBotArnsForClassification`, read from the deployment's own assignment records),
 * never another classification's bot or any other bot of the app instance. A read of those records that fails speaks as this run's.
 */
async function statusPoster(by: string | undefined, botArn: string): Promise<string> {
  if (!by || by === botArn) return botArn;
  // A BOT OF THIS RUN'S OWN APP INSTANCE, read by the one ARN parser (`person-arn.ts`): any other recorded value is never spoken as.
  const instance = appInstanceArnOf(botArn);
  const id = botIdFromArn(by);
  if (!instance || !id || by !== botArnFor(instance, id)) return botArn;
  const declared = await liveBotArnsForClassification(STATIC_CLASSIFICATION).catch(() => [] as string[]);
  return declared.includes(by) ? by : botArn;
}

/** Rewrite the recorded status message in place, or `again` where the row moved on or the message was deleted (read it again). */
async function rewriteStatus(
  args: Parameters<typeof sayStatusMessage>[0], record: NonNullable<ChannelContext['statusMessage']> & { messageId: string },
  stage: string, links: Record<string, string>, said: StatusSaid, content: string, metadata: string,
  render: (stage: string, links: Record<string, string>) => Promise<string | undefined>,
): Promise<'posted' | 'refused' | 'failed' | 'again'> {
  const poster = await statusPoster(record.by, args.botArn);
  const as = <T>(work: () => Promise<T>) => speakingAs({ botArn: poster, channelArn: args.channelArn, purpose: 'event' }, work);
  let current;
  try {
    // READ ON THE ROUTER'S OWN ROLE, which reads as its classification's bots and posts as none; only the rewrite below is made on the
    // assistant's session, which IAM refused this read on (dev, 2026-12-02).
    current = await routerRoleChimeClient.send(new GetChannelMessageCommand({ ChannelArn: args.channelArn, MessageId: record.messageId, ChimeBearer: poster }));
  } catch (err) {
    if ((err as Error)?.name !== 'NotFoundException') throw err;
    // DELETED: forgotten, so the next read posts a new one.
    await forgetStatusMessage(args.channelArn, record.messageId);
    return 'again';
  }
  if (current?.ChannelMessage?.Redacted) {
    console.warn('[Router][event-workflow] the status message was redacted; it is not said again', { step: args.step });
    return 'refused';
  }
  if (!(await rewriteStatusMessage(args.channelArn, record.messageId, stage, links, STATIC_CLASSIFICATION, record.rev ?? 0, said))) return 'again';
  const update = (content: string) => as(() => chimeClient.send(new UpdateChannelMessageCommand({
    ChannelArn: args.channelArn, MessageId: record.messageId, Content: encodeURIComponent(content), Metadata: metadata, ChimeBearer: poster,
  })));
  // REWRITTEN IN PLACE, the one message the row names: a surface follows the update through its own in-place path.
  await update(content);
  // A LATER REWRITE MOVED THE ROW PAST THIS ONE, so this update may have reached the message after its: the message is rendered again at
  // the row's latest stage and checked links (`statusLinks`), from the template, and said. A stage the template has no form for says nothing.
  const after = await readStatusMessage(args.channelArn).catch(() => undefined);
  if (after?.messageId === record.messageId && (after.rev ?? 0) > (record.rev ?? 0) + 1 && typeof after.stage === 'string') {
    const latest = await render(after.stage, statusLinks(after.values));
    if (latest && latest !== content) await update(latest);
  }
  return 'posted';
}

/** Claim, post and record the conversation's first status message; `again` where another send holds the claim (read the row again). */
async function postStatus(
  args: Parameters<typeof sayStatusMessage>[0], stage: string, links: Record<string, string>, said: StatusSaid, content: string, metadata: string,
): Promise<'posted' | 'failed' | 'again'> {
  // CLAIMED BEFORE IT IS POSTED, so two sends at once post one status message; the other waits for it and rewrites it.
  if (!(await claimStatusMessage(args.channelArn, args.botArn))) return 'again';
  let sent;
  try {
    sent = await speakingAs({ botArn: args.botArn, channelArn: args.channelArn, purpose: 'event' }, () => sendChannelMessage(chimeClient, {
      ChannelArn: args.channelArn, Content: encodeURIComponent(content), Type: ChannelMessageType.STANDARD, Persistence: ChannelMessagePersistenceType.PERSISTENT,
      ChimeBearer: args.botArn, Metadata: metadata,
    }));
  } catch (err) {
    await releaseStatusClaim(args.channelArn, args.botArn);
    throw err;
  }
  if (!sent?.MessageId) {
    await releaseStatusClaim(args.channelArn, args.botArn);
    return 'failed';
  }
  // RECORDED, TRIED AGAIN WHILE THE STORE FAILS: a posted status the row does not name is not the status message, and is not 'posted'.
  for (let i = 0; i < 3; i++) {
    if (await recordStatusMessage(args.channelArn, args.botArn, sent.MessageId, stage, links, STATIC_CLASSIFICATION, said)) {
      await recordRunMessageProcess(sent, args.channelArn, args.process);
      return 'posted';
    }
  }
  console.error('[Router][event-workflow] the status message was posted and could not be recorded; the step takes its failure edge', { step: args.step });
  return 'failed';
}
