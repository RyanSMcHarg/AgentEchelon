/**
 * A PERSON-APPROVED RELEASE ACROSS CLASSIFICATIONS (DESIGN-PROCESSES section 13; field-service PLAN, owner answer A).
 *
 * The technician approves the visit summary in the workspace (`field`); only then does the field task service record the
 * exact approved text, as recorded when the troubleshooting assistant delivered it, as a release item, and the field router put the `summary` hand-off carrying the item's id alone; the visit's router (`shared`)
 * reads that one item, by a key it composes for itself, and posts the text verbatim.
 *
 * DENY:
 *  - unapproved text is never released or posted;
 *  - the shared router reads only release items addressed to it, so it reads no other field content;
 *  - a release item for another visit or another classification is refused;
 *  - the posted text equals the approved text byte for byte.
 */
// THE RELEASING ROUTER IS THE FIELD CLASSIFICATION'S: its own classification is the release's owner segment.
process.env.CLASSIFICATION = 'field';
import {
  HANDOFF_REFUSED, HANDOFF_SENT, versionEventWorkflowsErrors, versionProcessesErrors, type EventRunContext, type HandoffStep,
} from '../../lambda/src/lib/event-workflow';
import {
  APPROVED_BY_VALUE, APPROVED_DOCUMENT_KEY_VALUE, APPROVED_DOCUMENT_SHA256_VALUE, MAX_RELEASE_ENCODED, approvalRefusal, releasableKey, releaseKey,
  releaseFromValue, releaseReaderLeadingKeys, releaseRecord, releaseText, releaseWriterLeadingKeys, sha256Of, type ReleaseAddress,
} from '../../lambda/src/lib/release';
import { releaseApproval, releaseHandoffValues, releaseWatchOf, releasedText, type ReleaseApprovalDeps, type ReleaseHandoffDeps } from '../../lambda/src/lib/release-step';
import { eventTaskId } from '../../lambda/src/lib/event-task';
import { readDocumentText, recordDocumentText } from '../../lambda/src/lib/event-run-store';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DRAFT_FILE_VALUE } from '../../lambda/src/lib/task-documents';
import { DEFAULT_TASK_STATE_MACHINES } from '../../lambda/src/lib/task-state-machines';
import { postReleasedText } from '../../lambda/src/lib/router/workflow-sends';
import { putHandoff } from '../../lambda/src/lib/router/workflow-runs';
import { receivedHandoff } from '../../lambda/src/lib/router/watch-events';
import { FIELD_SUMMARY_HANDOFFS, fieldTechEventWorkflows, fieldTechIntentWorkflows, fieldTechProcesses, visitSummaryWorkflow } from '../../../demo/field-service/field-tech-assistant-manifest';
import { visitWorkflows } from '../../../demo/field-service/visit-workflows';

const I = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const WORKSPACE = `${I}/channel/ws-1`;
const RUN_KEY = 'event-received#ws-1#field-assist';
const TASK_ID = eventTaskId(RUN_KEY, 'approve');
const TECH_ID = 'tech-person-id';
const DOC = 'generated-docs/field/ws-1/visit-summary.md';
const SUMMARY = 'We replaced the gateway\'s power supply. It now starts cleanly — call us if the light blinks red again. ✓';
const BYTES = new Uint8Array(Buffer.from(SUMMARY, 'utf8'));
const STEP: HandoffStep = { process: 'service-visit', name: 'summary', fields: { visit: 'event:key', summary: 'release:approve' } };

/** The approval task as the task service leaves it after the technician pressed Approve on the version the card showed. */
const approved = (over: Record<string, unknown> = {}, values: Record<string, string> = {}) => ({
  taskId: TASK_ID, channelArn: WORKSPACE, taskType: 'approval', taskState: 'approved', status: 'completed',
  workflowRun: {
    runKey: RUN_KEY, step: 'approve',
    values: {
      [DRAFT_FILE_VALUE]: JSON.stringify({ fileKey: DOC, name: 'visit-summary.md', by: 'assistant:field-assist' }),
      [APPROVED_DOCUMENT_KEY_VALUE]: DOC, [APPROVED_BY_VALUE]: TECH_ID, [APPROVED_DOCUMENT_SHA256_VALUE]: sha256Of(SUMMARY), ...values,
    },
  },
  ...over,
});

const WATCH = { kind: 'service-visit', key: 'V-1' };

/** The task service's side: the approval task's row, the text recorded at delivery, and the one put. */
function deps(task: unknown, over: Partial<ReleaseApprovalDeps> = {}) {
  const written: Array<Record<string, unknown>> = [];
  const d: ReleaseApprovalDeps = {
    getTask: async () => task as never,
    readDocument: async (key) => (key === DOC ? { sha256: sha256Of(SUMMARY), text: SUMMARY } : null),
    releasesTo: () => ['shared'],
    approverReaches: async (_person, to) => to === 'shared',
    write: async (item) => { written.push(item); return 'written'; },
    now: () => Date.parse('2026-11-22T12:00:00Z'),
    ...over,
  };
  return { d, written };
}
const release = (d: ReleaseApprovalDeps) => releaseApproval({ channelArn: WORKSPACE, runKey: RUN_KEY, step: 'approve', from: 'field', watch: WATCH }, d);
/** The router's side: its own conversation's watch, and the task service asked to release. */
const routerDeps = (d: ReleaseApprovalDeps, refs: string[] = ['service-visit#V-1', 'process#service-visit.abcdefabcdef']) => {
  const asked: unknown[] = [];
  const h: ReleaseHandoffDeps = { watchedRefs: async () => refs, release: async (input) => { asked.push(input); return releaseApproval({ ...input, from: 'field' }, d); } };
  return { h, asked };
};

describe('the field side releases only what the technician approved', () => {
  it('declares the summary on the field version as a release reference, read from an approval the technician decides', () => {
    expect(versionProcessesErrors(fieldTechProcesses(), fieldTechEventWorkflows(), fieldTechIntentWorkflows())).toEqual([]);
    expect(FIELD_SUMMARY_HANDOFFS.summary.fields).toEqual({ visit: { type: 'id' }, summary: { type: 'ref', store: 'release' } });
    const wf = visitSummaryWorkflow();
    expect(wf.states.approve.task).toMatchObject({ machine: 'approval', by: { participantRole: 'technician' }, decidedBy: ['technician'] });
    // Only the approved edge reaches the release.
    expect(wf.states.approve.onSuccess).toEqual([{ to: 'release', when: { 'task:state': 'approved' } }, { to: 'tell-not-released' }]);
  });

  it('DENY: a release field reads only an approval its workflow names who decides, and nothing else reads release:', () => {
    const withStep = (approveTask: Record<string, unknown>, fields: Record<string, string> = STEP.fields) => {
      const wf = visitSummaryWorkflow();
      return { 'visit-summary': { ...wf, states: { ...wf.states, approve: { ...wf.states.approve, task: approveTask }, release: { ...wf.states.release, handoff: { ...STEP, fields } } } } };
    };
    const refused = (wfs: Record<string, unknown>) => versionProcessesErrors(fieldTechProcesses(), wfs).join('\n');
    expect(refused(withStep({ machine: 'approval', by: { participantRole: 'technician' }, deadline: { afterMinutes: 30 } }))).toMatch(/HANDOFF_RELEASE/);
    expect(refused(withStep({ machine: 'acknowledgement', by: { participantRole: 'technician' }, decidedBy: ['technician'], deadline: { afterMinutes: 30 } }))).toMatch(/HANDOFF_RELEASE/);
    expect(refused(withStep(visitSummaryWorkflow().states.approve.task as never, { visit: 'event:key', summary: 'event:key' }))).toMatch(/HANDOFF_RELEASE/);
    expect(refused(withStep(visitSummaryWorkflow().states.approve.task as never, { visit: 'release:approve', summary: 'release:approve' }))).toMatch(/HANDOFF_RELEASE/);
  });

  it.each([
    ['still deciding', approved({ taskState: 'deciding', status: 'in_progress' })],
    ['declined', approved({ taskState: 'declined' })],
    ['approved with no press recorded', approved({}, { [APPROVED_DOCUMENT_KEY_VALUE]: '', [APPROVED_BY_VALUE]: '' })],
    ['approved with no hash recorded by the press', approved({}, { [APPROVED_DOCUMENT_SHA256_VALUE]: '' })],
    ['a version attached after the approval', approved({ documents: [{ fileKey: `attachments/field/ws-1/${TECH_ID}/edited.md`, name: 'edited.md', by: TECH_ID }] })],
    ['another run\'s approval', approved({ workflowRun: { ...approved().workflowRun, runKey: 'other-run' } })],
    ['another conversation\'s task', approved({ channelArn: `${I}/channel/ws-2` })],
    ['not an approval', approved({ taskType: 'acknowledgement', taskState: 'approved' })],
    ['no task', null],
  ])('DENY: %s releases nothing and writes nothing', async (_label, task) => {
    const { d, written } = deps(task);
    expect(await release(d)).toEqual({ refused: expect.any(String) });
    expect(written).toEqual([]);
  });

  it('DENY: the approver\'s own upload is never released, only the drafting assistant\'s document', async () => {
    const upload = `attachments/field/ws-1/${TECH_ID}/edited.md`;
    expect(releasableKey(upload, 'field', 'ws-1')).toBe(false);
    const task = approved({ documents: [{ fileKey: upload, name: 'edited.md', by: TECH_ID }] }, { [APPROVED_DOCUMENT_KEY_VALUE]: upload });
    const { d, written } = deps(task, { readDocument: async () => ({ sha256: sha256Of(SUMMARY), text: SUMMARY }) });
    expect(await release(d)).toEqual({ refused: 'the approved document is not one the drafting assistant delivered in this conversation' });
    expect(written).toEqual([]);
  });

  it('DENY: a document outside this conversation\'s own, with no recorded text, or recorded as other text is not released', async () => {
    expect(releasableKey('generated-docs/field/ws-2/x.md', 'field', 'ws-1')).toBe(false);
    expect(releasableKey('generated-docs/field/ws-1/../ws-2/x.md', 'field', 'ws-1')).toBe(false);
    expect(releasableKey('generated-docs/field/ws-1/x.pdf', 'field', 'ws-1')).toBe(false);
    const other = approved({}, { [APPROVED_DOCUMENT_KEY_VALUE]: 'generated-docs/field/ws-2/visit-summary.md', [DRAFT_FILE_VALUE]: JSON.stringify({ fileKey: 'generated-docs/field/ws-2/visit-summary.md', name: 'v.md', by: 'assistant:x' }) });
    for (const [task, over, watch] of [
      [other, {}, WATCH],
      // Too long to fit one message, so only its hash was recorded.
      [approved(), { readDocument: async () => ({ sha256: sha256Of(SUMMARY) }) }, WATCH],
      [approved(), { readDocument: async () => ({ sha256: sha256Of('Another text'), text: 'Another text' }) }, WATCH],
      [approved(), { readDocument: async () => ({ sha256: sha256Of(SUMMARY), text: 'Another text' }) }, WATCH],
      [approved(), { readDocument: async () => null }, WATCH],
      [approved(), { releasesTo: () => [] }, WATCH],
      [approved(), { releasesTo: () => ['shared', 'other-shared'] }, WATCH],
      [approved(), {}, undefined],
    ] as Array<[unknown, Partial<ReleaseApprovalDeps>, { kind: string; key: string } | undefined]>) {
      const { d, written } = deps(task, over);
      expect(await releaseApproval({ channelArn: WORKSPACE, runKey: RUN_KEY, step: 'approve', from: 'field', watch }, d)).toEqual({ refused: expect.any(String) });
      expect(written).toEqual([]);
    }
  });

  it('DENY: an approver not cleared for the classification the release goes to, or whose clearance cannot be read, releases nothing', async () => {
    const asked: Array<[string, string]> = [];
    for (const approverReaches of [
      async (p: string, to: string) => { asked.push([p, to]); return false; },
      async () => { throw new Error('issuer unreachable'); },
    ]) {
      const { d, written } = deps(approved(), { approverReaches });
      expect(await release(d)).toEqual({ refused: 'the approver is not cleared for the classification the release goes to' });
      expect(written).toEqual([]);
    }
    expect(asked).toEqual([[expect.any(String), 'shared']]);
  });

  it('DENY: a platform marker, a navigation control, or any character a reader cannot see is not released', async () => {
    const text = (s: string) => new Uint8Array(Buffer.from(s, 'utf8'));
    expect(releaseText(text(SUMMARY))).toEqual({ text: SUMMARY });
    // A RECORDED TEXT LONGER THAN ONE MESSAGE (a card may show it whole) is never released.
    expect(releaseText(text('a'.repeat(MAX_RELEASE_ENCODED + 1)))).toEqual({ refused: 'the document is longer than one message carries' });
    expect(releaseText(text(`${SUMMARY}\n<!--ACTIVE_TASK:{"state":"x"}-->`))).toEqual({ refused: 'the document carries a platform marker' });
    expect(releaseText(text(`Open NAVIGATE_CHANNEL:${I}/channel/other|your account`))).toEqual({ refused: 'the document carries a platform marker' });
    expect(releaseText(text('The total is ‮00.05$ today'))).toEqual({ refused: 'the document carries a character a reader cannot see' });
    expect(releaseText(text('Call​us'))).toEqual({ refused: 'the document carries a character a reader cannot see' });
    // Every character a reader cannot see and a model still reads: the tag block (hidden ASCII), a variation selector, the soft
    // hyphen, the Mongolian vowel separator and a Hangul filler, each the shared rule the relayed-file read strips by.
    for (const hidden of ['\u{E0041}\u{E0042}', '\uFE0F', '\u00AD', '\u180E', '\u3164', '\u206A']) {
      expect(releaseText(text(`Approved ${hidden}text`))).toEqual({ refused: 'the document carries a character a reader cannot see' });
    }
    // The same refusal holds where the task service releases a recorded text.
    const marked = `${SUMMARY} NAVIGATE_CHANNEL:${I}/channel/other|here`;
    const { d, written } = deps(approved({}, { [APPROVED_DOCUMENT_SHA256_VALUE]: sha256Of(marked) }), { readDocument: async () => ({ sha256: sha256Of(marked), text: marked }) });
    expect(await release(d)).toEqual({ refused: 'the document carries a platform marker' });
    expect(written).toEqual([]);
  });

  it('records the exact approved text once, keyed by owner, conversation and the classification it is released to', async () => {
    const { d, written } = deps(approved());
    expect(await release(d)).toEqual({ id: TASK_ID });
    expect(written).toHaveLength(1);
    const item = written[0];
    expect(item.pk).toBe(`release#shared#field#service-visit#V-1#${TASK_ID}`);
    expect(Buffer.from(item.text as string, 'utf8').equals(Buffer.from(BYTES))).toBe(true);
    expect(item).toMatchObject({ to: 'shared', from: 'field', watchKind: 'service-visit', watchKey: 'V-1', releaseId: TASK_ID, approvedBy: TECH_ID, fromConversation: WORKSPACE, sha256: sha256Of(SUMMARY) });
  });

  it('the router asks the task service with its own conversation\'s one watch, and never with two', async () => {
    const ok = routerDeps(deps(approved()).d);
    expect(await releaseHandoffValues({ fields: STEP.fields, channelArn: WORKSPACE, runKey: RUN_KEY, values: { key: 'V-1' } }, ok.h)).toEqual({ values: { key: 'V-1', 'release:approve': TASK_ID } });
    expect(ok.asked).toEqual([{ channelArn: WORKSPACE, runKey: RUN_KEY, step: 'approve', watch: WATCH }]);
    const two = routerDeps(deps(approved()).d, ['service-visit#V-1', 'service-visit#V-2']);
    expect(await releaseHandoffValues({ fields: STEP.fields, channelArn: WORKSPACE, runKey: RUN_KEY, values: { key: 'V-1' } }, two.h)).toEqual({ refused: expect.any(String) });
    expect(two.asked).toEqual([]);
  });

  it('DENY: an unapproved summary is never put; an approved one puts the release\'s id and never its text', async () => {
    process.env.PROCESS_EVENT_BUS = 'ae-process';
    process.env.ALERT_INSTANCE = process.env.ALERT_INSTANCE || 'dev';
    const ctx: EventRunContext = { event: 'event-received', channelArn: WORKSPACE, values: { key: 'V-1' }, process: { id: 'abcdefabcdef', name: 'service-visit' } };
    const who = { version: { processes: fieldTechProcesses() } } as never;
    const send = jest.fn(async () => ({ FailedEntryCount: 0 }));
    const refused = routerDeps(deps(approved({ taskState: 'declined' })).d);
    expect(await putHandoff(STEP, ctx, who, 'release', { send } as never, { runKey: RUN_KEY, release: refused.h })).toBe(HANDOFF_REFUSED);
    expect(send).not.toHaveBeenCalled();
    expect(await putHandoff(STEP, ctx, who, 'release', { send } as never, { release: routerDeps(deps(approved()).d).h })).toBe(HANDOFF_REFUSED);
    expect(send).not.toHaveBeenCalled();

    const ok = routerDeps(deps(approved()).d);
    expect(await putHandoff(STEP, ctx, who, 'release', { send } as never, { runKey: RUN_KEY, release: ok.h })).toBe(HANDOFF_SENT);
    const [entry] = (send.mock.calls[0] as unknown as [{ input: { Entries: Array<Record<string, string>> } }])[0].input.Entries;
    const detail = JSON.parse(entry.Detail);
    expect(detail.fields).toEqual({ visit: 'V-1', summary: { store: 'release', id: TASK_ID } });
    expect(entry.Detail).not.toContain('power supply');
  });
});

describe('the shared side reads only its own release, for the conversation the hand-off reached', () => {
  const now = Date.parse('2026-11-22T12:00:00Z');
  const address: ReleaseAddress = { to: 'shared', from: 'field', kind: 'service-visit', key: 'V-1', id: TASK_ID };
  const store = new Map<string, Record<string, unknown>>();
  const put = (a: ReleaseAddress, text = SUMMARY) => { const r = releaseRecord(a, { text, fromConversation: WORKSPACE, approvedBy: TECH_ID, now })!; store.set(r.pk as string, r); return r; };
  put(address);
  put({ ...address, key: 'V-2', id: 'evt-other' }, 'Another visit\'s summary');
  put({ ...address, to: 'other-shared' }, 'Released to another classification');
  const read = { read: async (pk: string) => store.get(pk) ?? null, nowSeconds: () => Math.floor(now / 1000) };
  const values = { visit: 'V-1', summary: TASK_ID, [releaseFromValue('summary')]: 'field' };

  it('names the sender by the attached rule\'s exact source, never by the event', () => {
    const attached = { source: 'ae.process.field', detailType: 'service-visit.summary', fields: FIELD_SUMMARY_HANDOFFS.summary.fields };
    const event = { attached, processId: 'abcdefabcdef', process: 'service-visit', handoff: 'summary', fields: { visit: 'V-1', summary: { store: 'release', id: TASK_ID } } };
    expect(receivedHandoff(event, 'ae.process.field', 'service-visit.summary')).toMatchObject({ values: { visit: 'V-1', summary: TASK_ID, [releaseFromValue('summary')]: 'field' } });
  });

  it('DENY: no hand-off field can name the sender: a field called releaseFrom is a value like any other', () => {
    const fields = { ...FIELD_SUMMARY_HANDOFFS.summary.fields, releaseFrom: { type: 'enum', values: ['support'] } } as never;
    const attached = { source: 'ae.process.field', detailType: 'service-visit.summary', fields };
    const event = { attached, processId: 'abcdefabcdef', process: 'service-visit', handoff: 'summary', fields: { visit: 'V-1', summary: { store: 'release', id: TASK_ID }, releaseFrom: 'support' } };
    const out = receivedHandoff(event, 'ae.process.field', 'service-visit.summary') as { values: Record<string, string> };
    expect(out.values[releaseFromValue('summary')]).toBe('field');
    expect(out.values[releaseFromValue('releaseFrom')]).toBeUndefined();
    expect(Object.keys(out.values).filter((k) => k.startsWith('rule:'))).toEqual([releaseFromValue('summary')]);
  });

  it('DENY: a send reads a release only through a field its attached rule declares a release reference', async () => {
    // `visit` is an id field, so the rule names no sender for it, and nothing is read whatever its value.
    const asVisit = { ...values, visit: TASK_ID };
    expect(await releasedText({ to: 'shared', values: asVisit, field: 'visit', watch: { kind: 'service-visit', key: 'V-1' } }, read)).toEqual({ refused: 'the run names no release' });
  });

  it('returns the approved text, unchanged', async () => {
    const out = await releasedText({ to: 'shared', values, field: 'summary', watch: { kind: 'service-visit', key: 'V-1' } }, read);
    expect(out).toEqual({ text: SUMMARY, address });
  });

  it('DENY: a release item for another visit or another classification is refused', async () => {
    // The hand-off reached visit V-1, so V-2's item is never the one read, whatever id the event carries.
    expect(await releasedText({ to: 'shared', values: { ...values, summary: 'evt-other' }, field: 'summary', watch: { kind: 'service-visit', key: 'V-1' } }, read)).toEqual({ refused: 'no such release' });
    // The key's first segment is the reader's own classification, so another classification's item is never addressed.
    expect(await releasedText({ to: 'shared', values: { ...values, [releaseFromValue('summary')]: 'support' }, field: 'summary', watch: { kind: 'service-visit', key: 'V-1' } }, read)).toEqual({ refused: 'no such release' });
    expect(await releasedText({ to: 'shared', values, field: 'summary', watch: undefined }, read)).toEqual({ refused: 'the run names no release' });
    expect(releaseKey({ ...address, id: 'a#b' })).toBeUndefined();
    expect(releaseKey({ ...address, from: 'shared' })).toBeUndefined();
  });

  it('DENY: a text that is not the text released, or an expired release, is refused', async () => {
    const tampered = { ...store.get(releaseKey(address)!)!, text: `${SUMMARY} (edited)` };
    const one = { read: async () => tampered, nowSeconds: read.nowSeconds };
    expect(await releasedText({ to: 'shared', values, field: 'summary', watch: { kind: 'service-visit', key: 'V-1' } }, one)).toEqual({ refused: 'the text is not the text released' });
    const later = { read: read.read, nowSeconds: () => Math.floor(now / 1000) + 31 * 86_400 };
    expect(await releasedText({ to: 'shared', values, field: 'summary', watch: { kind: 'service-visit', key: 'V-1' } }, later)).toEqual({ refused: 'the release has expired' });
  });

  it('DENY: the shared router\'s grant reads release items addressed to it and nothing else; the field router\'s writes its own alone', () => {
    expect(releaseReaderLeadingKeys('shared')).toEqual(['release#shared#*']);
    expect(releaseWriterLeadingKeys('field', ['shared'])).toEqual(['release#shared#field#*']);
    expect(releaseWriterLeadingKeys('field', ['field'])).toEqual([]);
  });

  it('posts the released text byte for byte, as its own message, naming the release', async () => {
    const sent: Array<{ input: Record<string, string> }> = [];
    const client = { send: async (c: { input: Record<string, string> }) => { sent.push(c); return { MessageId: 'm1' }; } };
    expect(await postReleasedText({ channelArn: `${I}/channel/visit-1`, botArn: `${I}/bot/dispatch`, assistant: 'dispatch-shared', text: SUMMARY, address }, client as never)).toBe(true);
    const message = sent.find((c) => typeof c.input?.Content === 'string');
    expect(message).toBeDefined();
    expect(Buffer.from(decodeURIComponent(message!.input.Content), 'utf8').equals(Buffer.from(BYTES))).toBe(true);
    expect(JSON.parse(message!.input.Metadata).release).toEqual({ from: 'field', id: TASK_ID, sha256: sha256Of(SUMMARY) });
  });

  it('declares the visit\'s receiver as a deterministic send of the release, to the room', () => {
    const wf = visitWorkflows()['visit-summary'];
    expect(wf.states.tell.send).toEqual({ template: 'visit-summary', to: 'room', release: 'event:summary' });
    expect(wf.states.tell.agent).toBeUndefined();
    const bad = { 'visit-summary': { ...wf, states: { ...wf.states, tell: { ...wf.states.tell, send: { template: 'visit-summary', to: { participantRole: 'customer' }, release: 'event:summary' } } } } };
    expect(versionEventWorkflowsErrors(bad, { machines: DEFAULT_TASK_STATE_MACHINES }).join('\n')).toMatch(/release posts the released text to this conversation's room/);
  });

  it('reads the conversation a release is for from the one watch the workspace keeps', () => {
    expect(releaseWatchOf(['service-visit#V-1', 'process#service-visit.abcdefabcdef'])).toEqual({ kind: 'service-visit', key: 'V-1' });
    expect(releaseWatchOf([])).toBeUndefined();
    expect(approvalRefusal(approved() as never, { channelArn: WORKSPACE, runKey: RUN_KEY, step: 'approve', latestKey: DOC })).toBeUndefined();
  });
});

describe('the text a release posts is the text recorded when the drafting assistant delivered it', () => {
  it('records a delivered document once, its hash always and its text where it fits, and reads it back by its key', async () => {
    const items = new Map<string, Record<string, unknown>>();
    const send = async (c: { input: { Item?: Record<string, unknown>; Key?: Record<string, string>; ConditionExpression?: string } }) => {
      if (c.input.Item) {
        const k = `${c.input.Item.taskId}|${c.input.Item.channelArn}`;
        if (items.has(k)) throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
        items.set(k, c.input.Item);
        return {};
      }
      return { Item: items.get(`${c.input.Key!.taskId}|${c.input.Key!.channelArn}`) };
    };
    const deps = { send: send as never, table: 't' };
    expect(await recordDocumentText({ channelArn: WORKSPACE, fileKey: DOC, sha256: sha256Of(SUMMARY), text: SUMMARY }, deps)).toEqual({ claimed: true });
    // Written once: a second naming of the same file changes nothing.
    expect(await recordDocumentText({ channelArn: WORKSPACE, fileKey: DOC, sha256: sha256Of('other'), text: 'other' }, deps)).toEqual({ claimed: false, reason: 'already_claimed' });
    expect(await readDocumentText({ channelArn: WORKSPACE, fileKey: DOC }, deps)).toEqual({ sha256: sha256Of(SUMMARY), text: SUMMARY });
    // Another conversation's record of the same key is another item.
    expect(await readDocumentText({ channelArn: `${I}/channel/ws-2`, fileKey: DOC }, deps)).toBeNull();
  });

  it('the task service records only an assistant\'s delivered document, and the press records the hash of the text recorded for it', () => {
    const service = readFileSync(join(__dirname, '../../lambda/src/task-service.ts'), 'utf8');
    const record = service.slice(service.indexOf('async function recordDocumentText('), service.indexOf('/** The shared classifications this classification declares'));
    expect(record).toMatch(/isAssistantDocumentKey\(input\.fileKey, SERVICE_CLASSIFICATION, input\.channelArn\.split\('\/'\)\.pop\(\) \?\? ''\)/);
    expect(record).toMatch(/sha256: sha256Of\(input\.text\)/);
    // THE WHOLE TEXT IS KEPT where it fits the record, not only where it fits one message, so a card shows a long draft it decides on;
    // a release of it is still held to one message by `releaseText`.
    expect(record).toMatch(/const fits = Buffer\.byteLength\(input\.text, 'utf8'\) <= DOCUMENT_TEXT_RECORD_MAX_BYTES;/);
    expect(record).not.toMatch(/MAX_RELEASE_ENCODED;/);
    // Between the read and the hash's record, the press is held to the card it came from (a client surface's modal names the hash of
    // the text it showed) and the approved version and its approver are recorded; the hash recorded is still the one read here.
    const press = service.match(/const recorded = await storeReadDocumentText\(\{ channelArn: task\.channelArn, fileKey: latest\.fileKey \}, eventRunTable\(\)\);([\s\S]*?)if \(typeof recorded\?\.sha256 === 'string'\) await setTaskRunValue\(task\.taskId, task\.channelArn, APPROVED_DOCUMENT_SHA256_VALUE, recorded\.sha256\);/);
    expect(press).not.toBeNull();
    expect(press![1]).not.toMatch(/recorded\s*=/);
    expect(press![1]).toMatch(/if \(input\.documentSha256 !== undefined && \(typeof recorded\?\.sha256 !== 'string' \|\| recorded\.sha256 !== input\.documentSha256\)\) return \{ ok: false, error: 'DOCUMENT_MOVED' \};/);
    // The release is written from this service's own classification, never the caller's word.
    expect(service).toMatch(/from: SERVICE_CLASSIFICATION, watch \}/);
    const processor = readFileSync(join(__dirname, '../../lambda/src/assistant-async-processor.ts'), 'utf8');
    expect(processor).toMatch(/await recordDocumentText\(\{ channelArn: event\.channelArn, fileKey: file\.fileKey, text: content \}\);/);
  });
});
