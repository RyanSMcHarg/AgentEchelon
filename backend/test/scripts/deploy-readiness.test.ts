/**
 * `npm run ready` (scripts/deploy-ready.mjs) lists what a deployment needs in place before its deploy from its own synthesized
 * templates and configuration. The pure readers it uses; the synthesized proof is in deploy-matrix/c-integrated.test.ts.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const r = require('../../scripts/lib/deploy-readiness.cjs') as {
  requiredFromTemplates: (t: unknown) => { secrets: string[]; partnerSources: string[] };
  secretWeight: (n: string) => 'required' | 'optional';
  placeholdersIn: (c: unknown) => Array<{ path: string; value: string }>;
  surfaceRedirectFindings: (c: unknown, url?: string) => Array<{ connector: string; declared: string; expected?: string }>;
};

describe('what must exist is read from the templates', () => {
  const template = {
    Resources: {
      Policy: { Properties: { PolicyDocument: { Statement: [{ Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':secretsmanager:us-east-1:', { Ref: 'AWS::AccountId' }, ':secret:acme/connector/pagerduty/service-secret-??????']] } }] } } },
      Other: { Properties: { Resource: 'arn:aws:secretsmanager:us-east-1:111111111111:secret:acme/image-key-??????' } },
      Generated: { Properties: { Resource: { Ref: 'WebhookSalt' } } },
      Rule: { Properties: { EventBusName: 'aws.partner/pagerduty.com/acme-incidents' } },
    },
  };

  it('finds each secret granted by name and each partner source, once', () => {
    const out = r.requiredFromTemplates({ A: template, B: template });
    expect(out.secrets).toEqual(['acme/connector/pagerduty/service-secret', 'acme/image-key']);
    expect(out.partnerSources).toEqual(['aws.partner/pagerduty.com/acme-incidents']);
  });

  it('a connector\'s secret is required, another may be optional to its feature', () => {
    expect(r.secretWeight('acme/connector/slack/bot-token')).toBe('required');
    expect(r.secretWeight('acme/image-key')).toBe('optional');
  });
});

describe('placeholders left in deploy.config.json', () => {
  it('names each by its path, skipping comment keys', () => {
    const found = r.placeholdersIn({
      _comment: '<ignored>',
      issuers: [{ id: 'okta', issuer: 'https://example.okta.com/oauth2/default' }],
      connectors: [{ id: 'slack', slack: { teamIds: ['<your Slack workspace id, T...>'] } }, { id: 'pagerduty', sends: { from: 'incident-integration@example.com' } }],
      senderEmail: 'ops@acme.io',
    });
    expect(found.map((f) => f.path)).toEqual(['issuers[0].issuer', 'connectors[0].slack.teamIds[0]', 'connectors[1].sends.from']);
  });
});

describe('the surface return pages against the deployed person pages', () => {
  const config = { connectors: [{ id: 'pagerduty', link: { surfaceRedirectUri: 'https://abc.example/pages/connectors/pagerduty/link/return' } }, { id: 'zoom', link: { redirectUri: 'x' } }] };

  it('waits for the first deploy where no person pages exist yet', () => {
    expect(r.surfaceRedirectFindings(config, undefined)).toEqual([{ connector: 'pagerduty', declared: config.connectors[0].link.surfaceRedirectUri, expected: undefined }]);
  });

  it('names the page it should be where it is not under the deployed URL', () => {
    expect(r.surfaceRedirectFindings(config, 'https://xyz.example/pages/')).toEqual([{ connector: 'pagerduty', declared: config.connectors[0].link.surfaceRedirectUri, expected: 'https://xyz.example/pages/connectors/pagerduty/link/return' }]);
    expect(r.surfaceRedirectFindings(config, 'https://abc.example/pages')).toEqual([]);
  });
});
