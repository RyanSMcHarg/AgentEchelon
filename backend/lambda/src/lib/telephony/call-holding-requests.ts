/**
 * A call's holdings, asked for by the router: the meeting a conversation's call runs in now, the backstop that ends every
 * holding of that call, and the request to the classification's creator that revokes them.
 */
import { InvokeCommand, InvocationType } from '@aws-sdk/client-lambda';
import { ROLE_ADD_ALIAS } from '../creator-callers.js';
import { callHoldingUntil, type RunningCall } from '../call-holdings.js';
import { meetingMaxMinutes } from '../meeting-watch.js';
import { createTaskDeadlineSchedule } from '../event-deadlines.js';
import { readChannelContext } from '../channel-context-client.js';
import { STATIC_CLASSIFICATION, lambdaClient } from '../router/router-env.js';
import { deadlineWiringFor } from '../router/deadlines.js';
import { deadlineScheduleFailed } from '../router/deadlines.js';


/**
 * THE MEETING THIS CONVERSATION'S CALL RUNS IN NOW (`call-holdings.ts`), from the rows alone: the conversation's newest meeting
 * conversation (`meetingConversation`), whose row names this conversation as its parent and holds the running meeting.
 */
async function runningCallOf(channelArn: string): Promise<RunningCall | undefined> {
  const row = await readChannelContext(channelArn, { consistent: true });
  const meetingConversationArn = row?.meetingConversation?.channelArn;
  if (!meetingConversationArn) return undefined;
  const child = await readChannelContext(meetingConversationArn, { consistent: true });
  const active = child?.activeMeeting;
  if (child?.meetingOf !== channelArn || !active?.meetingId || !active.createdAt) return undefined;
  return { meetingId: active.meetingId, meetingConversationArn, startedAt: active.createdAt };
}


/** SCHEDULE A CALL HOLDING'S BACKSTOP at the instant every holding of the running call ends (`callHoldingUntil`). */
export async function scheduleCallHoldingBackstop(channelArn: string): Promise<'scheduled' | 'no meeting' | 'not wired' | 'failed'> {
  const wiring = deadlineWiringFor(channelArn);
  if (!wiring) return 'not wired';
  try {
    const call = await runningCallOf(channelArn);
    const until = call ? callHoldingUntil(call.startedAt, meetingMaxMinutes()) : undefined;
    if (!call || !until) return 'no meeting';
    await createTaskDeadlineSchedule(wiring, { kind: 'call-holding', channelArn, meetingId: call.meetingId }, new Date(Math.max(Date.parse(until), Date.now() + 60_000)));
    return 'scheduled';
  } catch (err) {
    console.warn('[Router][event-workflow] the backstop of a call holding could not be scheduled; nobody is added', { errName: (err as Error)?.name });
    deadlineScheduleFailed(STATIC_CLASSIFICATION);
    return 'failed';
  }
}


/**
 * ASK THIS CLASSIFICATION'S CREATOR TO REVOKE A CALL'S HOLDINGS in one conversation (`revokeCallHoldings`), through the role-add
 * alias only this router may invoke. A conversation with no call holding answers at once. Throws where it cannot be asked, so
 * the event or the schedule that asked is retried.
 */
export async function askCallRevoke(channelArn: string, meetingId: string, why: 'ended' | 'deadline'): Promise<void> {
  const creator = process.env.TYPED_CREATOR_NAME;
  if (!creator) return;
  await lambdaClient.send(new InvokeCommand({
    FunctionName: creator,
    Qualifier: ROLE_ADD_ALIAS,
    InvocationType: InvocationType.Event,
    Payload: Buffer.from(JSON.stringify({ aeRoleRevoke: { channelArn, meetingId, why } })),
  }));
}
