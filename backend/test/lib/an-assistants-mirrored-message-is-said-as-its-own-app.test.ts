/**
 * AN ASSISTANT'S MIRRORED MESSAGE IS SAID AS ITS OWN APP (`mirrorDeps.appFor`). A bot is an Amazon Chime SDK identity resource, so
 * its `assistant` tag is read through the identity client, and the app the connector declares for that assistant says its message.
 * A person's message is said as the platform's app.
 *
 * DENY: a tag read that fails is never kept as "no assistant": it throws, so the message is delivered again, and the next message
 * from that bot reads the tag again. The messaging client is never asked for a bot's tags.
 */
import { mirrorDeps, type SurfaceMirrorConfig } from '../../lambda/src/lib/client-surface/mirror-on-delivery';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const config: SurfaceMirrorConfig = {
  channelContextParameter: '/p', identitiesTable: 'Identities', grantsTablePrefix: 'grants-',
  connectors: [{ connectorId: 'slack', vendor: 'slack', classification: 'standard', teamIds: ['T1'], sender: 's', assistants: { ops: 'A0OPS' }, platformAppId: 'A0PLATFORM' }],
};
const binding = { connectorId: 'slack', teamId: 'T1', channelId: 'C1' } as never;
const none = { send: async () => ({}) };

function deps(identity: { send: jest.Mock }, chime = { send: jest.fn(async () => ({})) }) {
  return { d: mirrorDeps(config, { doc: none, ssm: none, lambda: none, chime, identity }, () => undefined), chime };
}

it('an assistant\'s bot speaks as the app its connector declares for that assistant, read through the identity client', async () => {
  const identity = { send: jest.fn(async (cmd: { constructor: { name: string }; input: { ResourceARN: string } }) => {
    expect(cmd.constructor.name).toBe('ListTagsForResourceCommand');
    return { Tags: [{ Key: 'assistant', Value: 'ops' }] };
  }) };
  const { d, chime } = deps(identity as never);
  expect(await d.appFor!(binding, `${APP}/bot/ops-one`)).toBe('A0OPS');
  expect(chime.send).not.toHaveBeenCalled();
});

it('a person\'s message speaks as the platform\'s app, with no tag read', async () => {
  const identity = { send: jest.fn() };
  const { d } = deps(identity);
  expect(await d.appFor!(binding, `${APP}/user/p1`)).toBe('A0PLATFORM');
  expect(identity.send).not.toHaveBeenCalled();
});

it('DENY: a failed tag read throws and is not kept, so the next message from that bot reads it again', async () => {
  const identity = { send: jest.fn().mockRejectedValueOnce(Object.assign(new Error('slow down'), { name: 'ThrottledClientException' })).mockResolvedValue({ Tags: [{ Key: 'assistant', Value: 'ops' }] }) };
  const { d } = deps(identity);
  await expect(d.appFor!(binding, `${APP}/bot/ops-two`)).rejects.toThrow();
  expect(await d.appFor!(binding, `${APP}/bot/ops-two`)).toBe('A0OPS');
  expect(identity.send).toHaveBeenCalledTimes(2);
});
