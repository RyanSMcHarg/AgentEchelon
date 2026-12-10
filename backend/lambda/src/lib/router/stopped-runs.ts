/**
 * THE RUNS A PERSON'S STOP ENDS (ADR-067 WT28), recorded in the turn that stopped them. Its own module so the turn function
 * reaches no workflow engine (DESIGN-ROUTER-DECOMPOSITION section 6): ending a run claims its step and records its end; it
 * runs nothing.
 */
import { getTask } from '../task-store.js';
import { continuationClaim } from '../event-workflow.js';
import { recordRunEnded } from '../task-store.js';
import { claimEventStep } from '../task-store.js';
import { personIdFromArn } from '../person-arn.js';
import { processFactFields } from './process-facts.js';

/**
 * THE RUNS A PERSON'S STOP ENDS (ADR-067 WT28): each stopped task that a run waits on, read back from its row. Its step's
 * continuation is claimed `stopped` before the cancel's settlement can take it, and the run's end recorded as a failure.
 * Never throws: a stop that ended its work and could not end a run still stopped the work.
 */
export async function endStoppedRuns(channelArn: string, taskIds: readonly string[]): Promise<void> {
  for (const taskId of taskIds) {
    try {
      const task = await getTask(taskId, channelArn);
      const run = task?.workflowRun;
      if (!run?.runKey || !run.step) continue;
      if (!(await claimEventStep({ runKey: run.runKey, channelArn, step: continuationClaim(run.step), outcome: 'stopped' }).catch(() => false))) continue;
      if (await claimEventStep({ runKey: run.runKey, channelArn, step: 'end', outcome: 'failure' }).catch(() => false)) {
        await recordRunEnded({
          channelArn, runKey: run.runKey, workflow: run.workflow, trigger: run.event, disposition: 'failure',
          steps: [{ step: run.step, outcome: 'stopped' }], ...(run.origin ? { originConfigId: run.origin.configId } : {}),
          ...(task?.userArn?.includes('/user/') ? { personId: personIdFromArn(task.userArn) } : {}),
          ...processFactFields(run.process),
        });
      }
    } catch (err) {
      console.warn('[Router] /stop could not end a run its work belonged to', { errName: (err as Error)?.name });
    }
  }
}
