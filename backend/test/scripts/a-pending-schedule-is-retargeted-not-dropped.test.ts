/**
 * A PENDING DEADLINE IS RE-TARGETED, NOT DROPPED (DESIGN-ROUTER-DECOMPOSITION section 5, step 8).
 *
 * The deploy that splits the router moves each schedule in a classification's deadline group from the turn function, which
 * refuses `aeDeadline`, to the workflows function, with everything else about the schedule unchanged. Run against an
 * in-memory scheduler in a child process (the module is an ES module the deploy scripts import).
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const MODULE = path.join(__dirname, '../../scripts/lib/retarget-deadline-schedules.mjs');
const TURN = 'arn:aws:lambda:us-east-1:111122223333:function:AgentEchelonAssistants-standard-AgentHandlerB0E92DE7-AbCd';
const WORKFLOWS = 'arn:aws:lambda:us-east-1:111122223333:function:AgentEchelonAssistants-standard-RouterWorkflows4FD5-EfGh';

/** Run the re-target over `schedules` (by group) with `published` workflows ARNs; answers the report and the store after. */
function run(schedules: Record<string, Array<Record<string, unknown>>>, published: Record<string, string>) {
  const script = `
    import { retargetDeadlineSchedules } from ${JSON.stringify('file:///' + MODULE.replace(/\\/g, '/'))};
    const store = ${JSON.stringify(schedules)};
    const published = ${JSON.stringify(published)};
    const updates = [];
    const cmd = (name) => class { constructor(input) { this.name = name; this.input = input; } };
    const commands = Object.fromEntries(['ListScheduleGroupsCommand', 'ListSchedulesCommand', 'GetScheduleCommand', 'UpdateScheduleCommand', 'GetParameterCommand'].map((n) => [n, cmd(n)]));
    const scheduler = { send: async (c) => {
      if (c.name === 'ListScheduleGroupsCommand') return { ScheduleGroups: [...Object.keys(store), 'agent-echelon-other-group'].filter((g) => g.startsWith(c.input.NamePrefix)).map((Name) => ({ Name })) };
      // Two pages, so paging is read.
      if (c.name === 'ListSchedulesCommand') {
        const all = store[c.input.GroupName] ?? [];
        return c.input.NextToken ? { Schedules: all.slice(1).map((s) => ({ Name: s.Name })) } : { Schedules: all.slice(0, 1).map((s) => ({ Name: s.Name })), NextToken: all.length > 1 ? 'p2' : undefined };
      }
      if (c.name === 'GetScheduleCommand') return structuredClone(store[c.input.GroupName].find((s) => s.Name === c.input.Name));
      if (c.name === 'UpdateScheduleCommand') {
        updates.push(c.input);
        const list = store[c.input.GroupName];
        list[list.findIndex((s) => s.Name === c.input.Name)] = { ...c.input };
        return {};
      }
    } };
    const ssm = { send: async (c) => {
      const v = published[c.input.Name];
      if (!v) { const e = new Error('nf'); e.name = 'ParameterNotFound'; throw e; }
      return { Parameter: { Value: v } };
    } };
    const report = await retargetDeadlineSchedules({ clients: { scheduler, ssm }, commands, instance: 'agent-echelon', log: () => {} });
    process.stdout.write(JSON.stringify({ report, store, updates }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as { report: { moved: string[]; kept: string[]; left: string[]; groups: string[] }; store: typeof schedules; updates: Array<Record<string, any>> };
}

const GROUP = 'agent-echelon-standard-event-deadlines';
const PARAM = '/agent-echelon/assistant/standard/router-workflows-arn';
const pending = (name: string, arn: string, extra: Record<string, unknown> = {}) => ({
  Name: name, GroupName: GROUP, ScheduleExpression: 'at(2026-12-20T10:00:00)', ScheduleExpressionTimezone: 'UTC',
  FlexibleTimeWindow: { Mode: 'OFF' }, State: 'ENABLED', ActionAfterCompletion: 'DELETE', Description: 'invitation-unredeemed',
  Target: { Arn: arn, RoleArn: 'arn:aws:iam::111122223333:role/sched', Input: JSON.stringify({ aeDeadline: { kind: 'invitation-unredeemed', id: name } }), RetryPolicy: { MaximumRetryAttempts: 3 } },
  Arn: `arn:aws:scheduler:us-east-1:111122223333:schedule/${GROUP}/${name}`, CreationDate: '2026-12-01T00:00:00Z',
  ...extra,
});

describe('a pending deadline is re-targeted, not dropped', () => {
  it('moves each schedule on the turn function to the workflows function, across pages, with everything else kept', () => {
    const before = [pending('inv-1', TURN), pending('task-2', TURN, { State: 'DISABLED' }), pending('meet-3', TURN)];
    const { report, store, updates } = run({ [GROUP]: before }, { [PARAM]: WORKFLOWS });
    expect(report.moved.sort()).toEqual([`${GROUP}/inv-1`, `${GROUP}/meet-3`, `${GROUP}/task-2`]);
    expect(store[GROUP]).toHaveLength(3);
    for (const s of store[GROUP]) {
      const was = before.find((b) => b.Name === s.Name)!;
      expect((s.Target as any).Arn).toBe(WORKFLOWS);
      // The same time, window, input, role, retries, state and completion: only the target moved.
      for (const k of ['ScheduleExpression', 'ScheduleExpressionTimezone', 'FlexibleTimeWindow', 'State', 'ActionAfterCompletion', 'Description']) {
        expect([s.Name, k, s[k]]).toEqual([s.Name, k, (was as any)[k]]);
      }
      expect({ ...(s.Target as any), Arn: undefined }).toEqual({ ...was.Target, Arn: undefined });
    }
    // The update carries no read-only field the service refuses.
    for (const u of updates) expect(Object.keys(u)).not.toEqual(expect.arrayContaining(['Arn']));
    for (const u of updates) expect(u).not.toHaveProperty('CreationDate');
  });

  it('is idempotent: a second run moves nothing', () => {
    const { store } = run({ [GROUP]: [pending('inv-1', TURN)] }, { [PARAM]: WORKFLOWS });
    const again = run(store, { [PARAM]: WORKFLOWS });
    expect(again.report.moved).toEqual([]);
    expect(again.report.kept).toEqual([`${GROUP}/inv-1`]);
    expect(again.updates).toEqual([]);
  });

  it('DENY: a schedule on any other target is left and reported, never moved', () => {
    const elsewhere = 'arn:aws:lambda:us-east-1:111122223333:function:somebody-else';
    const qualified = `${TURN}:call-record`;
    const { report, updates } = run({ [GROUP]: [pending('x', elsewhere), pending('y', qualified)] }, { [PARAM]: WORKFLOWS });
    expect(report.moved).toEqual([]);
    expect(report.left).toEqual([`${GROUP}/x -> ${elsewhere}`, `${GROUP}/y -> ${qualified}`]);
    expect(updates).toEqual([]);
  });

  it('a classification that publishes no workflows function keeps its schedules where they are', () => {
    const { report, updates } = run({ [GROUP]: [pending('inv-1', TURN)] }, {});
    expect(report.groups).toEqual([]);
    expect(updates).toEqual([]);
  });

  it('runs in both deploy paths, right after the stacks deploy', () => {
    const { DEPLOY_STEPS } = require('../../scripts/lib/deploy-guards.cjs') as { DEPLOY_STEPS: string[] };
    expect(DEPLOY_STEPS.indexOf('retargetDeadlineSchedules')).toBe(DEPLOY_STEPS.indexOf('recordAnalyticsMode') + 1);
    expect(DEPLOY_STEPS.indexOf('recordAnalyticsMode')).toBe(DEPLOY_STEPS.indexOf('deployBackend') + 1);
    const single = fs.readFileSync(path.join(__dirname, '../../scripts/deploy-stack.mjs'), 'utf8');
    expect(single).toMatch(/if \(classification\) \{[\s\S]*await retargetDeadlineSchedulesInAccount\(/);
  });
});
