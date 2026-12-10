/**
 * A PERSON CHANGES ONLY THEIR OWN MESSAGE FROM SLACK (integrated edition PLAN, Phase 4a; decided "Follow, own messages only").
 *
 *  - an edit its author made in Slack, of a message a vend posted, updates that conversation message, as its person, with the
 *    extractor's words, on a session pinned to that person and that conversation; an edit older than one applied is dropped;
 *  - a verified delete in Slack (owner, "Redact automatically": Slack is the source of truth for its own messages), in a channel
 *    whose own watch binds it to the grant's conversation, of a message a vend posted as a person, redacts every live part
 *    automatically, once, as the grant's person, on a session whose one action is a redaction, and tells nobody; it is recorded as
 *    removed on its surface, by its connector and surface kind, how (`surface-delete`) and no actor, since Slack names none, in a removal
 *    record written before the redaction (archival reads it); a refused redaction takes it back; a delete is a redaction, never a delete;
 *  - an edit of a message posted in parts follows across every part, in order: live parts updated, a part the new words need posted
 *    as a continuation of the same group (as private as the first), a part they no longer need redacted;
 *  - DENY: an edit Slack made rather than its author (another `edited.user`, a subtype, the same words), an edit that would grow a
 *    private reply whose target the grant did not record, and an edit the Amazon Chime SDK refuses for good (an archived
 *    conversation) changes nothing, and is refused rather than retried;
 *  - DENY: a delete of a message no vend posted, of an assistant's message, in a channel no conversation (or another conversation)
 *    watches, whose author is not the grant's person, from an undeclared workspace or app, with a bad signature, and a second delete:
 *    each redacts nothing;
 *  - DENY: an edit whose grant names someone else (the verified author resolves to another person), an edit of a message no vend
 *    posted, by a person who is no longer a member, by an unlinked account, from an undeclared workspace or app, too long, and a
 *    change of a bot's message: each changes nothing;
 *  - the mirror never says a surface change back to the surface.
 * IAM: the per-message person session may send, update and redact bearing its tagged person alone, in its tagged conversation, under
 * the archived-channel deny, and never delete (`the-person-vend-bears-only-the-person-its-evidence-names`); each change's session is
 * narrowed further to its one act by a session policy (below); the Amazon Chime SDK lets a non-moderator member change only their own
 * message. Deployed: `deny-test-person-vend.mjs` (UNPROVEN, awaiting deploy).
 */
import { createHmac } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { SURFACE_REMOVED_BY, decideQueuedDelivery, grantKeyOf, type SurfaceRemoval, type VendDeps } from '../../lambda/src/lib/connectors/person-vend';
import { vendDeps, type PersonVendConfig } from '../../lambda/src/connector-person-vend';
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { mirrorMessage, refKey, type MirrorDeps } from '../../lambda/src/lib/client-surface/surface';
import type { ParticipantOutcome } from '../../lambda/src/lib/connector-participants';
import { responseParts } from '../../lambda/src/lib/chime/send';
import { memoryRefs } from './surface-refs-fixture';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const SAM = `${APP}/user/person-sam`;
const SECRET = 'sec';
const TS = '1800000000';
const NOW = 1_800_000_000_000;
const CONNECTOR = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] };
const ORIGINAL_TS = '1800000000.000100';

const changed = (event: Record<string, unknown>, over: Record<string, unknown> = {}) => {
  const raw = JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0CHANGE1', event: { type: 'message', channel: 'C0INCIDENT', ...event }, ...over });
  return { connectorId: 'slack-premium', kind: 'events', body: Buffer.from(raw).toString('base64'), timestamp: TS, signature: `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${raw}`).digest('hex')}`, receivedAt: NOW };
};
const edit = (user = 'U0JORDAN', text = 'rolled back, verified', over: Record<string, unknown> = {}) => changed({ subtype: 'message_changed', message: { user, text, ts: ORIGINAL_TS, edited: { user, ts: '1800000000.000200' }, ...over }, previous_message: { user, text: 'rolled back', ts: ORIGINAL_TS } });
const del = (user = 'U0JORDAN') => changed({ subtype: 'message_deleted', deleted_ts: ORIGINAL_TS, previous_message: { user, ts: ORIGINAL_TS } });

const WATCHED = { 'watch#slack#premium#slack-premium#T0STRATUM#C0INCIDENT': { room: ROOM, classification: 'premium' } };

function vend(o: { grant?: Record<string, unknown> | null; person?: ParticipantOutcome; member?: boolean; lastEdit?: string; changeFails?: string; failOnce?: string; redactFails?: string; redactRefuses?: string[]; watches?: Record<string, { room: string; classification: string }>; limits?: { under: boolean } } = {}) {
  const changes: unknown[] = [];
  const notices: unknown[] = [];
  const removedOnSurface: string[] = [];
  const redactions: unknown[] = [];
  const recorded: unknown[] = [];
  const claimed: unknown[] = [];
  const dropped: unknown[] = [];
  const parts: unknown[] = [];
  let redactedAt: number | undefined;
  const watches = o.watches ?? WATCHED;
  let failOnce = o.failOnce;
  let lastEdit = o.lastEdit ?? '';
  let lastDelivery = '';
  const grantKeys: string[] = [];
  const added: unknown[] = [];
  const order: string[] = [];
  const limited: string[] = [];
  const limits = o.limits ?? { under: true };
  const deps: VendDeps = {
    now: () => NOW, paused: async () => false, signingSecret: async () => SECRET, underLimit: async (scope) => { limited.push(scope); return limits.under; },
    person: async () => o.person ?? { role: 'sender', state: 'admitted', personArn: JORDAN },
    conversationOf: async (key) => watches[key as keyof typeof watches] ?? null, isMember: async () => o.member ?? true,
    extract: async (_k, raw) => (JSON.parse(raw).event.message?.text ?? null),
    claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined, postAsPerson: async () => { throw new Error('a change posts nothing'); },
    notice: async (_t, call) => { notices.push(call); }, noticeText: (f) => `[${f}]`,
    // AS DEPLOYED: newer than the last taken, or the same edit by the same delivery retried; a second app's copy is neither.
    takeEdit: async (_k, at, d) => {
      if (lastEdit && !(at > lastEdit || (at === lastEdit && d === lastDelivery))) return false;
      lastEdit = at; lastDelivery = d; return true;
    },
    mintLink: async () => null, pressTask: async () => ({ ok: false }),
    markRemovedOnSurface: async (ids) => { order.push(`marked:${ids.join(',')}`); removedOnSurface.push(...ids); },
    grantOf: async (key) => {
      grantKeys.push(key);
      const g = o.grant === undefined ? { state: 'posted', person: JORDAN, conversation: ROOM, messageId: 'msg-7' } : o.grant;
      // AS DEPLOYED: the edit taken last, and the delivery that took it, are the grant's own fields (`takeEdit`).
      return g ? ({ ...g, ...(redactedAt ? { redactedAt } : {}), ...(lastDelivery ? { lastEdit, lastEditDelivery: lastDelivery } : {}) } as Record<string, unknown>) : null;
    },
    redactAsPerson: async (r) => {
      if (o.redactFails) throw Object.assign(new Error('x'), { step: 'redact', cause: { name: o.redactFails } });
      redactions.push(r);
      return (o.redactRefuses ?? []).filter((id) => r.messageIds.includes(id));
    },
    claimRemoval: async (r) => { claimed.push(r); },
    dropRemoval: async (r) => { dropped.push(r); },
    recordRedacted: async (r) => { if (redactedAt) return false; redactedAt = NOW; recorded.push(r); return true; },
    // AS THE ONE EDIT WRITER: the live parts the new words keep, a new part for each they need beyond them, the rest edited away.
    editInParts: async (e) => {
      if (o.changeFails) throw Object.assign(new Error('x'), { step: 'change', cause: { name: o.changeFails } });
      if (failOnce) { const name = failOnce; failOnce = undefined; throw Object.assign(new Error('x'), { step: 'change', cause: { name } }); }
      order.push('edit');
      changes.push({ inParts: e.live, text: e.text, ...(e.target ? { target: e.target } : {}) });
      const words = responseParts(e.text).length;
      const fresh: string[] = [];
      for (let i = e.live.length; i < words; i++) { fresh.push(`msg-new-${i + 1}`); await e.onPosted(`msg-new-${i + 1}`); }
      return [...e.live.slice(0, words), ...fresh];
    },
    addPart: async (key, id, live) => { added.push({ key, id, live }); },
    recordParts: async (key, live, all) => { parts.push({ key, live, all }); },
  };
  return { limited, limits, changes, notices, grantKeys, removedOnSurface, redactions, recorded, claimed, dropped, parts, added, order, decide: (m: unknown) => decideQueuedDelivery(m, CONNECTOR, APP, deps) };
}

describe('an edit or a delete made in Slack follows the person\'s own message', () => {
  it('an edit updates the message the vend posted, as its person, with the new words', async () => {
    const v = vend();
    expect(await v.decide(edit())).toEqual({ disposition: 'changed', messageId: 'msg-7', kind: 'edit' });
    expect(v.grantKeys).toEqual([grantKeyOf('C0INCIDENT', ORIGINAL_TS)]);
    expect(v.changes).toEqual([{ inParts: ['msg-7'], text: 'rolled back, verified' }]);
  });

  it('a verified delete redacts the message here, automatically, as its person, says nothing to anyone, and records no actor', async () => {
    const v = vend();
    expect(await v.decide(del())).toEqual({ disposition: 'changed', messageId: 'msg-7', kind: 'redact' });
    expect(v.redactions).toEqual([{ personArn: JORDAN, channelArn: ROOM, messageIds: ['msg-7'], classification: 'premium', via: 'slack' }]);
    expect(v.notices).toEqual([]);
    expect(v.changes).toEqual([]);
    // HOW IT WAS REMOVED, AS DATA, AND NOBODY NAMED: the surface's delete names no actor.
    const removal: SurfaceRemoval = { key: grantKeyOf('C0INCIDENT', ORIGINAL_TS), connectorId: 'slack-premium', surface: 'slack', removedBy: SURFACE_REMOVED_BY, person: JORDAN, conversation: ROOM, parts: ['msg-7'] };
    // CLAIMED BEFORE THE REDACTION, so the redaction's archive row finds it; recorded on the grant after.
    expect(v.claimed).toEqual([removal]);
    expect(v.recorded).toEqual([removal]);
    expect(SURFACE_REMOVED_BY).toBe('surface-delete');
    // RECORDED AS REMOVED THERE, so removing it here tells no operator that its Slack copy stands.
    expect(v.removedOnSurface).toEqual(['msg-7']);
  });

  it('every live part of a message posted in parts is redacted, the live parts an edit left where it left some', async () => {
    const v = vend({ grant: { state: 'posted', person: JORDAN, conversation: ROOM, messageId: 'msg-7', parts: ['msg-7', 'msg-8', 'msg-9'] } });
    await v.decide(del());
    expect(v.redactions).toEqual([expect.objectContaining({ messageIds: ['msg-7', 'msg-8', 'msg-9'] })]);
    const edited = vend({ grant: { state: 'posted', person: JORDAN, conversation: ROOM, messageId: 'msg-7', parts: ['msg-7', 'msg-8', 'msg-9'], liveParts: ['msg-7', 'msg-10'] } });
    await edited.decide(del());
    expect(edited.redactions).toEqual([expect.objectContaining({ messageIds: ['msg-7', 'msg-10'] })]);
  });

  it('a delete in a member\'s private thread is held to that thread\'s own watch', async () => {
    const v = vend({ watches: { 'watch#slack#premium#slack-premium#T0STRATUM#D0JORDAN:1800000000.000050': { room: ROOM, classification: 'premium' } } });
    expect((await v.decide(changed({ channel: 'D0JORDAN', subtype: 'message_deleted', deleted_ts: ORIGINAL_TS, previous_message: { user: 'U0JORDAN', ts: ORIGINAL_TS, thread_ts: '1800000000.000050' } }))).disposition).toBe('changed');
    expect(v.redactions).toHaveLength(1);
  });

  it('a delete delivered again, or by a second app, redacts once', async () => {
    const v = vend();
    expect((await v.decide(del())).disposition).toBe('changed');
    expect(await v.decide(del())).toEqual({ disposition: 'refused', reason: 'already-removed' });
    expect(v.redactions).toHaveLength(1);
  });

  it.each<[string, Parameters<typeof vend>[0], unknown, string]>([
    ['a delete of a message no vend posted', { grant: null }, del(), 'not-a-followed-message'],
    ['a delete of a message whose post never completed', { grant: { state: 'pending', person: JORDAN, conversation: ROOM } }, del(), 'not-a-followed-message'],
    ['a delete in a channel no conversation watches', { watches: {} }, del(), 'unresolved-conversation'],
    ['a delete in a channel watched for another conversation', { watches: { 'watch#slack#premium#slack-premium#T0STRATUM#C0INCIDENT': { room: `${APP}/channel/other`, classification: 'premium' } } }, del(), 'unresolved-conversation'],
    ['a delete whose author is not the grant\'s person', { grant: { state: 'posted', person: SAM, conversation: ROOM, messageId: 'msg-7' } }, del(), 'not-the-author'],
    ['a delete from an undeclared workspace', {}, changed({ subtype: 'message_deleted', deleted_ts: ORIGINAL_TS, previous_message: { user: 'U0JORDAN', ts: ORIGINAL_TS } }, { team_id: 'T0OTHER' }), 'undeclared-workspace'],
    ['a delete from an undeclared app', {}, changed({ subtype: 'message_deleted', deleted_ts: ORIGINAL_TS, previous_message: { user: 'U0JORDAN', ts: ORIGINAL_TS } }, { api_app_id: 'A0FORGED' }), 'app-mismatch'],
    ['a delete the Amazon Chime SDK refuses for good (an archived conversation)', { redactFails: 'ForbiddenException' }, del(), 'remove-refused'],
  ])('DENY: %s redacts nothing', async (_why, o, m, reason) => {
    const v = vend(o);
    expect(await v.decide(m)).toEqual({ disposition: 'refused', reason });
    expect(v.redactions).toEqual([]);
    expect(v.recorded).toEqual([]);
    // A REMOVAL CLAIMED FOR A REDACTION REFUSED FOR GOOD IS TAKEN BACK, so no later redaction is filed as this one.
    expect(v.dropped).toEqual(v.claimed);
  });

  it('DENY: a delete of an assistant\'s message, and one whose signature does not verify, redact nothing', async () => {
    const v = vend();
    expect((await v.decide(changed({ subtype: 'message_deleted', deleted_ts: ORIGINAL_TS, previous_message: { user: 'U0BOT', bot_id: 'B0OPS', ts: ORIGINAL_TS } }))).disposition).toBe('refused');
    expect(await v.decide({ ...del(), signature: 'v0=' + '0'.repeat(64) })).toEqual({ disposition: 'refused', reason: 'bad-signature' });
    expect(v.redactions).toEqual([]);
    expect(v.grantKeys).toEqual([]);
  });

  it('an edit whose update failed for a moment is applied when it is retried, never dropped as stale', async () => {
    const v = vend({ failOnce: 'ThrottlingException' });
    expect((await v.decide(edit())).disposition).toBe('retry');
    expect(await v.decide(edit())).toEqual({ disposition: 'changed', messageId: 'msg-7', kind: 'edit' });
    expect(v.changes).toHaveLength(1);
  });

  it('the limits are spent once per edit: its retry spends nothing and is applied over them, and a delete spends nothing', async () => {
    const v = vend({ failOnce: 'ThrottlingException' });
    expect((await v.decide(edit())).disposition).toBe('retry');
    expect(v.limited).toEqual(['workspace', 'user']);
    // OVER THE LIMITS NOW: the edit this delivery took is applied on its retry, and counted no more.
    v.limits.under = false;
    expect(await v.decide(edit())).toEqual({ disposition: 'changed', messageId: 'msg-7', kind: 'edit' });
    expect(v.limited).toEqual(['workspace', 'user']);
    // A NEWER EDIT is held to them.
    expect(await v.decide(edit('U0JORDAN', 'rolled back, verified twice', { edited: { user: 'U0JORDAN', ts: '1800000000.000300' } }))).toEqual({ disposition: 'refused', reason: 'rate_limited' });
    // A DELETE reduces what the conversation exposes, once per message posted: it spends nothing, and lands over them.
    expect(await v.decide(del())).toEqual({ disposition: 'changed', messageId: 'msg-7', kind: 'redact' });
    expect(v.limited).toEqual(['workspace', 'user', 'workspace']);
  });

  it.each<[string, Parameters<typeof vend>[0], unknown, string]>([
    ['an edit someone else made (another edited.user)', {}, changed({ subtype: 'message_changed', message: { user: 'U0JORDAN', text: 'x', ts: ORIGINAL_TS, edited: { user: 'U0ADMIN', ts: '1800000000.000200' } }, previous_message: { user: 'U0JORDAN', text: 'y' } }), 'not-a-person-message'],
    ['a change Slack made (a subtype, such as a tombstone)', {}, edit('U0JORDAN', 'This message was deleted.', { subtype: 'tombstone' }), 'not-a-person-message'],
    ['a change with the same words (an unfurl, a reply count)', {}, changed({ subtype: 'message_changed', message: { user: 'U0JORDAN', text: 'same', ts: ORIGINAL_TS, edited: { user: 'U0JORDAN', ts: '1800000000.000200' } }, previous_message: { user: 'U0JORDAN', text: 'same' } }), 'not-a-person-message'],
    ['an edit older than one applied', { lastEdit: '1800000000.000300' }, edit(), 'stale-edit'],
    ['an edit the Amazon Chime SDK refuses for good (an archived conversation)', { changeFails: 'AccessDeniedException' }, edit(), 'change-refused'],
  ])('DENY: %s changes nothing', async (_why, o, m, reason) => {
    const v = vend(o);
    const out = await v.decide(m);
    expect(out.disposition).toBe('refused');
    if (reason !== 'not-a-person-message') expect(out).toEqual({ disposition: 'refused', reason });
    expect(v.changes).toEqual([]);
  });

  it('an edit of a message posted in parts follows across every part, and records its live parts and every part posted', async () => {
    const v = vend({ grant: { state: 'posted', person: JORDAN, conversation: ROOM, messageId: 'msg-7', parts: ['msg-7', 'msg-8', 'msg-9'] } });
    expect(await v.decide(edit())).toEqual({ disposition: 'changed', messageId: 'msg-7', kind: 'edit' });
    expect(v.changes).toEqual([{ inParts: ['msg-7', 'msg-8', 'msg-9'], text: 'rolled back, verified' }]);
    expect(v.parts).toEqual([{ key: grantKeyOf('C0INCIDENT', ORIGINAL_TS), live: ['msg-7'], all: ['msg-7', 'msg-8', 'msg-9'] }]);
    // THE PARTS EDITED AWAY ARE MARKED REMOVED ON THE SURFACE BEFORE THEY ARE REDACTED, so no operator is told their original stands.
    expect(v.removedOnSurface).toEqual(['msg-8', 'msg-9']);
    expect(v.order).toEqual(['marked:msg-8,msg-9', 'edit']);
  });

  it('a part an edit posts is listed on the grant as soon as it exists, among every part and the live ones', async () => {
    const long = 'word '.repeat(2000);
    const v = vend();
    await v.decide(edit('U0JORDAN', long));
    const key = grantKeyOf('C0INCIDENT', ORIGINAL_TS);
    expect(v.added).toEqual(responseParts(long).slice(1).map((_w, i) => ({ key, id: `msg-new-${i + 2}`, live: ['msg-7'] })));
  });

  it('DENY: a second app\'s copy of an edit already applied re-applies nothing; the same delivery retried does', async () => {
    const v = vend();
    expect((await v.decide(edit())).disposition).toBe('changed');
    // THE SAME EDIT, delivered by a second declared app: a distinct delivery (its own event id and app).
    expect(await v.decide(edit('U0JORDAN', 'rolled back, verified', {}))).toEqual({ disposition: 'changed', messageId: 'msg-7', kind: 'edit' });
    const second = changed({ subtype: 'message_changed', message: { user: 'U0JORDAN', text: 'rolled back, verified', ts: ORIGINAL_TS, edited: { user: 'U0JORDAN', ts: '1800000000.000200' } }, previous_message: { user: 'U0JORDAN', text: 'rolled back', ts: ORIGINAL_TS } }, { event_id: 'Ev0CHANGE2' });
    expect(await v.decide(second)).toEqual({ disposition: 'refused', reason: 'stale-edit' });
    expect(v.changes).toHaveLength(2);
  });

  it('DENY: an edit that arrives after the message was removed changes nothing', async () => {
    const v = vend();
    expect((await v.decide(del())).disposition).toBe('changed');
    expect(await v.decide(edit())).toEqual({ disposition: 'refused', reason: 'already-removed' });
    expect(v.changes).toEqual([]);
  });

  it('DENY: an edit in a channel whose watch no longer binds it to the grant\'s conversation changes nothing', async () => {
    for (const watches of <Array<Record<string, { room: string; classification: string }>>>[{}, { 'watch#slack#premium#slack-premium#T0STRATUM#C0INCIDENT': { room: `arn:aws:chime:us-east-1:111122223333:app-instance/other/channel/inc-1`, classification: 'premium' } }]) {
      const v = vend({ watches });
      expect(await v.decide(edit())).toEqual({ disposition: 'refused', reason: 'unresolved-conversation' });
      expect(v.changes).toEqual([]);
    }
  });

  it('a delete of a part an admin already removed redacts every other part, and takes back only that part\'s record', async () => {
    const v = vend({ grant: { state: 'posted', person: JORDAN, conversation: ROOM, messageId: 'msg-7', parts: ['msg-7', 'msg-8', 'msg-9'] }, redactRefuses: ['msg-8'] });
    expect(await v.decide(del())).toEqual({ disposition: 'changed', messageId: 'msg-7', kind: 'redact' });
    expect(v.redactions).toEqual([expect.objectContaining({ messageIds: ['msg-7', 'msg-8', 'msg-9'] })]);
    expect(v.dropped).toEqual([expect.objectContaining({ parts: ['msg-8'] })]);
    expect(v.recorded).toEqual([expect.objectContaining({ parts: ['msg-7', 'msg-9'] })]);
  });

  it('an edit that grows a one-part message follows in parts; a private reply grows only with its recorded target', async () => {
    const long = 'word '.repeat(2000);
    const v = vend();
    expect(await v.decide(edit('U0JORDAN', long))).toEqual({ disposition: 'changed', messageId: 'msg-7', kind: 'edit' });
    expect(v.changes).toEqual([{ inParts: ['msg-7'], text: long }]);
    const THREAD = '1800000000.000050';
    const threadWatch = { [`watch#slack#premium#slack-premium#T0STRATUM#D0JORDAN:${THREAD}`]: { room: ROOM, classification: 'premium' } };
    const dmWatch = { 'watch#slack#premium#slack-premium#T0STRATUM#D0JORDAN': { room: ROOM, classification: 'premium' } };
    const dm = (text: string, thread?: string) => changed({ channel: 'D0JORDAN', subtype: 'message_changed', message: { user: 'U0JORDAN', text, ts: ORIGINAL_TS, ...(thread ? { thread_ts: thread } : {}), edited: { user: 'U0JORDAN', ts: '1800000000.000200' } }, previous_message: { user: 'U0JORDAN', text: 'x', ts: ORIGINAL_TS } });
    // A REPLY IN A MEMBER'S PRIVATE THREAD grows only with the target its grant recorded.
    const without = vend({ grant: { state: 'posted', person: JORDAN, conversation: ROOM, messageId: 'msg-7' }, watches: threadWatch });
    expect(await without.decide(dm(long, THREAD))).toEqual({ disposition: 'refused', reason: 'grows-a-private-message' });
    expect(without.changes).toEqual([]);
    const withTarget = vend({ grant: { state: 'posted', person: JORDAN, conversation: ROOM, messageId: 'msg-7', target: `${APP}/bot/ops` }, watches: threadWatch });
    expect((await withTarget.decide(dm(long, THREAD))).disposition).toBe('changed');
    expect(withTarget.changes).toEqual([{ inParts: ['msg-7'], text: long, target: `${APP}/bot/ops` }]);
    // A TOP-LEVEL DIRECT MESSAGE (the person's 1:1, never targeted) grows as a channel's message does.
    const topLevel = vend({ grant: { state: 'posted', person: JORDAN, conversation: ROOM, messageId: 'msg-7' }, watches: dmWatch });
    expect((await topLevel.decide(dm(long))).disposition).toBe('changed');
    expect(topLevel.changes).toEqual([{ inParts: ['msg-7'], text: long }]);
  });

  it.each([
    ['an edit whose grant names someone else', () => vend({ grant: { state: 'posted', person: SAM, conversation: ROOM, messageId: 'msg-7' } }), edit(), 'not-the-author'],
    ['a message no vend posted', () => vend({ grant: null }), edit(), 'not-a-followed-message'],
    ['a message whose post never completed', () => vend({ grant: { state: 'pending', person: JORDAN, conversation: ROOM } }), edit(), 'not-a-followed-message'],
    ['a person who is no longer a member', () => vend({ member: false }), edit(), 'not-a-member'],
    ['an unlinked account', () => vend({ person: { role: 'sender', state: 'unresolved' } }), edit(), 'not-the-author'],
    ['an undeclared workspace', () => vend(), changed({ subtype: 'message_changed', message: { user: 'U0JORDAN', text: 'x', ts: ORIGINAL_TS, edited: { user: 'U0JORDAN', ts: '1800000000.000200' } } }, { team_id: 'T0OTHER' }), 'undeclared-workspace'],
    ['an undeclared app', () => vend(), changed({ subtype: 'message_changed', message: { user: 'U0JORDAN', text: 'x', ts: ORIGINAL_TS, edited: { user: 'U0JORDAN', ts: '1800000000.000200' } } }, { api_app_id: 'A0FORGED' }), 'app-mismatch'],
    ['an edit past the longest turn', () => vend(), edit('U0JORDAN', 'x'.repeat(40_001)), 'too-long'],
  ])('DENY: %s changes nothing', async (_why, make, m, reason) => {
    const v = make();
    expect(await v.decide(m)).toEqual({ disposition: 'refused', reason });
    expect(v.changes).toEqual([]);
  });

  it('DENY: a change of a bot\'s message is not followed', async () => {
    const v = vend();
    const out = await v.decide(changed({ subtype: 'message_changed', message: { user: 'U0BOT', bot_id: 'B0X', text: 'x', ts: ORIGINAL_TS } }));
    expect(out.disposition).toBe('refused');
    expect(v.changes).toEqual([]);
  });
});

describe('each change is made on a session narrowed to its one act, as the person, never a delete', () => {
  const CONFIG: PersonVendConfig = {
    classification: 'premium', appInstanceArn: APP, serviceAdminArn: `${APP}/user/ae-admin`, personRoleArn: 'arn:aws:iam::111122223333:role/ae-connector-person-premium',
    extractorFunction: 'x', grantTable: 'g', abuseTableParameter: '/a', channelContextParameter: '/c', taskRoleArn: 'arn:aws:iam::111122223333:role/t', personApiUrlParameter: '/p',
    surfaceLinkTable: 's', connectors: [{ ...CONNECTOR, vendor: 'slack', queueArn: 'q', signingSecret: 's', saltSecret: 's', killSwitchParameter: '/k', surfaceSender: 'ae-surface-sender-slack-premium' }],
    perWorkspaceLimit: { max: 1, windowMinutes: 1 }, perUserLimit: { max: 1, windowMinutes: 1 },
  };
  const fake = (o: { refuse?: Record<string, string>; doc?: (cmd: any) => Promise<unknown> } = {}) => {
    const assumed: any[] = [];
    const sent: Array<{ name: string; input: any }> = [];
    const writes: any[] = [];
    const d = vendDeps(CONFIG, CONFIG.connectors[0], {
      ssm: { send: async () => ({}) }, secrets: { send: async () => ({}) }, lambda: { send: async () => ({}) }, chime: { send: async () => ({}) },
      doc: { send: async (cmd: any) => { writes.push(cmd.input); return o.doc ? o.doc(cmd) : {}; } },
      sts: { send: async (cmd: any) => { assumed.push(cmd.input); return { Credentials: { AccessKeyId: 'a', SecretAccessKey: 's', SessionToken: 't' } }; } },
      messagingWith: () => ({ send: async (cmd: any) => {
        const refusal = o.refuse?.[cmd.input.MessageId];
        if (refusal) throw Object.assign(new Error(refusal), { name: refusal });
        sent.push({ name: cmd.constructor.name, input: cmd.input });
        return { MessageId: `m-${sent.length}` };
      } }),
    });
    return { d, assumed, sent, writes };
  };

  it('a removal redacts each part on a session whose one action is a redaction, bearing the person, and calls nothing else', async () => {
    const f = fake();
    await f.d.redactAsPerson!({ personArn: JORDAN, channelArn: ROOM, messageIds: ['msg-7', 'msg-8'], classification: 'premium', via: 'slack' });
    expect(f.sent.map((s) => s.name)).toEqual(['RedactChannelMessageCommand', 'RedactChannelMessageCommand']);
    expect(f.sent.every((s) => s.input.ChimeBearer === JORDAN && s.input.ChannelArn === ROOM)).toBe(true);
    expect(JSON.parse(f.assumed[0].Policy)).toEqual({ Version: '2012-10-17', Statement: [{ Sid: 'TheOneAct', Effect: 'Allow', Action: ['chime:RedactChannelMessage'], Resource: [ROOM, JORDAN] }] });
    expect(f.assumed[0].Tags).toEqual([{ Key: 'person', Value: 'person-jordan' }, { Key: 'classification', Value: 'premium' }, { Key: 'conversation', Value: 'inc-1' }, { Key: 'via', Value: 'slack' }]);
  });

  it('an edit in parts updates the live parts in order, posts a new part as private as its first, and redacts what is no longer needed', async () => {
    const f = fake();
    const posted: string[] = [];
    const words = 'word '.repeat(2000);
    const live = await f.d.editInParts!({ personArn: JORDAN, channelArn: ROOM, key: 'k'.repeat(64), editedAt: '1800000000.000200', live: ['p-1'], text: words, classification: 'premium', via: 'slack', target: `${APP}/bot/ops`, onPosted: async (id) => { posted.push(id); } });
    expect(f.sent[0]).toMatchObject({ name: 'UpdateChannelMessageCommand', input: { MessageId: 'p-1', ChimeBearer: JORDAN } });
    const more = f.sent.slice(1);
    expect(more.length).toBeGreaterThan(0);
    expect(more.every((s) => s.name === 'SendChannelMessageCommand' && s.input.Target?.[0]?.MemberArn === `${APP}/bot/ops` && JSON.parse(s.input.Metadata).parentMessageId === 'p-1')).toBe(true);
    expect(live).toEqual(['p-1', ...posted]);
    const shrink = fake();
    expect(await shrink.d.editInParts!({ personArn: JORDAN, channelArn: ROOM, key: 'k'.repeat(64), editedAt: '1800000000.000300', live: ['p-1', 'p-2', 'p-3'], text: 'short now', classification: 'premium', via: 'slack', onPosted: async () => undefined })).toEqual(['p-1']);
    expect(shrink.sent.map((s) => `${s.name}:${s.input.MessageId}`)).toEqual(['UpdateChannelMessageCommand:p-1', 'RedactChannelMessageCommand:p-2', 'RedactChannelMessageCommand:p-3']);
    // EACH EDIT'S SESSION IS NARROWED TO WHAT IT NEEDS: a shorter edit updates and redacts, and may not send.
    expect(JSON.parse(shrink.assumed[0].Policy).Statement[0].Action).toEqual(['chime:UpdateChannelMessage', 'chime:RedactChannelMessage']);
    expect(JSON.parse(f.assumed[0].Policy).Statement[0].Action).toEqual(['chime:UpdateChannelMessage', 'chime:SendChannelMessage']);
    // A ONE-PART EDIT UPDATES ALONE, and its Metadata names the grant as every other part's does.
    const one = fake();
    expect(await one.d.editInParts!({ personArn: JORDAN, channelArn: ROOM, key: 'k'.repeat(64), editedAt: '1800000000.000400', live: ['p-1'], text: 'one line', classification: 'premium', via: 'slack', onPosted: async () => undefined })).toEqual(['p-1']);
    expect(JSON.parse(one.assumed[0].Policy).Statement[0].Action).toEqual(['chime:UpdateChannelMessage']);
    expect(JSON.parse(one.sent[0].input.Metadata)).toMatchObject({ grant: 'k'.repeat(64), connectorId: 'slack-premium' });
  });

  it('a removal tries every part: a part refused for good is answered, the others are redacted all the same', async () => {
    const f = fake({ refuse: { 'msg-8': 'NotFoundException' } });
    expect(await f.d.redactAsPerson!({ personArn: JORDAN, channelArn: ROOM, messageIds: ['msg-7', 'msg-8', 'msg-9'], classification: 'premium', via: 'slack' })).toEqual(['msg-8']);
    expect(f.sent.map((s) => s.input.MessageId)).toEqual(['msg-7', 'msg-9']);
    const throttled = fake({ refuse: { 'msg-8': 'ThrottlingException' } });
    await expect(throttled.d.redactAsPerson!({ personArn: JORDAN, channelArn: ROOM, messageIds: ['msg-7', 'msg-8'], classification: 'premium', via: 'slack' })).rejects.toMatchObject({ step: 'redact' });
  });

  it('an edit is taken once per delivery: newer, or the same delivery retried, never a second app\'s copy of it', async () => {
    const f = fake();
    expect(await f.d.takeEdit!('k'.repeat(64), '1800000000.000200', 'delivery-a')).toBe(true);
    expect(f.writes[0]).toMatchObject({
      UpdateExpression: 'SET lastEdit = :e, lastEditDelivery = :d',
      ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(lastEdit) OR lastEdit < :e OR (lastEdit = :e AND lastEditDelivery = :d))',
      ExpressionAttributeValues: { ':e': '1800000000.000200', ':d': 'delivery-a' },
    });
  });

  it('a removal record never goes back from redacted, and is taken back only while pending', async () => {
    const f = fake();
    const removal: SurfaceRemoval = { key: 'k'.repeat(64), connectorId: 'slack-premium', surface: 'slack', removedBy: SURFACE_REMOVED_BY, person: JORDAN, conversation: ROOM, parts: ['msg-7'] };
    await f.d.claimRemoval!(removal);
    await f.d.dropRemoval!(removal);
    expect(f.writes[0]).toMatchObject({ Key: { pk: 'removal#msg-7' }, ConditionExpression: 'attribute_not_exists(pk) OR (#g = :g AND #st <> :redacted)' });
    expect(f.writes[0].UpdateExpression).toContain('#st = :pending, claimedAt = :t');
    expect(f.writes[1]).toMatchObject({ Key: { pk: 'removal#msg-7' }, ConditionExpression: '#g = :g AND #st = :pending' });
    // A DELETE DELIVERED AGAIN finds its record already redacted, and leaves it so.
    const again = fake({ doc: async () => { throw Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException', Item: { grant: { S: 'k'.repeat(64) }, state: { S: 'redacted' } } }); } });
    await expect(again.d.claimRemoval!(removal)).resolves.toBeUndefined();
    const other = fake({ doc: async () => { throw Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException', Item: { grant: { S: 'g'.repeat(64) }, state: { S: 'pending' } } }); } });
    await expect(other.d.claimRemoval!(removal)).rejects.toMatchObject({ step: 'grant' });
  });

  it('a part an edit posts is listed once, on every part and on the live ones', async () => {
    const f = fake();
    await f.d.addPart!('k'.repeat(64), 'p-2', ['p-1']);
    expect(f.writes[0]).toMatchObject({
      Key: { pk: `slack#${'k'.repeat(64)}` }, ConditionExpression: 'attribute_exists(pk) AND NOT contains(parts, :id)',
      ExpressionAttributeValues: { ':none': [], ':one': ['p-2'], ':live': ['p-1'], ':id': 'p-2' },
    });
  });

  it('DENY: no Slack change path calls a delete, or names one in its session', async () => {
    const f = fake();
    await f.d.editInParts!({ personArn: JORDAN, channelArn: ROOM, key: 'k'.repeat(64), editedAt: '1800000000.000200', live: ['msg-7'], text: 'x', classification: 'premium', via: 'slack', onPosted: async () => undefined });
    await f.d.redactAsPerson!({ personArn: JORDAN, channelArn: ROOM, messageIds: ['msg-7'], classification: 'premium', via: 'slack' });
    expect(f.sent.map((s) => s.name)).toEqual(['UpdateChannelMessageCommand', 'RedactChannelMessageCommand']);
    expect(JSON.stringify(f.assumed)).not.toContain('DeleteChannelMessage');
    expect(JSON.parse(f.assumed[0].Policy).Statement[0].Action).toEqual(['chime:UpdateChannelMessage']);
    // THE SOURCE: the vend constructs no delete command anywhere.
    expect(readFileSync(join(__dirname, '../../lambda/src/connector-person-vend.ts'), 'utf8')).not.toMatch(/DeleteChannelMessage/);
  });
});

describe('the mirror never says a surface change back', () => {
  it('an update of a message that came from Slack is not mirrored to Slack', async () => {
    const calls: unknown[] = [];
    const deps: MirrorDeps = {
      bindingsOf: async () => [{ connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APP'] }],
      conversationMembers: async () => [JORDAN], personOf: async () => JORDAN, accountOf: async () => 'U0JORDAN',
      call: async (_b, c) => { calls.push(c); return { ok: true }; },
      refs: { ...memoryRefs(), get: async (k) => (k === refKey({ connectorId: 'slack-premium' }, 'msg-7') ? { messageRef: ORIGINAL_TS, fromSurface: true } : null), put: async () => undefined },
      textOf: async () => null, cameFromSurface: async () => false,
    };
    const out = await mirrorMessage({ event: 'UPDATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'msg-7', senderArn: JORDAN, text: 'rolled back, verified', targets: [] }, CLIENT_SURFACES, deps);
    expect(out[0]).toMatchObject({ mirrored: 'nothing', reason: 'came-from-surface' });
    expect(calls).toEqual([]);
  });

  it('a removal here of a surface message tells the operators once per message, and never where its author removed it there', async () => {
    const told: string[] = [];
    const refs: Record<string, Record<string, unknown>> = {
      [refKey({ connectorId: 'slack-premium' }, 'p-1')]: { messageRef: ORIGINAL_TS, fromSurface: true, grant: 'g-1' },
      [refKey({ connectorId: 'slack-premium' }, 'p-2')]: { messageRef: ORIGINAL_TS, fromSurface: true, grant: 'g-1' },
      [refKey({ connectorId: 'slack-premium' }, 'p-9')]: { messageRef: '1800000000.000900', fromSurface: true, grant: 'g-9', removedOnSurface: true },
    };
    const seen = new Set<string>();
    const deps: MirrorDeps = {
      bindingsOf: async () => [{ connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APP'] }],
      conversationMembers: async () => [JORDAN], personOf: async () => JORDAN, accountOf: async () => 'U0JORDAN',
      call: async () => ({ ok: true }),
      refs: { ...memoryRefs(), get: async (k) => refs[k] ?? null },
      textOf: async () => null, cameFromSurface: async () => false,
      // AS DEPLOYED: one claim per grant.
      originalRemains: async (_b, _arn, ref) => { if (seen.has(ref.grant ?? '')) return; seen.add(ref.grant ?? ''); told.push(ref.grant ?? ''); },
    };
    for (const id of ['p-1', 'p-2', 'p-9']) await mirrorMessage({ event: 'DELETE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: id, senderArn: JORDAN, text: '', targets: [] }, CLIENT_SURFACES, deps);
    expect(told).toEqual(['g-1']);
  });
});
