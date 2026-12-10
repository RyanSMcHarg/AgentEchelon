/**
 * A CALL'S START EMAILS THE ROOM ITS JOIN LINK (`SendStep.join`; integrated edition PLAN, Phase 5).
 *
 * A send that starts a call carries the run's call link (`meeting_link`) as the message's join link, and with `email` the conversation's
 * people are emailed it through the notification bridge, the email's button opening the call. Against a fake Amazon Chime SDK and a fake
 * conversation row, with the integrated edition's own `incident-zoom-call` template, this proves:
 *  - the message carries the join link (`join`, with `ring`), and a room email directive whose button is the join link, its words the
 *    template's `email.subject` and `email.body`, addressed `@humans` so the bridge reads the live membership, with the pinged people
 *    still mentioned;
 *  - the bridge reads the directive back as a `join` link to that URL, and its email's button opens it;
 *  - DENY: a call link that is not of a declared vendor's join-link shape, or names a meeting this conversation does not watch, rides
 *    nothing: no join link, no email;
 *  - DENY: the bridge ignores a `join` link of any other shape, and the email opens the conversation;
 *  - DENY: `join` is declared only on a send to this room that is not its status message or a release, as `{ email?, ring? }`.
 */
const mockDdbSend = jest.fn();
const mockChimeSend = jest.fn();
jest.mock('../../lambda/src/lib/assistant-session', () => {
  const actual = jest.requireActual('../../lambda/src/lib/assistant-session');
  return {
    ...actual,
    sessionDocumentClient: () => ({ send: (...a: unknown[]) => mockDdbSend(...a) }),
    sessionClient: (Ctor: { name: string }) => ({ send: (...a: unknown[]) => (Ctor.name === 'ChimeSDKMessagingClient' ? mockChimeSend(...a) : Promise.resolve({})) }),
    keepingTheTurnsSession: (work: () => Promise<unknown>) => work(),
    speakAsRoutedAssistant: async () => ({}),
  };
});
jest.mock('../../lambda/src/lib/message-template-selection', () => {
  const actual = jest.requireActual('../../lambda/src/lib/message-template-selection');
  const { readFileSync } = jest.requireActual('fs');
  const { join } = jest.requireActual('path');
  const { parseTemplate } = jest.requireActual('../../lambda/src/lib/document-template');
  return {
    ...actual,
    loadNamedTemplate: async (at: { name: string }) => parseTemplate(readFileSync(join(__dirname, '..', '..', '..', 'demo', 'portable-assistants', 'integrated', 'templates', `${at.name}.md`), 'utf8')),
  };
});

process.env.CLASSIFICATION = 'premium';
process.env.CHANNEL_CONTEXT_TABLE = 'ChannelContext';
process.env.CONNECTOR_SENDERS = JSON.stringify({ zoom: { vendor: 'zoom', events: ['create_meeting', 'end_meeting'], function: 'arn:aws:lambda:us-east-1:111122223333:function:zoom-sender:router' } });

import { callJoinLink, sayWorkflowSend } from '../../lambda/src/lib/router/workflow-sends';
import { emailPeople, parseNotifyDirective } from '../../lambda/src/lib/channel-notify';
import { eventWorkflowErrors, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { defaultEmailVoice } from '../../lambda/src/lib/email-copy';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const OPS = `${APP}/bot/ops`;
const JORDAN = `${APP}/user/jordan`;
const PRIYA = `${APP}/user/priya`;
const JOIN = 'https://us02web.zoom.us/j/81234567890?pwd=abc123';

/** The conversation row and the messaging service, as the send reaches them. */
function world(watchedRefs: string[] = ['zoom#81234567890']) {
  const posts: Array<{ content: string; metadata: any }> = [];
  mockDdbSend.mockReset().mockImplementation(async (cmd: any) => {
    if (cmd.constructor.name === 'GetCommand') return { Item: cmd.input.Key.channelArn === ROOM ? { channelArn: ROOM, watchedRefs } : undefined };
    throw new Error(`unexpected ${cmd.constructor.name}`);
  });
  mockChimeSend.mockReset().mockImplementation(async (cmd: any) => {
    const i = cmd.input;
    if (cmd.constructor.name === 'SendChannelMessageCommand') {
      posts.push({ content: decodeURIComponent(i.Content), metadata: JSON.parse(i.Metadata) });
      return { MessageId: `msg-${posts.length}` };
    }
    if (cmd.constructor.name === 'ListChannelMembershipsCommand') {
      return { ChannelMemberships: [{ Member: { Arn: JORDAN, Name: 'Jordan Lee' } }, { Member: { Arn: PRIYA, Name: 'Priya Shah' } }, { Member: { Arn: OPS, Name: 'Ops' } }] };
    }
    throw new Error(`unexpected ${cmd.constructor.name}`);
  });
  return { posts };
}

const send = (values: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  channelArn: ROOM, botArn: OPS, assistant: 'ops-premium', workflow: 'ops-room', event: 'conversation-opened' as never, step: 'tell-call',
  template: 'incident-zoom-call', values, to: [] as string[], runKey: 'run#inc-1#1', transitions: [], ...extra,
});

beforeAll(() => { jest.spyOn(console, 'warn').mockImplementation(() => undefined); jest.spyOn(console, 'error').mockImplementation(() => undefined); });

describe('a call\'s start carries its join link and emails the room', () => {
  it('the message carries the join link with its ring, and a room email whose button is the join link, in the template\'s own words', async () => {
    const w = world();
    expect(await sayWorkflowSend(send({ meeting_link: JOIN }, { join: { email: true, ring: true }, ping: [JORDAN, PRIYA] }))).toBe(true);
    expect(w.posts).toHaveLength(1);
    const { content, metadata } = w.posts[0];
    expect(metadata.join).toEqual({ url: JOIN, ring: true });
    expect(metadata).toMatchObject({
      notify: { email: true }, notifyLink: 'join', notifyJoinUrl: JOIN, notifyConversationId: 'inc-1',
      notifySubject: "The incident's Zoom call is open",
      notifyBody: 'The Zoom call for an incident you are in is open. Join it from the button below, signed in to Zoom.',
    });
    // TO THE ROOM: no target list, so the bridge reads the live membership; the pinged people are still mentioned.
    expect(metadata.notifyTargets).toBeUndefined();
    expect(content.startsWith('@humans @<Jordan Lee|jordan> @<Priya Shah|priya> The incident\'s Zoom call is open: [Join the Zoom call](' + JOIN + ')')).toBe(true);

    // THE BRIDGE READS IT BACK as a join link to that URL, and its email's button opens the call.
    const directive = parseNotifyDirective(JSON.stringify(metadata))!;
    expect(directive).toMatchObject({ link: 'join', joinUrl: JOIN, conversationId: 'inc-1' });
    const sent: Array<{ open?: { url: string; label: string } }> = [];
    await emailPeople({
      personArns: [JORDAN], kind: 'invitation', subject: directive.subject!, bodyText: directive.body!, conversationId: directive.conversationId,
      link: directive.link, joinUrl: directive.joinUrl, appUrl: 'https://chat.example.com', voice: defaultEmailVoice(),
      deps: {
        directory: { contactFor: async () => ({ address: 'jordan@example.com', name: 'Jordan' }) } as never,
        consent: { replyAddress: async () => null, unsubscribeUrl: async () => null } as never,
        send: (async (_to: unknown, content: { open?: { url: string; label: string } }) => { sent.push(content); return { sent: ['jordan@example.com'], failed: [] }; }) as never,
      },
    });
    expect(sent[0].open).toMatchObject({ url: JOIN, label: defaultEmailVoice().copy.joinMeeting });
  });

  it('without `email` the message still carries the join link, and asks for no email', async () => {
    const w = world();
    await sayWorkflowSend(send({ meeting_link: JOIN }, { join: { ring: true } }));
    expect(w.posts[0].metadata.join).toEqual({ url: JOIN, ring: true });
    expect(w.posts[0].metadata.notify).toBeUndefined();
    expect(w.posts[0].content.startsWith('@humans')).toBe(false);
  });

  it('DENY: a call link of another shape, or of a meeting this conversation does not watch, carries no join link and emails nobody', async () => {
    for (const [link, watched] of [
      ['https://evil.example/j/81234567890?pwd=abc123', ['zoom#81234567890']],
      [`${JOIN}&next=https://evil.example`, ['zoom#81234567890']],
      [JOIN, ['zoom#99999999999']],
      [JOIN, []],
    ] as Array<[string, string[]]>) {
      const w = world(watched);
      expect(await sayWorkflowSend(send({ meeting_link: link }, { join: { email: true, ring: true } }))).toBe(true);
      expect(w.posts[0].metadata.join).toBeUndefined();
      expect(w.posts[0].metadata.notify).toBeUndefined();
    }
  });

  it('DENY: a join link of a vendor this router sends through no connector of is not one', async () => {
    world();
    expect(await callJoinLink(ROOM, JOIN, { senders: () => ({}), row: async () => ({ watchedRefs: ['zoom#81234567890'] }) })).toBeUndefined();
    expect(await callJoinLink(ROOM, JOIN, { senders: () => ({ zoom: { vendor: 'zoom' } }), row: async () => ({ watchedRefs: ['zoom#81234567890'] }) })).toBe(JOIN);
    // THE RECORD IS WATCHED UNDER A CONNECTOR OF THE LINK'S OWN VENDOR.
    expect(await callJoinLink(ROOM, JOIN, { senders: () => ({ zoom: { vendor: 'zoom' }, pd: { vendor: 'pagerduty' } }), row: async () => ({ watchedRefs: ['pd#81234567890'] }) })).toBeUndefined();
  });

  it('DENY: the bridge ignores a join link of any other shape, and the email opens the conversation', () => {
    const base = { notify: { email: true }, notifyConversationId: 'inc-1', notifyLink: 'join' };
    for (const url of ['https://evil.example/', 'javascript:alert(1)', `${JOIN} `, undefined]) {
      const d = parseNotifyDirective(JSON.stringify({ ...base, notifyJoinUrl: url }))!;
      expect(d.link).toBeUndefined();
      expect(d.joinUrl).toBeUndefined();
    }
  });
});

describe('DENY: a call\'s start is declared on a room message alone', () => {
  const wf = (s: Record<string, unknown>, on = 'conversation-opened') => ({ on, initial: 'say', states: { say: { send: s, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } } }) as unknown as EventWorkflow;
  const errs = (s: Record<string, unknown>, on?: string) => eventWorkflowErrors('w', wf(s, on)).filter((e) => /\.join/.test(e));
  const ok = { to: 'room', template: 'incident-zoom-call' };
  it('is accepted on a send to the room, as { email?, ring? }', () => {
    expect(errs({ ...ok, join: { email: true, ring: true } })).toEqual([]);
    expect(errs({ ...ok, join: {} })).toEqual([]);
  });
  it('is refused of another shape, to people, in another conversation, on a status message or a release', () => {
    expect(errs({ ...ok, join: { email: 'yes' } })).not.toEqual([]);
    expect(errs({ ...ok, join: { url: JOIN } })).not.toEqual([]);
    expect(errs({ ...ok, join: true })).not.toEqual([]);
    expect(errs({ ...ok, to: 'subject', join: { email: true } })).not.toEqual([]);
    expect(errs({ ...ok, in: 'opener', join: { email: true } })).not.toEqual([]);
    expect(errs({ ...ok, status: 'open', join: { email: true } })).not.toEqual([]);
    expect(errs({ ...ok, release: 'event:text', join: { email: true } }, 'event-received')).not.toEqual([]);
  });
});
