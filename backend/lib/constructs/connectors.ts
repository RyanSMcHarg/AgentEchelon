/**
 * THE CONNECTOR REGISTRY, AS A STACK READS IT: the `connectors` context, checked against the issuers and
 * classifications this deployment declares (`lib/config/connectors.ts`).
 *
 * `bin/backend.ts` validates it once at synth; a stack reads it here rather than being handed it, the same
 * way `issuersOf` reads the trusted-issuer registry, so a construct cannot be given a different list than
 * the one that was checked.
 */
import type { Construct } from 'constructs';
import * as cdk from 'aws-cdk-lib';
import { connectorRegistry, partitionOfRegion, type ConnectorContext, type ConnectorRegistry } from '../config/connectors';
import { parseCapabilities } from '../config/capabilities';
import { defaultProfileRegistry as profiles } from '../profile-registry';
import { issuersOf } from './trusted-issuers';
import { isProvisionedOnly, issuerClassificationsOf, type ClearanceConfig, type IssuerKind } from '../config/issuers';

/**
 * THE DEPLOYMENT'S PARTITION, ACCOUNT AND REGION, as synth resolved them, or undefined where either is still a token (an
 * environment-agnostic stack): what a declared alarm ARN is checked against.
 */
export function deploymentOf(account: string | undefined, region: string | undefined): ConnectorContext['deployment'] {
  if (!account || !region || cdk.Token.isUnresolved(account) || cdk.Token.isUnresolved(region)) return undefined;
  return { partition: partitionOfRegion(region), account, region };
}

/** What the connector registry is checked against, from the issuer and profile registries and the deployment's own account and region. */
export function connectorContextOf(
  issuers: { entries: ReadonlyArray<{ id: string; clearance: ClearanceConfig; admin?: boolean; accountProvisioning?: unknown; kind?: IssuerKind; provisioning?: string }> },
  deployment?: ConnectorContext['deployment'],
): ConnectorContext {
  return {
    ...(deployment ? { deployment } : {}),
    issuers: issuers.entries.map((e) => ({ id: e.id, classifications: issuerClassificationsOf(e, profiles), ...(e.kind && isProvisionedOnly({ kind: e.kind, provisioning: e.provisioning }) ? { provisionedOnly: true } : {}), ...(e.accountProvisioning ? { accountProvisioning: e.accountProvisioning } : {}) })),
    isConversational: (c) => profiles.isKnownClassification(c) && profiles.isConversational(c),
    grantsFor: (c) => (profiles.isKnownClassification(c) ? profiles.grantsFor(c) : []),
  };
}

/**
 * THE DEPLOYMENT A SCOPE SYNTHESIZES INTO: its stack's account and region, or, read from the app itself (above any stack), the account
 * and region `bin/backend.ts` gives every stack (`CDK_DEFAULT_ACCOUNT`, `CDK_DEFAULT_REGION`).
 */
function deploymentOfScope(scope: Construct): ConnectorContext['deployment'] {
  const stack = [...scope.node.scopes].reverse().find((c): c is cdk.Stack => cdk.Stack.isStack(c));
  return stack
    ? deploymentOf(stack.account, stack.region)
    : deploymentOf(process.env.CDK_DEFAULT_ACCOUNT, process.env.CDK_DEFAULT_REGION || 'us-east-1');
}

export function connectorsOf(scope: Construct): ConnectorRegistry {
  return connectorRegistry(
    scope.node.tryGetContext('connectors'),
    connectorContextOf(issuersOf(scope), deploymentOfScope(scope)),
    parseCapabilities(scope.node.tryGetContext('capabilities')),
  );
}

/**
 * THE DEPLOYMENT'S EVENT CONNECTORS AS A FUNCTION'S `CONNECTOR_KINDS` (ADR-069 decision 4): each connector that receives events,
 * by id, vendor and classification, so a watch of a connector's own kind is checked against what synth checked. Empty, and no
 * variable at all, where no connector receives events.
 */
export function connectorKindsEnv(scope: Construct): { CONNECTOR_KINDS?: string } {
  if (!scope.node.tryGetContext('connectors')) return {};
  const kinds = connectorsOf(scope).entries.filter((c) => (c.subscribes ?? []).length > 0 && c.eventSource)
    .map((c) => ({ id: c.id, vendor: c.vendor, ...(c.classification ? { classification: c.classification } : {}) }));
  return kinds.length ? { CONNECTOR_KINDS: JSON.stringify(kinds) } : {};
}
