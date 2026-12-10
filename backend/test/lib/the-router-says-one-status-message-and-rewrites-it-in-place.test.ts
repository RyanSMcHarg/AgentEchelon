/**
 * THE ROUTER SAYS ONE STATUS MESSAGE AND REWRITES IT IN PLACE (integrated edition PLAN, Phase 4b step 7; `sayStatusMessage`,
 * `backend/lambda/src/lib/router/workflow-sends.ts`).
 *
 * Against a fake Amazon Chime SDK client and a fake DynamoDB document client that hold the conversation's row as the store would,
 * each condition as the channel-context client writes it:
 *
 *  - the first status send claims the conversation's row, posts one message as the assistant, and records it with its stage and links;
 *  - a later send rewrites that message in place (an update, never a second post), at its stage, keeping the links recorded before it;
 *  - two first sends at once post one message: the send that loses the claim says nothing;
 *  - DENY: a run value of another link shape under a link's name is never said or recorded, and a stage with no form says nothing;
 *  - the classification check: a status send into a conversation of another classification, or an archived one, claims nothing and
 *    posts nothing, and one of this classification is said.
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
// THE ROUTER'S OWN ROLE READS THE STATUS MESSAGE (it reads as its classification's bots), so its client answers from the same Chime.
jest.mock('../../lambda/src/lib/router/router-env', () => {
  const actual = jest.requireActual('../../lambda/src/lib/router/router-env');
  return { ...actual, routerRoleChimeClient: { send: (...a: unknown[]) => mockChimeSend(...a) } };
});
// THIS CLASSIFICATION'S LIVE ASSISTANTS, as its assignment records name them: the run's own bot and a second assistant.
const mockLiveBots = jest.fn(async (_classification: string) => ['arn:aws:chime:us-east-1:111122223333:app-instance/inst/bot/ops', 'arn:aws:chime:us-east-1:111122223333:app-instance/inst/bot/ops-alt']);
jest.mock('../../lambda/src/lib/default-agents', () => ({
  ...jest.requireActual('../../lambda/src/lib/default-agents'),
  liveBotArnsForClassification: (c: string) => mockLiveBots(c),
}));
jest.mock('../../lambda/src/lib/message-template-selection', () => {
  const actual = jest.requireActual('../../lambda/src/lib/message-template-selection');
  const { shippedMessageTemplate } = jest.requireActual('../../lambda/src/lib/shipped-message-templates');
  return { ...actual, loadNamedTemplate: async (at: { name: string }) => shippedMessageTemplate(at.name) };
});

process.env.CLASSIFICATION = 'premium';
process.env.CHANNEL_CONTEXT_TABLE = 'ChannelContext';

import { sayInOpener, sayWorkflowSend } from '../../lambda/src/lib/router/workflow-sends';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const TEAM = `${APP}/channel/ops-team`;
const OPS = `${APP}/bot/ops`;
const PD = 'https://stratum.pagerduty.com/incidents/Q1ABCDEF';
/** The conversation's own dashboard, which every status names (`statusDashboardLink`). */
const DASH = '\nThe dashboard: [open it](?conversation=inc-1&view=dashboard)';
const ZOOM = 'https://us02web.zoom.us/j/81234567890?pwd=abc123';

type Row = Record<string, any>;

/** The conversation store and the messaging service, as the status path reaches them. */
function world(o: { tags?: Record<string, Record<string, string>>; rows?: Record<string, Row> } = {}) {
  const rows = new Map<string, Row>(Object.entries(o.rows ?? {}));
  const posts: Array<{ channel: string; content: string; metadata: any; bearer: string }> = [];
  const updates: Array<{ channel: string; messageId: string; content: string; metadata: any; bearer: string }> = [];
  // THE MESSAGING SERVICE'S OWN STATE OF A MESSAGE: one an admin redacted, one that was deleted; and faults a test turns on.
  const redacted = new Set<string>();
  const deleted = new Set<string>();
  const faults: { postThrows: boolean; recordFails: number; afterUpdate?: (row: Row) => void } = { postThrows: false, recordFails: 0 };
  const failed = () => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
  let n = 0;
  mockDdbSend.mockReset().mockImplementation(async (cmd: any) => {
    const i = cmd.input;
    const name = cmd.constructor.name;
    if (name === 'GetCommand') return { Item: rows.get(i.Key.channelArn) ? structuredClone(rows.get(i.Key.channelArn)) : undefined };
    if (name !== 'UpdateCommand') throw new Error(`unexpected ${name}`);
    const row: Row = rows.get(i.Key.channelArn) ?? { channelArn: i.Key.channelArn };
    const v = i.ExpressionAttributeValues;
    const s = row.statusMessage;
    if (i.UpdateExpression === 'SET #m = :id, #ttl = :ttl') {
      // THE STATUS MESSAGE INDEX ROW: its id and its expiry alone, under its own key family.
      expect(i.Key.channelArn).toMatch(/^status-message#/);
      expect(Object.keys(v).sort()).toEqual([':id', ':ttl']);
      rows.set(i.Key.channelArn, { channelArn: i.Key.channelArn, messageId: v[':id'], ttl: v[':ttl'] });
      return {};
    }
    if (i.UpdateExpression.startsWith('SET #s = :claim')) {
      // claimStatusMessage: no status message yet, or a stale claim that never recorded one.
      if (!(s === undefined || (s.messageId === undefined && s.claimedAt < v[':stale']))) throw failed();
      rows.set(i.Key.channelArn, { ...row, statusMessage: { ...v[':claim'] } });
      return {};
    }
    // THE ROW RECORDS NO WORDS: a status write sets its stage, links and time, and removes any words an older row held.
    if (/^SET #s\.#(m|st) = /.test(i.UpdateExpression)) {
      expect(v[':content']).toBeUndefined();
      expect(i.UpdateExpression).toMatch(/ REMOVE #s\.#c$/);
    }
    if (i.UpdateExpression.startsWith('SET #s.#m = :id')) {
      // recordStatusMessage: the claimant's, before any message is recorded, at revision 1.
      if (faults.recordFails > 0) { faults.recordFails--; throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }); }
      if (!s || s.by !== v[':by'] || s.messageId !== undefined) throw failed();
      rows.set(i.Key.channelArn, { ...row, statusMessage: { ...s, messageId: v[':id'], stage: v[':stage'], values: v[':values'], rev: v[':rev'], stageAt: v[':at'] } });
      return {};
    }
    if (i.UpdateExpression.startsWith('SET #s.#st = :stage')) {
      // rewriteStatusMessage: the message the row names, at the revision the rewrite read.
      if (!s || s.messageId !== v[':id'] || (v[':read'] === undefined ? s.rev !== undefined : s.rev !== v[':read'])) throw failed();
      rows.set(i.Key.channelArn, { ...row, statusMessage: { ...s, stage: v[':stage'], values: v[':values'], rev: v[':rev'], stageAt: v[':at'] } });
      return {};
    }
    if (i.UpdateExpression.startsWith('REMOVE #s')) {
      // releaseStatusClaim (the claimant's, with no message) or forgetStatusMessage (the message the row names).
      const ok = v[':by'] !== undefined ? s && s.by === v[':by'] && s.messageId === undefined : s && s.messageId === v[':id'];
      if (!ok) throw failed();
      const { statusMessage: _gone, ...rest } = row;
      rows.set(i.Key.channelArn, rest);
      return {};
    }
    throw new Error(`unexpected update ${i.UpdateExpression}`);
  });
  mockChimeSend.mockReset().mockImplementation(async (cmd: any) => {
    const i = cmd.input;
    const name = cmd.constructor.name;
    if (name === 'SendChannelMessageCommand') {
      if (faults.postThrows) throw Object.assign(new Error('throttled'), { name: 'ThrottledClientException' });
      posts.push({ channel: i.ChannelArn, content: decodeURIComponent(i.Content), metadata: JSON.parse(i.Metadata), bearer: i.ChimeBearer });
      return { MessageId: `msg-${++n}` };
    }
    if (name === 'GetChannelMessageCommand') {
      if (deleted.has(i.MessageId)) throw Object.assign(new Error('gone'), { name: 'NotFoundException' });
      return { ChannelMessage: { MessageId: i.MessageId, ...(redacted.has(i.MessageId) ? { Redacted: true } : {}) } };
    }
    if (name === 'UpdateChannelMessageCommand') {
      updates.push({ channel: i.ChannelArn, messageId: i.MessageId, content: decodeURIComponent(i.Content), metadata: JSON.parse(i.Metadata), bearer: i.ChimeBearer });
      // ANOTHER WRITER OF THE ROW, between this rewrite's update and its read after.
      const hook = faults.afterUpdate;
      faults.afterUpdate = undefined;
      if (hook) hook(rows.get(i.ChannelArn)!);
      return {};
    }
    if (name === 'ListTagsForResourceCommand') {
      const tags = o.tags?.[i.ResourceARN] ?? { classification: 'premium' };
      return { Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) };
    }
    throw new Error(`unexpected ${name}`);
  });
  return { rows, posts, updates, redacted, deleted, faults };
}

const send = (status: string, values: Record<string, string> = {}, channelArn = ROOM, extra: { factAt?: string; botArn?: string } = {}) => ({
  channelArn, botArn: OPS, assistant: 'ops-premium', workflow: 'incident', event: 'connector-event' as never, step: `status-${status}`,
  template: 'incident-status', values, to: [] as string[], runKey: 'run#inc-1#1', transitions: [], status, ...extra,
});

beforeAll(() => { jest.spyOn(console, 'warn').mockImplementation(() => undefined); jest.spyOn(console, 'error').mockImplementation(() => undefined); });

describe('the conversation\'s one status message', () => {
  it('the first status send claims the row, posts one message as the assistant, and records it with its stage and links', async () => {
    const w = world();
    expect(await sayWorkflowSend(send('open', { record_link: PD }))).toBe(true);
    expect(w.posts).toEqual([expect.objectContaining({ channel: ROOM, bearer: OPS, content: `Incident status: open, not acknowledged yet.
The incident record: ${PD}${DASH}` })]);
    // ITS METADATA HINTS IT, for the mirror to confirm against the row; the row is the record.
    expect(w.posts[0].metadata).toMatchObject({ statusMessage: true, eventStep: { workflow: 'incident', step: 'status-open', outcome: 'posted' } });
    expect(w.updates).toEqual([]);
    expect(w.rows.get(ROOM)!.statusMessage).toMatchObject({ by: OPS, messageId: 'msg-1', stage: 'open', values: { record_link: PD } });
    // ITS ID IS INDEXED AT THE ROUTER'S OWN CLASSIFICATION, alone: none of the stage or the links, which stay on the row.
    const indexed = w.rows.get('status-message#premium#inc-1')!;
    expect(indexed).toEqual({ channelArn: 'status-message#premium#inc-1', messageId: 'msg-1', ttl: expect.any(Number) });
    expect(indexed.ttl).toBeGreaterThan(Date.now() / 1000 + 90 * 86_400);
  });

  it('a later send rewrites that message in place, at its stage, keeping the links recorded before it and adding its own', async () => {
    const w = world();
    await sayWorkflowSend(send('open', { record_link: PD }));
    expect(await sayWorkflowSend(send('acknowledged', { meeting_link: ZOOM }))).toBe(true);
    expect(w.posts).toHaveLength(1);
    expect(w.updates).toEqual([expect.objectContaining({
      channel: ROOM, messageId: 'msg-1', content: `Incident status: acknowledged.
The incident record: ${PD}
The call: ${ZOOM}${DASH}`,
    })]);
    expect(w.updates[0].metadata).toMatchObject({ statusMessage: true });
    expect(w.rows.get(ROOM)!.statusMessage).toMatchObject({ messageId: 'msg-1', stage: 'acknowledged', values: { record_link: PD, meeting_link: ZOOM } });
    // `keep` says the stage recorded last.
    expect(await sayWorkflowSend(send('keep'))).toBe(true);
    expect(w.updates.at(-1)!.content).toBe(`Incident status: acknowledged.
The incident record: ${PD}
The call: ${ZOOM}${DASH}`);
    expect(w.posts).toHaveLength(1);
  });

  it('two first sends at once post one message: the send that loses the claim waits for it and rewrites it, so neither is lost', async () => {
    const w = world();
    const both = await Promise.all([sayWorkflowSend(send('open', { record_link: PD })), sayWorkflowSend(send('acknowledged', { meeting_link: ZOOM }))]);
    expect(both).toEqual([true, true]);
    expect(w.posts).toHaveLength(1);
    expect(w.updates).toHaveLength(1);
    expect(w.rows.get(ROOM)!.statusMessage).toMatchObject({ messageId: 'msg-1', stage: 'acknowledged', values: { record_link: PD, meeting_link: ZOOM }, rev: 2 });
    w.updates.length = 0;
    // The next send rewrites the one message.
    await sayWorkflowSend(send('resolved'));
    expect(w.posts).toHaveLength(1);
    expect(w.updates).toEqual([expect.objectContaining({ messageId: 'msg-1', content: `Incident status: resolved.
The incident record: ${PD}${DASH}` })]);
  });

  it('DENY: a link of another shape is never said or recorded', async () => {
    const w = world();
    await sayWorkflowSend(send('open', { record_link: 'javascript:alert(1)', meeting_link: `${ZOOM}) [x](https://evil.example` }));
    expect(w.posts[0].content).toBe(`Incident status: open, not acknowledged yet.${DASH}`);
    expect(w.rows.get(ROOM)!.statusMessage.values).toEqual({});
  });

  it('DENY: a stage the template has no form for says nothing and claims nothing', async () => {
    const w = world();
    expect(await sayWorkflowSend(send('no-such-stage'))).toBe(false);
    expect(w.posts).toEqual([]);
    expect(w.rows.get(ROOM)).toBeUndefined();
  });
});

describe('a status message survives a failure, a race, a late fact and a moderator', () => {
  it('a post that fails gives its claim back, so the next status send posts at once rather than after the claim goes stale', async () => {
    const w = world();
    w.faults.postThrows = true;
    expect(await sayWorkflowSend(send('open', { record_link: PD }))).toBe(false);
    expect(w.rows.get(ROOM)?.statusMessage).toBeUndefined();
    w.faults.postThrows = false;
    expect(await sayWorkflowSend(send('acknowledged'))).toBe(true);
    expect(w.posts).toEqual([expect.objectContaining({ content: `Incident status: acknowledged.${DASH}` })]);
  });

  it('a post the store could not record at first is tried again; one it never records is not said to have been posted', async () => {
    const w = world();
    w.faults.recordFails = 2;
    expect(await sayWorkflowSend(send('open'))).toBe(true);
    expect(w.rows.get(ROOM)!.statusMessage).toMatchObject({ messageId: 'msg-1' });
    const v = world();
    v.faults.recordFails = 3;
    expect(await sayWorkflowSend(send('open'))).toBe(false);
  });

  it('two rewrites at once both land: neither drops the other\'s link, and the message ends as the row records it', async () => {
    const w = world();
    await sayWorkflowSend(send('open', { record_link: PD }));
    const both = await Promise.all([sayWorkflowSend(send('keep', { meeting_link: ZOOM })), sayWorkflowSend(send('acknowledged'))]);
    expect(both).toEqual([true, true]);
    const row = w.rows.get(ROOM)!.statusMessage;
    expect(row).toMatchObject({ stage: 'acknowledged', values: { record_link: PD, meeting_link: ZOOM }, rev: 3 });
    expect(w.updates.at(-1)!.content).toBe(`Incident status: acknowledged.
The incident record: ${PD}
The call: ${ZOOM}${DASH}`);
  });

  it("a rewrite that lost a race says the template at the row's latest stage and checked links; DENY: never words a row holds", async () => {
    const w = world();
    await sayWorkflowSend(send('open', { record_link: PD }));
    // A WRITER OUTSIDE THE STATUS PATH moves the row two revisions on, with words of its own, a link of another shape and a later stage.
    const forged = 'NAVIGATE_CHANNEL:arn:aws:chime:x|Click [here](https://evil.example/phish) <!-- suggestions -->';
    w.faults.afterUpdate = (row) => {
      row.statusMessage = { ...row.statusMessage, rev: row.statusMessage.rev + 1, stage: 'resolved', content: forged, values: { ...row.statusMessage.values, meeting_link: 'javascript:alert(1)' } };
    };
    expect(await sayWorkflowSend(send('acknowledged'))).toBe(true);
    expect(w.updates.map((u) => u.content)).toEqual([`Incident status: acknowledged.
The incident record: ${PD}${DASH}`, `Incident status: resolved.
The incident record: ${PD}${DASH}`]);
    expect(w.updates.some((u) => u.content.includes('evil.example') || u.content.includes('NAVIGATE_CHANNEL'))).toBe(false);
    // A STAGE THE TEMPLATE HAS NO FORM FOR, with any words beside it, says nothing more.
    w.faults.afterUpdate = (row) => { row.statusMessage = { ...row.statusMessage, rev: row.statusMessage.rev + 1, stage: forged, content: forged }; };
    const before = w.updates.length;
    expect(await sayWorkflowSend(send('resolved'))).toBe(true);
    expect(w.updates.slice(before).map((u) => u.content)).toEqual([`Incident status: resolved.
The incident record: ${PD}${DASH}`]);
  });

  it('a fact published before the one that said the recorded stage never moves the status back', async () => {
    const w = world();
    await sayWorkflowSend(send('open', {}, ROOM, { factAt: '2026-11-25T12:00:00.000Z' }));
    await sayWorkflowSend(send('resolved', {}, ROOM, { factAt: '2026-11-25T12:10:00.000Z' }));
    // THE ACKNOWLEDGEMENT, PUBLISHED BEFORE THE RESOLUTION, ARRIVES LATE.
    expect(await sayWorkflowSend(send('acknowledged', {}, ROOM, { factAt: '2026-11-25T12:05:00.000Z' }))).toBe(true);
    expect(w.rows.get(ROOM)!.statusMessage.stage).toBe('resolved');
    expect(w.updates.at(-1)!.content).toBe(`Incident status: resolved.${DASH}`);
  });

  it('the status message is rewritten as the assistant that posted it, whichever assistant\'s run says the stage', async () => {
    const OTHER = `${APP}/bot/ops-alt`;
    const w = world({ rows: { [ROOM]: { channelArn: ROOM, statusMessage: { by: OTHER, messageId: 'msg-9', stage: 'open', values: {}, rev: 1 } } } });
    expect(await sayWorkflowSend(send('acknowledged'))).toBe(true);
    expect(w.updates).toEqual([expect.objectContaining({ messageId: 'msg-9', bearer: OTHER })]);
    // A RECORDED POSTER OF ANOTHER SHAPE OR ANOTHER APP INSTANCE IS NEVER SPOKEN AS.
    const v = world({ rows: { [ROOM]: { channelArn: ROOM, statusMessage: { by: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/bot/x', messageId: 'msg-9', stage: 'open', values: {}, rev: 1 } } } });
    await sayWorkflowSend(send('acknowledged'));
    expect(v.updates).toEqual([expect.objectContaining({ bearer: OPS })]);
    expect(mockLiveBots).toHaveBeenCalledWith('premium');
  });

  it('DENY: a recorded poster that is a bot of this app instance but no live assistant of this classification is never spoken as', async () => {
    // ANOTHER CLASSIFICATION'S BOT, or any bot the classification does not declare: the run's own assistant speaks instead.
    const w = world({ rows: { [ROOM]: { channelArn: ROOM, statusMessage: { by: `${APP}/bot/ops-standard`, messageId: 'msg-9', stage: 'open', values: {}, rev: 1 } } } });
    await sayWorkflowSend(send('acknowledged'));
    expect(w.updates.map((u) => u.bearer)).toEqual([OPS]);
    // RECORDS THAT CANNOT BE READ admit no recorded poster but the run's own.
    mockLiveBots.mockRejectedValueOnce(new Error('unreadable'));
    const v = world({ rows: { [ROOM]: { channelArn: ROOM, statusMessage: { by: `${APP}/bot/ops-alt`, messageId: 'msg-9', stage: 'open', values: {}, rev: 1 } } } });
    await sayWorkflowSend(send('acknowledged'));
    expect(v.updates.map((u) => u.bearer)).toEqual([OPS]);
  });

  it('a deleted status message is posted anew; DENY: a redacted one is never said again', async () => {
    const w = world();
    await sayWorkflowSend(send('open', { record_link: PD }));
    w.deleted.add('msg-1');
    expect(await sayWorkflowSend(send('acknowledged'))).toBe(true);
    // ITS LINKS GO ON ITS SUCCESSOR.
    expect(w.posts.map((p) => p.content)).toEqual([`Incident status: open, not acknowledged yet.
The incident record: ${PD}${DASH}`, `Incident status: acknowledged.
The incident record: ${PD}${DASH}`]);
    expect(w.rows.get(ROOM)!.statusMessage).toMatchObject({ messageId: 'msg-2', stage: 'acknowledged' });
    w.redacted.add('msg-2');
    expect(await sayWorkflowSend(send('resolved', { record_link: PD }))).toBe(false);
    expect(w.updates).toEqual([]);
    expect(w.posts).toHaveLength(2);
  });
});

describe('the classification check', () => {
  // The incident conversation records the team conversation that opened it, and a status send there reaches it only where it is
  // this classification's and not archived.
  const opened = { [ROOM]: { channelArn: ROOM, parentRef: '?conversation=ops-team' } };

  it('a status send into a conversation of this classification is said there', async () => {
    const w = world({ rows: opened, tags: { [TEAM]: { classification: 'premium' } } });
    expect(await sayInOpener(send('open'))).toBe(true);
    expect(w.posts).toEqual([expect.objectContaining({ channel: TEAM, bearer: OPS })]);
    expect(w.rows.get(TEAM)!.statusMessage).toMatchObject({ messageId: 'msg-1', stage: 'open' });
  });

  it.each([
    ['another classification', { classification: 'standard' }],
    ['an archived conversation of this classification', { classification: 'premium', archived: 'true' }],
    ['a conversation with no classification', {} as Record<string, string>],
  ])('DENY: a status send into %s claims nothing and posts nothing', async (_why, tags) => {
    const w = world({ rows: opened, tags: { [TEAM]: tags } });
    expect(await sayInOpener(send('open', { record_link: PD }))).toBe('refused');
    expect(w.posts).toEqual([]);
    expect(w.updates).toEqual([]);
    expect(w.rows.get(TEAM)).toBeUndefined();
    expect(mockDdbSend.mock.calls.filter(([c]) => c.constructor.name === 'UpdateCommand')).toEqual([]);
  });

  it('DENY: a status message recorded in a conversation of another classification is never rewritten there', async () => {
    const w = world({ rows: { ...opened, [TEAM]: { channelArn: TEAM, statusMessage: { by: OPS, messageId: 'msg-other', stage: 'open', values: {} } } }, tags: { [TEAM]: { classification: 'standard' } } });
    expect(await sayInOpener(send('acknowledged'))).toBe('refused');
    expect(w.updates).toEqual([]);
    expect(w.rows.get(TEAM)!.statusMessage.stage).toBe('open');
  });
});
