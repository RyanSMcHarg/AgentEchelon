/**
 * A RUN'S PROCESS, AS THE FIELDS A RECORD CARRIES (SPEC-PROCESSES P8): the id, name, edition and owner team on a run's end, a
 * task and a message's analytics. Its own module so a turn that records a run's end reaches no workflow engine
 * (DESIGN-ROUTER-DECOMPOSITION section 6).
 */
import { type RunProcess } from '../event-workflow.js';

/** A run's process as its run-end fact records it (SPEC-PROCESSES P8). */
export function processFactFields(proc: RunProcess | undefined): { processId?: string; process?: string; processEdition?: string; ownerTeam?: string; finalStage?: { workflow: string; step: string }; reopen?: true } {
  return proc ? {
    processId: proc.id, process: proc.name, ...(proc.edition ? { processEdition: proc.edition } : {}), ...(proc.ownerTeam ? { ownerTeam: proc.ownerTeam } : {}),
    ...(proc.finalStage ? { finalStage: proc.finalStage } : {}), ...(proc.reopen ? { reopen: true as const } : {}),
  } : {};
}
