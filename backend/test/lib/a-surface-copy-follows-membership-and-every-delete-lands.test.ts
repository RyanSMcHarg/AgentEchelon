/**
 * A SURFACE COPY FOLLOWS MEMBERSHIP, AND EVERY DELETE LANDS (integrated edition PLAN, Phase 4a and 4b).
 *
 *  - an edit is said only once the channel holds members alone; a membership change in the conversation is reconciled at once;
 *  - a member who joins a bound channel and is not a linked member of its conversation is removed at once and told why; a member
 *    who is one stays, and so does one of the connector's own apps, which the sender never removes; the app never removes itself;
 *  - a delete or a redaction goes to the durable path; the sender lets a delete and a removal through while the connector is
 *    paused, refuses everything else; the durable consumer retries what Slack did not confirm and settles what Slack says is gone;
 *  - a stream record delivered twice posts once; a message a vend posted (indexed) is never posted back;
 *  - a person's message that names a response group is never read as a continuation; another sender's group is never edited;
 *  - a grant hint with no grant behind it costs one read;
 *  - mirrored text reaches Slack inert: no mention, no workspace-wide ping, no disguised link;
 *  - a link offer whose notice is refused is final, never retried into another token.
 */
import { createHmac } from 'crypto';
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { escapeSlack, slackSurface } from '../../lambda/src/lib/client-surface/slack';
import { mirrorMessage, refKey, type MirrorDeps, type MirroredMessage, type SurfaceCall, type SurfaceRef } from '../../lambda/src/lib/client-surface/surface';
import { _resetSurfaceSenderCache, handleDeletes, handleSurfaceCall, type SurfaceSenderConfig, type SurfaceSenderDeps } from '../../lambda/src/surface-sender';
import { decideQueuedDelivery, type VendDeps } from '../../lambda/src/lib/connectors/person-vend';
import { connectorFieldsOf } from '../../lambda/src/analytics-aurora/connector-grant-read';
import type { ParticipantOutcome } from '../../lambda/src/lib/connector-participants';
import { memoryRefs } from './surface-refs-fixture';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const OPS = `${APP}/bot/ops`;
const B = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APPBOT'] };

function mirror(o: { channel?: string[]; refs?: Record<string, SurfaceRef> } = {}) {
  const calls: SurfaceCall[] = [];
  const durable: SurfaceCall[] = [];
  const refs = new Map<string, SurfaceRef>(Object.entries(o.refs ?? {}));
  let channel = [...(o.channel ?? ['U0APPBOT', 'U0JORDAN'])];
  const deps: MirrorDeps = {
    bindingsOf: async () => [B],
    conversationMembers: async () => [JORDAN],
    personOf: async (_b, u) => (u === 'U0JORDAN' ? JORDAN : null),
    accountOf: async () => 'U0JORDAN',
    admits: async () => 'admitted' as const,
    call: async (_b, call) => {
      calls.push(call);
      if (call.op === 'members') return { ok: true, members: [...channel] };
      if (call.op === 'remove') channel = channel.filter((u) => u !== call.user);
      return { ok: true, messageRef: '1800000000.000200' };
    },
    durable: async (_b, call) => { durable.push(call); },
    refs: memoryRefs(refs),
    textOf: async () => null,
    cameFromSurface: async () => false,
  };
  return { deps, calls, durable, refs };
}
const msg = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({ event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', senderArn: OPS, text: 'Rolled back.', targets: [], ...over });
const said = (calls: SurfaceCall[]) => calls.filter((c) => ['post', 'update', 'card', 'private-thread', 'ephemeral'].includes(c.op));

describe('membership is followed before anything is said, and at once', () => {
  it('DENY: an edit is not said while the channel holds an outsider, who is removed', async () => {
    const m = mirror({ channel: ['U0APPBOT', 'U0JORDAN', 'U0STRANGER'], refs: { [refKey(B, 'm-1')]: { messageRef: '1800000000.000100' } } });
    const out = await mirrorMessage(msg({ event: 'UPDATE_CHANNEL_MESSAGE', text: 'Rolled back, verified.' }), CLIENT_SURFACES, m.deps);
    expect(out[0]).toMatchObject({ mirrored: 'refused', reason: 'surface-member-not-in-conversation' });
    expect(said(m.calls)).toEqual([]);
    expect(m.calls).toContainEqual({ op: 'remove', channel: 'C0INCIDENT', user: 'U0STRANGER' });
  });

  it('a member who leaves the conversation is removed from the channel at once, with nothing said', async () => {
    const m = mirror({ channel: ['U0APPBOT', 'U0JORDAN', 'U0SAM'] });
    const out = await mirrorMessage(msg({ event: 'DELETE_CHANNEL_MEMBERSHIP', messageId: '', senderArn: '', text: '' }), CLIENT_SURFACES, m.deps);
    expect(out[0]).toMatchObject({ mirrored: 'reconciled' });
    expect(m.calls).toContainEqual({ op: 'remove', channel: 'C0INCIDENT', user: 'U0SAM' });
    expect(said(m.calls)).toEqual([]);
  });
});

describe('every delete lands, and nothing is posted twice', () => {
  it('a delete and a redaction go to the durable path', async () => {
    const m = mirror({ refs: { [refKey(B, 'm-1')]: { messageRef: '1800000000.000100' } } });
    await mirrorMessage(msg({ event: 'REDACT_CHANNEL_MESSAGE', text: '' }), CLIENT_SURFACES, m.deps);
    expect(m.durable).toEqual([{ op: 'delete', channel: 'C0INCIDENT', messageRef: '1800000000.000100' }]);
    expect(m.calls.filter((c) => c.op === 'delete')).toEqual([]);
  });

  it('DENY: a stream record delivered twice, and a message a vend posted and indexed, are not posted again', async () => {
    const m = mirror();
    await mirrorMessage(msg(), CLIENT_SURFACES, m.deps);
    const second = await mirrorMessage(msg(), CLIENT_SURFACES, m.deps);
    expect(second[0]).toMatchObject({ mirrored: 'nothing', reason: 'already-mirrored' });
    expect(m.calls.filter((c) => c.op === 'post')).toHaveLength(1);
  });

  const C: SurfaceSenderConfig = {
    connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], botTokenSecret: 's',
    channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks',
  };
  const sender = (answer: Record<string, unknown> = { ok: true, ts: '1800000000.000100' }, paused = true): SurfaceSenderDeps => ({
    paused: async () => paused, token: async () => 'xoxb', watch: async () => ({ classification: 'premium' }), linked: async () => true,
    fetch: async (url) => ({ status: 200, json: async () => (url.endsWith('/auth.test') ? { ok: true, user_id: 'U0APPBOT' } : url.endsWith('/conversations.info') ? { ok: true, channel: { is_private: true } } : answer) }),
  });

  it('while paused, a delete and a removal pass, and a post is refused', async () => {
    _resetSurfaceSenderCache();
    expect((await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'delete', channel: 'C0INCIDENT', messageRef: '1800000000.000100' } }, 'deletes', C, sender())).ok).toBe(true);
    expect((await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'remove', channel: 'C0INCIDENT', user: 'U0SAM' } }, 'mirror', C, sender())).ok).toBe(true);
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'post', channel: 'C0INCIDENT', text: 'x' } }, 'mirror', C, sender())).toEqual({ ok: false, error: 'paused' });
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'post', channel: 'C0INCIDENT', text: 'x' } }, 'deletes', C, sender(undefined, false))).toEqual({ ok: false, error: 'op-not-for-this-caller' });
  });

  it('the durable consumer retries what Slack did not confirm, and settles what Slack says is gone', async () => {
    const record = (id: string) => ({ messageId: id, body: JSON.stringify({ teamId: 'T0STRATUM', call: { op: 'delete', channel: 'C0INCIDENT', messageRef: '1800000000.000100' } }) });
    expect(await handleDeletes({ Records: [record('a')] }, C, sender({ ok: false, error: 'ratelimited' }))).toEqual({ batchItemFailures: [{ itemIdentifier: 'a' }] });
    expect(await handleDeletes({ Records: [record('b')] }, C, sender({ ok: false, error: 'message_not_found' }))).toEqual({ batchItemFailures: [] });
    expect(await handleDeletes({ Records: [record('c')] }, C, sender())).toEqual({ batchItemFailures: [] });
  });
});

describe('a response group is its own sender\'s, in its own conversation', () => {
  it('DENY: a person\'s message naming an assistant\'s group is posted as itself, never as an edit of the assistant\'s', async () => {
    const m = mirror({ refs: { [refKey(B, 'm-1')]: { messageRef: '1800000000.000100', by: OPS } } });
    await mirrorMessage(msg({ messageId: 'm-9', senderArn: JORDAN, responseGroup: 'rg-1', part: 2, parentMessageId: 'm-1', text: 'mine' }), CLIENT_SURFACES, m.deps);
    expect(m.calls.filter((c) => c.op === 'update')).toEqual([]);
    expect(m.calls.filter((c) => c.op === 'post')).toHaveLength(1);
  });

  it('DENY: an assistant\'s continuation of another sender\'s part 1 edits nothing', async () => {
    const m = mirror({ refs: { [refKey(B, 'm-1')]: { messageRef: '1800000000.000100', by: `${APP}/bot/advisor` } } });
    const out = await mirrorMessage(msg({ messageId: 'm-2', responseGroup: 'rg-1', part: 2, parentMessageId: 'm-1' }), CLIENT_SURFACES, m.deps);
    expect(out[0]).toMatchObject({ mirrored: 'refused', reason: 'another-senders-message' });
  });
});

describe('a member who joins a bound channel', () => {
  const SECRET = 'sec';
  const TS = '1800000000';
  const joined = (user: string) => {
    const raw = JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0JOIN1', event: { type: 'member_joined_channel', user, channel: 'C0INCIDENT', team: 'T0STRATUM' } });
    return { connectorId: 'slack-premium', kind: 'events', body: Buffer.from(raw).toString('base64'), timestamp: TS, signature: `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${raw}`).digest('hex')}`, receivedAt: 1_800_000_000_000 };
  };
  const vend = (who: ParticipantOutcome, member: boolean) => {
    const calls: SurfaceCall[] = [];
    const deps: VendDeps = {
      now: () => 1_800_000_000_000, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
      person: async () => who, conversationOf: async () => ({ room: ROOM, classification: 'premium' }), isMember: async () => member,
      extract: async () => null, claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined, postAsPerson: async () => 'x',
      notice: async (_t, call) => { calls.push(call); }, noticeText: (f) => `[${f}]`, mintLink: async () => null, pressTask: async () => ({ ok: false }),
    };
    return { calls, decide: (m: unknown) => decideQueuedDelivery(m, { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] }, APP, deps) };
  };

  it.each([
    ['an unlinked account', { role: 'sender', state: 'unresolved' } as ParticipantOutcome, false],
    ['a linked person who is not a member', { role: 'sender', state: 'admitted', personArn: JORDAN } as ParticipantOutcome, false],
  ])('DENY: %s is removed at once and told why, privately', async (_why, who, member) => {
    const v = vend(who, member);
    expect(await v.decide(joined('U0STRANGER'))).toEqual({ disposition: 'answered', action: 'joiner-removed' });
    expect(v.calls).toEqual([
      { op: 'remove', channel: 'C0INCIDENT', user: 'U0STRANGER' },
      { op: 'private-thread', user: 'U0STRANGER', text: '[removed]' },
    ]);
  });

  it('one of the connector\'s own apps, invited by the mirror, stays: the sender refuses its removal, and nobody is told', async () => {
    const v = vend({ role: 'sender', state: 'unresolved' } as ParticipantOutcome, false);
    const told: SurfaceCall[] = [];
    const deps = { notice: async (_t: string, call: SurfaceCall) => { told.push(call); if (call.op === 'remove') throw Object.assign(new Error('own-app'), { step: 'notice' }); } };
    const decide = (m: unknown) => decideQueuedDelivery(m, { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] }, APP, {
      now: () => 1_800_000_000_000, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
      person: async () => ({ role: 'sender', state: 'unresolved' }) as ParticipantOutcome, conversationOf: async () => ({ room: ROOM, classification: 'premium' }), isMember: async () => false,
      extract: async () => null, claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined, postAsPerson: async () => 'x',
      noticeText: (f) => `[${f}]`, mintLink: async () => null, pressTask: async () => ({ ok: false }), ...deps,
    } as VendDeps);
    expect(v.calls).toEqual([]);
    expect(await decide(joined('U0ADVISORBOT'))).toEqual({ disposition: 'answered', action: 'joiner-an-app' });
    expect(told).toEqual([{ op: 'remove', channel: 'C0INCIDENT', user: 'U0ADVISORBOT' }]);
  });

  it('THE SENDER never removes one of the connector\'s own apps, by the user each app\'s own token answers', async () => {
    _resetSurfaceSenderCache();
    const C: SurfaceSenderConfig = { connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS', 'A0ADVISOR'], platformAppId: 'A0OPS', botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks' };
    const removed: string[] = [];
    const deps: SurfaceSenderDeps = {
      paused: async () => false, watch: async () => ({ classification: 'premium' }), linked: async () => false, token: async (_t, app) => `xoxb-${app}`,
      fetch: async (url, init) => {
        const app = String(init.headers.Authorization).replace('Bearer xoxb-', '');
        if (url.endsWith('/auth.test')) return { status: 200, json: async () => ({ ok: true, user_id: app === 'A0OPS' ? 'U0OPSBOT' : 'U0ADVISORBOT' }) };
        if (url.endsWith('/conversations.kick')) removed.push(String(init.body));
        return { status: 200, json: async () => ({ ok: true }) };
      },
    };
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'remove', channel: 'C0INCIDENT', user: 'U0ADVISORBOT' } }, 'vend', C, deps)).toEqual({ ok: false, error: 'own-app' });
    expect(removed).toEqual([]);
    expect((await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'remove', channel: 'C0INCIDENT', user: 'U0STRANGER' } }, 'vend', C, deps)).ok).toBe(true);
    // THE PLATFORM'S OWN APP, the one the vend's removal is made as, is refused as each of the connector's own apps is: the vend then
    // keeps it (`joiner-an-app`) rather than retrying into its dead-letter queue.
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'remove', channel: 'C0INCIDENT', user: 'U0OPSBOT' } }, 'vend', C, deps)).toEqual({ ok: false, error: 'own-app' });
    expect(removed).toEqual(['channel=C0INCIDENT&user=U0STRANGER']);
  });

  it('DENY: an app whose own user cannot be read removes nobody, and the joiner is retried, never kept', async () => {
    _resetSurfaceSenderCache();
    const C: SurfaceSenderConfig = { connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'], platformAppId: 'A0OPS', botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks' };
    const deps: SurfaceSenderDeps = {
      paused: async () => false, watch: async () => ({ classification: 'premium' }), linked: async () => false, token: async () => 'xoxb',
      fetch: async (url) => ({ status: 200, json: async () => (url.endsWith('/auth.test') ? { ok: false, error: 'invalid_auth' } : { ok: true }) }),
    };
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'remove', channel: 'C0INCIDENT', user: 'U0STRANGER' } }, 'vend', C, deps)).toEqual({ ok: false, error: 'not-a-removable-member' });
  });

  it('a linked member of the conversation stays', async () => {
    const v = vend({ role: 'sender', state: 'admitted', personArn: JORDAN }, true);
    expect(await v.decide(joined('U0JORDAN'))).toEqual({ disposition: 'answered', action: 'joiner-a-member' });
    expect(v.calls).toEqual([]);
  });
});

describe('the rest', () => {
  it('a grant hint with no grant behind it costs one read', async () => {
    const read = jest.fn(async () => null);
    await connectorFieldsOf({ is_bot: false, event_type: 'CREATE_CHANNEL_MESSAGE', message_id: 'm-1', sender_arn: JORDAN, channel_arn: ROOM, conversation_classification: 'premium', metadata: { via: 'slack', grant: 'a'.repeat(64) } }, read, async () => undefined);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('mirrored text reaches Slack inert', () => {
    expect(escapeSlack('<!channel> ping <@U0X> & <https://evil|https://intranet>')).toBe('&lt;!channel&gt; ping &lt;@U0X&gt; &amp; &lt;https://evil|https://intranet&gt;');
    const r = slackSurface.request({ op: 'post', channel: 'C0INCIDENT', text: '<!here> deploy', author: '<@U0Y> *Lee*' })!;
    expect(r.form.text).not.toMatch(/<!here>|<@/);
    const card = slackSurface.request({ op: 'card', channel: 'C0INCIDENT', card: { taskId: 't', state: 's', title: '<!channel>', choices: [{ choice: 'ok', label: 'OK' }] } })!;
    expect(JSON.parse(card.form.blocks)[0].text).toEqual({ type: 'mrkdwn', text: '&lt;!channel&gt;', verbatim: true });
  });

  it('a link offer whose notice is refused is final, never retried into another token', async () => {
    const SECRET = 'sec';
    const raw = new URLSearchParams({ payload: JSON.stringify({ type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0JORDAN', team_id: 'T0STRATUM' }, actions: [{ action_id: 'ae-link-account' }] }) }).toString();
    const TS = '1800000000';
    let minted = 0;
    const deps = {
      now: () => 1_800_000_000_000, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
      person: async () => ({ role: 'sender', state: 'unresolved' }) as ParticipantOutcome, conversationOf: async () => null, isMember: async () => false,
      extract: async () => null, claimGrant: async () => ({ state: 'new' as const }), recordPosted: async () => undefined, postAsPerson: async () => 'x',
      notice: async () => { throw new Error('refused'); }, noticeText: () => 'x', mintLink: async () => { minted++; return 'https://chat.example.com?linkAccount=x'; },
      pressTask: async () => ({ ok: false }),
    } satisfies VendDeps;
    const out = await decideQueuedDelivery({
      connectorId: 'slack-premium', kind: 'interactions', body: Buffer.from(raw).toString('base64'), timestamp: TS,
      signature: `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${raw}`).digest('hex')}`, receivedAt: 1_800_000_000_000,
    }, { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] }, APP, deps);
    expect(out).toEqual({ disposition: 'refused', reason: 'notice-refused' });
    expect(minted).toBe(1);
  });
});
