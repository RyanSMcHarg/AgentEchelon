/**
 * A SURFACE MEMBER NO LONGER ADMITTED RECEIVES NOTHING. The mirror applies the rule the person vend applies to a joiner: a member of
 * the conversation is kept in its surface channel, invited to it, and sent a targeted copy only while their account is active and
 * their clearance reaches the conversation's classification now (`admitPerson`, `MirrorDeps.admits`).
 *
 * - DENY: a member de-cleared or disabled while still a conversation member is removed from the channel and nothing is mirrored on
 *   that message; they are never invited back, and a targeted message addressed to them reaches nobody.
 * - DENY: a member whose admission cannot be read is not removed and not told: nothing is mirrored on that message.
 * - An admitted member is kept and invited, as before.
 * - The deployed mirror reads admission for every binding (`mirrorDeps` provides `admits`).
 */
import { mirrorMessage, type MirrorDeps, type MirroredMessage, type SurfaceBinding, type SurfaceCall, type SurfaceSelf } from '../../lambda/src/lib/client-surface/surface';
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { mirrorDeps } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { admitPerson } from '../../lambda/src/lib/connector-participants';
import { memoryRefs } from './surface-refs-fixture';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const SAM = `${APP}/user/person-sam`;
const B: SurfaceBinding & SurfaceSelf = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APPBOT'] };
type Admission = 'admitted' | 'refused' | 'undetermined';

function world(o: { channel: string[]; members: string[]; links: Record<string, string>; admission: Record<string, Admission> }) {
  const calls: SurfaceCall[] = [];
  let channel = [...o.channel];
  const deps: MirrorDeps = {
    bindingsOf: async () => [B],
    conversationMembers: async () => o.members,
    personOf: async (_b, user) => Object.entries(o.links).find(([, u]) => u === user)?.[0] ?? null,
    accountOf: async (_b, person) => o.links[person] ?? null,
    admits: async (_b, person) => o.admission[person] ?? 'refused',
    call: async (_b, call) => {
      calls.push(call);
      if (call.op === 'members') return { ok: true, members: [...channel] };
      if (call.op === 'remove') channel = channel.filter((u) => u !== call.user);
      if (call.op === 'invite') channel.push(call.user);
      if (call.op === 'private-thread') return { ok: true, messageRef: '1800000000.000001', channel: 'D' + call.user.slice(1) };
      return { ok: true, messageRef: '1800000000.000100' };
    },
    refs: memoryRefs(),
    textOf: async () => null,
    cameFromSurface: async () => false,
  };
  return { deps, calls, channel: () => channel };
}
const msg = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({
  event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', senderArn: `${APP}/bot/ops`, text: 'The rollback is done.', targets: [], ...over,
});
const said = (calls: SurfaceCall[]) => calls.filter((c) => c.op === 'post' || c.op === 'private-thread' || c.op === 'ephemeral' || c.op === 'card');
const links = { [JORDAN]: 'U0JORDAN', [SAM]: 'U0SAM' };

describe('the mirror admits a member by the vend\'s joiner rule', () => {
  it('DENY: a member no longer admitted is removed, and nothing is mirrored on that message', async () => {
    const w = world({ channel: ['U0APPBOT', 'U0JORDAN', 'U0SAM'], members: [JORDAN, SAM], links, admission: { [JORDAN]: 'admitted', [SAM]: 'refused' } });
    const out = await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    expect(out[0].mirrored).toBe('refused');
    expect(said(w.calls)).toEqual([]);
    expect(w.calls).toContainEqual({ op: 'remove', channel: 'C0INCIDENT', user: 'U0SAM' });
  });

  it('DENY: a member no longer admitted is never invited back', async () => {
    const w = world({ channel: ['U0APPBOT', 'U0JORDAN'], members: [JORDAN, SAM], links, admission: { [JORDAN]: 'admitted', [SAM]: 'refused' } });
    expect((await mirrorMessage(msg(), CLIENT_SURFACES, w.deps))[0].mirrored).toBe('post');
    expect(w.calls.filter((c) => c.op === 'invite')).toEqual([]);
    expect(w.channel()).not.toContain('U0SAM');
  });

  it('DENY: a targeted message to a member no longer admitted reaches nobody', async () => {
    const w = world({ channel: ['U0APPBOT', 'U0JORDAN'], members: [JORDAN, SAM], links, admission: { [JORDAN]: 'admitted', [SAM]: 'refused' } });
    await mirrorMessage(msg({ targets: [SAM] }), CLIENT_SURFACES, w.deps);
    expect(said(w.calls)).toEqual([]);
  });

  // L8: A MIRROR WIRED WITHOUT THE RULE ADMITS NOBODY. Membership alone never keeps, invites or tells a member.
  it('DENY: a mirror with no admission rule keeps, invites and tells nobody on membership alone', async () => {
    const w = world({ channel: ['U0APPBOT', 'U0JORDAN'], members: [JORDAN, SAM], links, admission: {} });
    const { admits: _dropped, ...withoutRule } = w.deps;
    const out = await mirrorMessage(msg({ targets: [JORDAN] }), CLIENT_SURFACES, withoutRule as MirrorDeps);
    expect(['refused', 'nothing']).toContain(out[0].mirrored);
    expect(said(w.calls)).toEqual([]);
    expect(w.calls.filter((c) => c.op === 'invite' || c.op === 'remove')).toEqual([]);
  });

  it('DENY: a member whose admission cannot be read is neither removed nor told, and nothing is mirrored', async () => {
    const w = world({ channel: ['U0APPBOT', 'U0JORDAN', 'U0SAM'], members: [JORDAN, SAM], links, admission: { [JORDAN]: 'admitted', [SAM]: 'undetermined' } });
    const out = await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    expect(out[0].mirrored).toBe('refused');
    expect(said(w.calls)).toEqual([]);
    expect(w.calls.filter((c) => c.op === 'remove')).toEqual([]);
  });

  it('an admitted member is kept and a missing one invited', async () => {
    const w = world({ channel: ['U0APPBOT', 'U0JORDAN'], members: [JORDAN, SAM], links, admission: { [JORDAN]: 'admitted', [SAM]: 'admitted' } });
    expect((await mirrorMessage(msg(), CLIENT_SURFACES, w.deps))[0].mirrored).toBe('post');
    expect(w.calls).toContainEqual({ op: 'invite', channel: 'C0INCIDENT', user: 'U0SAM' });
  });
});

describe('a member\'s admission', () => {
  const subjectsOf = async () => [{ issuer: 'deployment', subject: 's-1' }];
  const directory = (account: 'active' | 'disabled', clearance: unknown) => ({
    accountState: async () => account, clearanceOf: async () => clearance,
  }) as never;

  it('is admitted while the account is active and the clearance reaches the classification', async () => {
    expect(await admitPerson(SAM, 'standard', { directory: directory('active', { state: 'held', token: 'premium' }), subjectsOf })).toBe('admitted');
  });

  it('DENY: is refused once the account is disabled, or the clearance no longer reaches the classification', async () => {
    expect(await admitPerson(SAM, 'standard', { directory: directory('disabled', { state: 'held', token: 'premium' }), subjectsOf })).toBe('refused');
    expect(await admitPerson(SAM, 'premium', { directory: directory('active', { state: 'held', token: 'basic' }), subjectsOf })).toBe('refused');
  });

  it('is undetermined, never admitted, where it cannot be read', async () => {
    const failing = { accountState: async () => { throw new Error('throttled'); }, clearanceOf: async () => ({ state: 'held', token: 'premium' }) } as never;
    expect(await admitPerson(SAM, 'standard', { directory: failing, subjectsOf })).toBe('undetermined');
  });

  it('the deployed mirror reads it for every binding', () => {
    const none = { send: async () => ({}) };
    const d = mirrorDeps({ channelContextParameter: '/p', identitiesTable: 'I', grantsTablePrefix: 'g-', connectors: [] }, { doc: none, ssm: none, lambda: none, chime: none }, () => undefined);
    expect(typeof d.admits).toBe('function');
  });
});
