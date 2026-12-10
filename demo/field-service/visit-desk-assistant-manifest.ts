/**
 * THE CUSTOMER ASSISTANT'S FIRST VERSION, AS A PROFILE MANIFEST: the `shared` classification's primary (`visit-desk`), which
 * answers a customer in their own conversations and in a service visit's.
 *
 * Built from the demo sources, as the other three are: the persona (`VISIT_DESK_PERSONA`), the boundary
 * (`VISIT_DESK_BOUNDARY`) and the intent pack (`fieldServiceIntentPack('visit-desk')`): the visit's status from its notices,
 * the gateway from the customer guide (`context/shared/edge-gateway-customer-guide.json`), and a person on request through
 * the type's escalation role (`propose_person`). It runs no workflow: the visit's notices are the dispatch role's.
 *
 * Imported through the portable-profiles route once the role is deployed:
 *
 *   npm run assistant -- import visit-desk --manifest ../demo/field-service/visit-desk-assistant-manifest.js --export visitDeskAssistantManifest
 *
 * The manifest names no ARN, account id or region (SPEC-PORTABLE-PROFILES FR14).
 */
import { VISIT_DESK_PERSONA } from '../stratum-company/personas.js';
import { VISIT_DESK_BOUNDARY } from '../stratum-company/boundaries.js';
import { fieldServiceIntentPack } from '../stratum-company/intent-packs.js';
import { FIELD_SERVICE_PROFILES } from './deployment-config.js';
import { bodyFrom, ensureModelsBundle } from '../../backend/lambda/src/lib/active-profile.js';
import { MANIFEST_SCHEMA_VERSION, contentHashOf, type ProfileManifest } from '../../backend/lambda/src/lib/profile-manifest.js';
import { UNIVERSAL_INTENT_KEYS, intentKeysOf } from '../../backend/lambda/src/lib/intent-pack.js';
import { TRIVIAL_ROUTE_KEYS } from '../../backend/lambda/src/lib/model-resolver.js';

/** The assistant this manifest is for: the `shared` classification's primary. */
export const VISIT_DESK_ASSISTANT = 'visit-desk';

/** The customer assistant's first version, as a manifest the profile API imports. */
export function visitDeskAssistantManifest(): ProfileManifest {
  const profile = FIELD_SERVICE_PROFILES.profiles.find((p) => p.name === VISIT_DESK_ASSISTANT);
  if (!profile) throw new Error(`the demo's profiles set declares no '${VISIT_DESK_ASSISTANT}'`);
  const pack = fieldServiceIntentPack('visit-desk');
  const bundled = ensureModelsBundle(bodyFrom({
    modelKey: profile.modelKey,
    persona: VISIT_DESK_PERSONA,
    boundary: VISIT_DESK_BOUNDARY,
    intentPack: pack,
  }));
  // ONLY THE ROUTES THIS VERSION CAN REACH: a route keyed by an intent its own pack never classifies would never fire.
  const reachable = new Set<string>([...intentKeysOf(pack), ...UNIVERSAL_INTENT_KEYS, ...TRIVIAL_ROUTE_KEYS]);
  const byIntent = bundled.models?.byIntent;
  const body = byIntent
    ? { ...bundled, models: { ...bundled.models, byIntent: Object.fromEntries(Object.entries(byIntent).filter(([k]) => reachable.has(k))) } }
    : bundled;
  const contentHash = contentHashOf(body);
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    kind: 'assistant-profile',
    profileName: VISIT_DESK_ASSISTANT,
    body,
    provenance: { sourceProfileName: VISIT_DESK_ASSISTANT, sourceVersion: 'seed', exportedConfigId: contentHash },
    contentHash,
  };
}
