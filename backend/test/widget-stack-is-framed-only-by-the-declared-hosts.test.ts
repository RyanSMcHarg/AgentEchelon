/**
 * THE WIDGET IS FRAMED ONLY BY THE DECLARED HOSTS, AND PERSONAPI ADMITS ITS FRAME (L9, E12).
 *
 * `frame-ancestors` on the Widget distribution is generated from every `allowedOrigins` the
 * trusted-issuer registry declares, never typed and never `*`; with none declared it is `'none'`. The
 * frame's own origin (`widgetUrl`) joins `PersonApi`'s CORS with the `widget` capability, beside the
 * declared hosts, which are already there.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { WidgetStack, widgetContentSecurityPolicy } from '../lib/stacks/widget-stack';
import { personApiOrigins } from '../lib/stacks/person-api-stack';
import { capabilityDefinition } from '../lib/config/capabilities';

const env = { account: '111122223333', region: 'us-east-1' };
const SITE = 'https://www.example.com';
const ORG = 'https://acme.lightning.force.com';
const ALL = ['basic', 'standard', 'premium', 'admin'];
const ISSUERS = [
  { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ALL }, admin: true },
  { id: 'guest', kind: 'guest', clearance: { fixed: ['guest'], classifications: ['guest'] }, allowedOrigins: [SITE] },
  { id: 'host', kind: 'cognito-pool', pool: 'us-east-1_HostApp', audience: 'host-client', allowedOrigins: [ORG, SITE], clearance: { fixed: ['basic'], classifications: ['basic'] } },
];

function policyOf(template: Template): { csp: string; config: Record<string, any> } {
  const policies = template.findResources('AWS::CloudFront::ResponseHeadersPolicy');
  const config = (Object.values(policies)[0] as any).Properties.ResponseHeadersPolicyConfig;
  return { csp: config.SecurityHeadersConfig.ContentSecurityPolicy?.ContentSecurityPolicy, config };
}

/** The attachments bucket origin, as `ConversationsStack.attachmentImageOrigin` names it. */
const BUCKET_ORIGIN = 'https://ae-attachments-abc123.s3.us-east-1.amazonaws.com';

/** The sources `img-src` names, in order. */
const imgSrcOf = (csp: string): string[] => (csp.split('; ').find((d) => d.startsWith('img-src ')) ?? '').split(' ').slice(1);

/** A synthesized `Fn::Join` policy as text, with each import and the URL suffix standing for the given values. */
function flatten(value: unknown, stand: { import: string; urlSuffix: string }): string {
  if (typeof value === 'string') return value;
  const v = value as Record<string, any>;
  if (v['Fn::Join']) return (v['Fn::Join'][1] as unknown[]).map((p) => flatten(p, stand)).join(v['Fn::Join'][0]);
  if (v['Fn::ImportValue']) return stand.import;
  if (v.Ref === 'AWS::URLSuffix') return stand.urlSuffix;
  throw new Error(`unexpected part ${JSON.stringify(value)}`);
}

function widget(context: Record<string, unknown>): Template {
  const app = new cdk.App({ context });
  return Template.fromStack(new WidgetStack(app, 'TestWidget', { env, enableManagedWaf: false }));
}

describe('the Widget stack', () => {
  it('is a built capability that stands up exactly the Widget stack', () => {
    const def = capabilityDefinition('widget')!;
    expect(def.notBuilt).toBeUndefined();
    expect(def.stacks).toEqual(['Widget']);
    expect(typeof def.build).toBe('function');
  });

  it('sends frame-ancestors with every declared host, once each, and nothing else', () => {
    const { csp } = policyOf(widget({ issuers: ISSUERS }));
    const ancestors = csp.split('; ').find((d) => d.startsWith('frame-ancestors '))!;
    expect(ancestors.split(' ').slice(1).sort()).toEqual([ORG, SITE].sort());
    expect(ancestors).not.toContain('*');
  });

  it('may not be framed anywhere when no issuer declares a host', () => {
    const { csp } = policyOf(widget({}));
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('sends no X-Frame-Options, which would refuse every host, and denies every powerful feature', () => {
    const { config } = policyOf(widget({ issuers: ISSUERS }));
    expect(config.SecurityHeadersConfig.FrameOptions).toBeUndefined();
    const permissions = config.CustomHeadersConfig.Items.find((h: { Header: string }) => h.Header === 'Permissions-Policy').Value;
    expect(permissions).toContain('camera=()');
    expect(permissions).toContain('microphone=()');
  });

  it('serving meetings, the frame allows the camera, the microphone, screen capture and full screen for itself, and nothing more', () => {
    const app = new cdk.App({ context: { issuers: ISSUERS } });
    const { config } = policyOf(Template.fromStack(new WidgetStack(app, 'TestWidget', { env, enableManagedWaf: false, meetings: true })));
    const permissions: string = config.CustomHeadersConfig.Items.find((h: { Header: string }) => h.Header === 'Permissions-Policy').Value;
    for (const f of ['camera', 'microphone', 'display-capture', 'fullscreen']) expect(permissions).toContain(`${f}=(self)`);
    for (const f of ['geolocation', 'payment', 'usb', 'accelerometer']) expect(permissions).toContain(`${f}=()`);
    // The frame is still framed only by the declared hosts.
    expect(config.SecurityHeadersConfig.FrameOptions).toBeUndefined();
  });

  it('limits what the frame loads: its own scripts and the captcha vendor, and with no attachments origin, images from its own origin and inline data alone', () => {
    const csp = widgetContentSecurityPolicy([SITE]);
    expect(csp).toContain("script-src 'self' https://challenges.cloudflare.com");
    expect(csp).toContain("img-src 'self' data:;");
    expect(csp).not.toMatch(/img-src[^;]*amazonaws/);
    expect(csp).toContain("font-src 'self' data:");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/img-src[^;]* https:(;|$| )/);
  });

  it('names the attachments bucket origin in img-src, and no other remote host', () => {
    const csp = widgetContentSecurityPolicy([SITE], BUCKET_ORIGIN);
    expect(imgSrcOf(csp)).toEqual(["'self'", 'data:', BUCKET_ORIGIN]);
  });

  it.each([
    ['a wildcard host', 'https://*.amazonaws.com'],
    ['a wildcard', '*'],
    ['a bare scheme', 'https:'],
    ['an arbitrary host', 'https://images.example.com'],
    ['an origin with a path', `${BUCKET_ORIGIN}/attachments/`],
    ['plain http', 'http://ae-attachments.s3.us-east-1.amazonaws.com'],
  ])('refuses %s as the attachments origin', (_label, origin) => {
    expect(() => widgetContentSecurityPolicy([SITE], origin)).toThrow(/not one exact/);
  });

  it('synthesizes img-src with the attachments bucket origin it is given, and nothing broader', () => {
    const app = new cdk.App({ context: { issuers: ISSUERS } });
    const { csp } = policyOf(Template.fromStack(new WidgetStack(app, 'TestWidget', { env, enableManagedWaf: false, attachmentImageOrigin: BUCKET_ORIGIN })));
    expect(imgSrcOf(csp)).toEqual(["'self'", 'data:', BUCKET_ORIGIN]);
    expect(csp).not.toMatch(/img-src[^;]*\*/);
  });

  it('names the Conversations stack\'s own attachments bucket, by reference, and no other bucket', () => {
    const app = new cdk.App({ context: { issuers: ISSUERS } });
    const core = new cdk.Stack(app, 'Core', { env });
    const attachments = new s3.Bucket(core, 'AttachmentsBucket');
    new s3.Bucket(core, 'OtherBucket');
    const origin = `https://${attachments.bucketName}.s3.${core.region}.${core.urlSuffix}`;
    const widgetStack = new WidgetStack(app, 'TestWidget', { env, enableManagedWaf: false, attachmentImageOrigin: origin });
    const policies = Template.fromStack(widgetStack).findResources('AWS::CloudFront::ResponseHeadersPolicy');
    const raw = (Object.values(policies)[0] as any).Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy;
    // The reference resolves to the attachments bucket's export, and to nothing that names the other bucket.
    const imports = JSON.stringify(raw).match(/"Fn::ImportValue":"[^"]+"/g) ?? [];
    expect(imports).toHaveLength(1);
    expect(imports[0]).toContain('AttachmentsBucket');
    expect(imports[0]).not.toContain('OtherBucket');
    const flat = flatten(raw, { import: 'ae-attachments', urlSuffix: 'amazonaws.com' });
    expect(imgSrcOf(flat)).toEqual(["'self'", 'data:', 'https://ae-attachments.s3.us-east-1.amazonaws.com']);
  });

  it('builds the Widget stack in the capability registry with the Conversations stack\'s attachments origin', () => {
    const src = readFileSync(join(__dirname, '../lib/config/capabilities.ts'), 'utf8');
    const widgetEntry = src.slice(src.indexOf("name: 'widget'"), src.indexOf("name: 'connectors'"));
    expect(widgetEntry).toContain('attachmentImageOrigin: ctx.core.conversations.attachmentImageOrigin');
  });

  it('publishes the Widget* outputs the publish reads', () => {
    const outputs = Object.keys(widget({ issuers: ISSUERS }).toJSON().Outputs ?? {});
    expect(outputs).toEqual(expect.arrayContaining(['WidgetDistributionBucketName', 'WidgetDistributionId', 'WidgetDistributionUrl', 'WidgetHosts']));
  });

  it('is a private bucket behind CloudFront', () => {
    const t = widget({ issuers: ISSUERS });
    t.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: Match.objectLike({ BlockPublicAcls: true, RestrictPublicBuckets: true }),
    });
    t.resourceCountIs('AWS::CloudFront::Distribution', 1);
  });
});

describe('PersonApi CORS', () => {
  const originsWith = (context: Record<string, unknown>) => personApiOrigins(new cdk.Stack(new cdk.App({ context }), 'S', { env }));

  it('admits every declared host and, with the widget capability, the widget frame\'s own origin', () => {
    const origins = originsWith({ issuers: ISSUERS, appUrl: 'https://chat.example.com', capabilities: ['widget'], widgetUrl: 'https://widget.example.com/' });
    expect(origins.sort()).toEqual(['https://chat.example.com', 'https://widget.example.com', ORG, SITE].sort());
  });

  it('does not admit a widget origin without the widget capability', () => {
    const origins = originsWith({ issuers: ISSUERS, appUrl: 'https://chat.example.com', capabilities: ['chat'], widgetUrl: 'https://widget.example.com' });
    expect(origins).not.toContain('https://widget.example.com');
  });
});

describe('the widget build is told which capabilities the person API serves', () => {
  it('its generated env names them, so it offers a meeting only where the deployment serves meetings', () => {
    const script = readFileSync(join(__dirname, '..', 'scripts', 'gen-frontend-env.mjs'), 'utf8');
    const widget = script.slice(script.indexOf('function widgetLines('), script.indexOf('const OUTPUT_TO_VITE'));
    expect(widget).toContain("line('VITE_PERSON_API_CAPABILITIES', outputs.PersonApiCapabilities)");
  });
});
