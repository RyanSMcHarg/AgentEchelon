import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@ae/shared/i18n';
import en from '@ae/shared/locales/en.json';
import { openTranscript, transcriptLinkTarget } from './transcriptLink';
import { CollapsibleText } from '../components/CollapsibleText';

const mockDownload = vi.fn();
vi.mock('../services/attachmentService', () => ({ getDownloadUrl: (...a: unknown[]) => mockDownload(...a) }));

const REC = 'recordings/standard/meetconv1/m-1/p-1/media/composited-video/cat-1.mp4';
/** The tab the click opens, blank until the address is signed. */
let tab: { opener: unknown; location: { href: string }; close: ReturnType<typeof vi.fn> };
const openTab = () => { mockDownload.mockReset(); tab = { opener: {}, location: { href: 'about:blank' }, close: vi.fn() }; vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window); };

describe("the ended card's transcript link (DESIGN-ASSISTANT-MEETINGS C.9.1)", () => {
  beforeEach(openTab);

  it('is a link to the transcript conversation, opened as any conversation is, never through the download path', () => {
    expect(transcriptLinkTarget('?conversation=trn-0123456789abcdef0123456789abcdef')).toBeNull();
    // The file family the transcript once had is no link any more.
    expect(transcriptLinkTarget(`?transcript=${encodeURIComponent('transcripts/standard/meetconv1/m-1.md')}`)).toBeNull();
    render(<CollapsibleText isBot content="- [Transcript](?conversation=trn-0123456789abcdef0123456789abcdef)" meetingFiles={{ hosts: ['host-1'], viewerId: 'member-2' }} />);
    // EVERY MEMBER READS IT: a member who did not host the meeting is offered it, with no hosts-only note.
    expect(screen.getByRole('link', { name: 'Transcript' }).getAttribute('href')).toBe('?conversation=trn-0123456789abcdef0123456789abcdef');
    expect(screen.queryByText(`(${en.meeting.transcriptLink.hostsOnly})`)).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'Transcript' }));
    expect(mockDownload).not.toHaveBeenCalled();
  });
});

describe("the ended card's recording link (FR70)", () => {
  beforeEach(openTab);

  it('names the recording and its conversation, and nothing else of the family', () => {
    expect(transcriptLinkTarget(`?recording=${encodeURIComponent(REC)}`)).toEqual({ key: REC, conversationId: 'meetconv1' });
    for (const href of [
      `?recording=${encodeURIComponent('recordings/standard/meetconv1/m-1/p-1/capture/composited-video/1.mp4')}`,
      `?recording=${encodeURIComponent('recordings/standard/../x/m-1/p-1/media/composited-video/cat-1.mp4')}`,
      `?recording=${encodeURIComponent('transcripts/standard/meetconv1/m-1.md')}`,
      'https://example.com/?recording=x',
      '?conversation=meetconv1',
    ]) expect(transcriptLinkTarget(href)).toBeNull();
  });

  it('opens through the signed download path for the meeting\'s conversation', async () => {
    mockDownload.mockResolvedValue('https://signed.example/r');
    render(<CollapsibleText isBot content={`- [Recording](?recording=${encodeURIComponent(REC)})`} />);
    fireEvent.click(screen.getByRole('link', { name: 'Recording' }));
    await waitFor(() => expect(mockDownload).toHaveBeenCalledWith(REC, 'meetconv1', '', {}));
  });

  it('resolves false where the server refused to sign it, so the card says so in place, and closes the tab it opened', async () => {
    mockDownload.mockImplementation(() => Promise.reject(new Error('refused')));
    expect(await openTranscript({ key: REC, conversationId: 'meetconv1' })).toBe(false);
    expect(tab.close).toHaveBeenCalled();
    expect(en.meeting.transcriptLink.failed).toBeTruthy();
  });

  it('opens the tab within the click, before signing, and sends it to the signed address once it arrives', async () => {
    let answer: (url: string) => void = () => undefined;
    mockDownload.mockImplementation(() => new Promise<string>((r) => { answer = r; }));
    const opened = openTranscript({ key: REC, conversationId: 'meetconv1' });
    expect(window.open).toHaveBeenCalledWith('about:blank', '_blank');
    expect(tab.opener).toBeNull();
    await waitFor(() => expect(mockDownload).toHaveBeenCalled());
    answer('https://signed.example/late');
    expect(await opened).toBe(true);
    expect(tab.location.href).toBe('https://signed.example/late');
  });

  it('says so in place when the browser blocks the tab, rather than failing silently', async () => {
    vi.mocked(window.open).mockReturnValue(null);
    expect(await openTranscript({ key: REC, conversationId: 'meetconv1' })).toBe(false);
    expect(mockDownload).not.toHaveBeenCalled();
  });
});

describe("a meeting's recording is its hosts' (FR70)", () => {
  const card = `- [Recording](?recording=${encodeURIComponent(REC)})`;
  beforeEach(openTab);

  it('offers a host to view and to download, the download signed to save the file', async () => {
    mockDownload.mockResolvedValue('https://signed.example/x');
    render(<CollapsibleText isBot content={card} meetingFiles={{ hosts: ['host-1'], viewerId: 'host-1' }} />);
    fireEvent.click(screen.getByRole('link', { name: en.meeting.transcriptLink.download }));
    await waitFor(() => expect(mockDownload).toHaveBeenCalledWith(REC, 'meetconv1', '', { disposition: 'attachment' }));
  });

  it('a card naming no host offers the link to every reader, and the server decides who is signed for', () => {
    render(<CollapsibleText isBot content={card} meetingFiles={{ hosts: [], viewerId: 'moderator-3' }} />);
    expect(screen.getByRole('link', { name: 'Recording' })).toBeTruthy();
    expect(screen.queryByText(`(${en.meeting.transcriptLink.hostsOnly})`)).toBeNull();
  });

  it('tells a member who did not host it that it is the hosts\', with no link to follow', () => {
    render(<CollapsibleText isBot content={card} meetingFiles={{ hosts: ['host-1'], viewerId: 'member-2' }} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getAllByText(`(${en.meeting.transcriptLink.hostsOnly})`)).toHaveLength(1);
    expect(mockDownload).not.toHaveBeenCalled();
  });
});
