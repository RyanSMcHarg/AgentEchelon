/**
 * A FAILED BOUNDARY PROBE IS PROBED AGAIN (`resolveChannelMetadata`, `channel-lookup.ts`). The router's `DescribeChannel` is the
 * classification boundary's probe: IAM refuses it in a conversation of another classification. A read that failed for another
 * reason (a throttle, a timeout) is not remembered, so the next turn in that channel probes the boundary again.
 *
 * DENY: after one transient failure, a later refusal is still seen as a refusal, never skipped on a remembered empty document.
 */
const send = jest.fn();
jest.mock('../../lambda/src/lib/router/router-env', () => ({
  ...jest.requireActual('../../lambda/src/lib/router/router-env'),
  chimeClient: { send: (cmd: unknown) => send(cmd) },
}));

import { channelReadWasRefused, resolveChannelMetadata } from '../../lambda/src/lib/router/channel-lookup';

const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/other-classification';
const BOT = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/bot/ops';

it('DENY: a throttled probe is not remembered, so the next probe meets the boundary\'s refusal', async () => {
  send.mockRejectedValueOnce(Object.assign(new Error('slow down'), { name: 'ThrottledClientException', $metadata: { httpStatusCode: 429 } }));
  expect(await resolveChannelMetadata(ROOM, BOT)).toEqual({});
  expect(channelReadWasRefused(ROOM)).toBe(false);
  send.mockRejectedValueOnce(Object.assign(new Error('not authorized'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } }));
  await resolveChannelMetadata(ROOM, BOT);
  expect(send).toHaveBeenCalledTimes(2);
  expect(channelReadWasRefused(ROOM)).toBe(true);
});

it('a read that answered is kept for the container\'s warm life', async () => {
  const room = `${ROOM}-own`;
  send.mockResolvedValueOnce({ Channel: { Metadata: JSON.stringify({ createdBy: 'x' }) } });
  expect(await resolveChannelMetadata(room, BOT)).toEqual({ createdBy: 'x' });
  const calls = send.mock.calls.length;
  expect(await resolveChannelMetadata(room, BOT)).toEqual({ createdBy: 'x' });
  expect(send.mock.calls.length).toBe(calls);
});
