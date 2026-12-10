/**
 * A MEETING RINGING FOR THE PERSON IN THE WIDGET: the ring the platform sends when a meeting starts, heard on the
 * widget's messaging socket, under the chat app's rules (its messaging provider), so a person hears one ring wherever
 * they are signed in.
 *
 *  - A ring is a CONTROL message from an assistant (`ae:ring:<seconds>`): a member's control message rings nobody and
 *    stops nothing. It rings for what is left of its length, its delivery time taken off (`arrivingRingEndsAt`).
 *  - ONE TAB RINGS: the first window of this browser to hear a meeting's ring claims it (`claimMeetingRing`), and a
 *    person already in that meeting, in a window of this browser, hears none (`unlessInMeeting`).
 *  - A ring-off (the meeting ended, or this person took it elsewhere) stops it, and a ring of that meeting arriving
 *    after it sounds nowhere.
 *  - ONE OUTCOME PER RING across the person's windows (`settleRingOnce`): answered, dismissed or timed out, reported once.
 *
 * The frame's storage and tab channels are the host site's (`frameMemory.ts`), so "this browser" is the widget on that
 * site; the chat app's own tabs settle their rings among themselves.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { isAssistantArn } from '@ae/shared/utils/principalArn.ts';
import { conversationIdOf } from '@ae/shared/meeting/conversationId.ts';
import {
  arrivingRingEndsAt, isRingOff, MAX_RING_SECONDS, nextRing, parseRing, steadyNow,
} from '@ae/shared/meeting/services/meetingRing.ts';
import {
  claimMeetingRing, isRingSettled, onRingSettledElsewhere, ringOver, settleRingOnce, unlessInMeeting,
} from '@ae/shared/meeting/services/meetingPresence.ts';
import { reportRingOutcome } from '@ae/shared/meeting/services/meetingEventReporter.ts';
import { meetingService, setMeetingBearer } from '@ae/shared/meeting/services/meetingService.ts';
import { acquireMessagingSocket, type SocketEvent } from '../messaging/messagingSession';
import { REGION } from '@ae/shared/platform/config.ts';
import type { WidgetSession } from '../session/widgetSession';

export interface WidgetRing { channelArn: string; endsAt: number }
export type RingAnswer = 'ringAnswered' | 'ringDismissed';

/** The ring for `session`'s person, where it may hold meetings (`enabled`); null while none rings. */
export function useWidgetRing(session: WidgetSession | null, enabled: boolean): { ring: WidgetRing | null; answer: (outcome: RingAnswer) => void } {
  const [ring, setRing] = useState<WidgetRing | null>(null);
  const ringRef = useRef<WidgetRing | null>(null);
  ringRef.current = ring;
  // When each meeting's ring stops sounding here, so a ring repeated or arriving after its ring-off is not shown again.
  const shownRef = useRef(new Map<string, number>());
  // The fastest delivery seen, on the steady clock: what a ring's lateness is measured against.
  const fastestRef = useRef(Number.POSITIVE_INFINITY);

  const report = useCallback((r: WidgetRing, outcome: RingAnswer | 'ringTimedOut') => {
    reportRingOutcome(r.channelArn, outcome, (arn, events) => meetingService.reportEvents(arn, null, events));
  }, []);

  const userArn = enabled ? session?.userArn : undefined;
  const credentials = session?.credentials;
  const bearer = session?.bearer;
  useEffect(() => {
    if (!userArn || !credentials) return undefined;
    // THE RING'S OUTCOME IS REPORTED AS THIS SESSION'S PERSON, as every meeting route the widget calls is.
    if (bearer) setMeetingBearer(bearer);
    let release: (() => void) | null = null;
    let cancelled = false;
    const onEvent = (e: SocketEvent) => {
      if (e.kind !== 'message' || !e.created) return;
      const sentAt = e.message.createdTimestamp ? Date.parse(e.message.createdTimestamp) : NaN;
      if (Number.isFinite(sentAt)) fastestRef.current = Math.min(fastestRef.current, steadyNow() - sentAt);
      if (!e.message.control || !isAssistantArn(e.message.senderArn)) return;
      const { channelArn } = e;
      if (isRingOff(e.message.content)) {
        setRing((r) => (r && r.channelArn === channelArn ? null : r));
        shownRef.current.set(channelArn, Date.now() + MAX_RING_SECONDS * 1000);
        ringOver(channelArn, Date.now(), MAX_RING_SECONDS);
        return;
      }
      const seconds = parseRing(e.message.content);
      if (seconds === null || isRingSettled(channelArn) || (shownRef.current.get(channelArn) ?? 0) > Date.now()) return;
      const endsAt = arrivingRingEndsAt(seconds, e.message.createdTimestamp, fastestRef.current, Date.now(), steadyNow());
      if (endsAt <= Date.now()) return;
      unlessInMeeting(conversationIdOf(channelArn), () => {
        if (!claimMeetingRing(conversationIdOf(channelArn))) return;
        shownRef.current.set(channelArn, endsAt);
        setRing((r) => nextRing(r, { channelArn, endsAt }));
      });
    };
    void acquireMessagingSocket({ userArn, region: REGION, credentials, listener: { onEvent } }).then((handle) => {
      if (cancelled) handle.release();
      else release = handle.release;
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      release?.();
      // A SESSION THAT ENDS TAKES ITS RING WITH IT: the next person here hears none meant for the one who was.
      setRing(null);
      shownRef.current = new Map();
    };
  }, [userArn, credentials, bearer]);

  // SETTLED IN ANOTHER WINDOW of this person's: this one stops showing it.
  useEffect(() => onRingSettledElsewhere(({ channelArn, until }) => {
    shownRef.current.set(channelArn, Math.max(until, shownRef.current.get(channelArn) ?? 0));
    setRing((r) => (r && r.channelArn === channelArn ? null : r));
  }), []);

  // THE RING STOPS ON ITS OWN when its time is up.
  useEffect(() => {
    if (!ring) return undefined;
    const timer = setTimeout(() => {
      if (ringRef.current !== ring) return;
      settleRingOnce(ring.channelArn, ring.endsAt, () => report(ring, 'ringTimedOut'));
      setRing(null);
    }, Math.max(0, ring.endsAt - Date.now()));
    return () => clearTimeout(timer);
  }, [ring, report]);

  const answer = useCallback((outcome: RingAnswer) => {
    const r = ringRef.current;
    if (r) settleRingOnce(r.channelArn, r.endsAt, () => report(r, outcome));
    setRing(null);
  }, [report]);

  return { ring, answer };
}
