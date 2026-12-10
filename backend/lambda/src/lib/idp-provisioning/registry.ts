/**
 * THE IDENTITY PROVIDER ADAPTERS the linker reads, by the `adapter` an issuer's `accountProvisioning` names. A new identity provider
 * is one adapter here and one entry in `IDP_PROVISIONING` (`lib/config/idp-provisioning.ts`); the linker does not change.
 */
import type { IdpProvisioningAdapter } from './adapter.js';
import { oktaAdapter } from './okta.js';

export const IDP_ADAPTERS: Record<string, IdpProvisioningAdapter> = {
  okta: oktaAdapter,
};
