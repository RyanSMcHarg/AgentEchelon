/**
 * A STEP CALLS THE DEPLOYMENT'S OWN FUNCTION (DESIGN-EVENT-TARGETS section 14.3, WT138 and WT139).
 *
 * The router reads the functions its classification may call from its classification's own parameter (named by
 * `WORKFLOW_FUNCTIONS_PARAMETER`, written at synth from `workflowFunctions`), and its role may invoke those ARNs alone. What it guarantees:
 *  - ONLY A DECLARED FUNCTION IS CALLED. A step naming one this classification does not declare takes its failure edge, and IAM
 *    would refuse it in any case.
 *  - ONLY DECLARED ARGUMENTS ARE SENT, each bound to a run value and checked against the deployment's type, beside three platform
 *    fields: the conversation, the person the run is for, and the run's key. Nothing else of the run or the conversation.
 *  - ONLY DECLARED ANSWER FIELDS COME BACK, each named by both the deployment and the step with the same type, checked, and fenced
 *    as an event value of its type is. An error, a timeout or an answer that is not an object takes the failure edge.
 *  - IT IS MEASURED: each call is logged with the function's name, its outcome and its duration, never its arguments or answer.
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { DEFAULT_FUNCTION_TIMEOUT_SECONDS, MAX_FUNCTION_TIMEOUT_SECONDS, WORKFLOW_FUNCTIONS_PARAMETER_ENV, type WorkflowFunction, type WorkflowFunctions } from '../../../../lib/config/workflow-functions';
import { alikeValues, fenceIn, typedEventValue, withAnswerValues } from '../event-values.js';
import type { FunctionAction } from '../event-workflow.js';
import { ssmClient } from './router-env.js';

export type ReadParameter = (name: string) => Promise<string | undefined>;

// The router's one SSM client, which carries the request bound every client on the router path carries.
const readParameter: ReadParameter = async (name) => (await ssmClient.send(new GetParameterCommand({ Name: name }))).Parameter?.Value;

let declaredCache: { name: string; parsed: WorkflowFunctions } | undefined;

/**
 * The functions this router's classification may call, as its own parameter declares them. Read once per container; a read that
 * fails is not cached, so the next call reads again, and until then no function is declared and the step takes its failure edge.
 */
export async function declaredFunctions(env: NodeJS.ProcessEnv = process.env, read: ReadParameter = readParameter): Promise<WorkflowFunctions> {
  const name = env[WORKFLOW_FUNCTIONS_PARAMETER_ENV] ?? '';
  if (!name) return {};
  if (declaredCache?.name === name) return declaredCache.parsed;
  let raw: string | undefined;
  try {
    raw = await read(name);
  } catch {
    return {};
  }
  let parsed: WorkflowFunctions = {};
  try {
    const value = JSON.parse(raw ?? '') as WorkflowFunctions;
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value;
  } catch { /* an unreadable declaration declares nothing */ }
  declaredCache = { name, parsed };
  return parsed;
}

/** One argument's value from its binding: a run value by name, or the step's fixed text. A withheld fenced value is no value. */
function boundValue(src: string | undefined, values: Record<string, string>): unknown {
  if (!src) return undefined;
  if (src.startsWith('value:')) return src.slice('value:'.length);
  const name = src.replace(/^(event|action):/, '');
  // A FENCE THAT DOES NOT PARSE WITHHOLDS EVERY VALUE A FORM COULD HAVE SUPPLIED, here as in a send.
  if (fenceIn(values)?.unreadable) return undefined;
  return values[name];
}

/** The arguments a call sends: each the deployment declares, bound by the step and checked by the deployment's type. */
export function functionArguments(declared: WorkflowFunction, action: FunctionAction, values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, v] of Object.entries(declared.args ?? {})) {
    const typed = typedEventValue(boundValue(action.args?.[name], values), v);
    if (typed !== undefined) out[name] = typed;
  }
  return out;
}

export type InvokeFunction = (arn: string, payload: string, timeoutMs: number) => Promise<{ functionError?: string; payload?: string }>;

let client: LambdaClient | undefined;
const invokeLambda: InvokeFunction = async (arn, payload, timeoutMs) => {
  client = client ?? new LambdaClient({});
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await client.send(new InvokeCommand({ FunctionName: arn, InvocationType: 'RequestResponse', Payload: Buffer.from(payload) }), { abortSignal: abort.signal });
    return { ...(res.FunctionError ? { functionError: res.FunctionError } : {}), ...(res.Payload ? { payload: Buffer.from(res.Payload).toString('utf8') } : {}) };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * CALL ONE DECLARED FUNCTION FOR A RUN'S STEP: the run's values with its answer added, or `failed`. The run's claim on the step keeps
 * a redelivered event from calling twice; the run's key is sent so the function can keep its own idempotency.
 */
export async function callDeclaredFunction(args: {
  step: string; action: FunctionAction; values: Record<string, string>; channelArn: string; person?: string; runKey: string;
}, deps: { invoke?: InvokeFunction; env?: NodeJS.ProcessEnv; read?: ReadParameter; now?: () => number } = {}): Promise<{ values: Record<string, string> } | 'failed'> {
  const now = deps.now ?? Date.now;
  const started = now();
  const log = (outcome: string) => console.log('[Router][workflow-function]', { function: args.action.function, step: args.step, outcome, ms: now() - started });
  const declared = (await declaredFunctions(deps.env, deps.read))[args.action.function];
  if (!declared) {
    log('undeclared');
    return 'failed';
  }
  const timeoutMs = Math.min(declared.timeoutSeconds ?? DEFAULT_FUNCTION_TIMEOUT_SECONDS, MAX_FUNCTION_TIMEOUT_SECONDS) * 1000;
  const payload = JSON.stringify({
    function: args.action.function, args: functionArguments(declared, args.action, args.values),
    conversation: args.channelArn, ...(args.person ? { person: args.person } : {}), runKey: args.runKey,
  });
  let res: { functionError?: string; payload?: string };
  try {
    res = await (deps.invoke ?? invokeLambda)(declared.arn, payload, timeoutMs);
  } catch (err) {
    log((err as Error)?.name === 'AbortError' ? 'timed-out' : 'invoke-failed');
    return 'failed';
  }
  if (res.functionError) {
    log('function-error');
    return 'failed';
  }
  let answer: unknown;
  try {
    answer = res.payload ? JSON.parse(res.payload) : {};
  } catch {
    log('answer-not-json');
    return 'failed';
  }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
    log('answer-not-an-object');
    return 'failed';
  }
  log('answered');
  return { values: withAnswerValues(args.values, alikeValues(args.action.answer, declared.answer), answer) };
}
