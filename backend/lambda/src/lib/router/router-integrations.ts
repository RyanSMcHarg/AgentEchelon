/**
 * THE INTEGRATIONS A CLASSIFICATION'S ROUTER REACHES, published by the stack that owns each one (integrated edition PLAN, section
 * 6.5; ADR-069). The router's own stack names no optional integration: no connector, no sender, no contact center. The Connectors
 * stack writes one parameter per classification (`routerIntegrationsParameter`) holding the settings a declared connector gives
 * that classification's router, and attaches the router's grants to reach them to the router's role by its fixed name. The router
 * reads the parameter at the start of each invocation (cached for a minute) and lays its settings into its environment, where the
 * code that uses each one already reads it:
 *
 *  - `CONNECTOR_SENDERS`: each connector that sends for this classification, its vendor, its declared events and its sender's
 *    `router` alias (`connectorSendersOf`, `workflow-runs.ts`);
 *  - `CONTACT_CENTER`: the amazon-connect connector that routes this classification's escalations (`contactCenterOf`);
 *  - `TWILIO_SMS` and `TWILIO_CALLS`: the twilio connector that carries this classification's calls, where a contact center routes them.
 *
 * Only those four keys are read; anything else in the parameter is ignored. A parameter that does not exist (no connector gives
 * this classification anything) clears all four, so an integration that is no longer declared stops at once; one that cannot be
 * read, asked again within the invocation, keeps what was read last and is not asked again for fifteen seconds. With nothing read
 * yet it leaves them unset, and an invocation that may run a workflow is refused before anything is claimed, so its delivery is
 * retried rather than its integration's step refused (`integrationsUnreadRefusal`). The settings name what to call; IAM decides what the router may call: the grants come from the
 * owning stack alone, and the router's boundary admits a sender by its `router` alias alone.
 */
import { GetParameterCommand } from '@aws-sdk/client-ssm';

/** The settings an integration's stack may give a router. */
export const ROUTER_INTEGRATION_KEYS = ['CONNECTOR_SENDERS', 'CONTACT_CENTER', 'TWILIO_SMS', 'TWILIO_CALLS'] as const;
export type RouterIntegrationKey = typeof ROUTER_INTEGRATION_KEYS[number];

/** The one parameter a classification's router reads its integrations from: `<SSM root>/router/<classification>/integrations`. */
export const routerIntegrationsParameter = (ssmRoot: string, classification: string): string => `${ssmRoot}/router/${classification}/integrations`;

/** How long a read is used before it is read again: an integration declared or removed by a deploy reaches the router within it. */
export const ROUTER_INTEGRATIONS_TTL_MS = 60_000;

let read: { at: number; values: Partial<Record<RouterIntegrationKey, string>> } | null = null;

/** For a test: forget what was read. */
export function _resetRouterIntegrations(): void { read = null; failedAt = null; }

/** The settings a parameter's value gives, the four keys alone, each a string. */
export function routerIntegrationsOf(raw: string | undefined): Partial<Record<RouterIntegrationKey, string>> {
  let parsed: unknown;
  try { parsed = JSON.parse(raw ?? ''); } catch { return {}; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Partial<Record<RouterIntegrationKey, string>> = {};
  for (const key of ROUTER_INTEGRATION_KEYS) {
    const v = (parsed as Record<string, unknown>)[key];
    if (typeof v === 'string' && v) out[key] = v;
  }
  return out;
}

/** How soon a read that failed is tried again: a router keeps what it read last, or waits, rather than ask on every invocation. */
export const ROUTER_INTEGRATIONS_RETRY_MS = 15_000;
/** How many times one invocation asks before it takes a read as failed, and the pause before each ask again. */
const READ_ATTEMPTS = 3;
const READ_PAUSE_MS = 100;

let failedAt: number | null = null;

/**
 * What a load leaves the router with: `read` (this classification's integrations, read now or within the TTL, absent included),
 * `kept` (a read failed, and what was read last stands), or `unread` (nothing was ever read, and the read failed: no integration is
 * set, and a run that could reach one must not start; `integrationsUnreadRefusal`).
 */
export type RouterIntegrationsLoad = 'read' | 'kept' | 'unread';

/**
 * Read this classification's integrations (at most once a TTL) and lay them into `env`: each key the parameter gives is set, every
 * other of the four removed. A failed read is asked again within the invocation, then not again for `ROUTER_INTEGRATIONS_RETRY_MS`.
 * Never throws.
 */
export async function loadRouterIntegrations(
  ssm: { send(command: GetParameterCommand): Promise<{ Parameter?: { Value?: string } }> },
  at: { ssmRoot: string; classification: string },
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
  pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<RouterIntegrationsLoad> {
  if (!at.classification) return 'read';
  if (read && now - read.at < ROUTER_INTEGRATIONS_TTL_MS) return (apply(read.values, env), 'read');
  // A READ THAT FAILED A MOMENT AGO IS NOT ASKED AGAIN YET.
  if (failedAt !== null && now - failedAt < ROUTER_INTEGRATIONS_RETRY_MS) return read ? (apply(read.values, env), 'kept') : (apply({}, env), 'unread');
  let lastErr: string | undefined;
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    if (attempt) await pause(READ_PAUSE_MS * attempt);
    try {
      const r = await ssm.send(new GetParameterCommand({ Name: routerIntegrationsParameter(at.ssmRoot, at.classification) }));
      read = { at: now, values: routerIntegrationsOf(r.Parameter?.Value) };
      failedAt = null;
      return (apply(read.values, env), 'read');
    } catch (err) {
      // NONE DECLARED: no integration gives this classification anything, and none is reached.
      if ((err as { name?: string })?.name === 'ParameterNotFound') {
        read = { at: now, values: {} };
        failedAt = null;
        return (apply(read.values, env), 'read');
      }
      lastErr = (err as Error)?.name;
    }
  }
  failedAt = now;
  console.warn('[Router] the integrations could not be read; what was read last stands', { err: lastErr, readBefore: !!read });
  return read ? (apply(read.values, env), 'kept') : (apply({}, env), 'unread');
}

/** The invocations that may run a workflow, whose steps may reach an integration: each names its kind by one of these keys. */
const RUNS_WORKFLOWS = ['aeEvent', 'aeWatchEvent', 'aeRuleEvent', 'aeDeadline', 'aeTask', 'aeTaskPickup', 'aeEventContinue', 'aeMeeting', 'aeMeetingSummary', 'aeAlarm',
  // A turn's hand-offs run workflows too (DESIGN-ROUTER-DECOMPOSITION section 5); only the workflows function reads integrations.
  'aeTurnWelcome', 'aeTurnIntent', 'aeTurnPerson', 'aeTurnStage', 'aeTurnSubject', 'aeTurnOfferMove'] as const;

/**
 * A RUN NEVER STARTS BLIND TO ITS INTEGRATIONS: where nothing was ever read and the read failed, an invocation that may run a workflow
 * is refused before anything is claimed, so its delivery is retried rather than its steps refused as undeclared. A person's turn goes
 * on (tenet D5). Null where the invocation may go on.
 */
export function integrationsUnreadRefusal(load: RouterIntegrationsLoad, event: unknown): string | null {
  if (load !== 'unread' || !event || typeof event !== 'object') return null;
  return RUNS_WORKFLOWS.some((k) => k in (event as Record<string, unknown>)) ? 'integrations-unread' : null;
}

function apply(values: Partial<Record<RouterIntegrationKey, string>>, env: Record<string, string | undefined>): void {
  for (const key of ROUTER_INTEGRATION_KEYS) {
    if (values[key]) env[key] = values[key];
    else delete env[key];
  }
}
