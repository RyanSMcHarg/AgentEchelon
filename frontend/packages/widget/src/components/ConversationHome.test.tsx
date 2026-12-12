/**
 * What the panel holds: one conversation with no list for a guest, and the conversation list for a person signed in.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWidget } from '../test/render';
import { ConversationHome } from './ConversationHome';
import type { ConversationProps } from './ConversationView';
import type { WidgetSession } from '../session/widgetSession';
import { categoryOf, isUnread, sectionOrder } from '../messaging/useConversationList';
import { conversationCategories } from '../config';
import type { SocketEvent, SocketListener } from '../messaging/messagingSession';
import en from '../locales/en.json';


const sendMock = vi.fn();
vi.mock('@aws-sdk/client-chime-sdk-messaging', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ChimeSDKMessagingClient: class {
    send = sendMock;
    // The refused-call retry installs itself on the stack; this client answers from sendMock alone.
    middlewareStack = { identify: () => [] as string[], add: () => undefined };
  },
}));

let listener: SocketListener | null = null;
vi.mock('../messaging/messagingSession', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  acquireMessagingSocket: async (args: { listener: SocketListener }) => {
    listener = args.listener;
    return { release: () => undefined, isConnected: () => true };
  },
}));

const arn = (id: string) => `arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/${id}`;
const ME = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/me';
const credentials = async () => ({ accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' });

const person = (consoleRole: WidgetSession['consoleRole'] = null): WidgetSession => ({ kind: 'signed-in', userArn: ME, credentials, consoleRole });

function memberships(rows: Array<{ id: string; name?: string; metadata?: unknown; last?: string; read?: string }>) {
  sendMock.mockImplementation(async () => ({
    ChannelMemberships: rows.map((r) => ({
      ChannelSummary: {
        ChannelArn: arn(r.id),
        Name: r.name ?? r.id,
        Metadata: r.metadata ? JSON.stringify(r.metadata) : undefined,
        LastMessageTimestamp: r.last ? new Date(r.last) : undefined,
      },
      AppInstanceUserMembershipSummary: r.read ? { ReadMarkerTimestamp: new Date(r.read) } : {},
    })),
  }));
}

function Fake({ conversationArn, title, onBack }: ConversationProps) {
  return (
    <div>
      <p>conversation {conversationArn.split('/').pop()}, {title}</p>
      {onBack && <button type="button" onClick={onBack}>back</button>}
    </div>
  );
}

beforeEach(() => {
  // The person API's base, which a deployment's own .env names and CI has none of. Stubbed per test: two tests unstub every env.
  vi.stubEnv('VITE_PERSON_API_URL', 'https://person.example.com');
  sendMock.mockReset();
  listener = null;
});

describe('a session that names one conversation', () => {
  it('shows it directly, with no list', () => {
    renderWidget(<ConversationHome session={{ kind: 'guest', userArn: ME, channelArn: arn('c1'), credentials }} visible Conversation={Fake} />);
    expect(screen.getByText(/conversation c1/)).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(sendMock).not.toHaveBeenCalled();
  });
});

/**
 * A FICTIONAL DEPLOYMENT'S DECLARATION: a "Support" section before the default one, and its internal threads hidden.
 * Core declares none, so these tests stub the build's env the way a deployment's `.env` sets it.
 */
const DECLARED = [
  { id: 'support', match: { field: 'category', equals: 'support' }, label: { en: 'Support' } },
  { id: 'conversations' },
  { id: 'internal', match: { field: 'type', equals: ['internal-thread', 'internal-note'] }, hide: true },
];
const declare = () => vi.stubEnv('VITE_WIDGET_CONVERSATION_CATEGORIES', JSON.stringify(DECLARED));

describe('a signed-in person', () => {
  it('lists conversations by declared category, newest first, with unread marked in text', async () => {
    declare();
    try {
      memberships([
        { id: 'old', name: 'Old', last: '2026-11-01T10:00:00Z', read: '2026-11-02T10:00:00Z' },
        { id: 'new', name: 'New', last: '2026-11-08T10:00:00Z', read: '2026-11-02T10:00:00Z' },
        { id: 'help', name: 'Help', metadata: { category: 'support' }, last: '2026-11-03T10:00:00Z', read: '2026-11-03T10:00:00Z' },
        { id: 'hidden', name: 'Thread', metadata: { type: 'internal-thread' } },
      ]);
      renderWidget(<ConversationHome session={person()} visible Conversation={Fake} />);
      const nav = await screen.findByRole('navigation', { name: en.widget.list.label });
      await waitFor(() => expect(screen.getByRole('button', { name: /New/ })).toBeInTheDocument());
      const names = [...nav.querySelectorAll('.aeaw__list-name')].map((n) => n.textContent);
      expect(names).toEqual(['Help', 'New' + en.widget.list.unread, 'Old']);
      expect(screen.queryByText('Thread')).toBeNull();
      expect(screen.getByRole('button', { name: /Support/ })).toHaveAttribute('aria-expanded', 'true');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('draws every conversation in the one default section when the deployment declares no category', async () => {
    memberships([
      { id: 'a', name: 'Alpha', metadata: { category: 'support' } },
      { id: 'b', name: 'Beta', metadata: { type: 'internal-thread' } },
    ]);
    renderWidget(<ConversationHome session={person()} visible Conversation={Fake} />);
    const nav = await screen.findByRole('navigation', { name: en.widget.list.label });
    await waitFor(() => expect(screen.getByRole('button', { name: /Beta/ })).toBeInTheDocument());
    expect(nav.querySelectorAll('.aeaw__section')).toHaveLength(1);
    expect(screen.getByRole('button', { name: new RegExp(en.widget.list.category.conversations) })).toBeInTheDocument();
  });

  it('collapses a section from its header', async () => {
    const user = userEvent.setup();
    memberships([{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]);
    renderWidget(<ConversationHome session={person()} visible Conversation={Fake} />);
    const header = await screen.findByRole('button', { name: new RegExp(en.widget.list.category.conversations) });
    await user.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Alpha')).toBeNull();
  });

  it('opens a conversation in place and comes back to the list, and clears its unread state', async () => {
    const user = userEvent.setup();
    memberships([
      { id: 'a', name: 'Alpha', last: '2026-11-08T10:00:00Z' },
      { id: 'b', name: 'Beta', last: '2026-11-08T09:00:00Z', read: '2026-11-08T09:30:00Z' },
    ]);
    const onUnreadChange = vi.fn();
    renderWidget(<ConversationHome session={person()} visible Conversation={Fake} onUnreadChange={onUnreadChange} />);
    await user.click(await screen.findByRole('button', { name: /Alpha/ }));
    expect(screen.getByText(/conversation a, Alpha/)).toBeInTheDocument();
    await waitFor(() => expect(onUnreadChange).toHaveBeenLastCalledWith(false));
    await user.click(screen.getByRole('button', { name: 'back' }));
    expect(await screen.findByRole('button', { name: /Alpha/ })).toBeInTheDocument();
  });

  it('opens the only conversation by itself', async () => {
    memberships([{ id: 'only', name: 'Only' }]);
    renderWidget(<ConversationHome session={person()} visible Conversation={Fake} />);
    expect(await screen.findByText(/conversation only, Only/)).toBeInTheDocument();
  });

  it('reads every page of memberships', async () => {
    sendMock.mockImplementationOnce(async () => ({ NextToken: 'p2', ChannelMemberships: [{ ChannelSummary: { ChannelArn: arn('a'), Name: 'Alpha' } }] }));
    sendMock.mockImplementationOnce(async () => ({ ChannelMemberships: [{ ChannelSummary: { ChannelArn: arn('b'), Name: 'Beta' } }] }));
    sendMock.mockImplementation(async () => ({ ChannelMemberships: [{ ChannelSummary: { ChannelArn: arn('a'), Name: 'Alpha' } }, { ChannelSummary: { ChannelArn: arn('b'), Name: 'Beta' } }] }));
    renderWidget(<ConversationHome session={person()} visible Conversation={Fake} />);
    expect(await screen.findByRole('button', { name: /Beta/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Alpha/ })).toBeInTheDocument();
  });

  it('marks a conversation unread and raises the launcher when a message arrives elsewhere', async () => {
    memberships([{ id: 'a', name: 'Alpha', last: '2026-11-01T10:00:00Z', read: '2026-11-02T10:00:00Z' }, { id: 'b', name: 'Beta' }]);
    const onUnreadChange = vi.fn();
    renderWidget(<ConversationHome session={person()} visible Conversation={Fake} onUnreadChange={onUnreadChange} />);
    await screen.findByRole('button', { name: /Alpha/ });
    const event: SocketEvent = { kind: 'message', channelArn: arn('a'), created: true, message: { messageId: 'm', content: 'hi', senderArn: 'arn:other', createdTimestamp: '2026-11-09T10:00:00Z' } };
    await act(async () => listener!.onEvent!(event));
    await waitFor(() => expect(onUnreadChange).toHaveBeenLastCalledWith(true));
    expect(screen.getByRole('button', { name: new RegExp(`Alpha.*${en.widget.list.unread}`) })).toBeInTheDocument();
  });

  it('drops a conversation the person is removed from, and renames one live', async () => {
    memberships([{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]);
    renderWidget(<ConversationHome session={person()} visible Conversation={Fake} />);
    await screen.findByRole('button', { name: /Alpha/ });
    await act(async () => {
      listener!.onEvent!({ kind: 'membership', channelArn: arn('a'), memberArn: ME, added: false });
      listener!.onEvent!({ kind: 'channel-updated', channelArn: arn('b'), name: 'Renamed' });
    });
    expect(screen.queryByRole('button', { name: /Alpha/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Renamed/ })).toBeInTheDocument();
  });

  it('offers no start to a session that carries no sign-in of its own', async () => {
    memberships([]);
    renderWidget(<ConversationHome session={person()} visible Conversation={Fake} />);
    await screen.findByText(en.widget.list.empty);
    expect(screen.queryByRole('button', { name: en.widget.list.start })).toBeNull();
  });

  it('opens the person\'s own conversation by itself when they have none, asked for by their sign-in alone, with nothing to press', async () => {
    memberships([]);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, own: true, conversation: { conversationArn: arn('own-1') } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      renderWidget(<ConversationHome session={{ ...person(), bearer: async () => 'id-token' }} visible Conversation={Fake} />);
      expect(await screen.findByText(/conversation own-1/)).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toMatch(/\/create-conversation$/);
      expect(JSON.parse(String(init.body))).toEqual({ own: true });
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer id-token');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('offers a person no way to start a conversation, and says so when their own cannot be opened', async () => {
    memberships([]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 'NO_OWN_CONVERSATION' }), { status: 404 })));
    try {
      renderWidget(<ConversationHome session={{ ...person(), bearer: async () => 'id-token' }} visible Conversation={Fake} />);
      expect(await screen.findByRole('alert')).toHaveTextContent(en.widget.list.openFailed);
      expect(screen.queryByRole('button', { name: en.widget.list.start })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('asks nothing for a person who already has a conversation', async () => {
    memberships([{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      renderWidget(<ConversationHome session={{ ...person(), bearer: async () => 'id-token' }} visible Conversation={Fake} />);
      await screen.findByRole('button', { name: /Alpha/ });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a start by hand for an administrator whose own conversation could not be opened', async () => {
    memberships([]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    try {
      renderWidget(<ConversationHome session={{ ...person('admins'), bearer: async () => 'id-token' }} visible Conversation={Fake} />);
      expect(await screen.findByRole('button', { name: en.widget.list.start })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows an administrator every membership on a tab of its own, and nobody else', async () => {
    declare();
    try {
      const user = userEvent.setup();
      memberships([{ id: 'a', name: 'Alpha' }, { id: 'h', name: 'Thread', metadata: { type: 'internal-thread' } }, { id: 'b', name: 'Beta' }]);
      const { unmount } = renderWidget(<ConversationHome session={person()} visible Conversation={Fake} />);
      await screen.findByRole('button', { name: /Alpha/ });
      expect(screen.queryByRole('tab')).toBeNull();
      expect(screen.queryByText('Thread')).toBeNull();
      unmount();
      renderWidget(<ConversationHome session={person('admins')} visible Conversation={Fake} />);
      await user.click(await screen.findByRole('tab', { name: en.widget.tabs.all }));
      expect(await screen.findByRole('button', { name: /Thread/ })).toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('opens a conversation the host asks for', async () => {
    memberships([{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]);
    const session = person();
    const { rerenderWidget } = renderWidget(<ConversationHome session={session} visible Conversation={Fake} />);
    await screen.findByRole('button', { name: /Beta/ });
    rerenderWidget(<ConversationHome session={session} visible Conversation={Fake} openRequest={{ conversationArn: arn('b'), nonce: 1 }} />);
    expect(await screen.findByText(/conversation b/)).toBeInTheDocument();
  });
});

describe('the rules', () => {
  it('reads a declared category from metadata and hides what the declaration hides', () => {
    const declared = conversationCategories(JSON.stringify([
      ...DECLARED,
      { id: 'scheduled', match: { field: 'visitAt', present: true }, hide: true },
    ]));
    expect(categoryOf(undefined, declared)).toBe('conversations');
    expect(categoryOf('{"category":"support"}', declared)).toBe('support');
    expect(categoryOf('{"type":"internal-note"}', declared)).toBeNull();
    expect(categoryOf('{"visitAt":"2026-01-01"}', declared)).toBeNull();
    expect(categoryOf('{"archived":true}', declared)).toBeNull();
    expect(sectionOrder(declared)).toEqual(['support', 'conversations']);
    expect(sectionOrder(conversationCategories(JSON.stringify([DECLARED[0]])))).toEqual(['support', 'conversations']);
  });

  it('with nothing declared, every conversation but an archived one is in the default section', () => {
    expect(categoryOf('{"category":"support"}', [])).toBe('conversations');
    expect(categoryOf('{"type":"internal-thread"}', [])).toBe('conversations');
    expect(categoryOf('{"archived":true}', [])).toBeNull();
    expect(sectionOrder([])).toEqual(['conversations']);
  });

  it('drops a declared entry that does not have the declared shape, and keeps the rest', () => {
    expect(conversationCategories('not json')).toEqual([]);
    expect(conversationCategories(JSON.stringify([
      { id: 'Bad Id', match: { field: 'category', equals: 'x' } },
      { id: 'nomatch' },
      { id: 'both', match: { field: 'category', equals: 'x', present: true } },
      { id: 'obj', match: { field: 'category', equals: { a: 1 } } },
      { id: 'ok', match: { field: 'category', equals: 'x' } },
    ])).map((c) => c.id)).toEqual(['ok']);
  });

  it('counts a conversation unread by its marker, and read once opened here', () => {
    const t = (s: string) => new Date(s);
    expect(isUnread({})).toBe(false);
    expect(isUnread({ lastMessageAt: t('2026-11-09T10:00:00Z') })).toBe(true);
    expect(isUnread({ lastMessageAt: t('2026-11-09T10:00:00Z'), readMarkerAt: t('2026-11-09T11:00:00Z') })).toBe(false);
    expect(isUnread({ lastMessageAt: t('2026-11-09T10:00:00Z') }, t('2026-11-09T11:00:00Z').getTime())).toBe(false);
  });
});
