/**
 * The composer: addressing by the shared grammar, drafts per conversation, files, and the length limit.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ChannelMember } from '@ae/shared/types';
import { AttachmentRefused } from '@ae/shared/services/attachments.ts';
import { Composer } from './Composer';
import { renderWidget } from '../test/render';
import en from '../locales/en.json';

const ME = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/me';
const SAM = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/sam-1';
const ATLAS = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/bot/atlas';
const members: ChannelMember[] = [
  { userArn: ME, name: 'Me', isBot: false },
  { userArn: SAM, name: 'Sam', isBot: false },
  { userArn: ATLAS, name: 'Atlas', isBot: true },
];

const box = () => screen.getByLabelText(en.widget.composer.label) as HTMLTextAreaElement;

beforeEach(() => sessionStorage.clear());

describe('sending', () => {
  it('sends on Enter, keeps a new line on Shift+Enter, and clears', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    renderWidget(<Composer onSend={onSend} currentUserArn={ME} members={members} />);
    await user.type(box(), 'one{Shift>}{Enter}{/Shift}two{Enter}');
    expect(onSend).toHaveBeenCalledWith('one\ntwo', undefined);
    expect(box().value).toBe('');
  });

  it('holds back a message over the limit and shows the counter', () => {
    renderWidget(<Composer onSend={vi.fn()} currentUserArn={ME} members={members} />);
    fireEvent.change(box(), { target: { value: 'x'.repeat(3600) } });
    expect(screen.getByText('3600 / 3500')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: en.widget.composer.send })).toBeDisabled();
  });
});

describe('addressing', () => {
  it('opens the member list on @, writes the id token, and sends the mention without a Target', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    renderWidget(<Composer onSend={onSend} currentUserArn={ME} members={members} />);
    await user.type(box(), 'hi @Sa');
    expect(await screen.findByRole('listbox')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(box().value).toBe('hi @<Sam|sam-1> ');
    await user.type(box(), 'please{Enter}');
    expect(onSend).toHaveBeenCalledWith('hi @<Sam|sam-1> please', expect.objectContaining({ targetArn: undefined, mentionArns: [SAM] }));
  });

  it('sets Target for a private address, and only then', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    renderWidget(<Composer onSend={onSend} currentUserArn={ME} members={members} />);
    await user.type(box(), '.Sa');
    await user.keyboard('{Enter}');
    expect(box().value).toBe('.<Sam|sam-1> ');
    await user.type(box(), 'quietly');
    expect(screen.getByText('Private to Sam')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(onSend).toHaveBeenCalledWith('.<Sam|sam-1> quietly', expect.objectContaining({ targetArn: SAM, mentionArns: undefined }));
  });

  it('leaves a sentence that begins with a dot as an ordinary message', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    renderWidget(<Composer onSend={onSend} currentUserArn={ME} members={members} />);
    await user.type(box(), '.env is missing{Enter}');
    expect(onSend).toHaveBeenCalledWith('.env is missing', undefined);
  });

  it('refuses a shape the service cannot deliver, in the reader\'s language', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    renderWidget(<Composer onSend={onSend} currentUserArn={ME} members={[...members, { userArn: 'arn:bot/nova', name: 'Nova', isBot: true }]} />);
    fireEvent.change(box(), { target: { value: '@Atlas @Nova hello' } });
    await user.type(box(), '{Enter}');
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveAttribute('data-code', 'multiple_bots');
  });

  it('sends a message that mentions two people, the way the platform delivers it', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    renderWidget(<Composer onSend={onSend} currentUserArn={ME} members={[...members, { userArn: 'arn:user/kim', name: 'Kim', isBot: false }]} />);
    fireEvent.change(box(), { target: { value: '@Sam @Kim hello' } });
    await user.type(box(), '{Enter}');
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][1].mentionArns).toHaveLength(2);
  });

  it('closes the member list on Escape without closing the panel', async () => {
    const user = userEvent.setup();
    const onKey = vi.fn();
    renderWidget(<div onKeyDown={(e) => e.key === 'Escape' && onKey()}><Composer onSend={vi.fn()} currentUserArn={ME} members={members} /></div>);
    await user.type(box(), '@Sa');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onKey).not.toHaveBeenCalled();
  });

  it('addresses the sticky member, shows who, and clears on request', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onStickyChange = vi.fn();
    renderWidget(<Composer onSend={onSend} currentUserArn={ME} members={members} sticky={members[2]} onStickyChange={onStickyChange} />);
    expect(screen.getByText(en.widget.composer.replyingTo)).toBeInTheDocument();
    await user.type(box(), 'thanks{Enter}');
    expect(onSend.mock.calls[0][0]).toBe('@<Atlas|atlas> thanks');
    await user.click(screen.getByRole('button', { name: en.widget.composer.clearReply }));
    expect(onStickyChange).toHaveBeenCalledWith(null);
  });
});

describe('drafts', () => {
  it('keeps a draft per conversation', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const { rerenderWidget } = renderWidget(<Composer onSend={onSend} draftKey="a" currentUserArn={ME} members={members} />);
    await user.type(box(), 'for a');
    rerenderWidget(<Composer onSend={onSend} draftKey="b" currentUserArn={ME} members={members} />);
    await waitFor(() => expect(box().value).toBe(''));
    rerenderWidget(<Composer onSend={onSend} draftKey="a" currentUserArn={ME} members={members} />);
    await waitFor(() => expect(box().value).toBe('for a'));
  });

  it('survives a remount, and sending clears it', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const { unmount } = renderWidget(<Composer onSend={onSend} draftKey="a" currentUserArn={ME} members={members} />);
    await user.type(box(), 'in progress');
    unmount();
    renderWidget(<Composer onSend={onSend} draftKey="a" currentUserArn={ME} members={members} />);
    expect(box().value).toBe('in progress');
    await user.type(box(), '{Enter}');
    expect(sessionStorage.getItem('ae-widget:draft:a')).toBeNull();
  });
});

describe('files', () => {
  const file = new File(['x'], 'report.pdf', { type: 'application/pdf' });
  const attachment = { fileKey: 'k', name: 'report.pdf', size: 1, type: 'application/pdf' };
  const upload = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file);
  };

  it('offers no attach control where the session cannot attach', () => {
    renderWidget(<Composer onSend={vi.fn()} currentUserArn={ME} members={members} />);
    expect(screen.queryByRole('button', { name: en.widget.composer.attach })).toBeNull();
  });

  it('uploads through the given route and sends the reference beside the text', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    const onUpload = vi.fn(async () => attachment);
    renderWidget(<Composer onSend={onSend} currentUserArn={ME} members={members} onUpload={onUpload} />);
    await upload(user);
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    await user.type(box(), 'see this{Enter}');
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('see this', { attachment }));
    expect(onUpload).toHaveBeenCalledWith(file);
  });

  it('keeps the message when the upload is refused, and says why', async () => {
    const user = userEvent.setup();
    const onSend = vi.fn();
    renderWidget(<Composer onSend={onSend} currentUserArn={ME} members={members} onUpload={async () => { throw new AttachmentRefused('turned_off', 'off'); }} />);
    await upload(user);
    await user.type(box(), 'see this{Enter}');
    expect(await screen.findByRole('alert')).toHaveAttribute('data-code', 'turned_off');
    expect(onSend).not.toHaveBeenCalled();
    expect(box().value).toBe('see this');
  });
});
