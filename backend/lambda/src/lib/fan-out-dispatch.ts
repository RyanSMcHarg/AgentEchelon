/**
 * THE PROCESSOR'S HALF OF A FAN-OUT (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.1): when the orchestrator model calls
 * `delegate_subtasks`, record the fan-out and hand the turn to the coordinator, then end the loop. The turn does not wait
 * or poll (tenet D6): the coordinator owns the placeholder until the consolidated reply replaces it, and the turn lock
 * stays held until it settles.
 *
 * ONE FAN-OUT PER TURN: the record is a conditional put on the turn's correlation id, so a retried attempt or a duplicate
 * delivery finds the fan-out already started and starts nothing.
 *
 * Both writes go out as the assistant: on the turn's session-bound clients, which the acting role grants the table and
 * the coordinator's invoke, and which a leaf session cannot use (`fan-out-leaf-session.ts`).
 */
import { InvokeCommand, InvocationType } from '@aws-sdk/client-lambda';
import { bedrockInvokeId, getModelCatalog } from '../../../lib/config/model-strategy';
import { beginFanOut, readFanOut, type FanOutDispatch } from './fan-out-state.js';
import { fanOutCoordinatorName, versionRoutesTo, type DelegationBlock, type VersionModels } from './fan-out-delegation.js';

type Sender = { send: (cmd: any) => Promise<any> };

export interface FanOutTurn {
  correlationId: string;
  classification: string;
  channelArn: string;
  botArn: string;
  assistant: string;
  configId?: string;
  intent: string;
  askerArn?: string;
  userTurnText?: string;
  language?: string;
  guardrailId?: string;
  /** The assistant's tools on this turn; undefined is every tool. */
  tools?: string[];
  /** The version the turn serves, whose routes decide which leaf models it may name. */
  version: VersionModels;
  messages?: import('./message-template.js').VersionMessages;
  variables?: Record<string, import('./variables.js').VersionVariable>;
  watchedAlarm?: string;
  role?: string;
}

/**
 * The turn's env for a fan-out: the table the classification's stack names, and the coordinator by its fixed name
 * (`fanOutCoordinatorName`), derived from the instance prefix and classification the processor already carries.
 */
export function fanOutEnv(env: NodeJS.ProcessEnv = process.env): { table: string; coordinator: string } | null {
  const table = env.FAN_OUT_TABLE || '';
  const prefix = env.DEPLOYMENT_FUNCTION_PREFIX || '';
  const classification = env.CLASSIFICATION || '';
  return table && prefix && classification ? { table, coordinator: fanOutCoordinatorName(prefix, classification) } : null;
}

/**
 * The turn's `delegation` config, or undefined where this turn may not fan out: no block for its intent, no coordinator
 * in this classification's stack, or a leaf model the version does not answer on (refused here as it is at activation).
 */
export function fanOutDelegationFor(
  turn: FanOutTurn,
  block: DelegationBlock | undefined,
  deps: {
    doc: Sender;
    lambda: Sender;
    /** The placeholder the reply replaces, resolved as the turn's own delivery resolves it. */
    placeholder: () => Promise<string | null>;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
  },
): { block: DelegationBlock; dispatch: NonNullable<import('./turn-contract.js').AsyncProcessorConfig['delegation']>['dispatch'] } | undefined {
  if (!block) return undefined;
  const env = fanOutEnv(deps.env);
  if (!env) return undefined;
  if (!versionRoutesTo(turn.version, block.leafModelKey)) {
    console.error('[fan-out] the version declares a leaf model it does not answer on; the turn is not offered a fan-out', {
      assistant: turn.assistant, intent: turn.intent, leafModelKey: block.leafModelKey,
    });
    return undefined;
  }
  const env0 = deps.env ?? process.env;
  const leafModel = (getModelCatalog(env0.AWS_REGION || 'us-east-1', env0.AWS_ACCOUNT_ID || '') as Record<string, Parameters<typeof bedrockInvokeId>[0]>)[block.leafModelKey];
  if (!leafModel) return undefined;
  const leafModelId = bedrockInvokeId(leafModel);
  return {
    block,
    dispatch: async ({ input, systemPrompt, usage, task, attribution, steps }) => {
      const placeholderMessageId = await deps.placeholder();
      if (!placeholderMessageId) return { refusal: 'this turn has no message to answer in, so it cannot fan out; answer directly' };
      const dispatch: FanOutDispatch = {
        fanOutId: turn.correlationId,
        classification: turn.classification,
        channelArn: turn.channelArn,
        botArn: turn.botArn,
        assistant: turn.assistant,
        ...(turn.configId ? { configId: turn.configId } : {}),
        intent: turn.intent,
        placeholderMessageId,
        ...(turn.askerArn ? { askerArn: turn.askerArn } : {}),
        purpose: input.purpose,
        subtasks: input.subtasks,
        block,
        ...(turn.tools ? { profileTools: turn.tools } : {}),
        leafModelId,
        collate: { systemPrompt, modelId: usage.model },
        ...(turn.guardrailId ? { guardrailId: turn.guardrailId } : {}),
        ...(turn.userTurnText ? { userTurnText: turn.userTurnText } : {}),
        orchestrator: usage,
        ...(steps?.length ? { orchestratorSteps: steps } : {}),
        ...(attribution && Object.keys(attribution).length ? { attribution } : {}),
        ...(turn.language ? { language: turn.language } : {}),
        ...(turn.messages ? { messages: turn.messages } : {}),
        ...(turn.variables ? { variables: turn.variables } : {}),
        ...(turn.watchedAlarm ? { watchedAlarm: turn.watchedAlarm } : {}),
        ...(turn.role ? { role: turn.role } : {}),
        ...(task ? { task } : {}),
      };
      const started = await beginFanOut(deps.doc, env.table, dispatch, deps.now?.());
      // A DUPLICATE DISPATCH STARTS THE COORDINATOR ONLY WHERE NONE HAS TAKEN THE RUN: a record still RUNNING with no run claimed
      // is one whose invoke may never have landed (the first dispatch threw after its put), so it is invoked again. The
      // coordinator claims its run once (`claimFanOutRun`), so a second invoke of a run already taken runs no second set of leaves.
      const invoke = started || await needsCoordinator(deps.doc, env.table, dispatch.fanOutId);
      if (invoke) {
        // AN EVENT INVOKE: the coordinator's failures reach its on-failure destination, which posts the fail-soft reply. An invoke
        // that throws ends this dispatch with that error, never with a hand-off: the record stays RUNNING and unclaimed, which is
        // what the next dispatch of this turn invokes again.
        await deps.lambda.send(new InvokeCommand({
          FunctionName: env.coordinator,
          InvocationType: InvocationType.Event,
          Payload: Buffer.from(JSON.stringify({ fanOutId: dispatch.fanOutId })),
        }));
      }
      console.log('[fan-out] the turn handed its placeholder to the coordinator', {
        fanOutId: dispatch.fanOutId, leaves: input.subtasks.length, duplicate: !started, invoked: invoke,
      });
      return { handedOff: dispatch.fanOutId };
    },
  };
}

/**
 * Whether an existing fan-out still needs its coordinator started: RUNNING, and no coordinator has claimed its run. Read on the
 * turn's session, which holds the table's GetItem.
 */
async function needsCoordinator(doc: Sender, table: string, fanOutId: string): Promise<boolean> {
  const record = await readFanOut(doc, table, fanOutId);
  return !!record && record.state === 'RUNNING' && !record.runClaimedAt;
}
