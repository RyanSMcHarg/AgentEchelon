/**
 * Publishes the widget demo page, and rebuilds the widget so it accepts a sign-in token from that page.
 * Everything specific to this demo is here: the platform declares no signed-in host for it.
 *
 * Run it after `npm run deploy`, which rebuilds the widget and prunes this page from the host bucket:
 *
 *   AWS_PROFILE=<your-profile> node demo/widget-page/publish.mjs
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const backend = path.resolve(here, '..', '..', 'backend');
const require = createRequire(path.join(backend, 'package.json'));
const { CloudFormationClient, DescribeStacksCommand } = require('@aws-sdk/client-cloudformation');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { CloudFrontClient, CreateInvalidationCommand } = require('@aws-sdk/client-cloudfront');
const { resolveStackPrefix, isInstanceStack } = require('./scripts/lib/stack-lookup.cjs');
const { widgetStackName, widgetHostStackName } = require('./scripts/lib/deploy-guards.cjs');

const region = process.env.AWS_REGION || 'us-east-1';
const prefix = resolveStackPrefix(process.env);
const cfn = new CloudFormationClient({ region });

async function outputsOf(stackName) {
  const resp = await cfn.send(new DescribeStacksCommand({ StackName: stackName }));
  return Object.fromEntries((resp.Stacks?.[0]?.Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]));
}

async function userPoolClientId() {
  let token;
  do {
    const resp = await cfn.send(new DescribeStacksCommand({ NextToken: token }));
    for (const stack of resp.Stacks ?? []) {
      if (!isInstanceStack(stack.StackName, prefix)) continue;
      const id = stack.Outputs?.find((o) => o.OutputKey === 'UserPoolClientId')?.OutputValue;
      if (id) return id;
    }
    token = resp.NextToken;
  } while (token);
  throw new Error(`No stack of ${prefix} has a UserPoolClientId output.`);
}

const host = await outputsOf(widgetHostStackName(prefix));
const widget = await outputsOf(widgetStackName(prefix));
const clientId = await userPoolClientId();
if (!host.WidgetHostBucketName || !widget.WidgetDistributionUrl) {
  throw new Error('The WidgetHost and Widget stacks are not deployed. See this folder\'s README.');
}

// An environment variable outranks the widget's generated `.env` in the Vite build.
const build = spawnSync(process.execPath, ['scripts/deploy-frontend.mjs', '--widget'], {
  cwd: backend,
  stdio: 'inherit',
  env: { ...process.env, VITE_WIDGET_SIGN_IN_HOSTS: host.WidgetHostUrl },
});
if (build.status !== 0) process.exit(build.status ?? 1);

const s3 = new S3Client({ region });
const config = { widgetOrigin: widget.WidgetDistributionUrl.replace(/\/$/, ''), region, userPoolClientId: clientId };
const put = (key, body, type) => s3.send(new PutObjectCommand({ Bucket: host.WidgetHostBucketName, Key: key, Body: body, ContentType: type, CacheControl: 'no-cache' }));
await put('demo/index.html', readFileSync(path.join(here, 'index.html')), 'text/html; charset=utf-8');
await put('demo/host-config.js', `window.AE_WIDGET_HOST = ${JSON.stringify(config)};\n`, 'text/javascript; charset=utf-8');

await new CloudFrontClient({ region }).send(new CreateInvalidationCommand({
  DistributionId: host.WidgetHostDistributionId,
  InvalidationBatch: { CallerReference: `widget-demo-${Date.now()}`, Paths: { Quantity: 1, Items: ['/demo/*'] } },
}));

console.log(`\nDemo page: ${host.WidgetHostUrl}/demo/index.html\n`);
