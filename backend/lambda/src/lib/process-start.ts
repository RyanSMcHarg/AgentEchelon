/**
 * A PROCESS'S ID AND EDITION (SPEC-PROCESSES P2, P10), and a `stages` wait's record id, hashed with Node's crypto. Kept apart from
 * `event-workflow.ts`, which the admin console also imports, so the console's browser build never pulls in a Node-only module.
 */
import { contentHash12 } from './canonical-json.js';
import { processOfWorkflow, type RunProcess, type VersionProcess } from './event-workflow.js';

/**
 * The edition of a process (P10): the content hash of its `processes` entry, so an edit elsewhere on the version is not one. Its
 * description is words about the process, not what it measures, so rewording it starts no new edition.
 */
export const processEditionOf = (process: VersionProcess): string => {
  const { description: _words, ...measured } = process;
  return contentHash12(measured);
};

/**
 * THE PROCESS A RUN STARTS (P2): a run of a linked workflow carrying no process starts one, whose id is a hash of the process
 * and the run's key, so a repeat of the event the run already took makes no second process. Undefined where no process links it.
 */
export function startedProcess(processes: Readonly<Record<string, VersionProcess>> | undefined, workflow: string, runKey: string): RunProcess | undefined {
  const found = processOfWorkflow(processes, workflow);
  return found ? {
    id: contentHash12({ process: found.name, run: runKey }), name: found.name, edition: processEditionOf(found.process),
    // THE STAGE THAT ENDS IT rides the process's first run, so the record says when the process is done without reading a version.
    ...(found.process.finalStage ? { finalStage: { workflow: found.process.finalStage.workflow, step: found.process.finalStage.step } } : {}),
  } : undefined;
}

/** The record a conversation's `stages` wait is held under, from the step and its list, so two lists never share one. */
export const stagesWaitId = (step: string, stages: readonly string[]): string => `stages-${contentHash12({ step, stages: [...stages].sort() })}`;
