/**
 * AN ADMIN WORKFLOW RUNS ONLY ITS NOTICE, AND A NOTICE IS POSTED AT LEAST ONCE (DESIGN-EVENT-TARGETS 13.1, 13.3, 13.4, 13.8;
 * SPEC-WORKFLOWS-AND-TASKS WT131 and WT133).
 *
 * The admin notice run says each platform notice in the admin notifications conversation by running its notice's workflow on the
 * shared interpreter. Proven here, with the run's effects injected:
 *  - DENY: it runs nothing for an unknown key, another source, another instance, a `detail-type` that is not its key's, a notice
 *    without its fields, or an alarm on the other side of the alarm split, and claims nothing; each refusal is one counted line.
 *  - DENY: where the conversation is not tagged as the admin notifications conversation, it throws before any claim, so the
 *    event is kept in the failure queue.
 *  - Each catalog type has one shipped workflow, `notice-<key>`, a send of its template; a security type's is fixed.
 *  - The raiser's template is said only where the type lists it, so the membership audit says either finding.
 *  - A failed post releases the claim and throws, so a retry posts it; a claim already posted posts nothing; a claim held by a
 *    run that has not posted throws, so the event is retried rather than dropped.
 *  - The claim itself: no row, or an unposted row whose lease lapsed, is taken; a posted row reads as posted, a live lease as held.
 *  - The run's role (synth) holds its claim rows, its conversation's tags and its sends, and nothing that reaches a member
 *    classification, the token store, another function or the bus; its rules deliver their key and the event, and keep a lost
 *    notice in the failure queue, which is alarmed with the unraised and refused counts.
 */
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  ADMIN_RUN_LEASE_SECONDS, claimAdminRun, runAdminNotice, type AdminNoticeInput, type AdminNoticeRunDeps, type ClaimOutcome,
} from '../../lambda/src/admin-notice-run';
import { ADMIN_NOTICE_TYPES, BOUNDARY_REFUSAL_ALARM_SUFFIX } from '../../lambda/src/lib/admin-notice-types';
import { SHIPPED_ADMIN_NOTICE_WORKFLOWS, adminNoticeWorkflowName, noticeTemplateFor } from '../../lambda/src/lib/admin-notice-workflows';
import type { AdminNotice } from '../../lambda/src/lib/admin-notice';

const INSTANCE = 'agent-echelon';
const CHANNEL = 'arn:aws:chime:us-east-1:1:app-instance/i/channel/adm-notices-abc';

function input(key: string, over: Partial<AdminNoticeInput['event']> = {}, notice: Partial<AdminNotice> = {}): AdminNoticeInput {
  const type = ADMIN_NOTICE_TYPES.find((t) => t.key === key);
  return {
    key,
    event: {
      source: 'ae.alert', 'detail-type': type?.messageType ?? 'x', id: '11111111-2222-3333-4444-555555555555', time: '2026-12-03T10:00:00Z',
      detail: { instance: INSTANCE, notice: { content: 'carried', subject: 'carried subject', messageType: type?.messageType ?? 'x', ...notice } },
      ...over,
    },
  };
}

function deps(over: Partial<AdminNoticeRunDeps> = {}): AdminNoticeRunDeps & { posts: AdminNotice[]; calls: string[] } {
  const posts: AdminNotice[] = [];
  const calls: string[] = [];
  return {
    posts, calls,
    instance: INSTANCE,
    channelArn: CHANNEL,
    isTheAdminNotifications: async () => true,
    claim: async (id) => { calls.push(`claim:${id}`); return 'taken' as ClaimOutcome; },
    markPosted: async (id) => { calls.push(`posted:${id}`); },
    release: async (id) => { calls.push(`release:${id}`); },
    post: async (n) => { posts.push(n); return true; },
    readOwn: async () => undefined,
    now: () => 0,
    ...over,
  };
}

let logged: string[];
beforeEach(() => {
  logged = [];
  jest.spyOn(console, 'log').mockImplementation((m: unknown) => { logged.push(String(m)); });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('DENY: the run says only its own notice', () => {
  const alarm = (name: string) => ({ extra: { alarmName: name } });
  it.each([
    ['an unknown key', input('no-such-notice'), 'unknown-key'],
    ['another source', input('assistant-error', { source: 'ae.ops' }), 'not-a-notice'],
    ['another instance', input('assistant-error', { detail: { instance: 'other', notice: { content: 'c', subject: 's', messageType: 'assistant_error' } } }), 'another-instance'],
    ['a detail-type that is not its key\'s', input('assistant-error', { 'detail-type': 'membership_audit_finding' }), 'not-its-type'],
    ['a notice without its fields', input('assistant-error', { detail: { instance: INSTANCE } as never }), 'malformed'],
    ['the boundary refusal alarm on the editable alarm key', input('alarm', {}, alarm(`x${BOUNDARY_REFUSAL_ALARM_SUFFIX}`)), 'across-the-alarm-split'],
    ['another alarm on the boundary refusal key', input('boundary-refusal-alarm', {}, alarm('x-latency')), 'across-the-alarm-split'],
    ['an alarm notice naming no alarm', input('alarm'), 'across-the-alarm-split'],
    ['an event with no usable id', input('assistant-error', { id: 'not an id!' }), 'no-event-id'],
  ])('%s: runs nothing, claims nothing, and counts the refusal', async (_l, given, reason) => {
    const d = deps();
    expect(await runAdminNotice(given, d)).toEqual({ posted: false, refused: reason });
    expect(d.calls).toEqual([]);
    expect(d.posts).toEqual([]);
    const line = logged.map((l) => { try { return JSON.parse(l); } catch { return {}; } }).find((l) => l._event === 'admin_notice_refused');
    expect(line).toMatchObject({ reason, NoticeRefused: 1, Instance: expect.any(String) });
    expect(JSON.stringify(line)).not.toContain('carried');
  });

  it('a conversation not tagged as the admin notifications conversation: throws before any claim, so the event is kept', async () => {
    const d = deps({ isTheAdminNotifications: async () => false });
    await expect(runAdminNotice(input('assistant-error'), d)).rejects.toThrow(/not tagged/);
    expect(d.calls).toEqual([]);
    expect(d.posts).toEqual([]);
  });

  it('the alarm split holds both ways: the editable alarm says another alarm, the security one says its own', async () => {
    const d = deps();
    expect(await runAdminNotice(input('alarm', {}, { extra: { alarmName: 'x-latency' } }), d)).toEqual({ posted: true });
    expect(await runAdminNotice(input('boundary-refusal-alarm', { id: '22222222-2222-3333-4444-555555555555' }, { extra: { alarmName: `x${BOUNDARY_REFUSAL_ALARM_SUFFIX}` } }), d)).toEqual({ posted: true });
    expect(d.posts).toHaveLength(2);
  });
});

describe('the shipped workflows', () => {
  it('one per catalog type, a send of its template, fixed exactly where the type is a security notice', () => {
    expect(Object.keys(SHIPPED_ADMIN_NOTICE_WORKFLOWS).sort()).toEqual(ADMIN_NOTICE_TYPES.map((t) => t.key).sort());
    for (const t of ADMIN_NOTICE_TYPES) {
      const w = SHIPPED_ADMIN_NOTICE_WORKFLOWS[t.key];
      expect(w.name).toBe(adminNoticeWorkflowName(t.key));
      expect(w.fixed).toBe(t.security);
      expect(w.workflow).toMatchObject({ on: 'admin-notice', notice: t.key });
      expect(w.workflow.types).toBeUndefined();
      const sends = Object.values(w.workflow.states).filter((s) => 'send' in s);
      expect(sends).toHaveLength(1);
      expect((sends[0] as { send: unknown }).send).toEqual({ to: 'room', template: t.templates[0] });
    }
  });

  it('the raiser\'s template is said only where the type lists it and the step\'s template is the type\'s', () => {
    const audit = ADMIN_NOTICE_TYPES.find((t) => t.key === 'membership-audit')!;
    expect(noticeTemplateFor(audit, 'uncleared-membership', 'recorded-clearance-mismatch')).toBe('recorded-clearance-mismatch');
    expect(noticeTemplateFor(audit, 'uncleared-membership', 'assistant-error')).toBe('uncleared-membership');
    // A STEP'S TEMPLATE OUTSIDE THE TYPE'S LIST is never said: the raiser's where it is listed, else the type's first.
    expect(noticeTemplateFor(audit, 'some-version-template', 'recorded-clearance-mismatch')).toBe('recorded-clearance-mismatch');
    expect(noticeTemplateFor(audit, 'some-version-template', undefined)).toBe(audit.templates[0]);
    expect(noticeTemplateFor(audit, 'uncleared-membership', { name: 'x' })).toBe('uncleared-membership');
  });
});

describe('at least once, then exactly once', () => {
  it('posts once, then marks the claim posted', async () => {
    const d = deps();
    expect(await runAdminNotice(input('assistant-error'), d)).toEqual({ posted: true });
    expect(d.posts).toHaveLength(1);
    expect(d.calls).toEqual(['claim:11111111-2222-3333-4444-555555555555', 'posted:11111111-2222-3333-4444-555555555555']);
  });

  it('a failed post releases the claim and throws, so a retry posts it', async () => {
    let attempt = 0;
    const d = deps({ post: async () => (attempt += 1) > 1 });
    await expect(runAdminNotice(input('assistant-error'), d)).rejects.toThrow(/was not posted/);
    expect(d.calls).toEqual(['claim:11111111-2222-3333-4444-555555555555', 'release:11111111-2222-3333-4444-555555555555']);
    expect(await runAdminNotice(input('assistant-error'), d)).toEqual({ posted: true });
  });

  it('a claim already posted posts nothing and ends as a success', async () => {
    const d = deps({ claim: async () => 'posted' });
    expect(await runAdminNotice(input('assistant-error'), d)).toEqual({ posted: false });
    expect(d.posts).toEqual([]);
  });

  it('DENY: a claim held by a run that has not posted throws, so the event is retried, and posts nothing', async () => {
    const d = deps({ claim: async () => 'held' });
    await expect(runAdminNotice(input('assistant-error'), d)).rejects.toThrow(/holds this notice/);
    expect(d.posts).toEqual([]);
  });

  describe('the claim', () => {
    const send = jest.fn();
    beforeEach(() => send.mockReset());
    const failed = (item?: Record<string, unknown>) => Object.assign(new ConditionalCheckFailedException({ message: 'x', $metadata: {} }), { Item: item });

    it('is one conditional put of its event\'s row, with a lease past the timeout and a day\'s ttl', async () => {
      send.mockResolvedValue({});
      expect(await claimAdminRun({ send } as never, 't', 'e1', 1000)).toBe('taken');
      const put = send.mock.calls[0][0].input;
      expect(put.Item.channelArn).toEqual({ S: 'admin-run#e1' });
      expect(Number(put.Item.leaseUntil.N)).toBe(1000 + ADMIN_RUN_LEASE_SECONDS);
      expect(ADMIN_RUN_LEASE_SECONDS).toBeGreaterThan(30);
      expect(Number(put.Item.ttl.N)).toBe(1000 + 86400);
      expect(put.ConditionExpression).toBe('attribute_not_exists(channelArn) OR (posted <> :true AND leaseUntil < :now)');
    });

    it('reads a posted row as posted, and a live unposted one as held', async () => {
      send.mockRejectedValueOnce(failed({ posted: { BOOL: true } }));
      expect(await claimAdminRun({ send } as never, 't', 'e1', 1000)).toBe('posted');
      send.mockRejectedValueOnce(failed({ posted: { BOOL: false } }));
      expect(await claimAdminRun({ send } as never, 't', 'e1', 1000)).toBe('held');
    });
  });
});

describe('the run\'s reach (synth)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { adminServicesTemplate } = require('../helpers/synth');
  const template = adminServicesTemplate({});
  const resources = (type: string): Array<[string, any]> => Object.entries(template.findResources(type));
  const runRoleRef = (): string => {
    const [, fn] = resources('AWS::Lambda::Function').find(([id]) => id.startsWith('AdminNoticeRunFunction'))!;
    return fn.Properties.Role['Fn::GetAtt'][0];
  };
  const runStatements = (): any[] => resources('AWS::IAM::Policy')
    .filter(([, p]) => JSON.stringify(p.Properties.Roles).includes(runRoleRef()))
    .flatMap(([, p]) => p.Properties.PolicyDocument.Statement);
  const actions = (s: any): string[] => ([] as string[]).concat(s.Action);

  it('the poster is gone, and the run is the one function the notice rules target', () => {
    expect(resources('AWS::Lambda::Function').some(([id]) => id.startsWith('AdminAlertPosterFunction'))).toBe(false);
    const rules = resources('AWS::Events::Rule').filter(([, r]) => r.Properties.Name?.['Fn::Join'] === undefined && String(r.Properties.Name).includes('-admin-notice-'));
    expect(rules).toHaveLength(ADMIN_NOTICE_TYPES.length);
    for (const [, r] of rules) {
      expect(r.Properties.EventBusName).toContain('-admin-notices');
      const [target] = r.Properties.Targets;
      expect(JSON.stringify(target.Arn)).toContain('AdminNoticeRunFunction');
      expect(target.DeadLetterConfig).toBeDefined();
      expect(target.RetryPolicy).toMatchObject({ MaximumRetryAttempts: 2 });
      // The rule's own key, fixed at deploy, beside the event the run checks against it.
      const key = String(r.Properties.Name).split('-admin-notice-')[1];
      expect(target.InputTransformer.InputTemplate).toContain(`"key":"${key}"`);
      expect(target.InputTransformer.InputPathsMap).toEqual({ source: '$.source', 'detail-type': '$.detail-type', id: '$.id', time: '$.time', detail: '$.detail' });
    }
  });

  it('DENY: the run\'s role reaches no function, no bus, no token store and no member conversation', () => {
    const all = runStatements();
    const every = all.flatMap(actions);
    for (const forbidden of ['lambda:InvokeFunction', 'events:PutEvents', 'execute-api:Invoke']) expect(every).not.toContain(forbidden);
    const writes = all.filter((s) => actions(s).some((a) => a.startsWith('dynamodb:')));
    expect(writes).toHaveLength(1);
    expect(writes[0].Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['admin-run#*']);
    expect(actions(writes[0]).sort()).toEqual(['dynamodb:DeleteItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
    // A registration notice's run reads nothing back (13.11): no item read, query or scan on any table, the token store's included.
    for (const read of ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:BatchGetItem']) expect(every).not.toContain(read);
    const sends = all.filter((s) => actions(s).includes('chime:SendChannelMessage'));
    for (const s of sends) expect(JSON.stringify(s.Resource)).not.toMatch(/channel\/\*/);
  });

  it('a lost notice is kept and told: the failure queue, and three alarms', () => {
    expect(resources('AWS::SQS::Queue').some(([, q]) => String(q.Properties.QueueName).endsWith('-admin-notice-failed'))).toBe(true);
    const config = resources('AWS::Lambda::EventInvokeConfig').find(([, c]) => JSON.stringify(c.Properties.FunctionName).includes('AdminNoticeRunFunction'));
    expect(config?.[1].Properties.MaximumRetryAttempts).toBe(2);
    expect(config?.[1].Properties.DestinationConfig.OnFailure).toBeDefined();
    const alarms = resources('AWS::CloudWatch::Alarm').map(([, a]) => JSON.stringify(a.Properties.AlarmName));
    for (const suffix of ['admin-notice-failed', 'admin-notice-unraised', 'admin-notice-refused']) expect(alarms.some((n) => n.includes(suffix))).toBe(true);
  });

  it('one statement admits every notice rule to the failure queue, so its policy stays under SQS\'s 8 KB however many types there are', () => {
    const policies = resources('AWS::SQS::QueuePolicy').filter(([id]) => id.startsWith('AdminNoticeFailedQueuePolicy'));
    expect(policies).toHaveLength(1);
    const statements = policies[0][1].Properties.PolicyDocument.Statement as Array<Record<string, any>>;
    const fromEvents = statements.filter((s) => JSON.stringify(s.Principal).includes('events.amazonaws.com'));
    expect(fromEvents).toHaveLength(1);
    expect(JSON.stringify(fromEvents[0].Condition.ArnLike['aws:SourceArn'])).toContain('-admin-notice-*');
    expect(JSON.stringify(policies[0][1].Properties.PolicyDocument).length).toBeLessThan(4096);
    // Every notice rule still sends its undelivered events to that queue.
    const rules = resources('AWS::Events::Rule').filter(([, r]) => String(r.Properties.Name).includes('-admin-notice-'));
    for (const [, r] of rules) expect(JSON.stringify(r.Properties.Targets[0].DeadLetterConfig.Arn)).toContain('AdminNoticeFailedQueue');
  });

  it('only the run is a target on the admin notice bus', () => {
    const [, policy] = resources('AWS::Events::EventBusPolicy').find(([, p]) => p.Properties.StatementId === 'OnlyTheRunIsATarget')!;
    expect(policy.Properties.Statement).toMatchObject({ Effect: 'Deny', Action: 'events:PutTargets' });
    expect(JSON.stringify(policy.Properties.Statement.Condition.ArnNotEquals['events:TargetArn'])).toContain('AdminNoticeRunFunction');
  });
});

describe('a version\'s own notice workflow (13.5)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { adminWorkflowErrors, versionEventWorkflowsErrors } = require('../../lambda/src/lib/event-workflow');
  const own = (key: string, template = 'assistant-error', extra: Record<string, unknown> = {}) => ({
    on: 'admin-notice', notice: key, initial: 'say',
    states: { say: { send: { to: 'room', template }, onSuccess: 'ok', onFailure: 'no' }, ok: { disposition: 'success' }, no: { disposition: 'failure' } },
    ...extra,
  });

  it('runs in place of the shipped one for an operational notice', async () => {
    const said: string[] = [];
    const d = deps({ versionWorkflow: async () => ({ name: 'my-error-notice', workflow: own('assistant-error') as never }) });
    const run = jest.spyOn(require('../../lambda/src/lib/event-workflow'), 'runEventWorkflow');
    expect(await runAdminNotice(input('assistant-error'), d)).toEqual({ posted: true });
    said.push(run.mock.calls[0][0] as string);
    expect(said).toEqual(['my-error-notice']);
    run.mockRestore();
  });

  it('DENY: a security notice never reads the version', async () => {
    const versionWorkflow = jest.fn();
    expect(await runAdminNotice(input('membership-audit'), deps({ versionWorkflow }))).toEqual({ posted: true });
    expect(versionWorkflow).not.toHaveBeenCalled();
  });

  it('DENY: a workflow that leads back to its send, read past its validation, posts the notice once', async () => {
    const loop = { ...own('assistant-error'), states: { say: { send: { to: 'room', template: 'assistant-error' }, onSuccess: 'say', onFailure: 'no' }, no: { disposition: 'failure' } } };
    const d = deps({ versionWorkflow: async () => ({ name: 'loop', workflow: loop as never }) });
    expect(await runAdminNotice(input('assistant-error'), d)).toEqual({ posted: true });
    expect(d.posts).toHaveLength(1);
  });

  it('an unreadable version runs the shipped workflow, and the notice is posted', async () => {
    const d = deps({ versionWorkflow: async () => { throw Object.assign(new Error('x'), { name: 'AccessDenied' }); } });
    expect(await runAdminNotice(input('assistant-error'), d)).toEqual({ posted: true });
    expect(d.posts).toHaveLength(1);
  });

  it('an operational notice workflow of one send to the room passes', () => {
    expect(adminWorkflowErrors('mine', own('assistant-error'))).toEqual([]);
  });

  it.each([
    ['another event', own('assistant-error', 'assistant-error', { on: 'person-joined' })],
    ['an unknown notice', own('no-such')],
    ['a security notice', own('membership-audit', 'uncleared-membership')],
    ['a conversation type', own('assistant-error', 'assistant-error', { types: ['ops'] })],
    ['a send that mentions someone', { ...own('assistant-error'), states: { say: { send: { to: 'room', template: 't', mention: { x: 'y' } }, onSuccess: 'ok', onFailure: 'ok' }, ok: { disposition: 'success' } } }],
    ['a send to a person', { ...own('assistant-error'), states: { say: { send: { to: 'event:person', template: 't' }, onSuccess: 'ok', onFailure: 'ok' }, ok: { disposition: 'success' } } }],
    ['a second send', { ...own('assistant-error'), states: { say: { send: { to: 'room', template: 't' }, onSuccess: 'again', onFailure: 'ok' }, again: { send: { to: 'room', template: 't' }, onSuccess: 'ok', onFailure: 'ok' }, ok: { disposition: 'success' } } }],
    ['an agent step', { ...own('assistant-error'), states: { say: { agent: { prompt: 'x' }, onSuccess: 'ok', onFailure: 'ok' }, ok: { disposition: 'success' } } }],
    ['a send that leads back to itself', { ...own('assistant-error'), states: { say: { send: { to: 'room', template: 'assistant-error' }, onSuccess: 'say', onFailure: 'no' }, no: { disposition: 'failure' } } }],
    ['a template the notice type does not list', own('assistant-error', 'reg-copy')],
    ['an edge to no step', { ...own('assistant-error'), states: { say: { send: { to: 'room', template: 't' }, onSuccess: 'gone', onFailure: 'gone' } } }],
  ])('DENY: %s is refused', (_l, wf) => {
    expect(adminWorkflowErrors('mine', wf).length).toBeGreaterThan(0);
  });

  it('DENY: a member version may not declare a notice workflow, and an admin version may not declare a member one', () => {
    expect(versionEventWorkflowsErrors({ mine: own('assistant-error') }).join(' ')).toMatch(/\.on is one of/);
    expect(versionEventWorkflowsErrors({ mine: { on: 'person-joined', initial: 'a', states: { a: { disposition: 'success' } } } }, { adminPlane: true }).join(' ')).toMatch(/run on its notices alone/);
    expect(versionEventWorkflowsErrors({ mine: own('assistant-error') }, { adminPlane: true })).toEqual([]);
  });
});
