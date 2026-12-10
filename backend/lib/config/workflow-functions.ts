/**
 * THE DEPLOYMENT'S OWN FUNCTIONS A WORKFLOW MAY CALL (`workflowFunctions` in deploy.config.json; DESIGN-EVENT-TARGETS section 14.3,
 * WT138 and WT139).
 *
 * A host keeps its own logic where it lives (tenet P5): checking a job description, changing a group in its own pool, sending its
 * own confirmation. The deployment declares each function once, by name, with the classifications whose runs may call it, the
 * arguments it takes and the answer fields it returns, each typed as an event value is (`event-values.ts`). A version's workflow
 * names a declared function and cannot point a step at any other: the router of each classification the function declares is
 * granted the invoke of its ARN alone (tenet D12), so an undeclared function is refused by IAM before the step's own check.
 */
import { contextJson } from './context-json';
import { eventValuesOf, type EventValues } from '../../lambda/src/lib/event-values';

export interface WorkflowFunction {
  /** The function's ARN, optionally qualified by an alias or a version. In this deployment's account and Region. */
  arn: string;
  /** The classifications whose router may call it: at least one, each one the deployment declares. */
  classifications: string[];
  /** The arguments it takes, each typed as an event value. */
  args?: EventValues;
  /** The answer fields it returns, each typed as an event value. Anything else it returns is dropped. */
  answer?: EventValues;
  /** How long the router waits, in whole seconds, at most {@link MAX_FUNCTION_TIMEOUT_SECONDS}. Default 10. */
  timeoutSeconds?: number;
}
export type WorkflowFunctions = Record<string, WorkflowFunction>;

/** The longest a run waits on a declared function: the run holds its claim while it waits. */
export const MAX_FUNCTION_TIMEOUT_SECONDS = 20;
export const DEFAULT_FUNCTION_TIMEOUT_SECONDS = 10;
/** The most functions one deployment declares. */
export const MAX_WORKFLOW_FUNCTIONS = 16;
/** A declared function's name, as a workflow's `action: { function }` names it. */
export const WORKFLOW_FUNCTION_NAME = /^[a-z][a-z0-9-]{0,47}$/;
/** A Lambda function's ARN, optionally qualified. */
const LAMBDA_ARN = /^arn:aws[a-z-]*:lambda:([a-z0-9-]+):(\d{12}):function:([A-Za-z0-9_-]{1,64})(:[A-Za-z0-9_$-]{1,128})?$/;
/**
 * The environment variable that names the parameter holding one classification's declared functions (`workflowFunctionsParameter`).
 * The declarations live in a parameter, not the environment, so the deployment's functions never compete with the router's own
 * settings for Lambda's 4 KB.
 */
export const WORKFLOW_FUNCTIONS_PARAMETER_ENV = 'WORKFLOW_FUNCTIONS_PARAMETER';

/** The parameter one classification's router reads its declared functions from, written by that classification's stack alone. */
export function workflowFunctionsParameter(ssmRoot: string, classification: string): string {
  return `${ssmRoot}/assistant/${classification}/workflow-functions`;
}

/** The deployment's `workflowFunctions`, as the guarded deploy forwards it, or undefined where none is declared. */
export function parseWorkflowFunctions(raw: unknown): WorkflowFunctions | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  return contextJson(raw) as WorkflowFunctions;
}

/** Every reason the declaration is refused at synth, each naming the function. Empty when it stands. */
export function workflowFunctionsErrors(
  functions: unknown,
  ctx: { classifications: readonly string[]; account?: string; region?: string; ownPrefixes?: readonly string[] },
): string[] {
  if (functions === undefined) return [];
  if (!functions || typeof functions !== 'object' || Array.isArray(functions)) return ['workflowFunctions maps a function\'s name to its declaration'];
  const errs: string[] = [];
  const entries = Object.entries(functions as Record<string, unknown>);
  if (entries.length > MAX_WORKFLOW_FUNCTIONS) errs.push(`workflowFunctions declares ${entries.length} functions; at most ${MAX_WORKFLOW_FUNCTIONS}`);
  for (const [name, raw] of entries) {
    const at = `workflowFunctions.${name}`;
    if (!WORKFLOW_FUNCTION_NAME.test(name)) errs.push(`${at}: the name is lowercase letters, digits and hyphens`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { errs.push(`${at} is { arn, classifications, args, answer, timeoutSeconds }`); continue; }
    const f = raw as Record<string, unknown>;
    for (const k of Object.keys(f)) if (!['arn', 'classifications', 'args', 'answer', 'timeoutSeconds'].includes(k)) errs.push(`${at}.${k} is not a field of a declared function`);
    const arn = typeof f.arn === 'string' ? f.arn.match(LAMBDA_ARN) : null;
    if (!arn) errs.push(`${at}.arn is a Lambda function's ARN`);
    else {
      if (ctx.region && arn[1] !== ctx.region) errs.push(`${at}.arn is in ${arn[1]}, not this deployment's Region`);
      if (ctx.account && arn[2] !== ctx.account) errs.push(`${at}.arn is in another account; a workflow calls only its own deployment's functions`);
      // A PLATFORM FUNCTION IS NEVER A WORKFLOW'S: one named under the deployment's own prefixes (another classification's creator,
      // the scheduler) would hand a router an invoke its own wiring withholds.
      if ((ctx.ownPrefixes ?? []).some((p) => p && arn[3].toLowerCase().startsWith(p.toLowerCase()))) {
        errs.push(`${at}.arn names one of this deployment's own platform functions; a workflow calls only functions deployed beside it`);
      }
    }
    const cls = f.classifications;
    if (!Array.isArray(cls) || !cls.length || cls.some((c) => typeof c !== 'string' || !ctx.classifications.includes(c))) {
      errs.push(`${at}.classifications lists at least one classification the deployment declares (${ctx.classifications.join(', ')})`);
    }
    for (const part of ['args', 'answer'] as const) {
      const checked = eventValuesOf(f[part]);
      if ('error' in checked) errs.push(`${at}.${part}: ${checked.error}`);
    }
    if (f.timeoutSeconds !== undefined && !(Number.isInteger(f.timeoutSeconds) && (f.timeoutSeconds as number) >= 1 && (f.timeoutSeconds as number) <= MAX_FUNCTION_TIMEOUT_SECONDS)) {
      errs.push(`${at}.timeoutSeconds is a whole number from 1 to ${MAX_FUNCTION_TIMEOUT_SECONDS}`);
    }
  }
  return errs;
}

/** The functions one classification's router may call: what its environment carries and its role may invoke. */
export function functionsFor(functions: WorkflowFunctions | undefined, classification: string): WorkflowFunctions {
  return Object.fromEntries(Object.entries(functions ?? {}).filter(([, f]) => f.classifications.includes(classification)));
}
