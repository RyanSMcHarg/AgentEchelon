/**
 * WHAT EVERY ROUTER FUNCTION DOES ON ENTRY (DESIGN-ROUTER-DECOMPOSITION section 4.1): each of a classification's three router
 * functions (turns, workflows, notices) accepts only its own kinds, refuses any other payload BEFORE the registry or the
 * integrations are read, and counts each refusal by kind; then reads the deployment's registry and the integrations its
 * classification is given, and releases the session an invocation adopted on every exit.
 */
import { releaseAfterHeldWork } from '../assistant-session.js';
import { loadProfileRegistry } from '../../../../lib/profile-registry';
import { integrationsUnreadRefusal, loadRouterIntegrations } from './router-integrations.js';
import { SSM_ROOT, STATIC_CLASSIFICATION, ssmClient } from './router-env.js';
import { turnMemo } from './dispatch.js';

/** The router function an entry kind belongs to. */
export type RouterFunctionKind = 'turns' | 'workflows' | 'notices';

/** An Amazon Lex V2 code-hook event: no `ae` kind, and the session's intent set. */
export function isLexEvent(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || entryKeyOf(raw)) return false;
  return !!(raw as { sessionState?: { intent?: unknown } }).sessionState?.intent;
}

/** The first key of a payload that names a router entry kind (`ae...`), or undefined. */
export function entryKeyOf(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  return Object.keys(raw as Record<string, unknown>).find((k) => /^ae[A-Z]/.test(k) && (raw as Record<string, unknown>)[k]);
}

/**
 * A PAYLOAD THIS FUNCTION DOES NOT SERVE, refused before anything is read, and counted by its kind (an Embedded Metric Format
 * line, so the count is a metric without a call). Typed as the caller's answer shape so each dispatcher returns it as-is.
 */
export function refuseEntry<T>(fn: RouterFunctionKind, raw: unknown): T {
  const kind = entryKeyOf(raw) ?? (isLexEvent(raw) ? 'lex' : 'unknown');
  console.error('[Router][SecurityEvent] refused: this router function does not serve that kind', { fn, kind });
  console.log(JSON.stringify({
    _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: 'AgentEchelon/Router', Dimensions: [['Function', 'Kind']], Metrics: [{ Name: 'EntryRefused', Unit: 'Count' }] }] },
    Function: fn, Kind: kind, EntryRefused: 1,
  }));
  return { ok: false, reason: 'KIND_REFUSED' } as unknown as T;
}

/**
 * THE REGISTRY, AND ON THE WORKFLOWS FUNCTION THE INTEGRATIONS, read once an entry is accepted. Only a workflow's steps use an
 * integration (a connector sender, the contact center, a Twilio route), so the turns and notices functions neither read them nor
 * hold the grant to. Neither read depends on the other, so both are read at once; the integrations' read never throws, so it is
 * started first and awaited after the registry's. A run never starts blind to its integrations: refused before anything is
 * claimed, so its delivery is retried.
 */
export async function readRouterInputs(raw: unknown, fn: RouterFunctionKind): Promise<void> {
  turnMemo.preferenceOutcome = undefined;
  turnMemo.subjectDecision = undefined;
  turnMemo.heldQuestion = undefined;
  const integrationsRead = fn === 'workflows'
    ? loadRouterIntegrations(ssmClient, { ssmRoot: SSM_ROOT, classification: STATIC_CLASSIFICATION })
    : undefined;
  await loadProfileRegistry();
  if (!integrationsRead) return;
  const integrations = await integrationsRead;
  const unread = integrationsUnreadRefusal(integrations, raw as never);
  if (unread) throw new Error(`[Router] the integrations could not be read and none was read before (${unread}); the invocation is retried`);
}

/**
 * ONE INVOCATION, ONE ASSISTANT: work the invocation held settles first (`releaseAfterHeldWork`), so nothing it started runs
 * after its session ends or inside the next invocation's, and a warm container never carries its identity forward.
 */
export async function released<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } finally {
    await releaseAfterHeldWork();
  }
}
