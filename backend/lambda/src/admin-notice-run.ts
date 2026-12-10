/**
 * THE ADMIN NOTICE RUN (DESIGN-EVENT-TARGETS 13.1): the one function that turns a platform notice into a message. Each notice
 * rule on the admin notice bus delivers its notices here with the rule's own key, and the run says the notice in the admin
 * notifications conversation, as the admin assistant, by running the notice's workflow on the shared interpreter
 * (`runEventWorkflow`) with only the dependencies a notice needs. It replaces the poster, which posted with no workflow.
 *
 * WHAT IT CHECKS FIRST (13.3), and runs nothing on: an event whose source is not `ae.alert`, whose instance is not this one,
 * whose `detail-type` is not the catalogued type of the rule's key, or whose alarm is on the other side of the alarm split (so
 * the editable `alarm` workflow never receives the boundary refusal alarm, even from a rule written wrongly). Each refusal writes
 * one `admin_notice_refused` line carrying its own metric (`NoticeRefused`, embedded metric format), which an alarm tells. The conversation must carry the
 * admin classification and the admin notifications kind tag; where it does not, the run throws, so the event is kept in the
 * failure queue and alarmed rather than lost.
 *
 * AT LEAST ONCE, THEN EXACTLY ONCE. The run takes one claim per event (`admin-run#<event id>` in the channel-context table), with a
 * lease longer than its timeout, and marks it `posted` after a send that succeeded. A claim already `posted` ends a delivery as a
 * success. A claim held and not `posted` throws, so the asynchronous retries and then the failure queue keep the event: the run
 * holding it may be dead. A send that fails releases the claim and throws for the same reason. A duplicate notice after an
 * ambiguous post is accepted; a lost one is not (tenet D5).
 */
import type { EventBridgeEvent } from 'aws-lambda';
import { ConditionalCheckFailedException, DeleteItemCommand, DynamoDBClient, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { deliverAdminNotice } from './lib/admin-channel-post.js';
import { ADMIN_CHANNEL_TAG_KEY, ADMIN_CHANNEL_TAG_VALUE } from './lib/admin-channel-kind.js';
import { ADMIN_NOTICE_METRICS_NAMESPACE, ALERT_SOURCE, type AdminNotice, type AlertDetail } from './lib/admin-notice.js';
import { emitEmfMetric } from './lib/emf-metrics.js';
import { ADMIN_NOTICE_TYPES, BOUNDARY_REFUSAL_ALARM_SUFFIX, type AdminNoticeType } from './lib/admin-notice-types.js';
import { SHIPPED_ADMIN_NOTICE_WORKFLOWS, noticeTemplateFor } from './lib/admin-notice-workflows.js';
import { ADMIN_NOTICE_EVENT, RUN_STARTED_BY_EVENT, adminWorkflowErrors, runEventWorkflow, type EventWorkflow } from './lib/event-workflow.js';
import { resolveActiveProfile } from './lib/active-profile.js';
import { withProfileRegistry } from '../../lib/profile-registry';
import { ADMIN_NOTICE_ASSISTANT } from './lib/admin-notice-templates.js';
import { SSMClient } from '@aws-sdk/client-ssm';
import { readChannelTags } from './lib/channel-classification.js';
import { chimeMessagingClient } from './lib/chime/clients.js';
import { wordedNotice, readAdminFamily } from './lib/admin-notice-wording.js';
import { shippedAdminNoticeText, type AdminFamilyReader } from './lib/admin-notice-templates.js';
import {
  REGISTRATION_NOTICES_COALESCED, REGISTRATION_NOTICES_PER_HOUR, registrationNoticeFieldError, registrationNoticeValues, type RegistrationNoticeFields,
} from './lib/registration-notice.js';

/** How long a run holds its claim: longer than the function's timeout (30 seconds), so a live run is never overtaken. */
export const ADMIN_RUN_LEASE_SECONDS = 90;
/** How long a claim is kept, so a redelivery within a day finds it. */
const CLAIM_TTL_SECONDS = 24 * 60 * 60;

/** What each notice rule's input transformer delivers: the rule's key, fixed at deploy, and the event. */
export interface AdminNoticeInput {
  key: string;
  event: Pick<EventBridgeEvent<string, AlertDetail>, 'source' | 'detail-type' | 'id' | 'time' | 'detail'>;
}

/** The claim's outcome: this run took it, a run already posted it, or another run holds it now. */
export type ClaimOutcome = 'taken' | 'posted' | 'held';

export interface AdminNoticeRunDeps {
  /** The instance this run serves (`ALERT_INSTANCE`). */
  instance: string;
  /** The admin notifications conversation, fixed by the stack. */
  channelArn: string;
  /** Whether the run's conversation is the admin notifications conversation, by its tags. */
  isTheAdminNotifications: () => Promise<boolean>;
  claim: (eventId: string) => Promise<ClaimOutcome>;
  markPosted: (eventId: string) => Promise<void>;
  release: (eventId: string) => Promise<void>;
  /** Post a worded notice into the conversation as the admin assistant; true when it was posted. */
  post: (notice: AdminNotice) => Promise<boolean>;
  readOwn: AdminFamilyReader;
  now: () => number;
  /**
   * The admin assistant's active version's own workflow for an operational notice, checked again by the admin step set, or
   * undefined where it declares none. Absent, or a read that throws, and the shipped workflow runs (13.5).
   */
  versionWorkflow?: (key: string) => Promise<{ name: string; workflow: EventWorkflow } | undefined>;
  /** For a visitor-raised notice (13.11): the guest issuers and conversation types the deployment declares, fixed at synth. */
  guestIssuers?: readonly string[];
  conversationTypes?: readonly string[];
  /** The console's origin, where the deployment declares one (`adminAppUrl`); empty and the notice names the view. */
  consoleOrigin?: string;
  /** The event's place among the type's notices of its clock hour, counted once per event id however often it is delivered. */
  placeInHour?: (key: string, hour: string, eventId: string) => Promise<number>;
  /** Whether this event posts the hour's one coalesced notice: the first past the limit takes it, and keeps it across retries. */
  takeCoalesced?: (key: string, hour: string, eventId: string) => Promise<boolean>;
}

/** The view a registration notice names where the deployment declares no console origin. */
const REGISTRATIONS_VIEW = 'Users > Registrations';

/**
 * A REFUSAL, as one line carrying its own metric (`NoticeRefused`, by instance), which an alarm in AdminServices reads. It names the
 * reason, the key and the event, never a value the event carried.
 */
function refused(reason: string, key: unknown, eventId: unknown): { posted: false; refused: string } {
  emitEmfMetric({
    namespace: ADMIN_NOTICE_METRICS_NAMESPACE, metrics: [{ name: 'NoticeRefused', unit: 'Count' }], dimensionSets: [['Instance']],
    properties: {
      _event: 'admin_notice_refused', Instance: process.env.ALERT_INSTANCE || 'unknown', reason, NoticeRefused: 1,
      key: typeof key === 'string' ? key.slice(0, 64) : '', eventId: typeof eventId === 'string' ? eventId.slice(0, 64) : '',
    },
  });
  return { posted: false, refused: reason };
}

/** The alarm split, read again from the event (13.2). True where the event's alarm belongs to the type's side. */
function onItsSideOfTheAlarmSplit(type: AdminNoticeType, notice: AdminNotice): boolean {
  if (!type.alarms) return true;
  const alarmName = (notice.extra as { alarmName?: unknown } | undefined)?.alarmName;
  if (typeof alarmName !== 'string') return false;
  const boundary = alarmName.endsWith(BOUNDARY_REFUSAL_ALARM_SUFFIX);
  return type.alarms === 'boundary-refusal' ? boundary : !boundary;
}

/** The run's body, its effects injected. */
export async function runAdminNotice(input: AdminNoticeInput, deps: AdminNoticeRunDeps): Promise<{ posted: boolean; refused?: string }> {
  const key = input?.key;
  const event = input?.event;
  const eventId = event?.id;
  const type = ADMIN_NOTICE_TYPES.find((t) => t.key === key);
  if (!type) return refused('unknown-key', key, eventId);
  if (typeof eventId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(eventId)) return refused('no-event-id', key, eventId);
  if (event.source !== ALERT_SOURCE) return refused('not-a-notice', key, eventId);
  if (!deps.instance || event.detail?.instance !== deps.instance) return refused('another-instance', key, eventId);
  if (event['detail-type'] !== type.messageType) return refused('not-its-type', key, eventId);
  const notice = event.detail?.notice;
  if (!notice || typeof notice.content !== 'string' || typeof notice.subject !== 'string' || notice.messageType !== type.messageType) {
    return refused('malformed', key, eventId);
  }
  if (!onItsSideOfTheAlarmSplit(type, notice)) return refused('across-the-alarm-split', key, eventId);

  // A VISITOR-RAISED NOTICE (13.4, 13.11) runs only on typed fields that pass the builder's check again; the refusal names the
  // field, never its value, and the event's `subject` and `content` are never read for it.
  let visitorFields: RegistrationNoticeFields | undefined;
  const raisedAt = Math.floor(Date.parse(String(event.time)) / 1000);
  if (type.visitorRaised) {
    if (!Number.isFinite(raisedAt)) return refused('field:time', key, eventId);
    const values = notice.words?.name === type.templates[0] ? notice.words?.values : undefined;
    const failed = registrationNoticeFieldError(values, { guestIssuers: deps.guestIssuers ?? [], conversationTypes: deps.conversationTypes ?? [], raisedAt });
    if (failed) return refused(`field:${failed}`, key, eventId);
    const v = values as Record<string, string>;
    visitorFields = { registrationId: v.registrationId, issuer: v.issuer, into: v.into, expiresAt: Number(v.expiresAt) };
  }

  // THE CONVERSATION, BY ITS TAGS: where it is not the admin notifications conversation, nothing is said, and the event is kept.
  if (!(await deps.isTheAdminNotifications())) throw new Error('the admin notice run\'s conversation is not tagged as the admin notifications conversation');

  const claim = await deps.claim(eventId);
  if (claim === 'posted') return { posted: false };
  if (claim === 'held') throw new Error('another run holds this notice and has not posted it');

  // AT MOST SO MANY AN HOUR (13.11): past the limit, the first event posts one coalesced notice and the rest post nothing.
  let coalesced = false;
  if (visitorFields) {
    try {
      const hour = new Date(raisedAt * 1000).toISOString().slice(0, 13);
      const place = deps.placeInHour ? await deps.placeInHour(type.key, hour, eventId) : 1;
      if (place > REGISTRATION_NOTICES_PER_HOUR) {
        if (!(deps.takeCoalesced && await deps.takeCoalesced(type.key, hour, eventId))) {
          await deps.markPosted(eventId).catch(() => undefined);
          console.log(JSON.stringify({ _event: 'admin_notice_coalesced', key: type.key, eventId }));
          return { posted: false };
        }
        coalesced = true;
      }
    } catch (err) {
      await deps.release(eventId).catch(() => undefined);
      throw err;
    }
  }

  // THE WORKFLOW: a security notice's is the platform's, always; an operational one's is the version's own where it declares one,
  // else the shipped one, and an unreadable version runs the shipped one, since a notice that never posts is the failure (13.5).
  const shipped = SHIPPED_ADMIN_NOTICE_WORKFLOWS[type.key];
  let chosen: { name: string; workflow: EventWorkflow } = { name: shipped.name, workflow: shipped.workflow };
  if (!shipped.fixed && deps.versionWorkflow) {
    try {
      chosen = (await deps.versionWorkflow(type.key)) ?? chosen;
    } catch (err) {
      console.warn(JSON.stringify({ _event: 'admin_notice_version_unreadable', key: type.key, eventId, name: (err as Error)?.name }));
    }
  }
  let posted = false;
  const claimedSteps = new Set<string>();
  try {
    const out = await runEventWorkflow(chosen.name, chosen.workflow, { event: ADMIN_NOTICE_EVENT, channelArn: deps.channelArn, trigger: RUN_STARTED_BY_EVENT, values: { messageType: type.messageType } }, {
      // The run's own claim is taken above, with its lease; the interpreter's are answered here, since the run is one send.
      claimRun: async () => true,
      // EACH STEP ONCE IN A RUN: a workflow that leads back to its send says nothing twice.
      claimStep: async (step: string, outcome: string) => { const k = `${step}#${outcome}`; if (claimedSteps.has(k)) return false; claimedSteps.add(k); return true; },
      // A notice names no person and calls no model.
      mentionName: async () => '',
      dispatchAgent: async () => 'absent',
      send: async ({ template }) => {
        let worded;
        if (visitorFields) {
          // FROM THE CHECKED FIELDS ALONE: the console link is the run's own, and the fallback wording is the shipped template's
          // rendering of these values, never the event's.
          const consoleAt = registrationNoticeValues(visitorFields, deps.consoleOrigin ?? '', REGISTRATIONS_VIEW);
          const name = coalesced ? REGISTRATION_NOTICES_COALESCED : noticeTemplateFor(type, template, type.templates[0]);
          const values = coalesced ? { limit: String(REGISTRATION_NOTICES_PER_HOUR), console: consoleAt.console.replace(/&registration=.*$/, '') } : consoleAt;
          const words = { name, values };
          worded = await wordedNotice({ ...shippedAdminNoticeText(words), messageType: type.messageType, words }, deps.readOwn);
        } else {
          const name = noticeTemplateFor(type, template, notice.words?.name);
          worded = await wordedNotice(notice.words ? { ...notice, words: { ...notice.words, name } } : notice, deps.readOwn);
        }
        const ok = await deps.post(worded);
        if (ok) posted = true;
        return ok;
      },
      log: (entry) => console.log(JSON.stringify({ _event: 'admin_notice_step', key: type.key, eventId, ...entry })),
    });
    if (!posted) throw new Error(`the ${type.key} notice was not posted (${out.steps.map((s) => `${s.step}:${s.outcome}`).join(', ')})`);
  } catch (err) {
    await deps.release(eventId).catch((e) => console.error('[admin-notice-run] the claim could not be released', { key: type.key, eventId, name: (e as Error)?.name }));
    throw err;
  }
  await deps.markPosted(eventId).catch((e) => console.error('[admin-notice-run] posted, and the claim could not be marked', { key: type.key, eventId, name: (e as Error)?.name }));
  // THE RECEIPT an operator (and the e2e) reads to tell a posted notice from a dropped one.
  console.log(JSON.stringify({ _event: 'admin_notice_posted', key: type.key, messageType: type.messageType, eventId }));
  return { posted: true };
}

// ── THE DEPLOYED DEPENDENCIES ─────────────────────────────────────────────────────────────────────────────────────

const runKey = (eventId: string): string => `admin-run#${eventId}`;
let ddb: DynamoDBClient | undefined;
const table = (): string => process.env.CHANNEL_CONTEXT_TABLE || '';
const db = (): DynamoDBClient => (ddb ??= new DynamoDBClient({}));

/** The claim: no row, or a row not `posted` whose lease has lapsed, is taken; anything else says what holds it. */
export async function claimAdminRun(client: Pick<DynamoDBClient, 'send'>, tableName: string, eventId: string, nowSeconds: number): Promise<ClaimOutcome> {
  try {
    await client.send(new PutItemCommand({
      TableName: tableName,
      Item: {
        channelArn: { S: runKey(eventId) },
        posted: { BOOL: false },
        leaseUntil: { N: String(nowSeconds + ADMIN_RUN_LEASE_SECONDS) },
        ttl: { N: String(nowSeconds + CLAIM_TTL_SECONDS) },
      },
      ConditionExpression: 'attribute_not_exists(channelArn) OR (posted <> :true AND leaseUntil < :now)',
      ExpressionAttributeValues: { ':true': { BOOL: true }, ':now': { N: String(nowSeconds) } },
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
    }));
    return 'taken';
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException || (err as Error)?.name === 'ConditionalCheckFailedException') {
      const old = (err as ConditionalCheckFailedException).Item;
      return old?.posted?.BOOL === true ? 'posted' : 'held';
    }
    throw err;
  }
}

/** The hour's count row for a notice type: `admin-run#count#<key>#<hour>`, kept a day. */
const countKey = (key: string, hour: string): string => `admin-run#count#${key}#${hour}`;
const isConditionFailure = (err: unknown): boolean => err instanceof ConditionalCheckFailedException || (err as Error)?.name === 'ConditionalCheckFailedException';

/**
 * THE EVENT'S PLACE IN ITS HOUR, counted once: one conditional update adds one to the count and records this event's place under
 * its own attribute, on the condition it has none yet. A redelivery fails the condition and reads the place it already has.
 *
 * A PLACE IS RECORDED ONLY WHILE IT DECIDES SOMETHING: up to the first event past `limit`, which may post the hour's coalesced
 * notice. Every later event posts nothing whatever its place, so it is only counted, and the hour's item holds at most `limit + 1`
 * places however many events arrive (an item is capped at 400 KB). A redelivery of such an event counts again, and still reads past
 * the limit.
 */
export async function placeInHour(client: Pick<DynamoDBClient, 'send'>, tableName: string, key: string, hour: string, eventId: string, nowSeconds: number, limit: number = REGISTRATION_NOTICES_PER_HOUR): Promise<number> {
  const names = { '#n': 'count', '#p': `place_${eventId}` };
  const item = { TableName: tableName, Key: { channelArn: { S: countKey(key, hour) } } };
  const ttl = { ':ttl': { N: String(nowSeconds + CLAIM_TTL_SECONDS) } };
  try {
    const out = await client.send(new UpdateItemCommand({
      ...item,
      UpdateExpression: 'SET #n = if_not_exists(#n, :zero) + :one, #p = if_not_exists(#n, :zero) + :one, #t = if_not_exists(#t, :ttl)',
      ConditionExpression: 'attribute_not_exists(#p) AND (attribute_not_exists(#n) OR #n <= :limit)',
      ExpressionAttributeNames: { ...names, '#t': 'ttl' },
      ExpressionAttributeValues: { ':zero': { N: '0' }, ':one': { N: '1' }, ':limit': { N: String(limit) }, ...ttl },
      ReturnValues: 'UPDATED_NEW',
      ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
    }));
    return Number(out.Attributes?.[names['#p']]?.N ?? Number.MAX_SAFE_INTEGER);
  } catch (err) {
    if (!isConditionFailure(err)) throw err;
    const recorded = (err as ConditionalCheckFailedException).Item?.[names['#p']]?.N;
    if (recorded !== undefined) return Number(recorded);
  }
  // PAST THE LIMIT, AND NOT ITS FIRST: counted, with no place of its own.
  const out = await client.send(new UpdateItemCommand({
    ...item,
    UpdateExpression: 'SET #n = if_not_exists(#n, :zero) + :one, #t = if_not_exists(#t, :ttl)',
    ExpressionAttributeNames: { '#n': 'count', '#t': 'ttl' },
    ExpressionAttributeValues: { ':zero': { N: '0' }, ':one': { N: '1' }, ...ttl },
    ReturnValues: 'UPDATED_NEW',
  }));
  return Number(out.Attributes?.count?.N ?? Number.MAX_SAFE_INTEGER);
}

/** The hour's one coalesced notice: taken by the first event past the limit, and held by that event across its retries. */
export async function takeCoalesced(client: Pick<DynamoDBClient, 'send'>, tableName: string, key: string, hour: string, eventId: string): Promise<boolean> {
  try {
    await client.send(new UpdateItemCommand({
      TableName: tableName, Key: { channelArn: { S: countKey(key, hour) } },
      UpdateExpression: 'SET coalescedBy = :id',
      ConditionExpression: 'attribute_exists(channelArn) AND (attribute_not_exists(coalescedBy) OR coalescedBy = :id)',
      ExpressionAttributeValues: { ':id': { S: eventId } },
    }));
    return true;
  } catch (err) {
    if (isConditionFailure(err)) return false;
    throw err;
  }
}

const listOf = (v: string | undefined): string[] => (v || '').split(',').map((x) => x.trim()).filter(Boolean);

let tagged: Promise<boolean> | undefined;
let ssm: SSMClient | undefined;

function deployedDeps(): AdminNoticeRunDeps {
  const channelArn = process.env.ADMIN_ALERT_CHANNEL_ARN || '';
  const nowSeconds = (): number => Math.floor(Date.now() / 1000);
  return {
    instance: process.env.ALERT_INSTANCE || '',
    channelArn,
    // Read once per container: the tags are set at the conversation's creation and are not member-writable.
    isTheAdminNotifications: () => (tagged ??= readChannelTags(chimeMessagingClient(), channelArn)
      .then((t) => t.classification === 'admin' && t[ADMIN_CHANNEL_TAG_KEY] === ADMIN_CHANNEL_TAG_VALUE)
      .catch(() => { tagged = undefined; return false; })),
    claim: (eventId) => claimAdminRun(db(), table(), eventId, nowSeconds()),
    markPosted: async (eventId) => {
      await db().send(new UpdateItemCommand({
        TableName: table(), Key: { channelArn: { S: runKey(eventId) } },
        UpdateExpression: 'SET posted = :true', ExpressionAttributeValues: { ':true': { BOOL: true } },
        ConditionExpression: 'attribute_exists(channelArn)',
      }));
    },
    release: async (eventId) => {
      await db().send(new DeleteItemCommand({
        TableName: table(), Key: { channelArn: { S: runKey(eventId) } },
        ConditionExpression: 'posted <> :true', ExpressionAttributeValues: { ':true': { BOOL: true } },
      }));
    },
    post: (notice) => deliverAdminNotice(notice),
    readOwn: readAdminFamily,
    now: () => Date.now(),
    guestIssuers: listOf(process.env.GUEST_ISSUER_IDS),
    conversationTypes: listOf(process.env.REGISTRATION_INTO),
    consoleOrigin: process.env.ADMIN_CONSOLE_ORIGIN || '',
    placeInHour: (key, hour, eventId) => placeInHour(db(), table(), key, hour, eventId, nowSeconds()),
    takeCoalesced: (key, hour, eventId) => takeCoalesced(db(), table(), key, hour, eventId),
    versionWorkflow: async (key) => {
      const active = await resolveActiveProfile(ADMIN_NOTICE_ASSISTANT, { ssm: (ssm ??= new SSMClient({})), ssmRoot: process.env.SSM_ROOT || '' });
      const own = Object.entries(active.eventWorkflows ?? {})
        .filter(([name, wf]) => wf?.on === ADMIN_NOTICE_EVENT && wf.notice === key && adminWorkflowErrors(name, wf).length === 0)
        .sort(([a], [b]) => a.localeCompare(b));
      return own.length ? { name: own[0][0], workflow: own[0][1] } : undefined;
    },
  };
}

// THE REGISTRY IS LOADED FIRST: the run resolves the admin assistant's active profile (`resolveActiveProfile`), which reads it.
export const handler = withProfileRegistry(async (input: AdminNoticeInput): Promise<{ posted: boolean; refused?: string }> => runAdminNotice(input, deployedDeps()));
