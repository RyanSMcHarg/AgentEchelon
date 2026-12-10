/**
 * A RELAYED MESSAGE'S CONVERSATION CLASSIFICATION IS READ THROUGH ONE CLIENT (`notify-on-delivery.ts`): the notification bridge
 * checks a relay's classification against the conversation's tag on every relayed record, through one Amazon Chime SDK messaging
 * client the function keeps, as its other clients are kept.
 */
const made: unknown[] = [];
jest.mock('../../lambda/src/lib/chime/clients', () => ({
  ...jest.requireActual('../../lambda/src/lib/chime/clients'),
  chimeMessagingClient: jest.fn(() => { const c = { send: jest.fn() }; made.push(c); return c; }),
}));
const readWith: unknown[] = [];
jest.mock('../../lambda/src/lib/email-clearance', () => ({
  ...jest.requireActual('../../lambda/src/lib/email-clearance'),
  conversationClassificationOf: jest.fn(async (client: unknown) => { readWith.push(client); return 'standard'; }),
}));

import { relayClassificationCheck } from '../../lambda/src/lib/notify-on-delivery';

it('reads every relayed record\'s classification through the one client the function keeps', async () => {
  const room = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai/channel/room-1';
  expect(await relayClassificationCheck(room)).toBe('standard');
  expect(await relayClassificationCheck(room)).toBe('standard');
  expect(await relayClassificationCheck(room)).toBe('standard');
  expect(made).toHaveLength(1);
  expect(readWith).toEqual([made[0], made[0], made[0]]);
});
