/**
 * "Is this person a moderator of this channel?" - asked of Amazon Chime SDK, every time.
 *
 * Moderation is CHANNEL-SCOPED authority (`ChannelModerator`) and is not the same thing as channel
 * membership, nor as app-instance administration. Actions that reach into other people's work in a
 * conversation - redacting a message, turning Battle Mode off, ending a duel somebody else started -
 * gate on this and not on "is signed in" or "is in the channel".
 *
 * READ LIVE, NEVER FROM A COPY. Channel-owned state may be archived, but an archive is never the
 * authority for a live decision: a stale copy grants authority that was revoked. `ListChannelModerators`
 * is the authoritative source, and `channel.Metadata` in particular is member-WRITABLE, so it can never
 * back a decision like this one.
 *
 * FAILS CLOSED. Any AWS error denies. A transient failure that quietly granted moderator authority is a
 * worse outcome than one that makes somebody retry.
 */

import {
  ChimeSDKMessagingClient,
  DescribeChannelModeratorCommand,
  ListChannelModeratorsCommand,
} from '@aws-sdk/client-chime-sdk-messaging';
import { sessionClient } from './assistant-session.js';
import { serviceAdminArn } from './chime/clients.js';

const messagingClient = sessionClient(ChimeSDKMessagingClient, {});

/** What asks Amazon Chime SDK messaging one command: a messaging client, or a test's. */
export interface ModeratorReader { send(command: unknown): Promise<unknown> }

/**
 * WHETHER A PERSON MODERATES A CONVERSATION, asked of Amazon Chime SDK for that one moderator (`DescribeChannelModerator`)
 * through the caller's client, bearing the service admin by its exact ARN (`serviceAdminArn`, or `opts.bearer`), never the
 * person, so no role bears a person (tenet D1). The one per-person check every meeting decision and every other caller
 * holding that action reads; any failure denies, and one that is not the service's plain "no" is logged.
 */
export async function personModeratesChannel(
  messaging: ModeratorReader, channelArn: string, personArn: string, opts: { bearer?: string } = {},
): Promise<boolean> {
  const bearer = opts.bearer ?? serviceAdminArn();
  if (!channelArn || !personArn || !bearer) return false;
  try {
    await messaging.send(new DescribeChannelModeratorCommand({ ChannelArn: channelArn, ChannelModeratorArn: personArn, ChimeBearer: bearer }));
    return true;
  } catch (err) {
    const name = (err as Error)?.name;
    if (name !== 'NotFoundException' && name !== 'ForbiddenException') console.warn('[channel-moderator] a moderator read failed; it denies', { err: name });
    return false;
  }
}

/**
 * True iff `callerArn` is a current moderator of `channelArn`.
 *
 * Read bearing the service admin by its exact ARN (`serviceAdminArn`), never the caller, so no role bears a person
 * (tenet D1). A non-member is on no channel's moderator list, so the answer is the one the caller's own read gave.
 */
export async function callerIsChannelModerator(
  channelArn: string,
  callerArn: string,
): Promise<boolean> {
  const bearer = serviceAdminArn();
  if (!channelArn || !callerArn || !bearer) return false;
  try {
    let nextToken: string | undefined;
    do {
      const res = await messagingClient.send(new ListChannelModeratorsCommand({
        ChannelArn: channelArn,
        ChimeBearer: bearer,
        MaxResults: 50,
        NextToken: nextToken,
      }));
      if ((res.ChannelModerators || []).some((m) => m.Moderator?.Arn === callerArn)) return true;
      nextToken = res.NextToken;
    } while (nextToken);
    return false;
  } catch (err) {
    console.warn('[channel-moderator] ListChannelModerators failed (fail-closed):', err);
    return false;
  }
}
