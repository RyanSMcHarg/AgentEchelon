/**
 * A CONVERSATION THAT RELAYS HOLDS ITS RELAY (tenet D1, `lambda/src/lib/relayed-message.ts`).
 *
 * What a person says elsewhere (an email reply, a text, a call's lines) is posted by the classification's relay, attributed to
 * them in metadata, and the Amazon Chime SDK requires the relay to be a member. What this pins:
 *  - a type declares the transports it relays (`relays`), and synth refuses a transport the relay does not carry, or a meeting
 *    transcript that relays anything;
 *  - a conversation of a type that relays is created with its classification's relay as a member, by the service admin, and the
 *    relay is no moderator; a type that relays nothing has no relay;
 *  - a reader takes a relayed message only from the relay of the conversation's own classification with the marker: a member's
 *    message carrying the same metadata, or another classification's relay, is not one.
 */
// A deployment that carries email replies, texts and calls, as synth tells each of its functions (`RELAYED_TRANSPORTS`).
process.env.RELAYED_TRANSPORTS = 'email:turn,sms:turn,call:record';
const mockSent: Array<{ name: string; input: any }> = [];
jest.mock('../../lambda/src/lib/channel-context-client', () => ({
  ...jest.requireActual('../../lambda/src/lib/channel-context-client'),
  putChannelContext: async () => undefined,
  getChannelContext: async () => null,
  readChannelContext: async () => null,
}));

import { CONVERSATION_TYPES, relayDeclarationErrors, relaysOf } from '../../lib/config/conversation-types';
import { createConversationForPerson, useChannelCreationMessagingClient } from '../../lambda/src/lib/channel-creation';
import { readRelayedMessage, relayedMetadata } from '../../lambda/src/lib/relayed-message';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ADMIN = `${APP}/user/service-admin`;
const USER = `${APP}/user/0192f0e0-0000-7000-8000-000000000001`;
const BOT = `${APP}/bot/assistant-premium`;
const RELAY = `${APP}/user/ae-transcriber-premium`;

describe('a type declares what it relays', () => {
  it('the ordinary conversation relays email replies, a visit relays texts and calls too, and a transcript relays nothing', () => {
    expect(relaysOf('general')).toEqual(['email']);
    expect(relaysOf('service-visit')).toEqual(['email', 'sms', 'call']);
    expect(relaysOf('meeting-transcript')).toEqual([]);
    expect(relaysOf('guest-visitor')).toEqual([]);
    expect(relayDeclarationErrors(CONVERSATION_TYPES)).toEqual([]);
  });

  it('synth refuses a transport the relay does not carry, and a transcript that relays', () => {
    const errors = relayDeclarationErrors({
      a: { ...CONVERSATION_TYPES.general, relays: ['fax' as never] },
      b: { ...CONVERSATION_TYPES['meeting-transcript'], relays: ['email'] },
    });
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/"a": relays names "fax"/);
    expect(errors[1]).toMatch(/"b": a meeting transcript/);
  });
});

describe('a conversation of a type that relays is created with its relay', () => {
  beforeAll(() => {
    useChannelCreationMessagingClient({
      send: async (cmd: any) => {
        mockSent.push({ name: cmd.constructor.name, input: cmd.input });
        if (cmd.constructor.name === 'CreateChannelCommand') return { ChannelArn: `${APP}/channel/${cmd.input.ChannelId}` };
        return {};
      },
    } as never);
  });

  it('the relay is added by the service admin, as a member and never a moderator', async () => {
    const spies = [jest.spyOn(console, 'log').mockImplementation(() => undefined), jest.spyOn(console, 'warn').mockImplementation(() => undefined)];
    mockSent.length = 0;
    await createConversationForPerson({
      appInstanceArn: APP, botArn: BOT, userArn: USER, classification: 'premium', title: 'Hello', modelId: 'm', channelFlowArn: '', creatorBearerArn: ADMIN,
    } as never).catch(() => undefined);
    spies.forEach((s) => s.mockRestore());
    const relayAdds = mockSent.filter((c) => c.name === 'CreateChannelMembershipCommand' && c.input.MemberArn === RELAY);
    expect(relayAdds).toHaveLength(1);
    expect(relayAdds[0].input).toMatchObject({ Type: 'DEFAULT', ChimeBearer: ADMIN });
    expect(mockSent.some((c) => c.name === 'CreateChannelModeratorCommand' && c.input.ChannelModeratorArn === RELAY)).toBe(false);
    // The hint the client shows its call button from names what the deployment carries of what the type may relay.
    const created = mockSent.find((c) => c.name === 'CreateChannelCommand');
    expect(JSON.parse(created!.input.Metadata).relays).toEqual(['email']);
    expect(JSON.parse(created!.input.Metadata).escalation).toBeUndefined();
  });

  it('DENY: in a deployment that carries no transport, no relay is added and no relayed transport is hinted', async () => {
    const carried = process.env.RELAYED_TRANSPORTS;
    delete process.env.RELAYED_TRANSPORTS;
    const spies = [jest.spyOn(console, 'log').mockImplementation(() => undefined), jest.spyOn(console, 'warn').mockImplementation(() => undefined)];
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      mockSent.length = 0;
      await createConversationForPerson({
        appInstanceArn: APP, botArn: BOT, userArn: USER, classification: 'premium', title: 'Hello', modelId: 'm', channelFlowArn: '', creatorBearerArn: ADMIN,
      } as never).catch(() => undefined);
      expect(mockSent.some((c) => c.name === 'CreateChannelMembershipCommand' && c.input.MemberArn === RELAY)).toBe(false);
      const created = mockSent.find((c) => c.name === 'CreateChannelCommand');
      expect(JSON.parse(created!.input.Metadata).relays).toBeUndefined();
      expect(errors.mock.calls.some((c) => String(c[0]).includes('relay'))).toBe(false);
    } finally {
      [...spies, errors].forEach((s) => s.mockRestore());
      process.env.RELAYED_TRANSPORTS = carried;
    }
  });
});

describe('a reader takes a relayed message only from the relay of the conversation\'s own classification', () => {
  const meta = relayedMetadata('0192f0e0-0000-7000-8000-000000000001', 'email');
  it('from the relay with the marker, under the member it names and how it arrived', () => {
    expect(readRelayedMessage({ Sender: { Arn: RELAY }, Content: encodeURIComponent('Thursday works.'), Metadata: meta }, 'premium'))
      .toEqual({ speaker: '0192f0e0-0000-7000-8000-000000000001', via: 'email', text: 'Thursday works.', assurance: 'relayed' });
  });
  it('DENY: a member imitating the marker, another classification\'s relay, or an unknown transport', () => {
    expect(readRelayedMessage({ Sender: { Arn: USER }, Content: 'x', Metadata: meta }, 'premium')).toBeNull();
    expect(readRelayedMessage({ Sender: { Arn: `${APP}/user/ae-transcriber-basic` }, Content: 'x', Metadata: meta }, 'premium')).toBeNull();
    expect(readRelayedMessage({ Sender: { Arn: RELAY }, Content: 'x', Metadata: JSON.stringify({ relayed: { speaker: 'p', via: 'fax' } }) }, 'premium')).toBeNull();
    expect(() => relayedMetadata('p', 'fax' as never)).toThrow();
  });
});
