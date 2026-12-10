/**
 * A PHOTO IS ASKED OF ONE PERSON (`SendStep.asks`; the field-service demo's still request).
 *
 * A send that asks its addressee for a photo carries `asks: 'photo'` in its Metadata, which their surface reads as an offer of the
 * camera beside the message (`photoAskFromMetadata` in the chat app). Against a fake Amazon Chime SDK, with the demo's own
 * `still-requested` template, this proves:
 *  - a send to one person carries the ask, on a message targeted to that person;
 *  - DENY: a send to the room carries no ask, whatever the step says;
 *  - DENY: `asks` is declared only as `photo`, on a send to people, never the room, a status message, a release, or another conversation.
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
    loadNamedTemplate: async (at: { name: string }) => parseTemplate(readFileSync(join(__dirname, '..', '..', '..', 'demo', 'field-service', 'templates', `${at.name}.md`), 'utf8')),
  };
});


process.env.CLASSIFICATION = 'field';
process.env.CHANNEL_CONTEXT_TABLE = 'ChannelContext';

import { callJoinLink, sayWorkflowSend } from '../../lambda/src/lib/router/workflow-sends';
import { emailPeople, parseNotifyDirective } from '../../lambda/src/lib/channel-notify';
import { eventWorkflowErrors, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { defaultEmailVoice } from '../../lambda/src/lib/email-copy';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/ws-1`;
const OPS = `${APP}/bot/field-tech`;
const JORDAN = `${APP}/user/jordan`;
const PRIYA = `${APP}/user/priya`;

/** The conversation row and the messaging service, as the send reaches them. */
function world(watchedRefs: string[] = []) {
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

const send = (to: string[], extra: Record<string, unknown> = {}) => ({
  channelArn: ROOM, botArn: OPS, assistant: 'field-tech', workflow: 'still', event: 'intent' as never, step: 'ask-still',
  template: 'still-requested', values: {}, to, runKey: 'run#ws-1#1', transitions: [], ...extra,
});

beforeAll(() => { jest.spyOn(console, 'warn').mockImplementation(() => undefined); jest.spyOn(console, 'error').mockImplementation(() => undefined); });

describe('a photo asked of one person', () => {
  it('rides the message targeted to that person', async () => {
    const w = world();
    expect(await sayWorkflowSend(send([JORDAN], { asks: 'photo' }))).toBe(true);
    expect(w.posts).toHaveLength(1);
    expect(w.posts[0].metadata.asks).toBe('photo');
    const target = mockChimeSend.mock.calls.find(([c]) => c.constructor.name === 'SendChannelMessageCommand')![0].input.Target;
    expect(target).toEqual([{ MemberArn: JORDAN }]);
  });

  it('DENY: a send to the room carries no ask', async () => {
    const w = world();
    expect(await sayWorkflowSend(send([], { asks: 'photo' }))).toBe(true);
    expect(w.posts[0].metadata.asks).toBeUndefined();
  });
});

describe('DENY: a photo is asked of people alone', () => {
  const wf = (s: Record<string, unknown>, on = 'conversation-opened') => ({ on, initial: 'say', states: { say: { send: s, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } } }) as unknown as EventWorkflow;
  const errs = (s: Record<string, unknown>, on?: string) => eventWorkflowErrors('w', wf(s, on)).filter((e) => /.asks/.test(e));
  const ok = { to: 'subject', template: 'still-requested' };
  it('is accepted on a send to a person, as photo', () => {
    expect(errs({ ...ok, asks: 'photo' })).toEqual([]);
  });
  it('is refused of another value, to the room, in another conversation, or on a status message', () => {
    expect(errs({ ...ok, asks: 'video' })).not.toEqual([]);
    expect(errs({ ...ok, asks: true })).not.toEqual([]);
    expect(errs({ ...ok, to: 'room', asks: 'photo' })).not.toEqual([]);
    expect(errs({ ...ok, in: 'opener', asks: 'photo' })).not.toEqual([]);
    expect(errs({ ...ok, to: 'room', status: 'open', asks: 'photo' })).not.toEqual([]);
  });
});
