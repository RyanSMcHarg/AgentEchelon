/**
 * THE ONE ADAPTER BETWEEN THE MEETING ROOM AND THE SURFACE THAT SHOWS IT (the chat app, the widget).
 *
 * The room, its roster, its chat panel and the conversation-meeting hook are shared; what they need from the surface is
 * here and nowhere else: the conversation's members and its messages, the viewer, the surface's messaging session (its
 * version and the rings it heard), and the surface's composer. A surface provides what it has, where it has it; a provider
 * inside another adds its own pieces to the outer one's, so each part of a surface supplies only what it holds.
 */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { ChannelMember, Message } from '../types';
import type { ConversationMeeting } from './hooks/useConversationMeeting';

/** The meeting ringing for the viewer now. */
export interface IncomingRing {
  channelArn: string;
  /** Epoch milliseconds. */
  endsAt: number;
}

/** The last ring or ring-off this window heard, in any window kind: which conversation, and when (epoch milliseconds). */
export interface RingHeard {
  channelArn: string;
  at: number;
}

/** What the conversation-meeting hook reads from the surface's messaging session. */
export interface MeetingRingInputs {
  /** Changes on every (re)connect of the surface's messaging session, so a read made while it was away is made again. */
  sessionVersion: number;
  incomingRing: IncomingRing | null;
  ringHeard: RingHeard | null;
  ringHeardAt?: (conversationId: string) => number;
  /** A ring the viewer missed, for what is left of it. */
  ringLate: (channelArn: string, endsAt: number) => void;
  /** A server time on this device's clock. */
  localTimeOf: (serverTime: number) => number;
}

export type ComposerAddressMode = 'mention' | 'private';

export interface ComposerAddressRequest {
  member: Pick<ChannelMember, 'userArn' | 'name' | 'isBot'>;
  mode: ComposerAddressMode;
}

export interface MeetingSurface {
  /** The viewer's AppInstanceUser ARN. */
  viewerArn?: string | null;
  /** The members of the conversation the room shows (the meeting's own once a start or a join names it). */
  members?: ChannelMember[];
  /** That conversation's messages, for the chat panel's unread count. */
  chat?: { conversationArn?: string; messages: readonly Message[]; loading: boolean };
  /** Whether a conversation's meeting runs, and what the viewer may do about it (`useConversationMeetingOf`, bound to the surface's session). */
  useConversationMeeting?: (channelArn: string | undefined, messages: readonly Message[], opts?: { ringLate?: boolean; refresh?: unknown }) => ConversationMeeting;
  /** Ask the surface's composer to address a member, from the roster. */
  addressInComposer?: (request: ComposerAddressRequest) => void;
}

const MeetingSurfaceContext = createContext<MeetingSurface>({});

/** Provide the pieces of the surface this part holds, over whatever an outer provider gave. */
export function MeetingSurfaceProvider({ value, children }: { value: MeetingSurface; children: ReactNode }) {
  const outer = useContext(MeetingSurfaceContext);
  const merged = useMemo(() => ({ ...outer, ...value }), [outer, value]);
  return <MeetingSurfaceContext.Provider value={merged}>{children}</MeetingSurfaceContext.Provider>;
}

export function useMeetingSurface(): MeetingSurface {
  return useContext(MeetingSurfaceContext);
}

/** A room asked whether a meeting runs where its surface gave no way to read it: the surface is wired wrong. */
export function noConversationMeeting(): never {
  throw new Error('MeetingSurface.useConversationMeeting is not provided: wrap the room in MeetingSurfaceProvider');
}
