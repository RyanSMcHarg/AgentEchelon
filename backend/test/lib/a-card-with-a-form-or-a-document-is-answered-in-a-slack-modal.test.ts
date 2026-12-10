/**
 * A CARD WITH A FORM OR A DOCUMENT IS ANSWERED IN A SLACK MODAL (integrated edition PLAN, Phase 4b step 8; "Where a participant still
 * leaves Slack", item 4).
 *
 *  - The mirror renders such a card as one button that opens it, never as text to press in the chat app; its words come from the
 *    task's own record, never from the message's Metadata.
 *  - The press opens a modal at once (Slack's trigger lives about three seconds), then the presser is resolved exactly as a press is,
 *    the task service is asked, as them, what the card shows, and the modal is rewritten with it: every word plain text, a document's
 *    recorded text in blocks of Slack's size, a form's fields as inputs and the state's choices as one radio input. The modal's
 *    metadata carries the channel, thread, task and state, and the shown version's key and recorded hash.
 *  - A document too long to show whole, or with no recorded text, is said so, and approval is not offered for it.
 *  - The submission is a verified interaction, decided by the same presser check and the same press route and role, carrying the
 *    choice, the answers and the version's key and hash; the route holds their shapes and the task service holds them to the record
 *    (`an-approval-names-the-version-it-approves`: a version whose recorded hash differs is `DOCUMENT_MOVED`).
 *  - DENY: an unlinked presser, a non-member, a conversation of another classification, a card the task service will not show, a
 *    lapsed trigger, a submission whose metadata names more than it should, an approval naming a version without its hash, a modal
 *    over Slack's caps, and a modal from any sender alias but the vend's: each shows or moves nothing.
 */
import { createHmac } from 'crypto';
import { decideQueuedDelivery, type CardView, type VendDeps } from '../../lambda/src/lib/connectors/person-vend';
import { SLACK_CARD_MODAL, SLACK_CARD_OPEN_ACTION, SLACK_MODAL_OPEN_LINK, slackSurface } from '../../lambda/src/lib/client-surface/slack';
import { surfaceCallMisfit, type SurfaceCall, type SurfaceModal } from '../../lambda/src/lib/client-surface/surface';
import { mirroredMessageOf } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { surfacePress, type SurfacePressDeps } from '../../lambda/src/lib/client-surface/surface-press';
import { handleSurfaceCall, _resetSurfaceSenderCache, type SurfaceSenderConfig } from '../../lambda/src/surface-sender';
import type { ParticipantOutcome } from '../../lambda/src/lib/connector-participants';

const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const SECRET = 'signing-secret';
const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/cm-1`;
const MARIA = `${APP}/user/person-maria`;
const CONNECTOR = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] };
const TRIGGER = '1800000000.4242.abcdef0123';
const SHA = 'a'.repeat(64);
const KEY = 'generated-docs/premium/cm-1/initial-notice.md';

const interaction = (payload: Record<string, unknown>) => new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
const queued = (raw: string) => ({
  connectorId: 'slack-premium', kind: 'interactions', body: Buffer.from(raw).toString('base64'), timestamp: TS,
  signature: `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${raw}`).digest('hex')}`, receivedAt: NOW,
});
const open = (value: unknown = { t: 'task-9', s: 'awaiting-approval' }, over: Record<string, unknown> = {}) => queued(interaction({
  type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0MARIA', team_id: 'T0STRATUM' }, channel: { id: 'C0CUSTOMER' }, trigger_id: TRIGGER,
  actions: [{ action_id: SLACK_CARD_OPEN_ACTION, value: JSON.stringify(value), action_ts: '1800000000.000500' }], ...over,
}));
const submit = (meta: Record<string, unknown>, values: Record<string, unknown>, over: Record<string, unknown> = {}) => queued(interaction({
  type: 'view_submission', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0MARIA', team_id: 'T0STRATUM' }, trigger_id: TRIGGER,
  view: { id: 'V0MODAL', callback_id: SLACK_CARD_MODAL, private_metadata: JSON.stringify(meta), state: { values } }, ...over,
}));
const chose = (choice: string) => ({ choice: { v: { type: 'radio_buttons', selected_option: { value: choice } } } });

const LINK = `https://docs-bucket.s3.us-east-1.amazonaws.com/${KEY}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=900&X-Amz-Signature=${'b'.repeat(64)}&x-id=GetObject`;
const DOC_VIEW: CardView = { taskId: 'task-9', state: 'awaiting-approval', choices: ['approved', 'changes_requested'], document: { key: KEY, name: 'initial-notice.md', sha256: SHA, url: LINK } };
const APP_URL = 'https://chat.example.com';

function vend(o: { person?: ParticipantOutcome; member?: boolean; watch?: { room: string; classification: string } | null; view?: { ok: boolean; view?: CardView; code?: string }; opened?: { viewId?: string; error?: string }; press?: { ok: boolean; code?: string } } = {}) {
  const pressed: unknown[] = [];
  const viewed: unknown[] = [];
  const opens: SurfaceCall[] = [];
  const notices: SurfaceCall[] = [];
  const deps: VendDeps = {
    now: () => NOW, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
    person: async () => o.person ?? { role: 'sender', state: 'admitted', personArn: MARIA },
    conversationOf: async () => (o.watch === undefined ? { room: ROOM, classification: 'premium' } : o.watch),
    isMember: async () => o.member ?? true,
    extract: async () => null, claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined,
    postAsPerson: async () => { throw new Error('a modal posts nothing'); },
    notice: async (_t, call) => { notices.push(call); },
    noticeText: (form) => `[${form}]`,
    mintLink: async () => null,
    pressTask: async (p) => { pressed.push(p); return o.press ?? { ok: true }; },
    viewTask: async (v) => { viewed.push(v); return o.view ?? { ok: true, view: DOC_VIEW }; },
    openModal: async (_t, call) => { opens.push(call); return o.opened ?? { viewId: 'V0MODAL' }; },
  };
  return { pressed, viewed, opens, notices, decide: (m: unknown) => decideQueuedDelivery(m, CONNECTOR, APP, deps) };
}

describe('the mirror offers a card with a form or a document as one button that opens it', () => {
  const stored = (task: Record<string, unknown>) => mirroredMessageOf({
    EventType: 'CREATE_CHANNEL_MESSAGE',
    Payload: { ChannelArn: ROOM, MessageId: 'm-1', Sender: { Arn: `${APP}/bot/ops` }, Content: encodeURIComponent('Approve the initial notice.'), Metadata: JSON.stringify({ task }) },
  } as never);

  it.each([
    ['a document', { id: 'task-9', state: 'awaiting-approval', choices: ['approved', 'changes_requested'], documents: true }],
    ['a form', { id: 'task-9', state: 'awaiting', choices: ['answered'], fields: [{ name: 'accounts', type: 'number' }] }],
  ])('a card with %s opens', (_what, task) => {
    expect(stored(task)?.card).toMatchObject({ taskId: 'task-9', opens: true });
  });

  it('its one button names the task and the state alone, and its title is escaped, so nothing in it is markup', () => {
    const req = slackSurface.request({ op: 'card', channel: 'C0CUSTOMER', card: { taskId: 'task-9', state: 'awaiting-approval', title: '<!channel> approve', choices: [], open: 'Open' } })!;
    const blocks = JSON.parse(req.form.blocks);
    expect(blocks[0]).toEqual({ type: 'section', text: { type: 'mrkdwn', text: '&lt;!channel&gt; approve', verbatim: true } });
    expect(blocks[1].elements).toEqual([{ type: 'button', action_id: SLACK_CARD_OPEN_ACTION, style: 'primary', text: { type: 'plain_text', text: 'Open' }, value: JSON.stringify({ t: 'task-9', s: 'awaiting-approval' }) }]);
  });

  it("a pinned card (an incident's owner card) is offered here on its own message, since a surface has no band to decide it in", () => {
    expect(stored({ id: 'task-9', state: 'open', choices: ['acknowledged', 'resolved'], pinned: true })?.card).toEqual({ taskId: 'task-9', state: 'open', choices: ['acknowledged', 'resolved'] });
  });
});

describe('the press opens the modal, and the record fills it', () => {
  it('opens at once with the loading line, then names the document, offers its download, and binds the version named', async () => {
    const v = vend();
    expect(await v.decide(open())).toEqual({ disposition: 'answered', action: 'card-opened' });
    expect(v.opens).toEqual([{ op: 'modal-open', trigger: TRIGGER, modal: { title: '[modalTitle]', close: '[modalClose]', text: ['[modalLoading]'] }, app: 'A0OPS' }]);
    expect(v.viewed).toEqual([{ personArn: MARIA, channelArn: ROOM, taskId: 'task-9', state: 'awaiting-approval' }]);
    const update = v.notices[0] as Extract<SurfaceCall, { op: 'modal-update' }>;
    expect(update).toMatchObject({ op: 'modal-update', viewId: 'V0MODAL', app: 'A0OPS' });
    expect(update.modal.text).toEqual(['initial-notice.md', '[documentRead]']);
    expect(update.modal.open).toEqual({ label: '[documentOpen]', url: LINK });
    // EACH CHOICE SAID AS THE CARD'S BUTTONS AND THE CHAT APP SAY IT, never its raw state name.
    expect(update.modal.choices).toEqual([{ choice: 'approved', label: 'Approve' }, { choice: 'changes_requested', label: 'changes requested' }]);
    expect(JSON.parse(update.modal.meta!)).toEqual({ c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting-approval', d: KEY, h: SHA });
    // AS SLACK SHOWS IT: every word plain text, nothing parsed as markup, a mention or a link, and one button that downloads the version.
    const view = JSON.parse(slackSurface.request(update, { vendors: [], appUrl: APP_URL })!.form.view);
    expect(view).toMatchObject({ type: 'modal', callback_id: SLACK_CARD_MODAL, title: { type: 'plain_text' }, submit: { type: 'plain_text' } });
    expect(JSON.stringify(view)).not.toContain('"mrkdwn"');
    expect(view.blocks.find((b: any) => b.block_id === 'ae-open')).toEqual({
      type: 'actions', block_id: 'ae-open', elements: [{ type: 'button', action_id: SLACK_MODAL_OPEN_LINK, text: { type: 'plain_text', text: '[documentOpen]', emoji: false }, url: LINK }],
    });
    expect(surfaceCallMisfit(slackSurface, update)).toBeUndefined();
  });

  it('DENY: no word of the document reaches the surface: the card view carries none, and the modal says only its name', async () => {
    const v = vend();
    await v.decide(open());
    expect(DOC_VIEW.document).not.toHaveProperty('text');
    const said = JSON.stringify(v.notices);
    expect(said).not.toContain('Dear customer');
  });

  it.each([
    ['a link to another host', `https://example.com/x?X-Amz-Signature=${'b'.repeat(64)}`],
    ['a host that only starts like S3', `https://b.s3.amazonaws.com.example.com/x?X-Amz-Signature=${'b'.repeat(64)}`],
    ['an unsigned S3 link', 'https://docs-bucket.s3.us-east-1.amazonaws.com/generated-docs/premium/cm-1/initial-notice.md'],
    ['an http link', LINK.replace('https:', 'http:')],
    ['a link over the 3,000 characters a button holds', `${LINK}&pad=${'p'.repeat(3000)}`],
  ])('DENY: with %s, the modal draws no link button and the sender refuses it', (_why, url) => {
    const update: SurfaceCall = { op: 'modal-update', viewId: 'V0MODAL', modal: { title: 'Your task', close: 'Close', text: ['x'], open: { label: 'Download the document', url } } };
    const view = JSON.parse(slackSurface.request(update, { vendors: [], appUrl: APP_URL })!.form.view);
    expect(view.blocks.some((b: any) => b.block_id === 'ae-open')).toBe(false);
    expect(surfaceCallMisfit(slackSurface, update)).toBe('a modal link of the wrong shape');
  });

  it.each([
    ['no download link', undefined],
    ['a link of another shape', 'https://example.com/initial-notice.md'],
  ])('DENY: a version with %s is named, said so, and not offered for approval', async (_why, url) => {
    const v = vend({ view: { ok: true, view: { ...DOC_VIEW, document: { key: KEY, name: 'initial-notice.md', sha256: SHA, ...(url ? { url } : {}) } } } });
    await v.decide(open());
    const update = v.notices[0] as Extract<SurfaceCall, { op: 'modal-update' }>;
    expect(update.modal.text).toEqual(['initial-notice.md', '[documentUnrecorded]']);
    expect(update.modal.open).toBeUndefined();
    expect(update.modal.choices).toEqual([{ choice: 'changes_requested', label: 'changes requested' }]);
    expect(JSON.parse(update.modal.meta!)).not.toHaveProperty('d');
  });

  it('DENY: the link button\'s own press asks nothing of the deployment', async () => {
    const v = vend();
    const press = queued(interaction({ type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0MARIA', team_id: 'T0STRATUM' }, actions: [{ action_id: SLACK_MODAL_OPEN_LINK }], view: { id: 'V0MODAL' } }));
    const out = await v.decide(press);
    expect(out.disposition).toBe('refused');
    expect(v.viewed).toEqual([]);
    expect(v.pressed).toEqual([]);
  });

  it('a form shows its fields as inputs, each typed, required where the form says', async () => {
    const v = vend({ view: { ok: true, view: { taskId: 'task-9', state: 'awaiting', choices: ['answered', 'declined'], fields: [{ name: 'accounts', type: 'number', required: true }, { name: 'notes', type: 'text' }, { name: 'paging', type: 'yes-no' }] } } });
    await v.decide(open({ t: 'task-9', s: 'awaiting' }));
    const update = v.notices[0] as Extract<SurfaceCall, { op: 'modal-update' }>;
    const view = JSON.parse(slackSurface.request(update)!.form.view);
    expect(view.blocks.map((b: any) => [b.block_id, b.element?.type, b.optional])).toEqual([
      ['f-accounts', 'number_input', false], ['f-notes', 'plain_text_input', true], ['f-paging', 'radio_buttons', true], ['choice', 'radio_buttons', undefined],
    ]);
    expect(JSON.parse(update.modal.meta!)).toEqual({ c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting' });
  });

  it('a document with a blank name still opens, its name left out rather than a block the modal refuses', async () => {
    const v = vend({ view: { ok: true, view: { ...DOC_VIEW, document: { ...DOC_VIEW.document!, name: ' \t ' } } } });
    expect(await v.decide(open())).toEqual({ disposition: 'answered', action: 'card-opened' });
    const update = v.notices[0] as Extract<SurfaceCall, { op: 'modal-update' }>;
    expect(update.modal.text).toEqual(['[documentRead]']);
    expect(surfaceCallMisfit(slackSurface, update)).toBeUndefined();
  });

  it('DENY: a document with no recorded hash is not offered for approval', async () => {
    const v = vend({ view: { ok: true, view: { ...DOC_VIEW, document: { key: KEY, name: 'initial-notice.md', unrecorded: true } } } });
    await v.decide(open());
    const update = v.notices[0] as Extract<SurfaceCall, { op: 'modal-update' }>;
    expect(update.modal.text).toContain('[documentUnrecorded]');
    expect(update.modal.choices!.map((c) => c.choice)).toEqual(['changes_requested']);
    expect(JSON.parse(update.modal.meta!)).not.toHaveProperty('h');
  });

  it.each<[string, Parameters<typeof vend>[0], string, string]>([
    ['an unlinked presser', { person: { role: 'sender', state: 'unresolved' } }, 'unlinked', '[unlinked]'],
    ['a non-member', { member: false }, 'not-a-member', '[notMember]'],
    ['a conversation of another classification', { watch: { room: ROOM, classification: 'standard' } }, 'other-classification', '[pressRefused]'],
    ['an unbound channel', { watch: null }, 'unresolved-conversation', '[pressRefused]'],
    ['a card the task service will not show (not theirs to decide)', { view: { ok: false, code: 'NOT_ASSIGNEE' } }, 'press-refused', '[pressRefused]'],
  ])('DENY: %s sees nothing of the card', async (_why, o, reason, line) => {
    const v = vend(o);
    expect(await v.decide(open())).toEqual({ disposition: 'refused', reason });
    expect(v.notices).toEqual([{ op: 'modal-update', viewId: 'V0MODAL', modal: { title: '[modalTitle]', close: '[modalClose]', text: [line] }, app: 'A0OPS' }]);
    if (o?.view === undefined && reason !== 'press-refused') expect(v.viewed).toEqual([]);
  });

  it('DENY: a lapsed trigger opens nothing, reads nothing, and the presser is told privately to press again', async () => {
    const v = vend({ opened: { error: 'expired_trigger_id' } });
    expect(await v.decide(open())).toEqual({ disposition: 'refused', reason: 'press-refused' });
    expect(v.viewed).toEqual([]);
    expect(v.notices).toEqual([{ op: 'private-thread', user: 'U0MARIA', text: '[pressAgain]', app: 'A0OPS' }]);
  });

  it.each([
    ['a value naming more than the task and state', { t: 'task-9', s: 'awaiting-approval', p: 'person-sam' }, {}],
    ['no trigger', { t: 'task-9', s: 'awaiting-approval' }, { trigger_id: undefined }],
  ])('DENY: a press with %s is not read as one', async (_why, value, over) => {
    const v = vend();
    expect(await v.decide(open(value, over))).toEqual({ disposition: 'refused', reason: 'not-an-interaction' });
    expect(v.opens).toEqual([]);
  });
});

describe('the submission moves the task through the same press, as the person', () => {
  it('an approval carries the version shown, by its key and recorded hash', async () => {
    const v = vend();
    expect(await v.decide(submit({ c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting-approval', d: KEY, h: SHA }, chose('approved')))).toEqual({ disposition: 'answered', action: 'card-submitted' });
    expect(v.pressed).toEqual([{ personArn: MARIA, channelArn: ROOM, taskId: 'task-9', state: 'awaiting-approval', choice: 'approved', document: KEY, documentSha256: SHA }]);
  });

  it('a form\'s answers are read by each input\'s own type, an empty optional one left out', async () => {
    const v = vend();
    await v.decide(submit({ c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting' }, {
      'f-accounts': { v: { type: 'number_input', value: '12' } }, 'f-notes': { v: { type: 'plain_text_input', value: null } },
      'f-paging': { v: { type: 'radio_buttons', selected_option: { value: 'yes' } } }, ...chose('answered'),
    }));
    expect(v.pressed).toEqual([{ personArn: MARIA, channelArn: ROOM, taskId: 'task-9', state: 'awaiting', choice: 'answered', answers: { accounts: 12, paging: true } }]);
  });

  it.each<[string, Parameters<typeof vend>[0], string]>([
    ['the version moved since it was shown', { press: { ok: false, code: 'DOCUMENT_MOVED' } }, '[pressMoved]'],
    ['the task service refused it', { press: { ok: false, code: 'NOT_ASSIGNEE' } }, '[pressRefused]'],
  ])('DENY: %s: nothing moves, and the presser is told privately', async (_why, o, line) => {
    const v = vend(o);
    expect(await v.decide(submit({ c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting-approval', d: KEY, h: SHA }, chose('approved')))).toEqual({ disposition: 'refused', reason: 'press-refused' });
    expect(v.notices).toEqual([{ op: 'private-thread', user: 'U0MARIA', text: line, app: 'A0OPS' }]);
  });

  it.each([
    ['metadata naming a person', { c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting-approval', p: MARIA }, chose('approved')],
    ['a version with no hash', { c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting-approval', d: KEY }, chose('approved')],
    ['a hash of the wrong shape', { c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting-approval', d: KEY, h: 'short' }, chose('approved')],
    ['no choice', { c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting-approval' }, {}],
    ['an input that is no field', { c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting' }, { other: { v: { type: 'plain_text_input', value: 'x' } }, ...chose('answered') }],
  ])('DENY: a submission with %s moves nothing', async (_why, meta, values) => {
    const v = vend();
    expect(await v.decide(submit(meta, values))).toEqual({ disposition: 'refused', reason: 'not-an-interaction' });
    expect(v.pressed).toEqual([]);
  });

  it('DENY: a modal of another app\'s, or another callback, is not read as a submission', async () => {
    const v = vend();
    expect(await v.decide(submit({ c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting' }, chose('answered'), { view: { callback_id: 'other', private_metadata: '{}', state: { values: {} } } }))).toEqual({ disposition: 'refused', reason: 'not-an-interaction' });
    expect(v.pressed).toEqual([]);
  });

  it.each<[string, Parameters<typeof vend>[0], string]>([
    ['a non-member', { member: false }, 'not-a-member'],
    ['an unlinked presser', { person: { role: 'sender', state: 'unresolved' } }, 'unlinked'],
    ['a channel no conversation of this classification binds', { watch: null }, 'unresolved-conversation'],
  ])('DENY: %s moves nothing', async (_why, o, reason) => {
    const v = vend(o);
    expect(await v.decide(submit({ c: 'C0CUSTOMER', t: 'task-9', s: 'awaiting-approval', d: KEY, h: SHA }, chose('approved')))).toEqual({ disposition: 'refused', reason });
    expect(v.pressed).toEqual([]);
  });
});

describe('the press route serves the view and holds a press\'s answers and version to their shapes', () => {
  const ROLE = 'agent-echelon-connector-task-premium';
  const event = (body: Record<string, unknown>) => ({
    pathParameters: { classification: 'premium', personId: 'person-maria', conversationId: 'cm-1' },
    requestContext: { identity: { userArn: `arn:aws:sts::111122223333:assumed-role/${ROLE}/press-person-maria` } },
    body: JSON.stringify(body),
  });
  const route = () => {
    const advanced: Record<string, unknown>[] = [];
    const viewed: Record<string, unknown>[] = [];
    const deps: SurfacePressDeps = {
      tagsOf: async () => ({ classification: 'premium' }), isMember: async () => true, isCleared: async () => true, rolesHeldBy: async () => [],
      advance: async (_c, input) => { advanced.push(input); return { ok: true, to: 'approved' }; },
      view: async (_c, input) => { viewed.push(input); return { ok: true, view: DOC_VIEW }; },
    };
    return { advanced, viewed, press: (b: Record<string, unknown>) => surfacePress(event(b) as never, { appInstanceArn: APP, resourcePrefix: 'agent-echelon' }, deps) };
  };

  it('a view is read as the path\'s person, for the card it names', async () => {
    const r = route();
    expect(await r.press({ taskId: 'task-9', state: 'awaiting-approval', view: true })).toEqual({ status: 200, body: { view: DOC_VIEW } });
    expect(r.viewed).toEqual([{ taskId: 'task-9', channelArn: ROOM, callerPersonId: 'person-maria', state: 'awaiting-approval' }]);
    expect(r.advanced).toEqual([]);
  });

  it('a press passes its answers and its version, with its hash, to the task service', async () => {
    const r = route();
    await r.press({ taskId: 'task-9', state: 'awaiting-approval', choice: 'approved', document: KEY, documentSha256: SHA, answers: { accounts: 3 } });
    expect(r.advanced[0]).toMatchObject({ choice: 'approved', document: KEY, documentSha256: SHA, answers: { accounts: 3 }, callerPersonId: 'person-maria' });
  });

  it.each([
    ['a view that names anything else', { taskId: 'task-9', state: 's', view: true, choice: 'approved' }],
    ['a version without its hash', { taskId: 'task-9', state: 's', choice: 'approved', document: KEY }],
    ['a hash without its version', { taskId: 'task-9', state: 's', choice: 'approved', documentSha256: SHA }],
    ['answers that are not a map', { taskId: 'task-9', state: 's', choice: 'answered', answers: ['x'] }],
    ['an answer of an unknown shape', { taskId: 'task-9', state: 's', choice: 'answered', answers: { accounts: { nested: true } } }],
    ['too many answers', { taskId: 'task-9', state: 's', choice: 'answered', answers: Object.fromEntries(Array.from({ length: 9 }, (_x, i) => [`f${i}`, 'x'])) }],
  ])('DENY: %s is refused before the task service is asked', async (_why, body) => {
    const r = route();
    expect((await r.press(body)).status).toBe(400);
    expect([...r.advanced, ...r.viewed]).toEqual([]);
  });
});

describe('a modal is held to Slack\'s caps, and only the vend may open one', () => {
  const modal = (over: Partial<SurfaceModal> = {}): SurfaceModal => ({ title: 'Your task', close: 'Close', submit: 'Submit', text: ['x'], choices: [{ choice: 'approved', label: 'approved' }], choiceLabel: 'Your decision', ...over });
  it.each([
    ['a title over 24 characters', modal({ title: 'x'.repeat(25) })],
    ['a text block over 3000 characters', modal({ text: ['x'.repeat(3001)] })],
    ['words over the byte cap', modal({ text: Array.from({ length: 50 }, () => 'é'.repeat(1500)) })],
    ['a choice with no submit', modal({ submit: undefined })],
    ['metadata over 3000 characters', modal({ meta: 'x'.repeat(3001) })],
    ['a link to anything but the presigned link to the document', modal({ open: { label: 'Open the document', url: 'https://attacker.example.com/initial-notice.md' } })],
    ['a link with a blank label', modal({ open: { label: ' ', url: LINK } })],
  ])('DENY: %s is refused', (_why, m) => {
    expect(surfaceCallMisfit(slackSurface, { op: 'modal-update', viewId: 'V0MODAL', modal: m })).toBeDefined();
  });

  it('DENY: a malformed trigger or view id is refused', () => {
    expect(surfaceCallMisfit(slackSurface, { op: 'modal-open', trigger: 'nope', modal: modal() })).toBeDefined();
    expect(surfaceCallMisfit(slackSurface, { op: 'modal-update', viewId: 'C0CHANNEL', modal: modal() })).toBeDefined();
  });

  it('the sender opens a modal for the vend alone', async () => {
    _resetSurfaceSenderCache();
    const C: SurfaceSenderConfig = { connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'], botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks' };
    const urls: string[] = [];
    const deps = {
      paused: async () => false, token: async () => 'xoxb', watch: async () => null, linked: async () => true,
      fetch: async (url: string) => { urls.push(url); return { status: 200, json: async () => ({ ok: true, view: { id: 'V0MODAL' } }) }; },
    };
    const call = { teamId: 'T0STRATUM', call: { op: 'modal-open', trigger: TRIGGER, modal: modal(), app: 'A0OPS' } };
    expect(await handleSurfaceCall(call, 'mirror', C, deps)).toEqual({ ok: false, error: 'op-not-for-this-caller' });
    expect(await handleSurfaceCall(call, 'vend', C, deps)).toEqual({ ok: true, viewId: 'V0MODAL' });
    expect(urls).toEqual(['https://slack.com/api/views.open']);
    expect(await handleSurfaceCall(call, 'vend', C, { ...deps, paused: async () => true })).toEqual({ ok: false, error: 'paused' });
  });
});
