/**
 * A CONNECTOR'S PROVISIONING RIDES ONLY IN THE LINKER'S ENVIRONMENT (SPEC-CONNECTORS, "Linking from the identity provider's
 * assignment"). The account linker is the one reader of a connector's `provisionedBy`, so the registry's runtime form, which every
 * function serving a connector carries as `CONNECTORS`, holds none of it, and `provisioned()` gives the linker its own. Declaring
 * provisioning on a deployment's Slack and Zoom connectors then leaves every other function's environment the size it was: on dev,
 * carrying it in the shared form put the connector receiver and the grant routes over Lambda's 4 KB environment limit (2026-12-08).
 */
import { connectorRegistry } from '../lib/config/connectors';
import { runtimeIdpProvisioning } from '../lib/config/idp-provisioning';
import { connectorContextOf } from '../lib/constructs/connectors';

const SOURCE = 'aws.partner/okta.com/example/agentechelon-okta';
const OKTA = {
  id: 'okta', kind: 'oidc', issuer: 'https://example.okta.com/oauth2/default',
  discoveryUrl: 'https://example.okta.com/oauth2/default/.well-known/openid-configuration', audience: 'spa-client', directory: 'claims',
  clearance: { groups: { map: { 'AE-Premium': 'premium' } }, classifications: ['premium'] },
  accountProvisioning: { adapter: 'okta', eventSource: SOURCE, apiOrigin: 'https://example.okta.com' },
};
const DEPLOYMENT = { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] }, admin: true };
const ctx = connectorContextOf({ entries: [DEPLOYMENT, OKTA] } as never);

const PD_SOURCE = 'aws.partner/pagerduty.com/example-Checkout';
const plain = { id: 'pd', vendor: 'pagerduty', subscribes: ['incident.trigger'], classification: 'premium', eventSource: PD_SOURCE };
const provisioned = { ...plain, provisionedBy: { issuer: 'okta', app: '0oa1example0appid698', field: 'externalId' } };

describe("a connector's provisioning rides only in the linker's environment", () => {
  it('the runtime form every connector function carries holds no provisioning, and the linker gets it whole', () => {
    const registry = connectorRegistry([provisioned], ctx, ['connectors']);
    const [shared] = registry.runtime();
    expect(shared).not.toHaveProperty('provisionedBy');
    expect(registry.provisioned()).toEqual([{ ...shared, provisionedBy: provisioned.provisionedBy }]);
    // The linker's own declaration still names the app it reads, from the same projection.
    expect(runtimeIdpProvisioning([OKTA as never], registry.provisioned())).toEqual([
      expect.objectContaining({ issuerId: 'okta', apps: [expect.objectContaining({ app: '0oa1example0appid698', connectorId: 'pd', field: 'externalId' })] }),
    ]);
  });

  it('declaring provisioning leaves the shared CONNECTORS byte for byte as it was', () => {
    const before = JSON.stringify(connectorRegistry([plain], ctx, ['connectors']).runtime());
    const after = JSON.stringify(connectorRegistry([provisioned], ctx, ['connectors']).runtime());
    expect(after).toBe(before);
  });

  it('DENY: a connector no identity provider provisions is not in the linker\'s list', () => {
    expect(connectorRegistry([plain], ctx, ['connectors']).provisioned()).toEqual([]);
  });
});
