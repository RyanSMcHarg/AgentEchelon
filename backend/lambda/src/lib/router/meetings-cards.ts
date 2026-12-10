/**
 * A meeting's cards: what a room is told when its meeting starts, the ids its started and ended cards carry, who speaks
 * them and in what wording, the transcription notice, and the ended card rewritten with its figures and summary.
 */
import { meetingRef } from '../notify-directive.js';
import { conversationKey } from '../event-workflow.js';
import { MEETING_INCIDENT_TEMPLATE, MEETING_LINK_VALUE, MEETING_NOTICE_TEMPLATE } from '../event-workflow.js';
import { alarmStateNow } from './alarms.js';
import { alarmRefOf } from '../alarm-ref.js';
import { DescribeChannelCommand, ListChannelMembershipsCommand, UpdateChannelMessageCommand, GetChannelMessageCommand, ChannelMessageType, ChannelMessagePersistenceType } from '@aws-sdk/client-chime-sdk-messaging';
import { CHIME_CONTENT_SAFE, CHIME_METADATA_MAX, sendChannelMessage } from '../chime/send.js';
import { conversationRef, withinMetadataCap } from '../notify-directive.js';
import { readChannelTags } from '../channel-classification.js';
import { primaryAssistantOf } from '../conversation-primary.js';
import { transcriptConversationLink } from '../transcript-conversation.js';
import { selectMessageTemplate } from '../message-template-selection.js';
import { fitSummaryCard, type StoredMeetingSummary, type SummaryCardParts } from '../meeting-summary-turn.js';
import { MEETING_DURATION_VALUE } from '../event-workflow.js';
import { summarizeConversationMeeting } from '../meeting-run.js';
import { meetingMediaRecordingEnabled, recordingCardValues } from '../meeting-recording.js';
import { MEETING_TIMEOUT_TEMPLATES, meetingMaxMinutes } from '../meeting-watch.js';
import { renderMessageTemplate, MESSAGE_VALUE_CAPS } from '../message-template.js';
import { chooseLanguage } from '../message-language.js';
import { shippedMessageTemplate } from '../shipped-message-templates.js';
import type { ParsedTemplate } from '../document-template.js';
import { recordEndedMeetingCard, readChannelContext, type ChannelContext } from '../channel-context-client.js';
import { durationMinutes } from '../meeting-lifecycle.js';
import { isPersonArn } from '../person-arn.js';
import { recordedHostIds } from '../meeting-host.js';
import { STATIC_CLASSIFICATION, chimeClient, getBotArn } from './router-env.js';
import { assistantOfBot } from './assistant-index.js';
import { speakingAs, sendLanguages } from './router-notices.js';
import { ServedWelcomeVersion, servedWelcomeVersion } from './welcome-load.js';
import { roomRefusal } from './channel-lookup.js';
import { meetingRoomStanding, transcriptConversationOf, conversationPeople } from './meetings-rooms.js';


/**
 * WHAT A ROOM IS TOLD WHEN ITS MEETING STARTS, by a person or by a workflow's `start_meeting` step alike. A room that
 * watches an alarm is about that incident (its server-only `watchedAlarm`, which the canonical creator wrote, never the
 * event or a message), so its call is announced by the alarm's name and, where CloudWatch answers, the reason the alarm
 * reports now. Every other room is told the meeting is running and where to join. `meetingArn` is the meeting's own
 * conversation, which the link opens; `record` is the room's, the conversation the meeting was started from.
 */
export async function meetingStartedCard(meetingArn: string, record: { watchedAlarm?: unknown } | null | undefined): Promise<{ template: string; values: Record<string, string> }> {
  // THE ALARM BY ITS ARN, or by its bare name on a row written before the ARN (ADR-069 decision 13): read by that reference, said by its name.
  const watched = alarmRefOf(record?.watchedAlarm);
  const incident = watched?.name ?? '';
  const alarmNow = watched ? await alarmStateNow(watched.arn ?? watched.name) : null;
  return {
    template: (incident ? MEETING_INCIDENT_TEMPLATE : MEETING_NOTICE_TEMPLATE),
    values: {
      [MEETING_LINK_VALUE]: `?${meetingRef(conversationKey(meetingArn))}`,
      ...(incident ? { alarm: incident, ...(alarmNow?.reason ? { alarm_reason: alarmNow.reason } : {}) } : {}),
    },
  };
}


/** The Metadata that makes a message the platform's meeting card, which the chat app reads for the meeting's state. */
/**
 * The card's metadata: ids only. An ended card names its meeting's hosts by person id (`hosts`), so the chat app offers the
 * transcript and the recording to them alone, as the download path signs them for them alone.
 */
/**
 * A started card carries when its meeting's ring stops (`ringUntil`, server time), so a person of the room the ring did not
 * reach hears it from their app for what is left of it.
 */
export function meetingCardMetadata(event: 'meeting-started' | 'meeting-ended', meetingId: string, meetingArn: string, extra: { summarized?: true; durationMinutes?: number; hosts?: string[]; roomConversationId?: string; ringUntil?: string } = {}): Record<string, unknown> {
  return { meetingCard: { event, meetingId, conversationId: conversationKey(meetingArn), ...extra } };
}

/** The template a meeting's own conversation is told it started in, naming the conversation it was started from. */
export const MEETING_STARTED_FROM_TEMPLATE = 'meeting-started-from';


/**
 * THE STARTED CARD IN A MEETING'S OWN CONVERSATION (`meeting-started-from`): the conversation the meeting was started from, by
 * its name in Amazon Chime SDK channel state and a link to it; and where that conversation's opening run stands, read from
 * the run's own records (`meetingRoomStanding`). Every value is the server's, never a message's or channel Metadata's.
 */
export async function meetingStartedFromCard(room: string, roomRecord: import('../channel-context-client.js').ChannelContext | null | undefined, botArn: string): Promise<{ template: string; values: Record<string, string> }> {
  const name = await chimeClient.send(new DescribeChannelCommand({ ChannelArn: room, ChimeBearer: botArn }))
    .then((r) => (typeof r.Channel?.Name === 'string' ? r.Channel.Name.trim() : ''), () => '');
  const room_link = `?${conversationRef(conversationKey(room))}`;
  const standing = await meetingRoomStanding(room, roomRecord).catch(() => ({}));
  return { template: MEETING_STARTED_FROM_TEMPLATE, values: { room_name: name, room_link, ...standing } };
}


/**
 * A MEETING CARD IS SAID IN THE TEAM'S WORDING (ADR-062), as any message is: the template the served version names for the
 * card, else the assistant's stored template of the card's name, else the classification's, else the one the platform
 * ships; and in the room's language where the template is written in it (ADR-062 decision 4), as a workflow's send to the
 * room is. The card is rendered from the values the platform gives it alone, so a field a stored template adds beyond
 * them renders empty and its line is dropped. A store that cannot be read says the shipped wording.
 */
async function meetingCardTemplate(
  name: string, assistant: string | undefined, version: { messages?: import('../message-template.js').VersionMessages } | undefined, room: string,
  opts: { shipped?: boolean } = {},
): Promise<ParsedTemplate> {
  let chosen: ParsedTemplate;
  try {
    chosen = opts.shipped ? shippedMessageTemplate(name)
      : (await selectMessageTemplate({ classification: STATIC_CLASSIFICATION, ...(assistant ? { assistant } : {}), name, messages: version?.messages })).template;
  } catch (err) {
    console.warn('[Router][meeting] the card template could not be read; the shipped wording is said', { name, errName: (err as Error)?.name });
    chosen = shippedMessageTemplate(name);
  }
  return chosen.variants ? chooseLanguage(chosen, { audience: 'room', ...(await sendLanguages(room, [])) }).written : chosen;
}


/**
 * THE ASSISTANT A MEETING CARD IS SAID BY, and its wording: the assistant `botArn` serves at this classification, and the
 * version it serves in `room`. A read that fails throws, so the caller's asynchronous invoke is retried.
 */
interface CardSpeaker {
  botArn: string;
  decision: Awaited<ReturnType<typeof assistantOfBot>>;
  served?: ServedWelcomeVersion;
}

export async function cardSpeaker(botArn: string, room: string): Promise<CardSpeaker> {
  const decision = await assistantOfBot(botArn, STATIC_CLASSIFICATION, await getBotArn());
  const served = decision.decision === 'decline' ? undefined : await servedWelcomeVersion(decision.profile.name, room);
  return { botArn, decision, ...(served ? { served } : {}) };
}


/** What a card's template is chosen by: the speaker's assistant, where it serves one, and its served version. */
export function cardWording(speaker: CardSpeaker): { assistant?: string; version?: { messages?: import('../message-template.js').VersionMessages } } {
  return { ...(speaker.decision.decision === 'decline' ? {} : { assistant: speaker.decision.profile.name }), version: speaker.served?.version };
}


/**
 * THE ENDED CARD'S FACTS beside its kind, every post and rewrite the same: its length where it is known, and its hosts by
 * person id (`recordedHostIds`), which decide who is offered the transcript and the recording.
 */
export function endedCardFacts(duration: number | undefined | null, last: Parameters<typeof recordedHostIds>[0]): { durationMinutes?: number; hosts: string[] } {
  return { ...(typeof duration === 'number' && duration ? { durationMinutes: duration } : {}), hosts: recordedHostIds(last) };
}


/**
 * POST A MEETING CARD in `target` as its speaker: rendered by `sayMeetingCard`, sent once per `token` (a redelivery is the
 * same message), its Metadata held within the service's cap (`withinMetadataCap`). Undefined where the card renders
 * nothing to say; a send that fails throws.
 */
export async function postMeetingCard(args: {
  target: string; token: string; name: string; speaker: CardSpeaker; values: Record<string, string>; email?: boolean;
  content?: (chat: string) => string;
  metadata: (said: { subject: string; body: string }) => Record<string, unknown>;
}): Promise<{ MessageId?: string } | undefined> {
  return sayMeetingCard({
    name: args.name, room: args.target, botArn: args.speaker.botArn, ...cardWording(args.speaker), values: args.values, ...(args.email ? { email: true } : {}),
  }, (said) => sendChannelMessage(chimeClient, {
    ChannelArn: args.target,
    Content: args.content ? args.content(said.chat) : said.chat,
    Type: ChannelMessageType.STANDARD,
    Persistence: ChannelMessagePersistenceType.PERSISTENT,
    ChimeBearer: args.speaker.botArn,
    ClientRequestToken: args.token.slice(0, 64),
    Metadata: JSON.stringify(withinMetadataCap(args.metadata(said), CHIME_METADATA_MAX)),
  }));
}


/**
 * THE NAMES THE ROOM SHOWS THE MEETING'S PEOPLE UNDER: the human members of the meeting's own conversation, who are the
 * people who joined it or were added to it to join, read live as its primary assistant, in name order. Empty where the
 * conversation's members cannot be read.
 */
export async function meetingPeopleNames(meetingArn: string): Promise<string> {
  try {
    const primary = await primaryAssistantOf(meetingArn, chimeClient, '[Router][meeting]');
    const names: string[] = [];
    let nextToken: string | undefined;
    do {
      const page = await chimeClient.send(new ListChannelMembershipsCommand({ ChannelArn: meetingArn, ChimeBearer: primary.botArn, MaxResults: 50, NextToken: nextToken }));
      for (const m of page.ChannelMemberships ?? []) if (m.Member?.Arn && isPersonArn(m.Member.Arn) && m.Member.Name?.trim()) names.push(m.Member.Name.trim());
      nextToken = page.NextToken;
    } while (nextToken && names.length < 50);
    return [...new Set(names)].sort((a, b) => a.localeCompare(b)).join(', ');
  } catch (err) {
    console.warn('[Router][meeting] the meeting\'s people could not be read; the card leaves them out', { errName: (err as Error)?.name });
    return '';
  }
}


/** The template that says how a meeting ended: a host ended it, its watch did (`meeting-watch.ts`), or everyone left. */
function endedHowTemplate(reason: string | undefined): string {
  if (reason === 'host') return 'meeting-ended-by-host';
  if (reason === 'nobody-joined' || reason === 'left-alone' || reason === 'time-limit') return MEETING_TIMEOUT_TEMPLATES[reason];
  return 'meeting-ended-everyone-left';
}


/**
 * THE ENDED CARD'S ITEMS beyond its length, from the meeting's own record: how it ended (in the card speaker's wording),
 * the names of its people, the link to the meeting's conversation where the card is posted in another conversation, and
 * its audio and video recording: the link to each part written, or that one is processing or failed (`recordingCardValues`).
 */
export async function endedCardValues(
  meetingArn: string, room: string, last: { endReason?: string; recordings?: unknown },
  speaker: { assistant?: string; version?: { messages?: import('../message-template.js').VersionMessages } },
): Promise<Record<string, string>> {
  const how = renderMessageTemplate(await meetingCardTemplate(endedHowTemplate(last.endReason), speaker.assistant, speaker.version, room),
    { max_minutes: String(meetingMaxMinutes()) }, { sections: ['chat'], refusedValue: 'empty' });
  return {
    ended_how: how.ok ? (how.sections.chat ?? '').replace(/\s+/g, ' ').trim() : '',
    people_names: await meetingPeopleNames(meetingArn),
    conversation_link: room !== meetingArn ? `?${conversationRef(conversationKey(meetingArn))}` : '',
    ...await recordingCardValues(last.recordings, async (name) => {
      const said = renderMessageTemplate(await meetingCardTemplate(name, speaker.assistant, speaker.version, room), {}, { sections: ['chat'], refusedValue: 'empty' });
      return said.ok ? said.sections.chat ?? '' : '';
    }),
  };
}


/**
 * TELL THE PEOPLE IN A MEETING ITS TRANSCRIPTION STARTED OR STOPPED (SPEC-ASSISTANT-MEETINGS FR28), in its own chat, as
 * its primary assistant, on the service's own event: the chat the meeting window shows beside the meeting. Once per
 * change, by the event's time. Answers whether it was posted.
 */
/**
 * THE NOTICE A CHANGE OF TRANSCRIPTION IS SAID IN, by the two modes: captions started in recording mode is said as
 * recording started (the meeting's record says the mode, as the service's own event does not).
 */
export function transcriptionNoticeOf(event: 'transcription-started' | 'transcription-stopped' | 'recording-started' | 'recording-stopped', recording: boolean): string {
  // Where the deployment records media, recording keeps the meeting's audio and video too, and the notice says so.
  if (event === 'recording-started' || (event === 'transcription-started' && recording)) return meetingMediaRecordingEnabled() ? 'meeting-recording-started-media' : 'meeting-recording-started';
  if (event === 'recording-stopped') return 'meeting-recording-stopped';
  return event === 'transcription-started' ? 'meeting-transcription-started' : 'meeting-transcription-stopped';
}


export async function sayTranscriptionNotice(meetingArn: string, meetingId: string, notice: string, at: string): Promise<boolean> {
  try {
    const primary = await primaryAssistantOf(meetingArn, chimeClient, '[Router][meeting]');
    if (primary.classification !== STATIC_CLASSIFICATION) return false;
    const sent = await postMeetingCard({
      target: meetingArn, token: `${notice.replace('meeting-', '').slice(0, 14)}-${meetingId}-${Date.parse(at) || 0}`,
      name: notice, speaker: await cardSpeaker(primary.botArn, meetingArn), values: {}, metadata: () => ({}),
    });
    return !!sent;
  } catch (err) {
    console.warn('[Router][meeting] the transcription notice could not be posted', { notice, errName: (err as Error)?.name });
    return false;
  }
}


/**
 * SAY A MEETING CARD, every card the one way: its template (`meetingCardTemplate`), rendered from the platform's values in
 * the sections asked for, then spoken in `room` as `botArn`, which the router records before it posts. `post` sends or
 * edits the message with what was rendered. Undefined, and nothing posted, when the card renders nothing to say.
 */
async function sayMeetingCard<T>(
  args: {
    name: string; room: string; botArn: string; assistant?: string;
    version?: { messages?: import('../message-template.js').VersionMessages };
    values: Record<string, string>; email?: boolean;
  },
  post: (said: { chat: string; subject: string; body: string }) => Promise<T>,
): Promise<T | undefined> {
  const sections: string[] = args.email ? ['chat', 'email.subject', 'email.body'] : ['chat'];
  const render = async (shipped: boolean) => renderMessageTemplate(
    await meetingCardTemplate(args.name, args.assistant, args.version, args.room, { shipped }), args.values, { sections, refusedValue: 'empty' });
  // A CARD IS ALWAYS SAID: a team's wording that renders nothing for these values gives way to the shipped one, because the
  // card is what tells each app the meeting's state and what its summary is recorded against.
  let rendered = await render(false);
  if (!rendered.ok || !rendered.sections.chat) rendered = await render(true);
  if (!rendered.ok || !rendered.sections.chat) return undefined;
  return speakingAs({ botArn: args.botArn, channelArn: args.room, purpose: 'call-card' }, () => post({
    chat: rendered.sections.chat,
    subject: args.email ? (rendered.sections['email.subject'] ?? '').trim() : '',
    body: args.email ? (rendered.sections['email.body'] ?? '').trim() : '',
  }));
}


/**
 * THE ENDED CARD, RECORDED ON THE MEETING'S ROW (`recordEndedMeetingCard`) with its poster and the room it is in. True once
 * the row names this card; false where the row's last meeting is another one now, so nothing is scheduled for it. A write
 * that fails while the row still names this meeting throws, so the event is delivered again.
 */
export async function endedCardRecorded(channelArn: string, meetingId: string, messageId: string, by: string, room: string): Promise<boolean> {
  if (await recordEndedMeetingCard(channelArn, meetingId, messageId, by, room)) return true;
  const last = (await readChannelContext(channelArn, { consistent: true }))?.lastMeeting;
  if (last?.meetingId !== meetingId) return false;
  if (last.endedCardMessageId === messageId) return true;
  throw new Error('the ended card could not be recorded');
}


/** The line no summary is said in: the meeting kept no transcript. */
const MEETING_NO_SUMMARY_TEMPLATE = 'meeting-summary-none';


/** A meeting card's one-line part, rendered from its own template in the card speaker's wording; empty where it cannot be. */
async function meetingCardLine(
  name: string, values: Record<string, string>,
  speaker: { assistant?: string; version?: { messages?: import('../message-template.js').VersionMessages } }, room: string,
): Promise<string> {
  const r = renderMessageTemplate(await meetingCardTemplate(name, speaker.assistant, speaker.version, room), values, { sections: ['chat'], refusedValue: 'empty' });
  return r.ok ? (r.sections.chat ?? '').trim() : '';
}


/** The cards a call's end is said in (DESIGN-TELEPHONY section 4): ended, then summarized. */
export const CALL_ENDED_CARD = 'call-ended-card';

export const CALL_SUMMARY_CARD = 'call-summary';


/**
 * THE SUMMARY'S PART OF THE ENDED CARD (FR66, FR67): the summary, the key points and each action item with the person it is
 * assigned to or held by, by the name the room shows them under, each in its own template, fitted with the rest of the card
 * into one message (`fitSummaryCard`). Empty where there is no summary.
 */
async function summaryCardValues(
  summary: StoredMeetingSummary | undefined, card: { name: string; room: string; bearer: string; base: Record<string, string> },
  speaker: { assistant?: string; version?: { messages?: import('../message-template.js').VersionMessages } },
): Promise<Record<string, string>> {
  if (!summary) return {};
  const line = (name: string, values: Record<string, string>) => meetingCardLine(name, values, speaker, card.room);
  const names = (await conversationPeople(card.room, card.bearer)) ?? new Map<string, string>();
  const itemLines = (await Promise.all(summary.actionItems.map((i) => (i.assignee
    ? line('meeting-action-item', { item: i.text, assignee: names.get(i.assignee) ?? '', due: i.due ?? '' })
    : line('meeting-action-item-held', { item: i.text, holder: i.heldBy ? names.get(i.heldBy) ?? '' : '', due: i.due ?? '' }))))).filter(Boolean);
  const valuesOf = async (p: SummaryCardParts): Promise<Record<string, string>> => ({
    summary: await line('meeting-summary-text', { summary: p.summary }),
    key_points: p.keyPoints.length ? await line('meeting-summary-key-points', { points: p.keyPoints.map((k) => `- ${k}`).join('\n') }) : '',
    action_items: p.itemLines.length ? await line('meeting-summary-action-items', { items: p.itemLines.join('\n') }) : '',
  });
  const template = await meetingCardTemplate(card.name, speaker.assistant, speaker.version, card.room);
  const fitted = await fitSummaryCard(async (p) => {
    const r = renderMessageTemplate(template, { ...card.base, ...await valuesOf(p) }, { sections: ['chat'], refusedValue: 'empty' });
    return r.ok ? r.sections.chat : undefined;
  }, { summary: summary.summary, keyPoints: summary.keyPoints, itemLines }, CHIME_CONTENT_SAFE, MESSAGE_VALUE_CAPS.longText);
  return fitted ? valuesOf(fitted) : {};
}


/** The figures a meeting's ended card carries, from the summary entry's read of its events. */
export type EndedCardFigures = { people: number; connectedMinutes?: number; drops?: number; durationMinutes?: number | null };


/**
 * REWRITE A MEETING'S ENDED CARD IN PLACE WITH WHAT ITS RECORD HOLDS NOW, as the assistant that posted it: the one edit of the
 * card, for its summary's first rewrite (`handleMeetingSummaryFired`, which passes what it just established: the transcript
 * and the figures), a recording's finish and a stored summary. What `known` does not give is what the card already carries:
 * its transcript link, and its figures where it was summarized. Every item `endedCardValues` reads is read from the record
 * (its recording among them). Its length is the card's own, else the figures', else the record's start to its recorded
 * end, and never the moment of a rewrite.
 *
 * False, and nothing changed, where the meeting is not the conversation's last, no card is recorded, the card renders
 * nothing, or the conversation the card is in is closed (the room; or the meeting's own conversation where the card is in
 * it). A read or an edit that fails throws, so the caller's asynchronous invoke is retried.
 */
export async function rewriteEndedCard(
  meetingArn: string, meetingId: string, known?: { figures: EndedCardFigures | null },
): Promise<boolean> {
  const record = await readChannelContext(meetingArn, { consistent: true });
  const last = record?.lastMeeting;
  if (!last || last.meetingId !== meetingId || !last.endedCardMessageId || !last.endedCardBy) return false;
  const cardIn = last.endedCardIn || meetingArn;
  if (roomRefusal(await readChannelTags(chimeClient, cardIn), cardIn === meetingArn ? 'conversation' : 'room')) return false;
  const messageId = last.endedCardMessageId;
  const bearer = last.endedCardBy;
  // What the card already says that the record does not hold: its length, and whether it was summarized.
  const current = await chimeClient.send(new GetChannelMessageCommand({ ChannelArn: cardIn, MessageId: messageId, ChimeBearer: bearer }));
  let card: { summarized?: boolean; durationMinutes?: number } = {};
  try { card = (JSON.parse(current.ChannelMessage?.Metadata || '{}') as { meetingCard?: typeof card }).meetingCard ?? {}; } catch { card = {}; }
  // THE TRANSCRIPT'S LINK is the transcript conversation the meeting conversation's row names (C.9.1), so every rewrite
  // reads it from the record and none from the card.
  const transcriptArn = transcriptConversationOf(record);
  const summaryFn = process.env.MEETING_SUMMARY_FUNCTION;
  const s = !known && card.summarized && summaryFn ? await summarizeConversationMeeting(summaryFn, meetingArn, meetingId) : null;
  const figures: EndedCardFigures | null = known ? known.figures
    : s?.ok && s.ended && s.people ? { people: s.people, connectedMinutes: s.connectedMinutes, drops: s.drops, durationMinutes: s.durationMinutes } : null;
  // SUMMARIZED: the summary's run found its figures, and a later rewrite keeps saying so whether or not it reads them again.
  const summarized = known ? !!known.figures : !!card.summarized;
  const recordedEnd = last.endedAt && Number.isFinite(Date.parse(last.endedAt)) ? durationMinutes(last.createdAt, last.endedAt) : null;
  const duration = typeof card.durationMinutes === 'number' ? card.durationMinutes : figures?.durationMinutes ?? recordedEnd ?? undefined;
  const speaker = cardWording(await cardSpeaker(bearer, cardIn));
  // THE MEETING'S SUMMARY, where one is stored (FR66): the card is the summary card, with or without figures.
  const name = last.startedVia === 'call'
    ? (last.summary ? CALL_SUMMARY_CARD : CALL_ENDED_CARD)
    : figures || last.summary ? 'meeting-summary' : 'meeting-ended';
  const base: Record<string, string> = {
    [MEETING_DURATION_VALUE]: String(duration ?? ''),
    ...await endedCardValues(meetingArn, cardIn, last, speaker),
    ...(figures ? { people: String(figures.people), connected_minutes: String(figures.connectedMinutes ?? 0), drops: String(figures.drops ?? 0) } : {}),
    ...(transcriptArn ? { transcript_link: transcriptConversationLink(transcriptArn) } : {}),
    // NO TRANSCRIPT, NO SUMMARY (FR66), and the card says so.
    ...(summarized && !transcriptArn ? { summary_note: await meetingCardLine(MEETING_NO_SUMMARY_TEMPLATE, {}, speaker, cardIn) } : {}),
  };
  const edited = await sayMeetingCard({
    name, room: cardIn, botArn: bearer, ...speaker,
    values: { ...base, ...await summaryCardValues(last.summary, { name, room: cardIn, bearer, base }, speaker) },
  }, async (said) => {
    await chimeClient.send(new UpdateChannelMessageCommand({
      ChannelArn: cardIn,
      MessageId: messageId,
      Content: said.chat,
      Metadata: JSON.stringify(withinMetadataCap({
        ...meetingCardMetadata('meeting-ended', meetingId, meetingArn, {
          ...(summarized ? { summarized: true as const } : {}),
          ...endedCardFacts(duration, last),
        }),
        // THE SUMMARY'S TURN IS RECORDED ON THIS CARD (`meeting-summary-turn.ts`), so its update is that turn, named.
        ...(last.summary ? { turnKind: 'meeting_summary', trigger: 'meeting_summary' } : {}),
      }, CHIME_METADATA_MAX)),
      ChimeBearer: bearer,
    }));
    return true;
  });
  return !!edited;
}
