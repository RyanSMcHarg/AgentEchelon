/**
 * WHAT A TURN AND A WORKFLOW RUN BOTH USE, and nothing that runs a workflow: the assistant a run is the workflow of
 * (`runnerOf`), the words an assistant's lines are said in (`wordsOf`), and a prompt welcome's model turn
 * (`dispatchWelcomePrompt`).
 *
 * A MODULE OF ITS OWN SO THE TURN FUNCTION REACHES NO WORKFLOW ENGINE (DESIGN-ROUTER-DECOMPOSITION section 6): the turn
 * imports these, and `workflow-runs.ts` re-exports them for every run-side caller.
 */
import type { VersionVariable } from '../variables.js';
import { resolveActiveProfile } from '../active-profile.js';
import type { AssistantCopy } from '../active-profile.js';
import { getChannelContext } from '../channel-context-client.js';
import { turnCallSite } from '../context-sources-runtime.js';
import { loadMessageTemplateSet } from '../message-template-selection.js';
import { withMessageTemplates, type MessageTemplateSet } from '../message-lines.js';
import { dispatchWelcomePromptTurn, type WelcomePromptRequest } from '../welcome-prompt-turn.js';
import { resolveAsyncProcessorArn } from './assistant-index.js';
import { invokeAsync } from './dispatch.js';
import { routerVariables } from './router-templates.js';
import { SSM_ROOT, STATIC_CLASSIFICATION, ssmClient } from './router-env.js';
import type { ServedWelcomeVersion } from './welcome-load.js';
import { originConfigIdOf } from '../version-machines.js';
import type { RunOrigin } from '../task-tracking.js';

/**
 * THE ASSISTANT A RUN IS THE WORKFLOW OF, and what its welcome says. `welcome` is set only where `WelcomeIntent` runs the
 * welcome: the opening it composed for this room, said by the welcome's `opening` step, and the values its `prompt` step
 * hands the model turn.
 */
export interface WorkflowRunner {
  botArn: string;
  assistant: string;
  variantProfile?: import('../active-profile.js').ProfileDefinition;
  variables?: Readonly<Record<string, VersionVariable>>;
  welcome?: { opening: string; promptValues: Record<string, string> };
  /** The version the run is on (ADR-067 stage 2): its task steps open its own machines, and the run records it as its origin. */
  version?: ServedWelcomeVersion['version'];
}


export function runnerOf(botArn: string, assistant: string, served: ServedWelcomeVersion | undefined): WorkflowRunner {
  return { botArn, assistant, variantProfile: served?.variantProfile, variables: served?.version.variables, ...(served?.version ? { version: served.version } : {}) };
}


/**
 * WHAT THIS ASSISTANT'S LINES ARE WORDED FROM (ADR-062): its active version's `messages`, and the
 * templates its family and this classification hold (`loadMessageTemplateSet`, read once per TTL). A line is then
 * said with `templateLine` in the selection order. A version that cannot be read words its lines from the store
 * and the shipped templates.
 */
export async function wordsOf(profileName: string, at: { channelArn?: string; conversationType?: string } = {}): Promise<{ copy: AssistantCopy; templates: MessageTemplateSet }> {
  const version = await resolveActiveProfile(profileName, { ssm: ssmClient, ssmRoot: SSM_ROOT }).catch(() => undefined);
  // THE ROOM'S TYPE, which a message alternative's condition may read: given, else the conversation's own, read only
  // where the version chooses its messages (a version that names none has no condition to read it).
  const conversationType = at.conversationType
    ?? (at.channelArn && version?.messages ? (await getChannelContext(at.channelArn).catch(() => null))?.conversationType : undefined);
  const loaded = await loadMessageTemplateSet({
    classification: STATIC_CLASSIFICATION, assistant: profileName, messages: version?.messages,
    ...(version?.variables ? { variables: version.variables } : {}),
  });
  // THE ROUTER'S LINES RESOLVE THROUGH WHAT IT HOLDS (`routerVariables`), as the processor's lines resolve through its
  // turn's: a field bound to a source or a version variable is inserted, or its fallback, and a message alternative's
  // condition is read, rather than every line falling to its unconditioned, unbound template.
  const templates: MessageTemplateSet = {
    ...loaded,
    resolver: { ...routerVariables(version?.variables, conversationType ? { conversationType } : {}), callSite: turnCallSite(undefined, at.channelArn) },
  };
  return { copy: withMessageTemplates<AssistantCopy>(templates), templates };
}


/**
 * DISPATCH A PROMPT WELCOME'S ONE MODEL TURN (SPEC-WELCOME-AND-CONTEXT FR24, ADR-061 decision 9), after the opening.
 *
 * The joining assistant's own turn on its own vended session: dispatched through `invokeAsync`, which records the
 * turn routing the processor's session is vended from, as the join recap's router turn and the drift-spawned welcome
 * are. It takes no turn lock, because no person is waiting on it and nothing is queued behind it. It is metered
 * `machineWritten` against the global budget only, and a refused meter dispatches nothing. The correlation is the
 * conversation and the assistant, so a redelivered `WelcomeIntent` collapses on the processor's own claim and the
 * room is greeted once. Who is here is read once, as display names; every value reaches the model as data.
 */
export async function dispatchWelcomePrompt(args: { channelArn: string; botArn: string; request: WelcomePromptRequest }): Promise<void> {
  const { channelArn } = args;
  try {
    const outcome = await dispatchWelcomePromptTurn({ ...args, classification: STATIC_CLASSIFICATION }, {
      processorArn: () => resolveAsyncProcessorArn(STATIC_CLASSIFICATION),
      invoke: (processorArn, payload) => invokeAsync(processorArn, payload),
    });
    console.log('[Router][WelcomeIntent] prompt welcome', { outcome, channelArn, template: args.request.template });
  } catch (err) {
    console.warn('[Router][WelcomeIntent] the prompt welcome could not be dispatched; the opening stands', {
      channelArn, err: (err as Error)?.name, message: (err as Error)?.message,
    });
  }
}


/** The origin a run records (ADR-067 stage 2): the version's `configId`, and its parameter version where it has one. */
export function runOriginOf(version: WorkflowRunner['version']): RunOrigin | undefined {
  const configId = originConfigIdOf(version);
  return configId ? { configId, ...(version?.version !== undefined ? { version: version.version } : {}) } : undefined;
}
