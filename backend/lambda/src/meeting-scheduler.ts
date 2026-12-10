/**
 * THE MEETING SCHEDULER'S HANDLER (DESIGN-MEETING-REQUESTS): the rules are `lib/meeting-scheduler.ts`; this wires its effects.
 *
 * The owner, their connector and their hours come from the deployment (`MEETING_REQUESTS`), never an invoke. The role may decrypt
 * only under the owner's encryption context and read only the owner's grant row, so this function cannot act for anyone else.
 */
import { randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { KMSClient } from '@aws-sdk/client-kms';
import type { Context } from 'aws-lambda';
import { meetingRequestsOf, parseMeetingRequests } from '../../lib/config/meeting-requests';
import { runtimeConnectors } from '../../lib/config/connectors';
import { handleScheduler, type SchedulerDeps } from './lib/meeting-scheduler.js';
import { meetingStore } from './lib/meeting-store.js';
import { ownerBusy, CalendarUnavailable } from './lib/calendar-freebusy.js';
import { openGrant } from './lib/connector-grants.js';
import { oauthClient } from './lib/connectors/secrets.js';
import { postAdminNotice } from './lib/admin-notice.js';
import { invokedAliasOf } from './lib/profile-direct-callers.js';
import { meetingAnswerThroughRouter } from './lib/say-through-router.js';
import { withProfileRegistry } from '../../lib/profile-registry';
import { invokeTransactionalMail } from './lib/transactional-mail.js';
import { appInstanceArnOf, userArnFor } from './lib/person-arn.js';
import { DescribeChannelMembershipCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { readChannelClassificationTag } from './lib/channel-classification.js';
import { chimeMessagingClient, serviceAdminArn } from './lib/chime/clients.js';

let deps: SchedulerDeps | null = null;
function defaultDeps(): SchedulerDeps {
  if (deps) return deps;
  const region = process.env.AWS_REGION || 'us-east-1';
  const raw = parseMeetingRequests(process.env.MEETING_REQUESTS);
  if (!raw) throw new Error('MEETING_REQUESTS is not set');
  const cfg = meetingRequestsOf(raw);
  const connector = runtimeConnectors(process.env.CONNECTORS).find((c) => c.id === cfg.connector);
  if (!connector?.grants) throw new Error('the meeting connector is not a declared grant connector');
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }), { marshallOptions: { removeUndefinedValues: true } });
  const kms = new KMSClient({ region });
  const grantDeps = { doc, kms, table: process.env.GRANTS_TABLE || '', keyArn: process.env.GRANTS_KEY_ARN || '' };
  deps = {
    cfg,
    busy: (from, to) => ownerBusy(from, to, {
      connector,
      tokens: async () => {
        const t = await openGrant(cfg.owner, cfg.connector, grantDeps);
        if (!t) throw new CalendarUnavailable('no-grant', 'the owner holds no active grant');
        return t;
      },
      oauthClient: () => oauthClient(cfg.connector),
    }),
    store: meetingStore(doc, process.env.MEETING_REQUESTS_TABLE || ''),
    // EACH MEMBER READ LIVE, bearing the service admin by its exact ARN; a read that fails is not a member.
    members: async (channelArn, memberArns) => {
      const bearer = serviceAdminArn();
      if (!bearer) return false;
      try {
        for (const MemberArn of memberArns) {
          await chimeMessagingClient().send(new DescribeChannelMembershipCommand({ ChannelArn: channelArn, MemberArn, ChimeBearer: bearer }));
        }
        return true;
      } catch {
        return false;
      }
    },
    // THE CONVERSATION'S CLASSIFICATION, from its tag, read live; one that cannot be read is no classification.
    classificationOf: (channelArn) => readChannelClassificationTag(chimeMessagingClient(), channelArn, '[meeting-scheduler]'),
    raise: (notice) => postAdminNotice(notice),
    consoleOrigin: process.env.CONSOLE_ORIGIN || '',
    now: () => new Date(),
    newId: () => randomUUID(),
    // THE ANSWER REACHES THE CUSTOMER'S CONVERSATION through its classification's router, which reads the request back itself.
    onAnswered: async (request) => {
      if (!(await meetingAnswerThroughRouter(request.classification, request.requestId))) throw new Error('the router could not be reached');
      if (request.status !== 'accepted' && request.status !== 'cancelled') return;
      // BOTH SIDES GET THE CALENDAR INVITATION, or its cancellation, where the deployment sends email. An unsent mail is said, and
      // the change stands.
      const app = appInstanceArnOf(request.channelArn) || '';
      const sent = await invokeTransactionalMail({
        mail: request.status === 'accepted' ? 'meeting-invitation' : 'meeting-cancellation',
        // ONE CALENDAR EVENT PER MEETING, moved or cancelled under its first UID at a higher version.
        uid: request.calendarUid ?? request.requestId, sequence: (request.sequence ?? 0) + (request.status === 'accepted' ? 0 : 1), personArns: [userArnFor(app, request.personId), userArnFor(app, cfg.owner)],
        channelArn: request.channelArn, requestId: request.requestId, start: request.start, length: request.length, timeZone: request.timeZone,
      });
      if (!sent && process.env.TRANSACTIONAL_MAIL_FUNCTION) console.warn(JSON.stringify({ _event: 'meeting_invitation_unsent', requestId: request.requestId }));
    },
  };
  return deps;
}

// The router of a request's classification is found through the profile registry, loaded before the handler runs.
export const handler = withProfileRegistry(async (event: Record<string, unknown>, context: Context): Promise<Record<string, unknown>> => {
  const alias = invokedAliasOf(context?.invokedFunctionArn) || undefined;
  return handleScheduler(event, alias, defaultDeps());
});
