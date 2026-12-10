/**
 * A MEETING'S TRANSCRIPT LINE IS SHOWN UNDER ITS SPEAKER (DESIGN-ASSISTANT-MEETINGS C.9.1), and only a line the transcriber of
 * the conversation's own classification posted with the platform's marker:
 *  - a transcriber line: the speaker's avatar and name, and the "transcribed" mark;
 *  - DENY a member imitating the marker: their own message, shown as a normal message;
 *  - DENY another classification's transcriber: shown as a normal message.
 */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import '@ae/shared/i18n';
import en from '@ae/shared/locales/en.json';
import { RelayedLineHeader, TranscriberLineHeader } from './TranscriberLine';
import { relayedLineFromMetadata, transcriptLineFromMetadata } from '../utils/transcriptLine';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai';
const MEMBERS = [
  { userArn: `${APP}/user/u-ana`, name: 'Ana Ruiz' },
  { userArn: `${APP}/user/u-ben`, name: 'Ben Ito' },
  { userArn: `${APP}/bot/advisor`, name: 'Ana Ruiz', isBot: true },
];
const marker = { transcript: { speaker: 'u-ana', meetingId: 'm-1', at: 1000 } };
/** A message as the chat app maps it: the transcript line lifted from its sender and metadata. */
const messageFrom = (senderArn: string, metadata: Record<string, unknown> = marker) => ({ transcriptLine: transcriptLineFromMetadata(metadata, senderArn) });

describe('a transcript line', () => {
  it("is shown under its speaker's avatar and name, marked transcribed, in its own classification's conversation", () => {
    render(<TranscriberLineHeader message={messageFrom(`${APP}/user/ae-transcriber-premium`)} classification="premium" members={MEMBERS} time="10:00" />);
    expect(screen.getByTestId('transcriber-line').textContent).toContain('Ana Ruiz');
    expect(screen.getByText('AR')).toBeTruthy();
    expect(screen.getByText(en.meeting.transcriberLine.transcribed)).toBeTruthy();
  });

  it('names a speaker who is no longer a member by the neutral copy, never by an id', () => {
    render(<TranscriberLineHeader message={messageFrom(`${APP}/user/ae-transcriber-premium`, { transcript: { speaker: 'u-gone', meetingId: 'm-1', at: 1 } })} classification="premium" members={MEMBERS} />);
    expect(screen.getByTestId('transcriber-line').textContent).toContain(en.meeting.transcriberLine.unknownSpeaker);
    expect(screen.getByTestId('transcriber-line').textContent).not.toContain('u-gone');
  });

  it('DENY: a member imitating the marker is their own message, shown as a normal message', () => {
    expect(messageFrom(`${APP}/user/u-ben`).transcriptLine).toBeUndefined();
    const { container } = render(<TranscriberLineHeader message={messageFrom(`${APP}/user/u-ben`)} classification="premium" members={MEMBERS} />);
    expect(container.innerHTML).toBe('');
  });

  it("DENY: another classification's transcriber is shown as a normal message", () => {
    const { container } = render(<TranscriberLineHeader message={messageFrom(`${APP}/user/ae-transcriber-basic`)} classification="premium" members={MEMBERS} />);
    expect(container.innerHTML).toBe('');
  });

  it('DENY: the transcriber without the marker, or an assistant named like it, is no transcript line', () => {
    expect(messageFrom(`${APP}/user/ae-transcriber-premium`, {}).transcriptLine).toBeUndefined();
    expect(messageFrom(`${APP}/bot/ae-transcriber-premium`).transcriptLine).toBeUndefined();
  });
});

describe('the roster', () => {
  it("DENY: lists no classification's transcriber as a member, and keys it as no person", async () => {
    const { personIdFromArn, isTranscriberArn } = await import('@ae/shared');
    expect(isTranscriberArn(`${APP}/user/ae-transcriber-premium`)).toBe(true);
    expect(personIdFromArn(`${APP}/user/ae-transcriber-premium`)).toBeNull();
    expect(personIdFromArn(`${APP}/user/u-ana`)).toBe('u-ana');
    const { chimeService } = await import('../services/chimeService');
    const svc = chimeService as unknown as { messagingClient: unknown; userArn: string };
    svc.messagingClient = {
      send: async () => ({ ChannelMemberships: [
        { Member: { Arn: `${APP}/user/u-ana`, Name: 'Ana Ruiz' } },
        { Member: { Arn: `${APP}/bot/advisor`, Name: 'Advisor' } },
        { Member: { Arn: `${APP}/user/ae-transcriber-premium`, Name: 'Transcript' } },
      ] }),
    };
    svc.userArn = `${APP}/user/u-ana`;
    const members = await chimeService.listChannelMembers(`${APP}/channel/trn-1`);
    expect(members.map((m) => m.name)).toEqual(['Ana Ruiz', 'Advisor']);
  });
});

/**
 * A RELAYED MESSAGE IS SHOWN UNDER ITS MEMBER (tenet D1): a text, an email reply or a call's line the relay of the conversation's own
 * classification posted with the platform's marker, marked "via text", "via email" or "via call". Anything else is a normal message.
 */
describe('a relayed message', () => {
  const RELAY = `${APP}/user/ae-transcriber-premium`;
  const relayedFrom = (senderArn: string, metadata: Record<string, unknown>) => ({ relayedLine: relayedLineFromMetadata(metadata, senderArn) });

  it.each([
    ['sms', en.conversation.relayedLine.via.sms],
    ['email', en.conversation.relayedLine.via.email],
    ['call', en.conversation.relayedLine.via.call],
    // ANY TRANSPORT A DEPLOYMENT DECLARES: one with no label of its own is marked by its name.
    ['whatsapp', 'via whatsapp'],
  ] as const)('via %s is shown under the member\'s avatar and name, with its mark', (via, mark) => {
    render(<RelayedLineHeader message={relayedFrom(RELAY, { relayed: { speaker: 'u-ana', via } })} classification="premium" members={MEMBERS} time="10:00" />);
    const header = screen.getByTestId('relayed-line');
    expect(header.textContent).toContain('Ana Ruiz');
    expect(header.textContent).toContain(mark);
    expect(screen.getByText('AR')).toBeTruthy();
  });

  it('names a member who is no longer one by the neutral copy, never by an id', () => {
    render(<RelayedLineHeader message={relayedFrom(RELAY, { relayed: { speaker: 'u-gone', via: 'sms' } })} classification="premium" members={MEMBERS} />);
    expect(screen.getByTestId('relayed-line').textContent).toContain(en.conversation.relayedLine.unknownMember);
    expect(screen.getByTestId('relayed-line').textContent).not.toContain('u-gone');
  });

  it('DENY: a member imitating the marker is their own message, shown as a normal message', () => {
    const imitation = relayedFrom(`${APP}/user/u-ben`, { relayed: { speaker: 'u-ana', via: 'email' } });
    expect(imitation.relayedLine).toBeUndefined();
    const { container } = render(<RelayedLineHeader message={imitation} classification="premium" members={MEMBERS} />);
    expect(container.innerHTML).toBe('');
  });

  it("DENY: another classification's relay, a transport that is not a name, or the relay without the marker is a normal message", () => {
    const { container } = render(<RelayedLineHeader message={relayedFrom(`${APP}/user/ae-transcriber-basic`, { relayed: { speaker: 'u-ana', via: 'sms' } })} classification="premium" members={MEMBERS} />);
    expect(container.innerHTML).toBe('');
    for (const via of ['FAX', 'via text', '', 7, '-sms']) expect(relayedFrom(RELAY, { relayed: { speaker: 'u-ana', via } }).relayedLine).toBeUndefined();
    expect(relayedFrom(RELAY, { relayed: { speaker: 'u-ana', via: 'fax' } }).relayedLine).toEqual({ speaker: 'u-ana', classification: 'premium', via: 'fax' });
    expect(relayedFrom(RELAY, {}).relayedLine).toBeUndefined();
    expect(relayedFrom(`${APP}/bot/ae-transcriber-premium`, { relayed: { speaker: 'u-ana', via: 'sms' } }).relayedLine).toBeUndefined();
  });
});
