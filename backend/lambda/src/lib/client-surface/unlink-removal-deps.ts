/**
 * THE AWS EFFECTS OF AN UNLINKED ACCOUNT'S REMOVAL (`removeUnlinkedAccount`, `unlink-removal.ts`), shared by the two callers that unlink
 * a client surface account: the person's link routes (`connector-link-routes.ts`) and the identity provider's account linker
 * (`idp-account-linker.ts`). Each holds the reach these effects need (`grantSurfaceUnlinkRemoval`), and neither loads the other.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { ListChannelMembershipsForAppInstanceUserCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { surfaceSenderFunctionName } from '../../../../lib/config/connectors';
import { surfaceWatchKey } from '../connectors/slack-keys.js';
import { chimeMessagingClient, serviceAdminArn } from '../chime/clients.js';
import { laterStackParameter } from '../guest-abuse.js';
import type { UnlinkRemovalDeps } from './unlink-removal.js';
import { rateLimitOf, type SurfaceAnswer } from './surface.js';

type Invoker = { send(command: InvokeCommand): Promise<{ FunctionError?: string; Payload?: Uint8Array }> };

/** The longest a caller with a person or a browser waiting holds a call the surface rate-limited before it is tried once more. */
export const SENDER_LIMIT_WAIT_MAX_SECONDS = 5;

/**
 * ONE CALL THROUGH A SURFACE CONNECTOR'S SENDER, by one of its aliases (`unlink`, `link-confirm`): the one invoke every caller outside
 * the vend makes, with the one reading of its answer. A call the surface rate-limited (`rateLimitOf`) is never taken for a refusal: it is
 * held for the wait the surface asked for, where that is within `SENDER_LIMIT_WAIT_MAX_SECONDS`, and tried once more; a longer wait,
 * or a second limit, answers the limit, which the caller says (`rate-limited`), never a plain failure.
 */
export async function callSurfaceSender(
  lambda: Invoker, connectorId: string, alias: string, teamId: string, call: Record<string, unknown>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<SurfaceAnswer> {
  const once = async (): Promise<SurfaceAnswer> => {
    const out = await lambda.send(new InvokeCommand({
      FunctionName: `${surfaceSenderFunctionName(process.env.CONNECTOR_SECRET_PREFIX || '', connectorId)}:${alias}`,
      Payload: Buffer.from(JSON.stringify({ teamId, call })),
    }));
    if (out.FunctionError) return { ok: false, error: 'sender-error' };
    return (JSON.parse(Buffer.from(out.Payload ?? []).toString('utf8') || 'null') as SurfaceAnswer | null) ?? { ok: false, error: 'no-answer' };
  };
  const first = await once();
  const wait = rateLimitOf(first);
  if (wait === undefined || wait > SENDER_LIMIT_WAIT_MAX_SECONDS) return first;
  await sleep(wait * 1000);
  return once();
}

/** The clients the removal runs on, made once per container and kept warm across calls. */
let clients: { chime: ReturnType<typeof chimeMessagingClient>; ssm: SSMClient; lambda: LambdaClient } | undefined;
const removalClients = () => (clients ??= { chime: chimeMessagingClient(), ssm: new SSMClient({}), lambda: new LambdaClient({}) });

/** The removal's effects: the person's memberships and each conversation's surfaces, read as the service admin, and the sender's `unlink` alias. */
export function unlinkRemovalDeps(doc: DynamoDBDocumentClient, classification = ''): UnlinkRemovalDeps {
  const { chime, ssm, lambda } = removalClients();
  const app = process.env.APP_INSTANCE_ARN || '';
  return {
    conversationsOf: async (personArn) => {
      const out: string[] = [];
      let NextToken: string | undefined;
      for (let page = 0; page < 50; page++) {
        const r = await chime.send(new ListChannelMembershipsForAppInstanceUserCommand({ AppInstanceUserArn: personArn, ChimeBearer: serviceAdminArn(), MaxResults: 50, ...(NextToken ? { NextToken } : {}) }));
        for (const m of r.ChannelMemberships ?? []) if (m.ChannelSummary?.ChannelArn?.startsWith(`${app}/channel/`)) out.push(m.ChannelSummary.ChannelArn);
        NextToken = r.NextToken;
        if (!NextToken) break;
      }
      return out;
    },
    surfacesOf: async (channelArn) => {
      const table = await laterStackParameter(ssm, process.env.CHANNEL_CONTEXT_PARAMETER || '');
      const row = (await doc.send(new GetCommand({ TableName: table, Key: { channelArn }, ProjectionExpression: 'surfaces' })))?.Item;
      return Array.isArray(row?.surfaces) ? (row!.surfaces as unknown[]).filter((e): e is string => typeof e === 'string') : [];
    },
    unbindDirect: async (connectorId, teamId, channelId, userId, channelArn) => {
      if (!classification) return false;
      const table = await laterStackParameter(ssm, process.env.CHANNEL_CONTEXT_PARAMETER || '');
      // ENDED BY A MARK, while the watch names this conversation and this user: what was said there stays reachable by a delete, and
      // the binding holds again once the same account is linked to the same person (the mirror's `reconcileDirect`).
      try {
        await doc.send(new UpdateCommand({
          TableName: table, Key: { channelArn: surfaceWatchKey('slack', classification, connectorId, teamId, channelId) },
          UpdateExpression: 'SET ended = :at', ConditionExpression: 'room = :room AND #u = :user AND attribute_not_exists(ended)',
          ExpressionAttributeNames: { '#u': 'user' }, ExpressionAttributeValues: { ':room': channelArn, ':user': userId, ':at': new Date().toISOString() },
          ReturnValues: 'NONE',
        }));
      } catch (err) {
        if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
      return true;
    },
    remove: async (connectorId, teamId, channelId, userId) => {
      const answer = await callSurfaceSender(lambda, connectorId, 'unlink', teamId, { op: 'remove', channel: channelId, user: userId });
      // A REMOVAL STILL RATE-LIMITED after its wait is said, never skipped in silence: the mirror removes the account before it says
      // anything more in that conversation, and the record says this one waits for it.
      if (rateLimitOf(answer) !== undefined) {
        console.warn(JSON.stringify({ _auditEvent: 'surface_unlink_removal_deferred', connectorId, reason: 'rate-limited' }));
        return false;
      }
      return answer.ok === true;
    },
  };
}
