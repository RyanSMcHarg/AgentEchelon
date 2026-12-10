/**
 * A MEETING HANDED FROM ONE WINDOW TO ANOTHER: from the panel to a popped-out window and back, or from a host page to the
 * next one the person opens. The window it leaves leaves the meeting first, so the person is never in it twice; the
 * window it reaches joins straight away, with no pre-join check, and with the microphone and camera as they were.
 *
 * It names only what the receiving window cannot know: the meeting's conversation, its name, and the person's
 * microphone and camera. Who joins is the receiving window's own session; the join route decides whether they may.
 */
import type { MeetingJoinAs } from '@ae/shared/meeting/providers/MeetingProvider.tsx';

export interface MeetingHandoff extends MeetingJoinAs {
  /** The meeting's own conversation. */
  channelArn: string;
  /** The name of the conversation it was entered from, for the room's title. */
  title?: string;
}

/** A meeting this window is in now, and how to leave it so another window can take it up. */
export interface LiveMeeting {
  handoff: MeetingHandoff;
  leave: () => void;
}

const CHANNEL_ARN = /^arn:aws:chime:[a-z0-9-]+:\d{12}:app-instance\/[^/]+\/channel\/[^/]+$/;

/** A hand-off read from a message or from storage: one that is malformed is none. */
export function handoffFrom(value: unknown): MeetingHandoff | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.channelArn !== 'string' || !CHANNEL_ARN.test(v.channelArn)) return null;
  if (typeof v.muted !== 'boolean' || typeof v.cameraOn !== 'boolean') return null;
  return {
    channelArn: v.channelArn,
    muted: v.muted,
    cameraOn: v.cameraOn,
    ...(typeof v.title === 'string' && v.title ? { title: v.title.slice(0, 200) } : {}),
  };
}
