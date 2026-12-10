/**
 * THE DEPLOYMENT'S OWN MEMBERSHIP GROUPS (`membershipGroups` in deploy.config.json, DESIGN-CONVERSATION-TYPES section 8).
 *
 * A membership group is where a conversation type takes its people from (`membershipSource: { group }`) and where a participant role
 * finds its holders (`from: [{ group }]`). It grants nothing: it names the classification its members must already be cleared for,
 * so an administrator cannot add someone whose clearance falls short, and per-person admission still runs as each is added
 * (`conversation-type-grants.ts`). The profile set carries the platform's own (`ops`, `ops-on-call`, `account-management`, ...); a
 * deployment that declares its own conversation types declares the groups they take their people from here, beside them, whether its
 * profile set is the shipped one or its own. A deployment that declares none has the set's alone.
 *
 * Refused at synth ({@link deploymentMembershipGroupErrors}): a group name that is not one; a classification the deployment does not
 * declare; a group that is a clearance group (a membership group grants nothing, and a clearance group does); the admin plane's
 * group; and a group the set already declares with another requirement.
 */
import { contextJson } from './context-json';
import type { ProfilesConfig } from './profiles';
import { ProfileRegistry } from '../profile-registry';

/** A membership group's name, as an issuer's group translation and the directory carry it. */
export const MEMBERSHIP_GROUP_NAME = /^[a-z][a-z0-9-]{0,62}$/;

/** The admin plane's clearance group, which every deployment carries and no declaration names. */
const ADMIN_PLANE_GROUP = 'admins';

/** The `membershipGroups` context value: an object (or its JSON), or absent. Throws for any other shape. */
export function parseMembershipGroupsContext(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = contextJson(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('membershipGroups maps a group to the classification its members must already be cleared for (DESIGN-CONVERSATION-TYPES section 8)');
  }
  return value as Record<string, string>;
}

/** Every reason the declared groups cannot join the set, as sentences. Empty when they can. */
export function deploymentMembershipGroupErrors(declared: Readonly<Record<string, unknown>>, config: ProfilesConfig): string[] {
  const registry = new ProfileRegistry(config);
  const classifications = registry.classificationValues();
  const held = registry.membershipGroups();
  const errors: string[] = [];
  for (const [group, required] of Object.entries(declared)) {
    if (!MEMBERSHIP_GROUP_NAME.test(group)) { errors.push(`membershipGroups: "${group}" is not a group name (${MEMBERSHIP_GROUP_NAME.source})`); continue; }
    if (group === ADMIN_PLANE_GROUP || group in config.groupClearance) {
      errors.push(`membershipGroups: "${group}" is a clearance group; a membership group grants nothing, so it is declared under another name`);
      continue;
    }
    if (typeof required !== 'string' || !classifications.includes(required)) {
      errors.push(`membershipGroups.${group} names "${String(required)}", which is not a classification the deployment declares`);
      continue;
    }
    if (group in held && held[group] !== required) {
      errors.push(`membershipGroups.${group} requires "${required}", but the profile set already requires "${held[group]}" of it`);
    }
  }
  return errors;
}

/** The set with the deployment's declared membership groups beside its own. Absent or empty, the set is returned as it is. */
export function withDeclaredMembershipGroups(config: ProfilesConfig, declared: Readonly<Record<string, string>> | undefined): ProfilesConfig {
  if (!declared || !Object.keys(declared).length) return config;
  const errors = deploymentMembershipGroupErrors(declared, config);
  if (errors.length) throw new Error(`membershipGroups is invalid:\n  - ${errors.join('\n  - ')}`);
  return { ...config, membershipGroups: { ...(config.membershipGroups ?? {}), ...declared } };
}
