/**
 * How the router's message templates read a version's variables and decide their conditions.
 *
 * The router resolves a template's fields only from the values it already holds (ADR-060), through
 * the same resolver the console's welcome preview calls, so a preview and a delivered message agree.
 */
import { whenHolds, type When, routerHeldVariables, type SourceLookup, type VariableValue, type VersionVariable } from '../variables.js';
import { turnCallSite } from '../context-sources-runtime.js';
import { STATIC_CLASSIFICATION } from './router-env.js';

/**
 * WHAT THIS ROUTER'S TEMPLATES READ A VERSION'S VARIABLES THROUGH (ADR-060, slice 1c): the fixed sources and the
 * version's variables (`versionLookup`). The router does not read the classification's context-source catalog, so a
 * `ctx:` source is checked as the catalog's least-permitting entry (`withUnreadCatalog`) and inserts its fallback.
 * The values are the ones this router already holds, by source; anything else is unresolved, never awaited.
 */
export function routerVariables(
  variables: Readonly<Record<string, VersionVariable>> | undefined,
  held: { conversationType?: string } = {},
): { lookup: SourceLookup; variables?: Readonly<Record<string, VersionVariable>>; values: Record<string, VariableValue | undefined> } {
  // One resolver, which the console's welcome preview calls too (`routerHeldVariables`).
  return routerHeldVariables(variables, { ...(STATIC_CLASSIFICATION ? { classification: STATIC_CLASSIFICATION } : {}), ...held });
}

/**
 * WHETHER A TEMPLATE'S CONDITION HOLDS WHERE THIS ROUTER SAYS IT (ADR-060 decision 6), over the values it holds, for the
 * readers the message reaches. A stored template carrying a `when` that does not hold, or a version's `messages`
 * alternative whose `when` does not, is passed over for the next.
 */
export function routerHolds(resolver: ReturnType<typeof routerVariables>, channelArn: string, audience: 'room' | 'addressed'): (when: When) => boolean {
  return (when) => whenHolds(when, { ...resolver, site: { callSite: turnCallSite(undefined, channelArn), audience } });
}
