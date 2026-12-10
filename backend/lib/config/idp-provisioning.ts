/**
 * AN IDENTITY PROVIDER LINKS THE VENDOR ACCOUNTS IT PROVISIONS (SPEC-CONNECTORS, "Linking from the identity provider's assignment"):
 * the declarations, checked at synth, and their runtime form.
 *
 *  - An issuer declares `accountProvisioning`: its adapter, the partner event source its System Log streams to, and the origin of
 *    its API. Only an `oidc` entry whose subject is the default (`sub`), the subject the credential exchange records in `Identities`.
 *  - A connector declares `provisionedBy`: the issuer, the provider's app instance that provisions the vendor's accounts, and the
 *    field of the provider's app user that holds the vendor's own user id (and, for Slack, the workspace).
 *
 * ONE REGISTRY ENTRY PER IDENTITY PROVIDER (`IDP_PROVISIONING`), beside one adapter (`lambda/src/lib/idp-provisioning/`): the
 * shapes it declares here are all synth checks; the generic linker decides everything else.
 */
import type { RuntimeConnector } from './connectors';
import { ZOOM_USER_ID } from '../../lambda/src/lib/connectors/outbound';

/** What one identity provider's registry entry declares. */
export interface IdpProvisioningDefinition {
  /** The issuer kinds whose entries may declare it. */
  kinds: readonly string[];
  /** The partner event source its events arrive through, and the `detail-type` every event carries. */
  eventSource: { pattern: RegExp; shape: string; detailType: string };
  /** The event types the rule matches: each is a hint to read the provider again, never a fact. */
  eventTypes: readonly string[];
  /** The origin its API and token endpoint are on. */
  apiOrigin: { pattern: RegExp; shape: string };
  /** The app user's fields a connector may name as the vendor user id. */
  accountFields: readonly string[];
  /** The provider's own ids: an app instance and a user. */
  appId: RegExp;
  userId: RegExp;
}

export const IDP_PROVISIONING: Readonly<Record<string, IdpProvisioningDefinition>> = {
  // OKTA (Okta's help, "Add an Amazon EventBridge log stream"; its event catalog; its Management API). **UNVERIFIED** against an org:
  // the `detail-type`, which Okta shows only in an example, and the event types' `target` shapes, which the catalog does not list.
  okta: {
    kinds: ['oidc'],
    eventSource: {
      pattern: /^aws\.partner\/okta\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,62}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
      shape: 'aws.partner/okta.com/<Okta subdomain>/<event source name>',
      detailType: 'SystemLog',
    },
    eventTypes: [
      'application.user_membership.add',
      'application.user_membership.remove',
      'application.user_membership.update',
      'application.provision.user.push',
      'application.provision.user.push_profile',
      'application.provision.user.deactivate',
      'user.lifecycle.deactivate',
      'user.lifecycle.suspend',
      'user.lifecycle.unsuspend',
      'user.lifecycle.activate',
      'user.lifecycle.reactivate',
      'user.lifecycle.delete.initiated',
      'user.lifecycle.delete.completed',
    ],
    apiOrigin: { pattern: /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.(?:okta|oktapreview|okta-emea)\.com$/, shape: 'https://<Okta subdomain>.okta.com' },
    accountFields: ['externalId'],
    appId: /^0oa[A-Za-z0-9]{10,30}$/,
    userId: /^00u[A-Za-z0-9]{10,30}$/,
  },
};

/** The issuer's declaration. */
export interface AccountProvisioning {
  adapter: string;
  eventSource: string;
  apiOrigin: string;
}

/** A connector's declaration. */
export interface ProvisionedBy {
  issuer: string;
  /** The identity provider's app instance that provisions this connector's accounts. */
  app: string;
  /** The app user's field holding the vendor user id. Default: the adapter's first. */
  field?: string;
  /** A slack connector: the workspace the provisioned accounts are in, one of the connector's own. */
  teamId?: string;
}

/**
 * THE VENDOR USER ID SHAPES a provisioned account must have, per vendor. A vendor absent here is never provisioned: its rows are not
 * a person's account (`twilio`, `app`), or are another issuer's (`salesforce`, `amazon-connect`).
 */
export const PROVISIONED_ACCOUNT_SHAPES: Readonly<Record<string, RegExp>> = {
  pagerduty: /^P[A-Z0-9]{5,20}$/,
  zoom: ZOOM_USER_ID,
  slack: /^[UW][A-Z0-9]{2,20}$/,
};

/** The one secret the linker reads for an issuer: its API service app's client id and private key. */
export function idpApiClientSecretName(resourcePrefix: string, issuerId: string): string {
  return `${resourcePrefix}/idp/${issuerId}/api-client`;
}

/** The linker's fixed function name, which the operator's catch-up invokes (`npm run idp-links`). */
export function idpAccountLinkerFunctionName(resourcePrefix: string): string {
  const name = `${resourcePrefix}-idp-account-linker`;
  if (name.length > 64 || !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`idp provisioning: the linker name "${name}" is not a valid function name`);
  return name;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Every reason an issuer's `accountProvisioning` is refused. `at` names the entry. */
export function accountProvisioningErrors(e: { kind?: unknown; subject?: unknown; accountProvisioning?: unknown }, at: string): string[] {
  if (e.accountProvisioning === undefined) return [];
  const p = e.accountProvisioning;
  if (!isPlainObject(p)) return [`${at}: accountProvisioning is an object`];
  const errors: string[] = [];
  const def = typeof p.adapter === 'string' && Object.prototype.hasOwnProperty.call(IDP_PROVISIONING, p.adapter) ? IDP_PROVISIONING[p.adapter] : undefined;
  if (!def) return [`${at}: accountProvisioning.adapter is one of ${Object.keys(IDP_PROVISIONING).join(', ')}`];
  if (!def.kinds.includes(String(e.kind))) errors.push(`${at}: accountProvisioning by ${p.adapter} is declared on a ${def.kinds.join(' or ')} entry`);
  // THE PERSON IS THE ROW THE EXCHANGE RECORDS (tenet D14): keyed by the token's `sub`, which the adapter's user id must be.
  if (e.subject !== undefined && !(Array.isArray(e.subject) && e.subject.length === 1 && e.subject[0] === 'sub')) {
    errors.push(`${at}: accountProvisioning reads the provider's user id as the subject, so the entry's subject is the default (sub)`);
  }
  if (typeof p.eventSource !== 'string' || !def.eventSource.pattern.test(p.eventSource)) errors.push(`${at}: accountProvisioning.eventSource is ${def.eventSource.shape}`);
  if (typeof p.apiOrigin !== 'string' || !def.apiOrigin.pattern.test(p.apiOrigin)) errors.push(`${at}: accountProvisioning.apiOrigin is ${def.apiOrigin.shape}, with no path`);
  for (const k of Object.keys(p)) if (!['adapter', 'eventSource', 'apiOrigin'].includes(k)) errors.push(`${at}: "accountProvisioning.${k}" is not an accountProvisioning field`);
  return errors;
}

/** Every reason a connector's `provisionedBy` is refused, against the issuers that declare provisioning. */
export function provisionedByErrors(
  e: { id?: unknown; vendor?: unknown; personIssuer?: unknown; slack?: unknown; provisionedBy?: unknown },
  at: string,
  issuers: ReadonlyArray<{ id: string; accountProvisioning?: unknown }>,
  seenApps: Map<string, string>,
): string[] {
  if (e.provisionedBy === undefined) return [];
  const p = e.provisionedBy;
  if (!isPlainObject(p)) return [`${at}: provisionedBy is an object`];
  const errors: string[] = [];
  const vendor = String(e.vendor);
  if (!PROVISIONED_ACCOUNT_SHAPES[vendor]) errors.push(`${at}: a ${vendor} account is not provisioned by an identity provider (provisioned: ${Object.keys(PROVISIONED_ACCOUNT_SHAPES).join(', ')})`);
  // ITS ROWS ARE ITS OWN: a namespace that is an issuer's would let a provisioning write a sign-in.
  if (e.personIssuer !== undefined) errors.push(`${at}: provisionedBy writes the connector's own rows, so the connector names no personIssuer`);
  const issuer = issuers.find((i) => i.id === p.issuer);
  const declared = isPlainObject(issuer?.accountProvisioning) ? issuer!.accountProvisioning : undefined;
  const def = declared && typeof declared.adapter === 'string' ? IDP_PROVISIONING[declared.adapter] : undefined;
  if (!issuer) errors.push(`${at}: provisionedBy.issuer "${String(p.issuer)}" is not a declared issuer`);
  else if (!def) errors.push(`${at}: provisionedBy.issuer "${issuer.id}" declares no accountProvisioning`);
  if (def) {
    if (typeof p.app !== 'string' || !def.appId.test(p.app)) errors.push(`${at}: provisionedBy.app is the identity provider's app instance id (${def.appId.source})`);
    else {
      const key = `${String(p.issuer)}#${p.app}`;
      if (seenApps.has(key)) errors.push(`${at}: provisionedBy.app is also connector "${seenApps.get(key)}"'s; one app provisions one connector`);
      else seenApps.set(key, String(e.id));
    }
    if (p.field !== undefined && !(typeof p.field === 'string' && def.accountFields.includes(p.field))) errors.push(`${at}: provisionedBy.field is one of ${def.accountFields.join(', ')}`);
  }
  const teamIds = isPlainObject(e.slack) && Array.isArray(e.slack.teamIds) ? e.slack.teamIds as unknown[] : [];
  if (vendor === 'slack') {
    if (typeof p.teamId !== 'string' || !teamIds.includes(p.teamId)) errors.push(`${at}: provisionedBy.teamId is the workspace the provisioned accounts are in, one of slack.teamIds`);
  } else if (p.teamId !== undefined) errors.push(`${at}: provisionedBy.teamId is read only for a slack connector`);
  for (const k of Object.keys(p)) if (!['issuer', 'app', 'field', 'teamId'].includes(k)) errors.push(`${at}: "provisionedBy.${k}" is not a provisionedBy field`);
  return errors;
}

/** One issuer's provisioning, in the form the linker reads (`IDP_PROVISIONING` in its environment). */
export interface RuntimeIdpProvisioning {
  issuerId: string;
  adapter: string;
  eventSource: string;
  apiOrigin: string;
  /** Each provisioned connector, by the app that provisions it. */
  apps: Array<{ app: string; connectorId: string; vendor: string; field: string; teamId?: string }>;
}

/**
 * THE ISSUERS WHOSE PROVISIONING LINKS SOMETHING: each that declares `accountProvisioning` and is named by a provisioned connector.
 * An issuer no connector names has nothing to link, and nothing is built for it.
 */
export function runtimeIdpProvisioning(
  issuers: ReadonlyArray<{ id: string; accountProvisioning?: AccountProvisioning }>,
  connectors: ReadonlyArray<Pick<RuntimeConnector, 'id' | 'vendor'> & { provisionedBy?: ProvisionedBy }>,
): RuntimeIdpProvisioning[] {
  const out: RuntimeIdpProvisioning[] = [];
  for (const i of issuers) {
    if (!i.accountProvisioning) continue;
    const def = IDP_PROVISIONING[i.accountProvisioning.adapter];
    const apps = connectors.filter((c) => c.provisionedBy?.issuer === i.id).map((c) => ({
      app: c.provisionedBy!.app, connectorId: c.id, vendor: c.vendor, field: c.provisionedBy!.field ?? def.accountFields[0],
      ...(c.provisionedBy!.teamId ? { teamId: c.provisionedBy!.teamId } : {}),
    }));
    if (apps.length) out.push({ issuerId: i.id, adapter: i.accountProvisioning.adapter, eventSource: i.accountProvisioning.eventSource, apiOrigin: i.accountProvisioning.apiOrigin, apps });
  }
  return out;
}

/** The rule's pattern for one issuer: its declared source, its adapter's `detail-type` and event types, and nothing else. */
export function idpProvisioningEventPattern(p: Pick<RuntimeIdpProvisioning, 'adapter' | 'eventSource'>): { source: string[]; 'detail-type': string[]; detail: { eventType: string[] } } {
  const def = IDP_PROVISIONING[p.adapter];
  if (!def) throw new Error(`no identity provider adapter "${p.adapter}"`);
  return { source: [p.eventSource], 'detail-type': [def.eventSource.detailType], detail: { eventType: [...def.eventTypes] } };
}

/** The runtime form, from the linker's `IDP_PROVISIONING`. An unreadable value is no provisioning (fail closed). */
export function runtimeIdpProvisioningOf(raw: string | undefined): RuntimeIdpProvisioning[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? (list as RuntimeIdpProvisioning[]).filter((p) => p && typeof p.issuerId === 'string' && Array.isArray(p.apps)) : [];
  } catch {
    return [];
  }
}
