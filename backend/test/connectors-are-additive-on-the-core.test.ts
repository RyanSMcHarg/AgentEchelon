/**
 * DECLARING `connectors` ADDS ITS OWN STACKS AND CHANGES NOTHING ELSE BUT ITS ATTACH POINTS (C6, K5).
 *
 * The deploy matrix's C6 (`test/deploy-matrix/c6-connectors.test.ts`) checks C6 against C5 as a whole,
 * the widget included. This suite isolates `connectors` itself: it runs the same four checks on what C6 adds, through the real CDK app in both analytics modes: C5's built
 * capabilities, then the same plus `connectors` with C6's one vendor (PagerDuty, subscribing to incident
 * events through its EventBridge partner event source), and again with a connector that takes per-person
 * grants.
 *
 *  - the stack set is the base plus `Connectors`, and nothing else: a subscribing connector adds a rule
 *    on its partner event bus and no API, while a twilio connector's signed deliveries arrive on the
 *    `IngressApi` it builds (C6b, `test/deploy-matrix/c6b-telephony.test.ts`);
 *  - the component rule holds;
 *  - against the base, every earlier stack is still there and changes only where it is an attach point
 *    (`PersonApi` gains the grant routes; `Identity` gains the revoker's name on offboarding, add-only);
 *  - every SSM parameter a stack resolves at deploy is published by a stack it deploys after;
 *  - the base and a chat-only deployment carry nothing of any vendor: no event bus but the process bus, no own
 *    bus unless an opener names one, no function told of Twilio, Slack, Zoom, a contact center or SMS consent, no Slack delivery queue, and no policy
 *    granting a connector's secret or naming the `ae.service` source;
 *  - the vendor-account link (its routes on `PersonApi`, its state table, function and role in `Identity`) exists only where a declared
 *    connector links (tenet D10): a chat-only deployment, the base and a connector that does not link have none of it.
 */
import * as path from 'path';
import { synthesizeApp } from '../lib/docs/api-contract';
import { AMAZON_CONNECT_CONNECTOR, PAGERDUTY_CONNECTOR, TWILIO_CONNECTOR, type AnalyticsMode } from './deploy-matrix/configurations';
import {
  additivityViolations, assistantParameterViolations, componentRuleViolations, ssmEdgeViolations, stackSet, type Synthesized,
} from './deploy-matrix/matrix';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SYNTH_TIMEOUT_MS = 600_000;
const BASE = ['chat', 'admin', 'operations', 'notifications'];
const GRANTS_CONNECTOR = { id: 'crm', vendor: 'salesforce', grants: { redirectUris: ['https://app.example.com/connectors/callback'] } };

/** Every vendor resource in a synthesized app, one line each. Empty for a deployment that declares no connector. */
function vendorResources(app: Synthesized): string[] {
  const found: string[] = [];
  for (const [stack, template] of Object.entries(app.templates)) {
    for (const [id, r] of Object.entries(template.Resources ?? {})) {
      const props = (r.Properties ?? {}) as Record<string, unknown>;
      // The core's own buses: the process bus and the admin notice bus (DESIGN-EVENT-TARGETS 13.2), present in every deployment.
      if (r.Type === 'AWS::Events::EventBus' && !String(props.Name).endsWith('-process') && !String(props.Name).endsWith('-admin-notices')) found.push(`${stack}/${id}: an event bus other than the core's own`);
      if (r.Type === 'AWS::SQS::Queue' && /slack/.test(JSON.stringify(props.QueueName ?? ''))) found.push(`${stack}/${id}: a Slack delivery queue`);
      if (r.Type === 'AWS::Lambda::Function') {
        const env = Object.keys(((props.Environment ?? {}) as { Variables?: Record<string, unknown> }).Variables ?? {});
        for (const k of env) if (/^TWILIO_|^SLACK_|^ZOOM_|^CONTACT_CENTER|^SMS_CONSENT/.test(k)) found.push(`${stack}/${id}: ${k}`);
      }
      // A ROUTER'S INTEGRATIONS, published by the stack that owns them for the router to read (`routerIntegrations`).
      if (r.Type === 'AWS::SSM::Parameter') {
        for (const k of ['CONNECTOR_SENDERS', 'CONTACT_CENTER', 'TWILIO_SMS', 'TWILIO_CALLS']) if (JSON.stringify(props.Value ?? '').includes(k)) found.push(`${stack}/${id}: a router's ${k}`);
      }
      if (/^AWS::IAM::(Policy|ManagedPolicy|Role)$|^AWS::Events::EventBusPolicy$/.test(r.Type)) {
        // What a policy GRANTS: a boundary's Deny names the secrets it leaves standing (the router's `OwnSecretsOnly`), and an
        // exception to a Deny grants nothing, so only an Allow counts as naming a connector's secret.
        const granted = JSON.stringify(props, (key, value) => (value && typeof value === 'object' && value.Effect === 'Deny' ? undefined : value));
        const doc = JSON.stringify(props);
        if (/secret:[^"]*\/connector\//.test(granted)) found.push(`${stack}/${id}: names a connector's secret`);
        if (doc.includes('"ae.service"')) found.push(`${stack}/${id}: names the ae.service source`);
      }
    }
  }
  return found;
}

function synth(mode: AnalyticsMode, capabilities: string[], connectors?: unknown[]): Synthesized {
  const app = synthesizeApp(REPO_ROOT, {
    id: `connectors-${mode}-${capabilities.length}-${connectors?.length ?? 0}`,
    context: { analyticsMode: mode, capabilities, ...(connectors ? { connectors } : {}) },
  });
  const prefix = Object.keys(app.dependencies).find((s) => s.endsWith('PostProcessing'))!.slice(0, -'PostProcessing'.length);
  const strip = (s: string) => (s.startsWith(prefix) ? s.slice(prefix.length) : s);
  const out: Synthesized = { templates: {}, dependencies: {} };
  for (const [s, t] of Object.entries(app.templates)) out.templates[strip(s)] = t as Synthesized['templates'][string];
  for (const [s, d] of Object.entries(app.dependencies)) out.dependencies[strip(s)] = d.map(strip);
  return out;
}

describe.each(['athena', 'aurora'] as const)('connectors on C5\'s built capabilities (%s)', (mode) => {
  let base: Synthesized;
  let c6: Synthesized;
  let withGrants: Synthesized;
  beforeAll(() => {
    base = synth(mode, BASE);
    c6 = synth(mode, [...BASE, 'connectors'], [PAGERDUTY_CONNECTOR]);
    withGrants = synth(mode, [...BASE, 'connectors'], [PAGERDUTY_CONNECTOR, GRANTS_CONNECTOR]);
  }, SYNTH_TIMEOUT_MS);

  it('adds Connectors, and nothing else', () => {
    expect(stackSet(c6)).toEqual([...stackSet(base), 'Connectors'].sort());
    expect(stackSet(withGrants)).toEqual(stackSet(c6));
  });

  it('receives the subscribing connector\'s events through a rule on its partner event bus, and serves it no route', () => {
    const rules = Object.values(c6.templates.Connectors.Resources ?? {}).filter((r) => r.Type === 'AWS::Events::Rule' && (r.Properties as Record<string, unknown>)?.EventPattern);
    expect(rules.map((r) => (r.Properties as Record<string, unknown>).EventBusName)).toEqual([PAGERDUTY_CONNECTOR.eventSource]);
    expect(JSON.stringify(c6.templates.PersonApi)).not.toContain('/webhooks/');
    expect(JSON.stringify(c6.templates.Connectors)).not.toContain('AWS::ApiGatewayV2');
  });

  it('carries nothing of any vendor in the base', () => {
    expect(vendorResources(base)).toEqual([]);
  });

  it('keeps the component rule', () => {
    expect(componentRuleViolations(c6)).toEqual([]);
    expect(componentRuleViolations(withGrants)).toEqual([]);
  });

  it('changes nothing of the base outside its attach points', () => {
    expect(additivityViolations(base, c6)).toEqual([]);
    expect(additivityViolations(base, withGrants)).toEqual([]);
  });

  it('leaves Identity and PersonApi untouched when no connector takes grants', () => {
    expect(JSON.stringify(c6.templates.Identity)).not.toContain('CONNECTOR_GRANTS_FUNCTION');
    expect(JSON.stringify(withGrants.templates.Identity)).toContain('CONNECTOR_GRANTS_FUNCTION');
    expect(JSON.stringify(c6.templates.PersonApi)).not.toContain('/connectors/{connectorId}/grant');
    expect(JSON.stringify(withGrants.templates.PersonApi)).toContain('/connectors/{connectorId}/grant');
  });

  it('deploys every SSM reader after its writer', () => {
    expect(ssmEdgeViolations(withGrants)).toEqual([]);
    expect(assistantParameterViolations(withGrants)).toEqual([]);
  });

  it('builds no receiver and no rule when no connector subscribes', () => {
    const quiet = synth(mode, [...BASE, 'connectors'], [GRANTS_CONNECTOR]);
    expect(stackSet(quiet)).toEqual([...stackSet(base), 'Connectors'].sort());
    expect(JSON.stringify(quiet.templates.Connectors)).not.toContain('ConnectorEventReceiver');
    expect(additivityViolations(base, quiet)).toEqual([]);
  }, SYNTH_TIMEOUT_MS);
});

describe('a chat-only deployment, and the vendors that do carry resources (athena)', () => {
  let chatOnly: Synthesized;
  let telephony: Synthesized;
  let linking: Synthesized;
  beforeAll(() => {
    chatOnly = synth('athena', ['chat']);
    telephony = synth('athena', [...BASE, 'connectors'], [TWILIO_CONNECTOR, AMAZON_CONNECT_CONNECTOR]);
    linking = synth('athena', [...BASE, 'connectors'], [{ ...PAGERDUTY_CONNECTOR, link: { redirectUri: 'https://chat.example.com/connectors/link' } }]);
  }, SYNTH_TIMEOUT_MS);

  // THE LINK'S ROUTES AND ITS RESOURCES, by the paths and construct ids that carry them.
  const linkOf = (app: Synthesized) => ({
    routes: /\/connectors\/links|\/connectors\/\{connectorId\}\/link/.test(JSON.stringify(app.templates.PersonApi ?? {})),
    resources: Object.keys(app.templates.Identity?.Resources ?? {}).filter((id) => id.startsWith('VendorAccountLink')).length > 0,
  });

  it('DENY (D10): no vendor-account link route, table, function or role where no declared connector links', () => {
    expect(linkOf(chatOnly)).toEqual({ routes: false, resources: false });
    expect(linkOf(telephony)).toEqual({ routes: false, resources: false });
  });

  it('builds the vendor-account link where a declared connector links, so the check above is not vacuous', () => {
    expect(linkOf(linking)).toEqual({ routes: true, resources: true });
  });

  it('carries nothing of any vendor in a chat-only deployment', () => {
    expect(vendorResources(chatOnly)).toEqual([]);
  });

  it('finds the vendors\' resources where their connectors are declared, so the check above is not vacuous', () => {
    const found = vendorResources(telephony).join('\n');
    expect(found).toMatch(/TWILIO_/);
    expect(found).toMatch(/CONTACT_CENTER/);
    expect(found).toMatch(/SMS_CONSENT/);
    expect(found).toMatch(/names a connector's secret/);
  });

  it('gives a twilio connector its ingress API, and a subscribing-only connector none', () => {
    expect(JSON.stringify(telephony.templates.Connectors)).toContain('AWS::ApiGatewayV2');
  });
});
