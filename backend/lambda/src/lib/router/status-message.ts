/**
 * A CONVERSATION'S ONE STATUS MESSAGE (integrated edition PLAN, Phase 4b step 7): a workflow send that names a `status` is not a new
 * message but the conversation's status, posted by the first such send and rewritten in place by every later one, through the same
 * Amazon Chime SDK update every rewritten card takes. A surface the conversation is mirrored to follows the update through its
 * existing in-place path, and pins its one copy (`mirror-on-delivery.ts`; the sender's `pin`, `surface-sender.ts`).
 *
 *  - THE STAGE IS DATA: the step names it (a form of the template's chat section), or `keep` says the stage recorded last. No word
 *    of anyone's decides it (tenet D11).
 *  - THE WORDS ARE A TEMPLATE (ADR-062), the step's own, which a classification or an assistant rewords as it rewords any other.
 *  - THE LINKS CARRY OVER: the incident's record and its call are run values only the run that learned them holds, so each status
 *    send keeps the links recorded before it and adds its own (`STATUS_LINK_VALUES`), each an https URL of a bounded shape.
 *  - THE DASHBOARD IS THE CONVERSATION'S OWN: its link is built from the conversation the status is said in (`statusDashboardLink`),
 *    so every status names where the incident's shared dashboard is, whatever opened it.
 *  - THE RECORD IS THE CONVERSATION'S ROW, server-only: which message is the status message, its stage and its links
 *    (`statusMessage`, `channel-context-client.ts`). A message's Metadata only hints it, for the mirror to look; nothing trusts it.
 */
import type { ParsedTemplate } from '../document-template.js';
import { MEETING_LINK_VALUE, RECORD_LINK_VALUE, RECORD_NUMBER_VALUE, conversationKey } from '../event-workflow.js';
import { RECORD_LINK } from '../connector-fact-record.js';
import { conversationRef } from '../notify-directive.js';

/** The stage a `keep` says where none is recorded yet. */
export const STATUS_FIRST_STAGE = 'open';
export const STATUS_KEEP = 'keep';

/** The run values a status message carries from one status send to the next: the incident's record, its number, and its call. */
export const STATUS_LINK_VALUES = [RECORD_LINK_VALUE, MEETING_LINK_VALUE, RECORD_NUMBER_VALUE] as const;

/** A record's number as a status carries it: the decimal digits of a positive whole number, as the receiver's record holds it. */
export const STATUS_RECORD_NUMBER = /^[1-9][0-9]{0,11}$/;

/** The Metadata hint a status message carries, which the mirror confirms against the conversation's row before it pins anything. */
export const STATUS_MESSAGE_HINT = 'statusMessage';

/**
 * The status values a set of values holds: each link of the one link shape a fact record holds (`RECORD_LINK`), and the record's
 * number of its digits alone (`STATUS_RECORD_NUMBER`); anything else is left out.
 */
export function statusLinks(values: Readonly<Record<string, unknown>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of STATUS_LINK_VALUES) {
    const v = values?.[key];
    if (typeof v === 'string' && (key === RECORD_NUMBER_VALUE ? STATUS_RECORD_NUMBER : RECORD_LINK).test(v)) out[key] = v;
  }
  return out;
}

/** The value a status message's dashboard link is rendered from. */
export const STATUS_DASHBOARD_VALUE = 'dashboard_link';

/** The chat app's view a conversation link opens on its dashboard, beside its `conversation=` ref. */
export const DASHBOARD_VIEW = 'view=dashboard';

/**
 * THE ONE LINK TO A CONVERSATION'S OWN DASHBOARD, as every client opens it (`?conversation=<id>&view=dashboard`): built from the
 * conversation's own id (`conversationKey`), never from a run value or a message, so it is always that conversation's; undefined where
 * the id is not one. The status message, a surface's dashboard message and a meeting's card each link through it, and a surface says
 * it under the deployment's app origin.
 */
export function conversationDashboardLink(channelArn: string): string | undefined {
  const id = conversationKey(channelArn);
  return /^[A-Za-z0-9._:-]{1,200}$/.test(id) ? `?${conversationRef(id)}&${DASHBOARD_VIEW}` : undefined;
}

/** The status message's dashboard link value (`conversationDashboardLink`), the conversation the status is said in. */
export function statusDashboardLink(channelArn: string): Record<string, string> {
  const link = conversationDashboardLink(channelArn);
  return link ? { [STATUS_DASHBOARD_VALUE]: link } : {};
}

/** The stage a status send says: the one it names, or for `keep`, the one recorded last (the first stage where none is). */
export function statusStage(asked: string, recorded: string | undefined): string {
  return asked === STATUS_KEEP ? (recorded || STATUS_FIRST_STAGE) : asked;
}

/**
 * THE STAGE A STATUS SEND LEAVES, AND WHEN IT WAS SAID: a named stage is said at the time its connector fact was published (`factAt`,
 * the receiver's record) or, for a run no fact started, now. A fact published before the one that said the recorded stage leaves that
 * stage standing, so a late acknowledgement never undoes a resolution; `keep` never moves the stage.
 */
export function nextStatusStage(asked: string, recorded: { stage?: string; stageAt?: string } | undefined, factAt: string | undefined, now: string): { stage: string; stageAt: string } {
  if (asked === STATUS_KEEP) return { stage: recorded?.stage || STATUS_FIRST_STAGE, stageAt: recorded?.stageAt || now };
  const at = factAt && Number.isFinite(Date.parse(factAt)) ? factAt : now;
  if (recorded?.stage && recorded.stageAt && Date.parse(at) < Date.parse(recorded.stageAt)) return { stage: recorded.stage, stageAt: recorded.stageAt };
  return { stage: asked, stageAt: at };
}

/** The template with its stage's form as its chat line, or undefined where the template has no such form. */
export function statusWritten(template: ParsedTemplate, stage: string): ParsedTemplate | undefined {
  const sections = template.messageSections ?? {};
  const line = sections[`chat.${stage}`];
  if (typeof line !== 'string' || !line.trim()) return undefined;
  return { ...template, messageSections: { ...sections, chat: line } };
}
