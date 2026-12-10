/**
 * THE DEPLOYMENT'S OWN CONVERSATION TYPES (`conversationTypes` in deploy.config.json, DESIGN-CONVERSATION-TYPES section 8).
 *
 * The platform ships its core types (`CONVERSATION_TYPES`). A deployment adds its own beside them, one entry per type, in the
 * same shape, and nothing else changes: the entry is published in the registry row of each classification it is permitted at
 * (`registryRowsOf`), every handler installs it from those rows (`installDeploymentConversationTypes`), and the stacks build
 * what it declares (its openers' rules, the own buses they name, a manual stage's put) because it is in the registry they read.
 * A deployment that declares none runs the core types alone.
 *
 * Refused at synth ({@link deploymentConversationTypeErrors}): a key that is a core type or not a type key; a type that names
 * no classification, or one the deployment does not declare; and any declaration the core types are held to (openers, relays,
 * conversation patterns, manual stages and participant roles), checked over the core types and the declared ones together.
 */
import {
  CORE_CONVERSATION_TYPE_KEYS,
  CONVERSATION_TYPES,
  conversationNameErrors,
  conversationPatternErrors,
  manualStagesErrors,
  patternVariables,
  relayDeclarationErrors,
  type ConversationTypeConfig,
} from './conversation-types';
import { contextJson } from './context-json';
import { resolveEventOpeners } from './event-openers';
import { participantRoleDeclarationErrors, type ParticipantRoleContext } from './participant-roles';
import type { ProfilesConfig } from './profiles';
import { ProfileRegistry } from '../profile-registry';

/**
 * WHAT A DECLARED TYPE CHANGES IN THE STACKS, AND WHERE: the attach points of `conversationTypes`, in the shape a capability
 * declares its own (`attaches` in `capabilities.ts`). A declared type is no capability and stands up no stack of its own; each
 * change below is built by the stack named, from the installed registry, and only where a type the deployment declares asks
 * for it. A deployment that declares no type has none of them.
 */
export const DECLARED_TYPE_ATTACHES: readonly { stack: string; change: string }[] = [
  { stack: 'Messaging', change: 'each own event bus an opener of a declared type names at a declared classification (`ownBusesInUse`), with its publishers (`createOwnEventBus`)' },
  { stack: 'Assistants-*', change: 'the watch rules on an own bus this classification opens from, and the router\'s read of their bindings (`ownBusesInUse`)' },
  { stack: 'Assistants-*', change: 'the put of a manual stage on its declared own bus, for its declared source alone (`putManualStageStatements`), where a declared type at the classification takes manual stages' },
  { stack: 'AdminServices', change: 'the trigger service\'s watch rules on each own bus, for the sources that bus carries (`ownBuses`), when admin is declared' },
];

/** A declared type's key: lowercase letters, digits and hyphens, as a conversation's `conversationType` tag carries it. */
export const DECLARED_TYPE_KEY = /^[a-z][a-z0-9-]{0,39}$/;

/** The `conversationTypes` context value: an object (or its JSON), or absent. Throws for any other shape. */
export function parseConversationTypesContext(raw: unknown): Record<string, ConversationTypeConfig> | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = contextJson(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('conversationTypes maps a type key to its declaration (DESIGN-CONVERSATION-TYPES section 8)');
  }
  return value as Record<string, ConversationTypeConfig>;
}

/** What a deployment's declared types are checked against: its classifications and the context its roles are checked in. */
export interface DeclaredTypesContext extends ParticipantRoleContext {
  classifications: readonly string[];
}

/** Every reason the deployment's declared types cannot be built, as sentences. Empty when they can. */
export function deploymentConversationTypeErrors(declared: Readonly<Record<string, ConversationTypeConfig>>, ctx: DeclaredTypesContext): string[] {
  const errors: string[] = [];
  for (const [key, type] of Object.entries(declared)) {
    if (CORE_CONVERSATION_TYPE_KEYS.includes(key)) {
      errors.push(`conversationTypes: "${key}" is a core type, which a deployment does not replace; declare its own under another key`);
      continue;
    }
    if (!DECLARED_TYPE_KEY.test(key)) errors.push(`conversationTypes: "${key}" is not a type key (${DECLARED_TYPE_KEY.source})`);
    if (!type || typeof type !== 'object' || Array.isArray(type)) {
      errors.push(`conversationTypes.${key} is not a type declaration`);
      continue;
    }
    if (typeof type.driftEnabled !== 'boolean') errors.push(`conversationTypes.${key} declares no driftEnabled`);
    const named = type.classifications ?? [];
    if (!named.length) errors.push(`conversationTypes.${key} names no classification: a declared type is published in the row of each classification it is permitted at`);
    for (const c of named) {
      if (!ctx.classifications.includes(c)) errors.push(`conversationTypes.${key} names the classification "${c}", which the deployment does not declare`);
    }
    if (type.openedByWorkflow !== undefined) {
      const w = type.openedByWorkflow as { from?: unknown; watches?: unknown };
      const known = (t: unknown) => typeof t === 'string' && (t in declared || CORE_CONVERSATION_TYPE_KEYS.includes(t));
      if (!Array.isArray(w.from) || !w.from.length || !w.from.every(known)) {
        errors.push(`conversationTypes.${key}.openedByWorkflow.from names the core or declared types whose workflows open it`);
      } else if (w.from.some((t) => (declared[t as string] ?? CONVERSATION_TYPES[t as string])?.leaf === true)) {
        errors.push(`conversationTypes.${key}.openedByWorkflow.from names a leaf type, whose workflows open nothing`);
      }
      if (w.watches !== undefined && (typeof w.watches !== 'string' || !DECLARED_TYPE_KEY.test(w.watches))) {
        errors.push(`conversationTypes.${key}.openedByWorkflow.watches is the kind of key its opening records`);
      }
      if (type.leaf === true) errors.push(`conversationTypes.${key} is a leaf and openedByWorkflow at once; a leaf is opened by any workflow`);
    }
  }
  if (errors.length) return errors;
  const all: Record<string, ConversationTypeConfig> = { ...pick(CONVERSATION_TYPES, CORE_CONVERSATION_TYPE_KEYS), ...declared };
  try {
    resolveEventOpeners(all);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  errors.push(...relayDeclarationErrors(declared as Record<string, ConversationTypeConfig>));
  errors.push(...conversationPatternErrors(declared));
  errors.push(...conversationNameErrors(declared));
  errors.push(...manualStagesErrors(declared));
  errors.push(...participantRoleDeclarationErrors(declared, ctx));
  errors.push(...ownTypeDeclarationErrors(declared));
  return errors;
}

/**
 * A PERSON'S OWN CONVERSATION IS ONE (DESIGN-PROCESSES section 14): at most one declared type per classification whose pattern names
 * `{person}` alone, so where a visit lands, and which conversation a person's events reach, is never ambiguous
 * (`ownConversationTypeOf`). A declared one stands ahead of a core one at the same classification.
 */
export function ownTypeDeclarationErrors(declared: Readonly<Record<string, ConversationTypeConfig>>): string[] {
  const byClassification = new Map<string, string[]>();
  for (const [key, type] of Object.entries(declared)) {
    const vars = typeof type?.conversationPattern === 'string' ? patternVariables(type.conversationPattern) : null;
    if (!vars || !vars.length || !vars.every((v) => v === 'person')) continue;
    for (const c of type.classifications ?? []) byClassification.set(c, [...(byClassification.get(c) ?? []), key]);
  }
  return [...byClassification].filter(([, keys]) => keys.length > 1)
    .map(([c, keys]) => `conversationTypes: ${keys.join(', ')} are each a person's own conversation at "${c}"; a person has one there, so declare one`);
}

/** Throws with every reason the declared types cannot be built. */
export function assertDeploymentConversationTypes(declared: Readonly<Record<string, ConversationTypeConfig>>, ctx: DeclaredTypesContext): void {
  const errors = deploymentConversationTypeErrors(declared, ctx);
  if (errors.length) throw new Error(`conversationTypes is invalid:\n  - ${errors.join('\n  - ')}`);
}

/**
 * THE DEPLOYMENT'S SET WITH ITS DECLARED TYPES: checked against the set (its classifications, membership groups and audiences),
 * then carried on it (`ProfilesConfig.conversationTypes`). Absent or empty, the set is returned as it is.
 */
export function withDeclaredConversationTypes(config: ProfilesConfig, declared: Readonly<Record<string, ConversationTypeConfig>> | undefined): ProfilesConfig {
  if (!declared || !Object.keys(declared).length) return config;
  const registry = new ProfileRegistry(config);
  assertDeploymentConversationTypes(declared, {
    classifications: registry.classificationValues(),
    membershipGroups: registry.membershipGroups(),
    outside: registry.outsideClassificationValues(),
    shared: registry.sharedClassificationValues(),
  });
  return { ...config, conversationTypes: { ...declared } };
}

function pick<T>(from: Readonly<Record<string, T>>, keys: readonly string[]): Record<string, T> {
  return Object.fromEntries(keys.filter((k) => k in from).map((k) => [k, from[k]]));
}
