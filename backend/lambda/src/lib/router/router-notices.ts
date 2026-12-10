/**
 * What the router says on a conversation's behalf: a notice, and the report of a turn it did not start.
 *
 * A notice speaks as the assistant it names, in the languages the conversation's readers declared,
 * from a template whose condition holds for the readers it reaches.
 */
import { speakAsRoutedAssistant, keepingTheTurnsSession } from '../assistant-session.js';
import { ChannelMessageType, ChannelMessagePersistenceType } from '@aws-sdk/client-chime-sdk-messaging';
import { sendInParts } from '../chime/send.js';
import { resolveChannelSize } from '../channel-size.js';
import { recordClassificationBoundaryRefusal } from '../access-denial.js';
import { logAssistantDecline } from '../turn-assistant.js';
import { recordDispatchFailure } from '../turn-lock.js';
import { adminNotice, postAdminNotice } from '../admin-notice.js';
import { resolveActiveProfile } from '../active-profile.js';
import { botMessageMetadata } from '../bot-message-attribution.js';
import { noticeLine, noticeUse, noticeMentionsForMembers, isNoticeCopyKey, noticeTurnKind, checkNoticeVars, noticeMetadata, type NoticeCopyKey, type NoticeRequest, type NoticeOutcome } from '../assistant-notice.js';
import { PREFERRED_LANGUAGE_KEY, resolveTemplateFields } from '../variables.js';
import { turnCallSite } from '../context-sources-runtime.js';
import { selectMessageTemplate } from '../message-template-selection.js';
import { chooseLanguage } from '../message-language.js';
import { noticeTemplateName } from '../shipped-message-templates.js';
import type { ParsedTemplate } from '../document-template.js';
import { randomUUID } from 'crypto';
import { SPEAK_ROUTE_PREFIX } from '../assistant-grant.js';
import { getChannelContext } from '../channel-context-client.js';
import { getReplyPreferences } from '../user-profile-client.js';
import { isSanctionedBattleBot } from '../battle-turn.js';
import { botIdFromArn, personIdFromArn } from '../person-arn.js';
import { SSM_ROOT, STATIC_CLASSIFICATION, TURN_ROUTING_TABLE, ASSISTANT_ROLE, routingDdb, ssmClient, chimeClient, getBotArn } from './router-env.js';
import { assistantByBotArn, roleByBotArn, runtimeSeedByBotArn, assistantOfBot } from './assistant-index.js';
import { type LexEvent, type LexResponse, formatLexSilentResponse } from '../lex-envelope.js';
import { routerVariables, routerHolds } from './router-templates.js';
import { resolveChannelClassificationTag } from './channel-lookup.js';

/**
 * THE TURN ENDS HERE. The classification boundary refused this assistant, and a refusal is not a
 * degraded condition to route around (ADR-045 decision 1).
 *
 * WHY THIS RETURNS SILENCE AND NOT AN APOLOGY. Whatever this handler returns, Amazon Chime SDK
 * materializes into the channel from the Lex fulfillment WITHOUT passing this assistant's IAM
 * (measured 2026-09-17: a message whose sender ARN is the premium bot lands in a basic-tagged room
 * although that principal is implicitDeny on SendChannelMessage there). So any content here is
 * content posted into a room this assistant may not act in, and "I cannot help in this conversation"
 * is itself a disclosure of its presence. `formatLexSilentResponse` returns `messages: []`, which
 * every caller already honors as POST NOTHING.
 *
 * The person sees silence. That is the trade ADR-045 states once and it is the correct direction: an
 * assistant that should not be in the room says nothing, rather than answering there with its own
 * model and context. The SecurityEvent and the count below are what tell an operator the difference
 * between this silence and a flow-failure silence.
 */
export async function refuseAtClassificationBoundary(event: LexEvent, channelArn: string, where: string): Promise<LexResponse> {
  recordClassificationBoundaryRefusal({ channelArn, assistant: STATIC_CLASSIFICATION, refusedAt: where });
  // SHOWN AND REPORTED, NOT ONLY COUNTED. The assistant cannot read this conversation, so it cannot speak
  // in it either; the person's own client shows why from the turn state, and an administrator is told,
  // because a refusal here is a misconfigured room or a probe and both need a person.
  await reportTurnNotStarted({ event, channelArn, botArn: '', why: `the classification boundary refused the conversation read (${where})`, notice: false });
  return formatLexSilentResponse(event);
}

/**
 * A TURN THAT CANNOT START IS SHOWN AND REPORTED, NEVER SILENT.
 *
 * Three things, each best-effort so a failure to report never becomes a second failure:
 *  - the sender's own client is told, as turn state it renders in their language (`assistant_unreachable`);
 *  - when the classification's own assistant can speak, it says `assistantUnavailable` to the sender, so a
 *    broken or missing assistant is named rather than impersonated;
 *  - an administrator is alerted through the admin notification channel.
 */
export async function reportTurnNotStarted(args: {
  event: LexEvent;
  channelArn: string;
  /** The assistant that could not take the turn, when one was resolved. */
  botArn: string;
  why: string;
  /** Whether the classification's own assistant should tell the sender. */
  notice: boolean;
}): Promise<void> {
  const { event, channelArn, botArn, why } = args;
  const senderArn = event.requestAttributes?.['CHIME.sender.arn'] || '';
  const senderSub = personIdFromArn(senderArn) || '';
  const responderId = botIdFromArn(botArn) || STATIC_CLASSIFICATION;
  try {
    if (channelArn && senderSub) {
      await recordDispatchFailure({ channelArn, senderSub, responderId, reason: 'assistant_unreachable' });
    }
    const classificationBotArn = await getBotArn().catch(() => '');
    if (args.notice && channelArn && senderSub && classificationBotArn && botArn && botArn !== classificationBotArn) {
      const name = assistantByBotArn.get(botArn) || 'That assistant';
      await sayNotice({ kind: 'assistantUnavailable', channelArn, botArn: classificationBotArn, to: [senderArn], vars: { name } });
    }
    // Operator-facing, for the admin notification channel; the person sees the turn-state banner instead. Said from the
    // `turn-not-started` template (ADR-062 decision 6); a value this router does not have is the template's own label.
    await postAdminNotice(adminNotice({
      name: 'turn-not-started',
      values: {
        why,
        ...(STATIC_CLASSIFICATION ? { classification: STATIC_CLASSIFICATION } : {}),
        ...(botArn ? { assistant: botArn } : {}),
        ...(channelArn ? { conversation: channelArn } : {}),
      },
      labels: {
        ...(STATIC_CLASSIFICATION ? {} : { classification: 'unknown' }),
        ...(botArn ? {} : { assistant: 'notResolved' }),
        ...(channelArn ? {} : { conversation: 'none' }),
      },
    }, 'turn_not_started', { channelArn, botArn, why }));
  } catch (err) {
    console.warn('[Router] could not report a turn that did not start', { channelArn, why, message: (err as Error)?.message });
  }
}

/**
 * SPEAK AS AN ASSISTANT FOR ONE PIECE OF WORK, outside a turn: a run's send, a meeting card, a notice, a placeholder. The
 * router records which bot speaks and holds the speak session the vend gives (`speakAsRoutedAssistant`) for `work` alone,
 * then acts as it did before (`keepingTheTurnsSession`): its own role outside a turn, the turn's session inside one. So a
 * read the router makes after it has spoken, a room's tags, another assistant's roster, is made on the identity that holds
 * it, never on the speak edge of whichever assistant spoke last.
 */
export async function speakingAs<T>(
  speaker: { botArn: string; channelArn?: string; purpose: string }, work: () => Promise<T>,
): Promise<T> {
  return keepingTheTurnsSession(async () => {
    await speakAsRoutedAssistant(
      {
        routeId: `${SPEAK_ROUTE_PREFIX}${speaker.purpose}-${randomUUID()}`, botArn: speaker.botArn, classification: STATIC_CLASSIFICATION,
        tableName: TURN_ROUTING_TABLE, ...(speaker.channelArn ? { channelArn: speaker.channelArn } : {}),
      },
      { ddb: routingDdb },
    );
    return work();
  });
}

/**
 * THE LANGUAGES A SEND'S READERS NAME (ADR-062 decision 4): the conversation's, from the server-only channel-context row
 * (never member-writable Metadata, SPEC-BILINGUAL-CONVERSATIONS FR2), and, for a send one person reads, that person's
 * preferred language from the user-profile store, the read the reply preferences make. A read that fails is a language
 * not known, and the order moves on.
 */
export async function sendLanguages(channelArn: string, to: string[]): Promise<{ conversation?: string; preferred?: string }> {
  const [row, prefs] = await Promise.all([
    getChannelContext(channelArn).catch(() => null),
    to.length === 1 ? getReplyPreferences(personIdFromArn(to[0]) || '').catch(() => ({} as Record<string, string>)) : Promise.resolve({} as Record<string, string>),
  ]);
  return {
    ...(typeof row?.userLanguage === 'string' && row.userLanguage ? { conversation: row.userLanguage } : {}),
    ...(typeof prefs[PREFERRED_LANGUAGE_KEY] === 'string' ? { preferred: prefs[PREFERRED_LANGUAGE_KEY] } : {}),
  };
}

export async function noticeSelection(
  kind: NoticeCopyKey,
  assistant: string | undefined,
  version: { messages?: import('../message-template.js').VersionMessages } | undefined,
  /** Who reads it: a stored template whose insertions that audience may not read is passed over. */
  use?: import('../message-template-selection.js').TemplateUse,
): Promise<ParsedTemplate> {
  const budget = kind === 'budgetExhausted' ? process.env.BUDGET_CANNED_RESPONSE : undefined;
  const selected = await selectMessageTemplate({
    classification: STATIC_CLASSIFICATION,
    ...(assistant ? { assistant } : {}),
    name: noticeTemplateName(kind),
    messages: version?.messages,
    ...(budget ? { deploymentLines: { chat: budget } } : {}),
    ...(use ? { use } : {}),
  });
  return selected.template;
}

export async function sayNotice(req: NoticeRequest): Promise<NoticeOutcome> {
  const refuse = (reason: string): NoticeOutcome => {
    console.error('[Router][SecurityEvent] refused a notice', { reason, kind: req?.kind, classification: STATIC_CLASSIFICATION });
    return { posted: false, reason };
  };
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const channelArn = str(req?.channelArn);
  const botArn = str(req?.botArn);
  if (!isNoticeCopyKey(req?.kind)) return refuse('not a notice this platform says');
  // EVERY VARIABLE IS DECLARED, TYPED AND CAPPED for its kind (`checkNoticeVars`), so a caller names a notice
  // and cannot make an assistant say text of its own through a variable.
  const checked = checkNoticeVars(req.kind, req.vars ?? {});
  if ('refused' in checked) return refuse(checked.refused);
  let vars = checked.vars;
  if (!channelArn || !botArn) return refuse('the notice names no conversation or assistant');
  if (!STATIC_CLASSIFICATION) return refuse('this handler serves no classification');
  if ((await resolveChannelClassificationTag(channelArn)) !== STATIC_CLASSIFICATION) {
    return refuse('the conversation is not this classification');
  }
  const classificationBotArn = await getBotArn();
  if (!(await isSanctionedBattleBot(botArn, classificationBotArn, STATIC_CLASSIFICATION, ASSISTANT_ROLE))) {
    return refuse('the assistant is not one of this classification');
  }

  const assistant = await assistantOfBot(botArn, STATIC_CLASSIFICATION, classificationBotArn);
  if (assistant.decision === 'decline') {
    logAssistantDecline('[Router][notice]', assistant.reason, { kind: req.kind, channelArn, asBot: botIdFromArn(botArn) });
    return { posted: false, reason: assistant.reason };
  }
  const version = await resolveActiveProfile(assistant.profile.name, { ssm: ssmClient, ssmRoot: SSM_ROOT }).catch(() => undefined);
  // THE TEMPLATE THIS ASSISTANT SAYS IT FROM (ADR-062 decision 3): the one its version names, else its own of
  // the notice's name, else the classification's, else the shipped one.
  // People only: a notice is addressed to the person it concerns, or to the whole room when `to` is empty.
  const to = (Array.isArray(req.to) ? req.to : []).filter((a): a is string => typeof a === 'string' && a.includes('/user/'));
  // THE TEMPLATE LEARNS ITS AUDIENCE (ADR-060 decision 3), and a field it binds to the version's variables or a source
  // is resolved here, under what this router holds (`resolveTemplateFields`). A value the caller supplied stands.
  const resolver = routerVariables(version?.variables);
  const { audience, mentions } = noticeUse(req.kind, to);
  // A MENTION RENDERS ONLY FOR A MEMBER (ADR-060 decision 7): the person each mention names is checked against the
  // conversation's live membership, the read the join recap makes, and a name of a person who is not a member is left
  // out, so its line drops. A caller that names no person is said as before and logged.
  if (mentions.some((m) => m in vars)) {
    const named = req.people && typeof req.people === 'object' ? req.people : undefined;
    const roster = named
      ? await resolveChannelSize(chimeClient, channelArn, botArn).catch(() => ({ members: [] as Array<{ arn: string; isBot?: boolean }>, refused: false }))
      : undefined;
    // A ROOM THE BOUNDARY REFUSED IS NOT SPOKEN IN: the read that would check the mention is the read that says this
    // assistant may not act here, so nothing is posted.
    if (roster && 'refused' in roster && roster.refused) return { posted: false, reason: 'refused' };
    const members = new Set(roster?.members?.filter((m) => !m.isBot).map((m) => m.arn) ?? []);
    const held = noticeMentionsForMembers(req.kind, vars, named, members);
    vars = held.vars;
    if (held.unverified.length) console.warn('[Router][notice] a mention names no person, so membership was not checked', { kind: req.kind, fields: held.unverified });
    if (held.notMembers.length) console.warn('[Router][notice] a mention names a person who is not a member; it is left out', { kind: req.kind, fields: held.notMembers });
  }
  const chosen = await noticeSelection(req.kind, assistant.profile.name, version, { lookup: resolver.lookup, audience, mentions, holds: routerHolds(resolver, channelArn, audience) });
  // IN ITS READERS' LANGUAGE (ADR-062 decision 4), read only when the template carries a variant to choose: the one
  // person's preferred language for a notice addressed to them, else the conversation's, else the deployment's.
  const selected = chosen.variants ? chooseLanguage(chosen, { audience, ...(await sendLanguages(channelArn, to)) }).written : chosen;
  const resolved = resolveTemplateFields(selected.fields ?? {}, { ...resolver, site: { callSite: turnCallSite(undefined, channelArn), audience, section: 'chat' } });
  let content = noticeLine(undefined, req.kind, { ...resolved, ...vars }, undefined, selected);
  // A notice whose only line named a person who is not a member says nothing, rather than a line with a hole in it.
  if (!content.trim()) return { posted: false, reason: 'nothing to say' };
  const role = (assistant.source === 'assigned' && roleByBotArn.get(botArn)) || ASSISTANT_ROLE;

  try {
    const metadata = {
      ...JSON.parse(botMessageMetadata(
        {
          agentType: assistant.profile.name,
          ...(role && { assistantRole: role }),
          ...(assistant.profile === runtimeSeedByBotArn.get(botArn) && { runtimeClassification: STATIC_CLASSIFICATION }),
          classification: STATIC_CLASSIFICATION,
          turnKind: noticeTurnKind(req.kind),
        },
        to.length ? { targetedSender: to[0] } : undefined,
      )),
      // The kind's own shape (a join announcement, a welcome to email), built from its
      // checked variables and never supplied by the caller.
      ...noticeMetadata(req.kind, vars, { channelArn, template: selected }),
    };
    // ONE RESPONSE, IN AS MANY PARTS AS IT NEEDS (`sendInParts`), every part to the notice's audience.
    await speakingAs({ botArn, channelArn, purpose: 'notice' }, () => sendInParts(chimeClient, {
      ChannelArn: channelArn,
      text: content,
      Type: ChannelMessageType.STANDARD,
      Persistence: ChannelMessagePersistenceType.PERSISTENT,
      ChimeBearer: botArn,
      Metadata: JSON.stringify(metadata),
      ...(to.length && { Target: to.map((MemberArn) => ({ MemberArn })) }),
    }));
    return { posted: true };
  } catch (err) {
    console.error('[Router][notice] the notice could not be posted', {
      kind: req.kind, channelArn, errName: (err as Error)?.name, err: (err as Error)?.message,
    });
    return { posted: false, reason: 'send-failed' };
  }
}
