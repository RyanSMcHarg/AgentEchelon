/**
 * ONLY THE DECLARED AGENT WORKSPACE FRAMES THE CHAT APP (DESIGN-AMAZON-CONNECT section 7, CC9).
 *
 * What it proves:
 *  - an amazon-connect connector may declare its instance's agent workspace origin, and only an `https://<alias>.my.connect.aws`
 *    origin is accepted;
 *  - the chat app's `frame-ancestors` names itself and each declared workspace origin, and nothing else, in place of
 *    `X-Frame-Options: DENY`, and its camera and microphone stay its own;
 *  - DENY: with no workspace declared the chat app denies every frame; a connector of another vendor frames nothing; and a
 *    workspace origin outside Connect's domain, with a path, or over http is refused at synth.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { chatAppFrameAncestors, connectorErrors } from '../../lib/config/connectors';
import { FrontendStack } from '../../lib/stacks/frontend-stack';

const INSTANCE = 'arn:aws:connect:us-east-1:111122223333:instance/11111111-2222-3333-4444-555555555555';
const CC = { instanceArn: INSTANCE, contactFlowId: '66666666-7777-8888-9999-000000000000', appOrigin: 'https://chat.example.com' };
const WORKSPACE = 'https://stratum-support.my.connect.aws';
const ctx = { issuers: [{ id: 'deployment', classifications: ['basic', 'shared'] }], isConversational: () => true, grantsFor: (c: string) => [c] };
const connect = (contactCenter: Record<string, unknown>) => ({
  id: 'support-desk', vendor: 'amazon-connect', subscribes: ['CONNECTED_TO_AGENT'], eventSource: 'aws.connect', classification: 'shared', personIssuer: 'deployment', contactCenter,
});

function headersOf(appFrameAncestors?: string[]): Record<string, any> {
  const stack = new FrontendStack(new cdk.App(), 'ChatApp', { env: { account: '111122223333', region: 'us-east-1' }, ...(appFrameAncestors ? { appFrameAncestors } : {}) });
  const [policy] = Object.values(Template.fromStack(stack).findResources('AWS::CloudFront::ResponseHeadersPolicy'))
    .map((p: any) => p.Properties.ResponseHeadersPolicyConfig)
    .filter((c: any) => /SpaHeaders/.test(JSON.stringify(c.Name)));
  return policy;
}

describe('the workspace origin a connector declares', () => {
  it('is accepted as https://<alias>.my.connect.aws', () => {
    expect(connectorErrors([connect({ ...CC, workspaceOrigin: WORKSPACE })] as never, ctx as never, ['connectors'])).toEqual([]);
  });

  it.each([
    ['another domain', 'https://stratum-support.example.com'],
    ['a look-alike', 'https://stratum.my.connect.aws.example.com'],
    ['a path', `${WORKSPACE}/agent-app-v2`],
    ['http', 'http://stratum-support.my.connect.aws'],
    ['a wildcard', 'https://*.my.connect.aws'],
  ])('DENY: refuses %s', (_l, workspaceOrigin) => {
    expect(connectorErrors([connect({ ...CC, workspaceOrigin })] as never, ctx as never, ['connectors']).join('\n')).toMatch(/workspaceOrigin/);
  });

  it('frames the chat app from each declared workspace, and from nothing else', () => {
    expect(chatAppFrameAncestors({ entries: [connect({ ...CC, workspaceOrigin: WORKSPACE })] as never })).toEqual([WORKSPACE]);
    expect(chatAppFrameAncestors({ entries: [connect(CC)] as never })).toEqual([]);
    expect(chatAppFrameAncestors({ entries: [{ id: 'pd', vendor: 'pagerduty', contactCenter: { ...CC, workspaceOrigin: WORKSPACE } }] as never })).toEqual([]);
  });
});

describe('the chat app\'s framing headers (synth)', () => {
  it('names itself and the workspace in frame-ancestors, in place of X-Frame-Options, and keeps its camera and microphone', () => {
    const h = headersOf([WORKSPACE]);
    expect(h.SecurityHeadersConfig.ContentSecurityPolicy).toEqual({ ContentSecurityPolicy: `frame-ancestors 'self' ${WORKSPACE}`, Override: true });
    expect(h.SecurityHeadersConfig.FrameOptions).toBeUndefined();
    const permissions = h.CustomHeadersConfig.Items.find((i: any) => i.Header === 'Permissions-Policy').Value;
    expect(permissions).toContain('camera=(self)');
    expect(permissions).toContain('microphone=(self)');
  });

  it('DENY: with no workspace declared, the app denies every frame and sends no framing policy', () => {
    const h = headersOf();
    expect(h.SecurityHeadersConfig.FrameOptions).toEqual({ FrameOption: 'DENY', Override: true });
    expect(h.SecurityHeadersConfig.ContentSecurityPolicy).toBeUndefined();
  });
});
