/**
 * THE DISPATCH ASSISTANT'S FIRST VERSION, AS A PROFILE MANIFEST: the `shared` classification's `dispatch` role
 * (`dispatch-shared`), which posts a service visit's notices.
 *
 * Built from the demo sources, as the ops assistant's is: the persona (`DISPATCH_PERSONA`), the intent pack
 * (`fieldServiceIntentPack('dispatch-shared')`), the boundary (`DISPATCH_BOUNDARY`), the visit workflows (`visitWorkflows`)
 * and the service-visit process that links them (`serviceVisitProcess`), normalized the way export normalizes a body
 * (`bodyFrom`, `ensureModelsBundle`), on the model the demo's profiles set declares for it. The role is declared on that set (`deployment-config.ts`), so the deploy builds it and the
 * provisioner seeds the assistant; this manifest is then imported onto it through the portable-profiles route:
 *
 *   npm run assistant -- import dispatch-shared --manifest ../demo/field-service/dispatch-assistant-manifest.js --export dispatchAssistantManifest
 *
 * The manifest names no ARN, account id or region (SPEC-PORTABLE-PROFILES FR14).
 */
import { DISPATCH_PERSONA } from '../stratum-company/personas.js';
import { fieldServiceIntentPack } from '../stratum-company/intent-packs.js';
import { DISPATCH_BOUNDARY } from '../stratum-company/boundaries.js';
import { serviceVisitProcess, visitWorkflows } from './visit-workflows.js';
import { FIELD_SERVICE_PROFILES } from './deployment-config.js';
import { bodyFrom, ensureModelsBundle } from '../../backend/lambda/src/lib/active-profile.js';
import { MANIFEST_SCHEMA_VERSION, contentHashOf, type ProfileManifest } from '../../backend/lambda/src/lib/profile-manifest.js';

/** The assistant this manifest is for: the `shared` classification's `dispatch` role. */
export const DISPATCH_ASSISTANT = 'dispatch-shared';

/** The dispatch assistant's first version, as a manifest the profile API imports. */
export function dispatchAssistantManifest(): ProfileManifest {
  const profile = FIELD_SERVICE_PROFILES.profiles.find((p) => p.name === DISPATCH_ASSISTANT);
  if (!profile) throw new Error(`the demo's profiles set declares no '${DISPATCH_ASSISTANT}'`);
  const body = ensureModelsBundle(bodyFrom({
    modelKey: profile.modelKey,
    persona: DISPATCH_PERSONA,
    boundary: DISPATCH_BOUNDARY,
    intentPack: fieldServiceIntentPack('dispatch-shared'),
    eventWorkflows: visitWorkflows(),
    // THE SERVICE VISIT AS ONE PROCESS (SPEC-PROCESSES P11): its stages linked by one process id, and its typed hand-offs.
    processes: serviceVisitProcess(),
  }));
  const contentHash = contentHashOf(body);
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    kind: 'assistant-profile',
    profileName: DISPATCH_ASSISTANT,
    body,
    // NO DEPLOYMENT EXPORTED IT: the version it stands for is the one its content names.
    provenance: { sourceProfileName: DISPATCH_ASSISTANT, sourceVersion: 'seed', exportedConfigId: contentHash },
    contentHash,
  };
}
