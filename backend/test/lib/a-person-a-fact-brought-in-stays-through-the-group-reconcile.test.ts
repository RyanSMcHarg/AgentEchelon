/**
 * A PERSON A CONFIRMED FACT BROUGHT IN STAYS THROUGH THE GROUP RECONCILE (ADR-069 decisions 9 and 10; DESIGN-CONVERSATION-TYPES section 6).
 *
 * The `ops` type takes its members from the `ops` group, and the reconcile keeps each conversation equal to that group. A responder a
 * confirmed PagerDuty fact added (`origin: 'fact'` on a `{ fact: true }` role) need not be in the group. What this proves:
 *  - such a responder is kept while the classification admits them, and is never added by the reconcile;
 *  - DENY: one the classification refuses now is removed, with any moderation;
 *  - DENY: a holding of another origin, or of a role the type does not fill from a fact, keeps nobody;
 *  - a lead is never kept this way: the creator admits a lead only from the membership source (`role-replacement.ts`), so the
 *    group alone keeps them.
 */
import { factHoldersOf } from '../../lambda/src/group-membership-reconcile';
import { reconcileHumans } from '../../lambda/src/lib/membership-reconcile';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const ROOM = `${APP}/channel/inc-1`;
const person = (id: string) => `${APP}/user/${id}`;

function messaging(members: string[], moderators: string[] = []) {
  const calls: string[] = [];
  return {
    calls,
    client: {
      send: async (c: any) => {
        const n = c.constructor.name;
        if (n === 'ListChannelMembershipsCommand') return { ChannelMemberships: members.map((Arn) => ({ Member: { Arn } })) };
        if (n === 'ListChannelModeratorsCommand') return { ChannelModerators: moderators.map((Arn) => ({ Moderator: { Arn } })) };
        calls.push(`${n}:${(c.input.MemberArn ?? c.input.ChannelModeratorArn).split('/').pop()}`);
        return {};
      },
    } as never,
  };
}

describe('the people a fact gave a holding are read from the row as the type declares them', () => {
  it('names each holder of a fact-sourced role whose holding a fact gave', () => {
    const raw = { responder: { vic: { origin: 'fact' }, ann: { origin: 'group' } }, lead: { lea: { origin: 'event' } }, 'on-call:ops': { oli: { origin: 'group' } } };
    expect(factHoldersOf(raw, 'ops', APP)).toEqual([person('vic')]);
  });
  it('DENY: a type with no fact-sourced role keeps nobody', () => {
    expect(factHoldersOf({ responder: { vic: { origin: 'fact' } } }, 'general', APP)).toEqual([]);
  });
});

describe('the reconcile keeps them, and never adds them', () => {
  it('a fact-added responder outside the group stays; a stranger is removed', async () => {
    const m = messaging([person('ann'), person('vic'), person('zed')]);
    const res = await reconcileHumans({ messaging: m.client, channelArn: ROOM, bearer: 'bot', allowed: new Set([person('ann')]), keep: new Set([person('vic')]), moderators: 'revoke-only' });
    expect(res.removed).toEqual([person('zed')]);
    expect(m.calls).toEqual(['DeleteChannelMembershipCommand:zed']);
  });
  it('a kept person who left is not added back', async () => {
    const m = messaging([person('ann')]);
    const res = await reconcileHumans({ messaging: m.client, channelArn: ROOM, bearer: 'bot', allowed: new Set([person('ann')]), keep: new Set([person('vic')]), moderators: 'revoke-only' });
    expect(res.added).toEqual([]);
  });
  it('DENY: one the classification no longer admits is not kept, and loses membership and moderation', async () => {
    const m = messaging([person('ann'), person('vic')], [person('vic')]);
    const res = await reconcileHumans({ messaging: m.client, channelArn: ROOM, bearer: 'bot', allowed: new Set([person('ann')]), keep: new Set(), moderators: 'revoke-only' });
    expect(res.removed).toEqual([person('vic')]);
    expect(res.moderatorsRemoved).toEqual([person('vic')]);
  });
  it('DENY: a kept person is never a moderator by being kept', async () => {
    const m = messaging([person('vic')], [person('vic')]);
    const res = await reconcileHumans({ messaging: m.client, channelArn: ROOM, bearer: 'bot', allowed: new Set(), keep: new Set([person('vic')]), moderators: 'revoke-only' });
    expect(res.removed).toEqual([]);
    expect(res.moderatorsRemoved).toEqual([person('vic')]);
  });
});
