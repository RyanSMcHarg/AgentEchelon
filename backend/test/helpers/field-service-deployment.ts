/**
 * THE FIELD-SERVICE DEMO'S DECLARATIONS, INSTALLED FOR A TEST: its conversation types (`FIELD_SERVICE_CONVERSATION_TYPES`)
 * declared beside the core types, as a deployment that declares them runs them. A default deployment has none of them, so a
 * test of a visit, its workspace or the help center installs them first and restores the default after.
 *
 *  - `useFieldServiceTypes()`: the shipped set with the demo's types, the shape the types were exercised in before they were
 *    the deployment's to declare.
 *  - `useFieldServiceDeployment()`: the demo's whole set (`FIELD_SERVICE_PROFILES`) with its types, checked by the synth rules.
 *  - `withFieldServiceTypes()`: `useFieldServiceTypes` before the file's tests, and the default set after.
 */
import { useDeploymentProfiles, type ProfileRegistry } from '../../lib/profile-registry';
import { DEFAULT_PROFILES_CONFIG, resolveDeploymentProfiles, type ProfilesConfig } from '../../lib/config/profiles';
import { withDeclaredConversationTypes } from '../../lib/config/deployment-conversation-types';
import { FIELD_SERVICE_CONVERSATION_TYPES, FIELD_SERVICE_PROFILES } from '../../../demo/field-service/deployment-config';

/** The demo's whole set with its declared types, as `bin/backend.ts` builds it from deploy.config.json. */
export const FIELD_SERVICE_DEPLOYMENT: ProfilesConfig = withDeclaredConversationTypes(resolveDeploymentProfiles(FIELD_SERVICE_PROFILES), FIELD_SERVICE_CONVERSATION_TYPES);

/** The shipped set with the demo's types declared beside the core types. */
export const SHIPPED_WITH_FIELD_SERVICE_TYPES: ProfilesConfig = { ...DEFAULT_PROFILES_CONFIG, conversationTypes: { ...FIELD_SERVICE_CONVERSATION_TYPES } };

export const useFieldServiceTypes = (): ProfileRegistry => useDeploymentProfiles(SHIPPED_WITH_FIELD_SERVICE_TYPES);
export const useFieldServiceDeployment = (): ProfileRegistry => useDeploymentProfiles(FIELD_SERVICE_DEPLOYMENT);
export const useDefaultDeployment = (): ProfileRegistry => useDeploymentProfiles(DEFAULT_PROFILES_CONFIG);

/** Install the demo's types for the file's tests, and the default set after them. */
export function withFieldServiceTypes(): void {
  beforeAll(() => { useFieldServiceTypes(); });
  afterAll(() => { useDefaultDeployment(); });
}
