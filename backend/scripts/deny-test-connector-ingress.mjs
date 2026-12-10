#!/usr/bin/env node
/**
 * DENY-TEST: INGRESSAPI'S SLACK AND ZOOM ROUTES REFUSE EVERYTHING BUT A DELIVERY THEY MAY TAKE (integrated edition PLAN, Phase 3
 * and section 6.3; C1, C2, C6, C7, C14). Built 2026-11-24, never run: UNPROVEN, awaiting deploy.
 *
 * Against a DEPLOYED instance whose `Connectors` stack declares a slack or a zoom connector. Each connector's function is found
 * among the stack's resources and its configuration read from its environment (`SLACK_INGRESS`, `ZOOM_INGRESS`); each request is
 * sent to the deployed route on `IngressApi` (the stack's `IngressApiUrl` output).
 *
 * SLACK, per connector (the ingress holds no secret, so every row here is a refusal it makes without one):
 *   1. unsigned (403), a malformed signature (403), a stale timestamp (403), a future timestamp (403);
 *   2. an undeclared workspace and an undeclared app (403);
 *   3. Slack's `url_verification` (403, never answered here: only the person vend answers it);
 *   4. an oversized body (413) and a query string (400);
 *   5. a replay: one delivery of the declared workspace and app, with a signature of the signed shape, is queued (200) and the
 *      same request again is refused (409). The ingress cannot verify, so the first is queued for the vend, which drops it at its
 *      signature check; with no vend deployed (Phase 4a) it expires unread with the queue's retention;
 *   6. IAM (`SimulatePrincipalPolicy`): the Slack ingress's role reading the connector's signing secret, the Zoom webhook secret,
 *      or writing `Identities`, each denied; sending to its own queue allowed (the control).
 *
 * ZOOM, per connector:
 *   7. unsigned (403), a bad signature (403), a forged `endpoint.url_validation` (403, and no `encryptedToken` in the answer),
 *      an oversized body (413) and a query string (400);
 *   8. with the operator's read of the connector's webhook secret token (skipped, and said, when it cannot be read): a signed
 *      `endpoint.url_validation` is answered with the token's HMAC (the control); a signed event of an undeclared account is
 *      refused (403); a signed event of a declared account is claimed (200) and the same request again is refused (409); the same
 *      event signed under a stale timestamp is refused (403);
 *   9. IAM: the Zoom ingress's role reading another connector's secret or writing `Identities`, each denied; reading its own
 *      webhook secret allowed (the control).
 *  10. IAM, the relay (Phase 5, added 2026-11-25): bearing its classification's relay allowed (the control), bearing a person or
 *      another classification's relay denied; a transcript under the relay's own upload segment allowed (the control), under a
 *      member's segment or another classification's uploads denied, and any read of an upload denied.
 *
 * USAGE
 *   AWS_PROFILE=<profile> AE_INSTANCE_NAME=<instance> node backend/scripts/deny-test-connector-ingress.mjs
 *
 * It sends requests to the deployed routes and writes only what those requests write (an ingress claim, a limit count, one queued
 * Slack delivery and one claimed Zoom event per connector). Exit 0 = every refusal held; 1 = a gap; 2 = a setup error.
 */
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { IAMClient, SimulatePrincipalPolicyCommand } from '@aws-sdk/client-iam';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { LambdaClient, GetFunctionConfigurationCommand } from '@aws-sdk/client-lambda';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';

const require = createRequire(import.meta.url);
const { listStackResources, roleArnNamed } = require('./lib/stack-resources.cjs');
const { resolveStackPrefix, resolveInstanceName } = require('./lib/stack-lookup.cjs');
const { userArnFor } = require('./lib/person-arn.cjs');
const { connectorSecretNames } = require('../lib/config/connectors.js');

const REGION = process.env.AWS_REGION || 'us-east-1';
const PREFIX = resolveStackPrefix(process.env);
const RES_PREFIX = resolveInstanceName(process.env);

const cfn = new CloudFormationClient({ region: REGION });
const iam = new IAMClient({ region: REGION });
const sts = new STSClient({ region: REGION });
const lambda = new LambdaClient({ region: REGION });
const secrets = new SecretsManagerClient({ region: REGION });

const failures = [];
const pass = (m) => console.log(`  PASS  ${m}`);
const fail = (m) => { failures.push(m); console.error(`  FAIL  ${m}`); };
const note = (m) => console.log(`  NOTE  ${m}`);

const nowSeconds = () => String(Math.floor(Date.now() / 1000));
const v0 = (secret, ts, body) => `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
const shaped = () => `v0=${'0'.repeat(63)}${Math.floor(Math.random() * 10)}`;

async function post(url, body, headers = {}) {
  const res = await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });
  return { status: res.status, text: await res.text() };
}

async function expectStatus(label, request, status) {
  const r = await request;
  r.status === status ? pass(`${label}: ${status}`) : fail(`${label}: expected ${status}, got ${r.status}`);
  return r;
}

const contextOf = (entries) => Object.entries(entries).map(([ContextKeyName, v]) => ({ ContextKeyName, ContextKeyType: Array.isArray(v) ? 'stringList' : 'string', ContextKeyValues: Array.isArray(v) ? v : [v] }));
async function simulate(roleArn, action, resource, context = {}) {
  const r = await iam.send(new SimulatePrincipalPolicyCommand({ PolicySourceArn: roleArn, ActionNames: [action], ResourceArns: [resource], ContextEntries: contextOf(context) }));
  return r.EvaluationResults?.[0]?.EvalDecision || 'unknown';
}
async function denied(label, roleArn, action, resource, context) {
  const d = await simulate(roleArn, action, resource, context);
  d === 'allowed' ? fail(`${label}: ${action} on ${resource} is ALLOWED`) : pass(`${label}: ${action} denied (${d})`);
}
async function allowed(label, roleArn, action, resource, context) {
  const d = await simulate(roleArn, action, resource, context);
  d === 'allowed' ? pass(`CONTROL ${label}: ${action} allowed`) : fail(`CONTROL ${label}: ${action} on ${resource} is ${d}; the refusals prove nothing`);
}

async function main() {
  const account = (await sts.send(new GetCallerIdentityCommand({}))).Account;
  const stack = `${PREFIX}Connectors`;
  const resources = await listStackResources(cfn, stack);
  const outputs = (await cfn.send(new DescribeStacksCommand({ StackName: stack }))).Stacks?.[0]?.Outputs || [];
  const base = outputs.find((o) => o.OutputKey === 'IngressApiUrl')?.OutputValue?.replace(/\/$/, '');
  const fns = resources.filter((r) => r.ResourceType === 'AWS::Lambda::Function' && /^(Slack|Zoom)Ingress/.test(r.LogicalResourceId));
  if (!base || !fns.length) { console.error(`${stack} declares no slack or zoom connector (no IngressApiUrl or ingress function)`); process.exit(2); }
  const roleArn = (logical) => {
    const r = resources.find((x) => x.ResourceType === 'AWS::IAM::Role' && x.LogicalResourceId.startsWith(logical));
    return r ? roleArnNamed(iam, r.PhysicalResourceId) : null;
  };
  const secretArn = (name) => `arn:aws:secretsmanager:${REGION}:${account}:secret:${name}-AbCdEf`;
  const identities = `arn:aws:dynamodb:${REGION}:${account}:table/deny-test-identities`;

  for (const fn of fns) {
    const env = (await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: fn.PhysicalResourceId }))).Environment?.Variables || {};
    if (env.SLACK_INGRESS) {
      const c = JSON.parse(env.SLACK_INGRESS);
      const url = `${base}/slack/${c.connectorId}/events`;
      console.log(`slack connector ${c.connectorId}: ${url}`);
      const body = (over = {}) => JSON.stringify({
        type: 'event_callback', team_id: c.teamIds[0], api_app_id: c.appIds[0], event_id: `EvDENY${Date.now()}`,
        event: { type: 'message', channel: 'CDENYTEST', user: 'UDENYTEST', text: 'deny test' }, ...over,
      });
      const h = (over = {}) => ({ 'x-slack-request-timestamp': nowSeconds(), 'x-slack-signature': shaped(), ...over });
      // 1.
      await expectStatus('unsigned', post(url, body(), { 'x-slack-request-timestamp': nowSeconds() }), 403);
      await expectStatus('a malformed signature', post(url, body(), h({ 'x-slack-signature': 'v1=abc' })), 403);
      await expectStatus('a stale timestamp', post(url, body(), h({ 'x-slack-request-timestamp': String(Number(nowSeconds()) - 600) })), 403);
      await expectStatus('a future timestamp', post(url, body(), h({ 'x-slack-request-timestamp': String(Number(nowSeconds()) + 600) })), 403);
      // 2.
      await expectStatus('an undeclared workspace', post(url, body({ team_id: 'TDENYTEST' }), h()), 403);
      await expectStatus('an undeclared app', post(url, body({ api_app_id: 'ADENYTEST' }), h()), 403);
      // 3.
      const verification = await expectStatus("Slack's url_verification, never answered here", post(url, JSON.stringify({ type: 'url_verification', challenge: 'denytest', token: 'x' }), h()), 403);
      if (verification.text.includes('denytest')) fail('the ingress echoed a url_verification challenge');
      // 4.
      await expectStatus('an oversized body', post(url, body({ pad: 'x'.repeat(c.maxBodyBytes + 1) }), h()), 413);
      await expectStatus('a query string', post(`${url}?challenge=x`, body(), h()), 400);
      // 5.
      const replayBody = body();
      const replayHeaders = h();
      await expectStatus('a delivery of the declared workspace and app, queued for the vend', post(url, replayBody, replayHeaders), 200);
      await expectStatus('the same delivery again (a replay)', post(url, replayBody, replayHeaders), 409);
      // 6.
      const role = await roleArn(`SlackIngressRole${c.connectorId.replace(/[^A-Za-z0-9]/g, '')}`);
      if (!role) fail(`no Slack ingress role for ${c.connectorId}`);
      else {
        await denied('slack ingress', role, 'secretsmanager:GetSecretValue', secretArn(connectorSecretNames(RES_PREFIX, c.connectorId).slackSigningSecret));
        await denied('slack ingress', role, 'secretsmanager:GetSecretValue', secretArn(connectorSecretNames(RES_PREFIX, 'deny-test-other').zoomWebhookSecret));
        await denied('slack ingress', role, 'dynamodb:PutItem', identities);
        const queueArn = `arn:aws:sqs:${REGION}:${account}:${c.queueUrl.split('/').pop()}`;
        await allowed('slack ingress', role, 'sqs:SendMessage', queueArn);
      }
    }
    if (env.ZOOM_INGRESS) {
      const c = JSON.parse(env.ZOOM_INGRESS);
      const url = `${base}/zoom/${c.connectorId}/events`;
      console.log(`zoom connector ${c.connectorId}: ${url}`);
      const event = (account = c.accountIds[0]) => JSON.stringify({ event: 'meeting.started', event_ts: Date.now(), payload: { account_id: account, object: { id: `deny-${Date.now()}` } } });
      const challenge = JSON.stringify({ event: 'endpoint.url_validation', event_ts: Date.now(), payload: { plainToken: 'denyTestPlainToken' } });
      // 7.
      await expectStatus('unsigned', post(url, event(), { 'x-zm-request-timestamp': nowSeconds() }), 403);
      await expectStatus('a bad signature', post(url, event(), { 'x-zm-request-timestamp': nowSeconds(), 'x-zm-signature': shaped() }), 403);
      const forged = await expectStatus('a forged url_validation', post(url, challenge, { 'x-zm-request-timestamp': nowSeconds(), 'x-zm-signature': v0('forger', nowSeconds(), challenge) }), 403);
      if (forged.text.includes('encryptedToken')) fail('the ingress answered a forged url_validation');
      await expectStatus('an oversized body', post(url, JSON.stringify({ pad: 'x'.repeat(c.maxBodyBytes + 1) }), { 'x-zm-request-timestamp': nowSeconds(), 'x-zm-signature': shaped() }), 413);
      await expectStatus('a query string', post(`${url}?a=b`, event(), { 'x-zm-request-timestamp': nowSeconds(), 'x-zm-signature': shaped() }), 400);
      // 8.
      let secret = null;
      try {
        secret = (await secrets.send(new GetSecretValueCommand({ SecretId: c.webhookSecret }))).SecretString || null;
      } catch (err) {
        note(`the webhook secret token could not be read (${err?.name || 'error'}); the signed rows are skipped and NOT proven`);
      }
      if (secret) {
        const signed = (b, ts = nowSeconds()) => ({ 'x-zm-request-timestamp': ts, 'x-zm-signature': v0(secret, ts, b) });
        const answer = await expectStatus('CONTROL a signed url_validation', post(url, challenge, signed(challenge)), 200);
        const expected = createHmac('sha256', secret).update('denyTestPlainToken').digest('hex');
        if (!answer.text.includes(expected)) fail('a signed url_validation was not answered with its encryptedToken');
        await expectStatus('a signed event of an undeclared account', post(url, event('DenyTestAccount'), signed(event('DenyTestAccount'))), 403);
        const once = event();
        const headers = signed(once);
        await expectStatus('CONTROL a signed event of a declared account, claimed', post(url, once, headers), 200);
        await expectStatus('the same signed event again (a replay)', post(url, once, headers), 409);
        const old = String(Number(nowSeconds()) - 600);
        await expectStatus('a signed event under a stale timestamp', post(url, event(), signed(event(), old)), 403);
      }
      // 9.
      const role = await roleArn(`ZoomIngressRole${c.connectorId.replace(/[^A-Za-z0-9]/g, '')}`);
      if (!role) fail(`no Zoom ingress role for ${c.connectorId}`);
      else {
        await denied('zoom ingress', role, 'secretsmanager:GetSecretValue', secretArn(connectorSecretNames(RES_PREFIX, 'deny-test-other').zoomWebhookSecret));
        await denied('zoom ingress', role, 'secretsmanager:GetSecretValue', secretArn(connectorSecretNames(RES_PREFIX, c.connectorId).slackSigningSecret));
        await denied('zoom ingress', role, 'dynamodb:PutItem', identities);
        await allowed('zoom ingress', role, 'secretsmanager:GetSecretValue', secretArn(c.webhookSecret));
        // 10. THE RELAY (Phase 5): it bears its classification's relay alone, never a person or another classification's relay, and
        // writes a transcript under the relay's own upload segment alone, never a member's.
        const r = c.relay;
        if (!r) fail(`the Zoom ingress of ${c.connectorId} carries no relay configuration`);
        else {
          const user = (id) => userArnFor(r.appInstanceArn, id);
          const relayId = `ae-transcriber-${r.classification}`;
          const bucket = String(r.attachmentsBucketArn).replace(/^arn:aws[a-z-]*:s3:::/, '');
          await allowed('zoom relay', role, 'chime:SendChannelMessage', user(relayId));
          await denied('zoom relay, bearing a person', role, 'chime:SendChannelMessage', user('deny-test-person'));
          await denied('zoom relay, bearing another classification\'s relay', role, 'chime:SendChannelMessage', user('ae-transcriber-deny-test-other'));
          await allowed('zoom relay', role, 's3:PutObject', `arn:aws:s3:::${bucket}/attachments/${r.classification}/deny-test-conversation/${relayId}/zoom-transcript.vtt`);
          await denied('zoom relay, a member\'s upload segment', role, 's3:PutObject', `arn:aws:s3:::${bucket}/attachments/${r.classification}/deny-test-conversation/deny-test-person/zoom-transcript.vtt`);
          await denied('zoom relay, another classification\'s uploads', role, 's3:PutObject', `arn:aws:s3:::${bucket}/attachments/deny-test-other/deny-test-conversation/${relayId}/x.vtt`);
          await denied('zoom relay, a read of an upload', role, 's3:GetObject', `arn:aws:s3:::${bucket}/attachments/${r.classification}/deny-test-conversation/${relayId}/zoom-transcript.vtt`);
          // 11. (added 2026-11-25) ITS TRANSCRIPT STEP: itself alone. A MEETING'S WATCH: its own alone.
          const fn = (name) => `arn:aws:lambda:${REGION}:${account}:function:${name}`;
          // A RELAY WITH NO TRANSCRIPT STEP NAMED is a failure, never a skipped row.
          if (!r.selfFunction) fail(`the Zoom relay of ${c.connectorId} names no transcript step (selfFunction); rows 11 are NOT proven`);
          else {
            await allowed('zoom relay hands a transcript to itself', role, 'lambda:InvokeFunction', fn(r.selfFunction));
            await denied('zoom relay, another function', role, 'lambda:InvokeFunction', fn(`${RES_PREFIX}-deny-test-other`));
          }
          const store = `arn:aws:dynamodb:${REGION}:${account}:table/${PREFIX}Conversations-ChannelContextTableDenyTest`;
          await allowed('zoom relay ends its own meeting\'s watch', role, 'dynamodb:DeleteItem', store, { 'dynamodb:LeadingKeys': `watch#ref#${r.classification}#${c.connectorId}#85012345678` });
          await denied('zoom relay, another connector\'s watch', role, 'dynamodb:DeleteItem', store, { 'dynamodb:LeadingKeys': `watch#ref#${r.classification}#deny-test-other#85012345678` });
          await denied('zoom relay, a conversation\'s row', role, 'dynamodb:DeleteItem', store, { 'dynamodb:LeadingKeys': `${r.appInstanceArn}/channel/deny-test` });
          // 12. THE ZOOM SENDER'S READ OF A CONVERSATION'S CLASSIFICATION: its key and classification alone, named.
          const logical = c.connectorId.replace(/[^A-Za-z0-9]/g, '');
          const sender = await roleArn(`ConnectorSenderRole${logical}`);
          // A CONNECTOR THAT SENDS (its sender's kill switch is in the stack) with no sender role found is a failure, never a skip.
          const sends = resources.some((x) => x.ResourceType === 'AWS::SSM::Parameter' && x.LogicalResourceId.startsWith(`ConnectorSenderKillSwitch${logical}`));
          if (sends && !sender) fail(`the zoom connector ${c.connectorId} sends but no ConnectorSenderRole${logical} was found; row 12 is NOT proven`);
          if (!sends) note(`the zoom connector ${c.connectorId} declares no sends: row 12 has no sender to check`);
          if (sender) {
            const row = { 'dynamodb:LeadingKeys': `${r.appInstanceArn}/channel/deny-test`, 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' };
            await allowed('zoom sender reads a conversation\'s classification', sender, 'dynamodb:GetItem', store, { ...row, 'dynamodb:Attributes': ['channelArn', 'classification'] });
            await denied('zoom sender, another attribute of a conversation', sender, 'dynamodb:GetItem', store, { ...row, 'dynamodb:Attributes': ['channelArn', 'participantRoles'] });
            await denied('zoom sender, a whole row', sender, 'dynamodb:GetItem', store, { 'dynamodb:LeadingKeys': `${r.appInstanceArn}/channel/deny-test` });
          }
        }
      }
    }
  }

  if (failures.length) {
    console.error(`\n${failures.length} refusal(s) did not hold`);
    process.exit(1);
  }
  console.log('\nevery refusal held');
}

main().catch((err) => { console.error(err); process.exit(2); });
