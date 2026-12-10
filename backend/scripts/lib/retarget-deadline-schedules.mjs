/**
 * A PENDING DEADLINE IS RE-TARGETED, NEVER DROPPED (DESIGN-ROUTER-DECOMPOSITION section 5, step 8).
 *
 * Each classification's deadline schedules live in its own schedule group (`<instance>-<classification>-event-deadlines`)
 * and fire its router's workflows function, which alone serves `aeDeadline`. A schedule created before the router was split
 * targets the turn function, which refuses that kind; this step moves each such schedule to the workflows function with the
 * same expression, time zone, window, input, state and completion action, so no pending invitation, task, meeting or
 * call-hold deadline is lost. It runs after the stacks deploy (the workflows function and its published name exist then),
 * reads the workflows function's ARN from the parameter its stack publishes, and is idempotent: a schedule already on the
 * workflows function is left as it is.
 *
 * Only a schedule whose target is this classification's own turn function (`...-AgentHandler...`) is moved. Any other
 * target is reported and left, since this step has no record of why it is there.
 */

const GROUP_SUFFIX = '-event-deadlines';

/** The fields `UpdateSchedule` takes, copied from `GetSchedule`'s answer, with the target moved. */
export function updateRequestFor(schedule, targetArn) {
  const keep = ['Name', 'GroupName', 'ScheduleExpression', 'ScheduleExpressionTimezone', 'StartDate', 'EndDate', 'Description',
    'State', 'KmsKeyArn', 'FlexibleTimeWindow', 'ActionAfterCompletion'];
  const out = {};
  for (const k of keep) if (schedule[k] !== undefined && schedule[k] !== null) out[k] = schedule[k];
  out.Target = { ...schedule.Target, Arn: targetArn };
  return out;
}

/** Whether a target is a classification's turn function (the router before the split), unqualified. */
export function isTurnFunctionTarget(arn) {
  return /^arn:aws[a-z-]*:lambda:[^:]+:\d{12}:function:[^:]*-AgentHandler[^:]*$/.test(String(arn || ''));
}

/**
 * Re-target every schedule in each classification's deadline group. `clients` is `{ scheduler, ssm }`, each with a `send`;
 * `commands` the SDK command classes, injected so a test runs without AWS. Answers what was moved, kept and left.
 */
export async function retargetDeadlineSchedules({ clients, commands, instance, log = console.log }) {
  const { ListScheduleGroupsCommand, ListSchedulesCommand, GetScheduleCommand, UpdateScheduleCommand, GetParameterCommand } = commands;
  const report = { moved: [], kept: [], left: [], groups: [] };
  const groups = [];
  let token;
  do {
    const page = await clients.scheduler.send(new ListScheduleGroupsCommand({ NamePrefix: `${instance}-`, NextToken: token }));
    for (const g of page.ScheduleGroups ?? []) if (g.Name?.endsWith(GROUP_SUFFIX)) groups.push(g.Name);
    token = page.NextToken;
  } while (token);

  for (const group of groups) {
    const classification = group.slice(`${instance}-`.length, -GROUP_SUFFIX.length);
    let workflowsArn = '';
    try {
      const p = await clients.ssm.send(new GetParameterCommand({ Name: `/${instance}/assistant/${classification}/router-workflows-arn` }));
      workflowsArn = (p.Parameter?.Value || '').trim();
    } catch (err) {
      if (err?.name !== 'ParameterNotFound') throw err;
    }
    // A group whose classification publishes no workflows function is not this deploy's to move; a stack not yet deployed
    // with the split keeps its schedules on the function that still serves them.
    if (!workflowsArn) { log(`  ${group}: no workflows function published; its schedules are left as they are`); continue; }
    report.groups.push(group);
    let next;
    do {
      const page = await clients.scheduler.send(new ListSchedulesCommand({ GroupName: group, NextToken: next }));
      for (const summary of page.Schedules ?? []) {
        const id = `${group}/${summary.Name}`;
        const schedule = await clients.scheduler.send(new GetScheduleCommand({ Name: summary.Name, GroupName: group }));
        const target = schedule.Target?.Arn;
        if (target === workflowsArn) { report.kept.push(id); continue; }
        if (!isTurnFunctionTarget(target)) { report.left.push(`${id} -> ${target}`); continue; }
        await clients.scheduler.send(new UpdateScheduleCommand(updateRequestFor(schedule, workflowsArn)));
        report.moved.push(id);
      }
      next = page.NextToken;
    } while (next);
  }
  return report;
}

/** Run against the account: the deploy's step after its stacks deploy. Fails the deploy where a move fails. */
export async function retargetDeadlineSchedulesInAccount({ region, instance }) {
  const scheduler = await import('@aws-sdk/client-scheduler');
  const ssm = await import('@aws-sdk/client-ssm');
  console.log('\n▶ Re-target pending deadline schedules to each router\'s workflows function');
  const report = await retargetDeadlineSchedules({
    clients: { scheduler: new scheduler.SchedulerClient({ region }), ssm: new ssm.SSMClient({ region }) },
    commands: { ...scheduler, GetParameterCommand: ssm.GetParameterCommand },
    instance,
  });
  console.log(`  ${report.moved.length} moved, ${report.kept.length} already on the workflows function, in ${report.groups.length} group(s)`);
  for (const id of report.left) console.warn(`  ! left, not a router target: ${id}`);
  return report;
}
