/**
 * A CONVERSATION'S MEETING IN THE WIDGET.
 *
 *  - A signed-in person is offered a conversation's meeting where the deployment serves meetings; a guest, a session with
 *    no bearer, and a deployment without meetings are offered none.
 *  - Opening it shows the meeting in the panel; going back to the conversations keeps it, and a bar returns to it;
 *    leaving closes it.
 *  - The meeting view follows the meeting's own conversation once a start or a join names it: its chat is that
 *    conversation, and the room is told that conversation, never the one it was entered from.
 *  - The meeting routes are called as the session's own person, and the room's strings are the chat app's.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { renderWidget } from '../test/render';
import type { WidgetSession } from '../session/widgetSession';
import type { ConversationProps } from '../components/ConversationView';

const ME = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/me';
const arn = (id: string) => `arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/${id}`;
const credentials = async () => ({ accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' });
const bearer = vi.fn(async () => 'widget-bearer');
const person: WidgetSession = { kind: 'signed-in', userArn: ME, credentials, bearer };

// ── The meeting client, faked at its seams ─────────────────────────────────────────────────────────────────────────
const leave = vi.fn();
const join = vi.fn(async () => undefined);
const meetingState = { status: 'idle' as string, conversationId: undefined as string | undefined, muted: false, cameraOn: true, leave, join };
vi.mock('@ae/shared/meeting/providers/MeetingProvider.tsx', () => ({
  MeetingProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useMeeting: () => meetingState,
}));
vi.mock('@ae/shared/meeting/providers/meetingSignals.tsx', () => ({
  MeetingSignalsProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
const roomProps = vi.fn();
vi.mock('@ae/shared/meeting/components/meeting/MeetingRoom.tsx', () => ({
  default: (props: { channelArn: string; title?: string; chat?: ReactNode; onLeave?: () => void }) => {
    roomProps(props);
    return (
      <section aria-label="meeting room">
        <p>room {props.channelArn.split('/').pop()}</p>
        {props.chat}
        <button type="button" onClick={props.onLeave}>leave</button>
      </section>
    );
  },
}));
vi.mock('@ae/shared/meeting/components/meeting/MeetingRoster.tsx', () => ({ default: () => <p>roster</p> }));
const setMeetingBearer = vi.fn();
let meetingsServed = true;
vi.mock('@ae/shared/meeting/services/meetingService.ts', () => ({
  isMeetingEnabled: () => meetingsServed,
  setMeetingBearer: (b: unknown) => setMeetingBearer(b),
}));
// The conversations the panel lists, and the conversation view, are not what these tests are about.
vi.mock('../messaging/useConversationList', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useConversationList: () => ({
    rows: [{ channelArn: arn('room'), name: 'Project' }], allRows: [{ channelArn: arn('room'), name: 'Project' }],
    loaded: true, loading: false, truncated: false, anyUnread: false, markOpened: () => undefined,
  }),
}));
vi.mock('../components/ConversationView', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  ConversationView: ({ conversationArn, onMeeting }: ConversationProps) => (
    <div>
      <p>conversation {conversationArn.split('/').pop()}</p>
      {onMeeting && <button type="button" onClick={onMeeting}>Meeting</button>}
    </div>
  ),
}));

const { ConversationHome } = await import('../components/ConversationHome');
const { widgetServesMeetings } = await import('./servesMeetings');
const { RESOURCES } = await import('../i18n');

beforeEach(() => {
  meetingState.status = 'idle';
  meetingState.conversationId = undefined;
  meetingsServed = true;
  roomProps.mockClear();
  setMeetingBearer.mockClear();
  join.mockClear();
  leave.mockClear();
});

describe('who is offered a meeting in the widget', () => {
  it('a signed-in person with a bearer, where the deployment serves meetings', () => {
    expect(widgetServesMeetings(person)).toBe(true);
  });

  it('DENY: a guest, a session with no bearer, and a deployment without meetings are offered none', () => {
    expect(widgetServesMeetings({ kind: 'guest', userArn: ME, channelArn: arn('v'), credentials, bearer })).toBe(false);
    expect(widgetServesMeetings({ ...person, bearer: undefined })).toBe(false);
    meetingsServed = false;
    expect(widgetServesMeetings(person)).toBe(false);
  });

  it('the panel offers no meeting control to a session that may hold none', async () => {
    meetingsServed = false;
    renderWidget(<ConversationHome session={person} visible />);
    await screen.findByText('conversation room');
    expect(screen.queryByRole('button', { name: 'Meeting' })).toBeNull();
  });
});

describe('the meeting in the panel', () => {
  it('opens in place of the conversation, as the session\'s own person, and takes the expanded panel', async () => {
    const onMeetingView = vi.fn();
    renderWidget(<ConversationHome session={person} visible onMeetingView={onMeetingView} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Meeting' }));
    expect(await screen.findByRole('region', { name: 'meeting room' }, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText('room room')).toBeInTheDocument();
    expect(screen.queryByText('conversation room')).toBeNull();
    // The view and the bearer are set in effects, which a loaded machine can run after the room first draws.
    await waitFor(() => expect(onMeetingView).toHaveBeenLastCalledWith(true));
    await waitFor(() => expect(setMeetingBearer).toHaveBeenCalledWith(bearer));
    expect(roomProps.mock.lastCall![0].title).toBe('Meeting in Project');
  });

  it('going back to the conversations keeps the meeting, and the bar returns to it', async () => {
    meetingState.status = 'joined';
    renderWidget(<ConversationHome session={person} visible />);
    await userEvent.click(await screen.findByRole('button', { name: 'Meeting' }));
    await screen.findByRole('region', { name: 'meeting room' });
    await userEvent.click(screen.getByRole('button', { name: 'Back to conversations' }));
    // Still mounted, so its connection and its chat are as they were; hidden while the person reads elsewhere.
    expect(screen.getByTestId('widget-meeting')).not.toBeVisible();
    expect(screen.getByText('conversation room')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('You are in a meeting.');
    await userEvent.click(screen.getByRole('button', { name: 'Return to the meeting' }));
    expect(screen.getByTestId('widget-meeting')).toBeVisible();
  });

  it('leaving closes it, and the conversation is back', async () => {
    renderWidget(<ConversationHome session={person} visible />);
    await userEvent.click(await screen.findByRole('button', { name: 'Meeting' }));
    await userEvent.click(await screen.findByRole('button', { name: 'leave' }));
    await waitFor(() => expect(screen.queryByTestId('widget-meeting')).toBeNull());
    expect(screen.getByText('conversation room')).toBeInTheDocument();
  });

  it('follows the meeting\'s own conversation once a start or a join names it, and its chat is that conversation', async () => {
    const view = renderWidget(<ConversationHome session={person} visible />);
    await userEvent.click(await screen.findByRole('button', { name: 'Meeting' }));
    await screen.findByText('room room');
    // Before it is named there is no meeting chat: the room it was entered from is not the meeting's.
    expect(roomProps.mock.lastCall![0].chat).toBeUndefined();
    meetingState.conversationId = 'meeting-1';
    meetingState.status = 'joined';
    view.rerenderWidget(<ConversationHome session={person} visible />);
    await waitFor(() => expect(screen.getByText('room meeting-1')).toBeInTheDocument());
    expect(screen.getByText('conversation meeting-1')).toBeInTheDocument();
  });
});

describe('a meeting handed to this window', () => {
  const handoff = { channelArn: arn('meeting-1'), title: 'Project', muted: true, cameraOn: false };

  it('opens shown and joins once, as it came, with no pre-join check', async () => {
    const view = renderWidget(<ConversationHome session={person} visible resumeMeeting={{ handoff, nonce: 1 }} />);
    expect(await screen.findByText('room meeting-1')).toBeInTheDocument();
    await waitFor(() => expect(join).toHaveBeenCalledTimes(1));
    expect(join).toHaveBeenCalledWith(arn('meeting-1'), { muted: true, cameraOn: false });
    view.rerenderWidget(<ConversationHome session={person} visible resumeMeeting={{ handoff, nonce: 1 }} />);
    expect(join).toHaveBeenCalledTimes(1);
  });

  it('hands the hand-off back as taken, so its holder clears it and a later mount never rejoins it', async () => {
    const taken = vi.fn();
    renderWidget(<ConversationHome session={person} visible resumeMeeting={{ handoff, nonce: 7 }} onResumeMeetingTaken={taken} />);
    expect(await screen.findByText('room meeting-1')).toBeInTheDocument();
    expect(taken).toHaveBeenCalledTimes(1);
    expect(taken).toHaveBeenCalledWith(7);
  });

  it('DENY: a session that may hold no meeting opens none, and the hand-off is still taken', async () => {
    meetingsServed = false;
    const taken = vi.fn();
    renderWidget(<ConversationHome session={person} visible resumeMeeting={{ handoff, nonce: 1 }} onResumeMeetingTaken={taken} />);
    await screen.findByText('conversation room');
    expect(taken).toHaveBeenCalledWith(1);
    expect(screen.queryByTestId('widget-meeting')).toBeNull();
    expect(join).not.toHaveBeenCalled();
  });

  it('tells the panel what it would hand on while the person is in it, and how to leave it', async () => {
    meetingState.status = 'joined';
    meetingState.conversationId = 'meeting-1';
    const onLive = vi.fn();
    renderWidget(<ConversationHome session={person} visible meetingWindow={{ onLive }} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Meeting' }));
    await waitFor(() => expect(onLive).toHaveBeenLastCalledWith(expect.objectContaining({
      // The meeting's own conversation, in this deployment's app instance.
      handoff: { channelArn: expect.stringMatching(/\/channel\/meeting-1$/), title: 'Project', muted: false, cameraOn: true },
    })));
    onLive.mock.lastCall![0].leave();
    expect(leave).toHaveBeenCalled();
  });

  it('offers full screen where the panel can fill the page', async () => {
    const onToggleFull = vi.fn();
    renderWidget(<ConversationHome session={person} visible meetingWindow={{ full: false, onToggleFull }} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Meeting' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Full screen' }));
    expect(onToggleFull).toHaveBeenCalled();
  });
});

describe('the room speaks the chat app\'s words', () => {
  it('the widget carries the shared meeting strings', () => {
    const translation = RESOURCES.en.translation as unknown as { meeting: Record<string, unknown>; common: Record<string, unknown> };
    expect(translation.meeting.inRoom).toBe('Meeting in {{room}}');
    expect(typeof translation.common.dismiss).toBe('string');
  });
});
