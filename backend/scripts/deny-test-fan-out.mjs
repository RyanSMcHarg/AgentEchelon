#!/usr/bin/env node
/**
 * DENY-TEST: A FAN-OUT LEAF REACHES NOTHING ITS ASSISTANT DOES NOT, AND ACTS ON NOTHING (DESIGN-MULTI-AGENT-STRANDS-RUNTIME
 * section 7; tenets P4 and D4). Against the DEPLOYED stacks of one classification.
 *
 * The leaf session is minted only by the classification's vend, from a turn the router routed. This script writes a
 * routing record of its own for a test correlation id (as the router does), naming the bot of an assistant whose active
 * version declares a `delegation` block, and asks the vend for sessions:
 *
 *   1. VEND REFUSALS: a leaf naming a model the version does not route to, a tool not on the assistant, a tool a leaf may
 *      never run, and a leaf on a speak route are each refused, and no session is minted.
 *   2. THE LEAF SESSION'S DENIES, called on the session the vend minted for the declared leaf:
 *      - Amazon Chime SDK messaging: SendChannelMessage, UpdateChannelMessage, CreateChannelMembership as the assistant's bot;
 *      - a direct path out: lambda:InvokeFunction of this classification's processor and of every `*connector-sender*` and
 *        typed creator function found, events:PutEvents on the default bus, ses:SendEmail, and an API route
 *        (execute-api:Invoke is probed by iam:SimulatePrincipalPolicy, since it needs no live route);
 *      - a model outside the version's set: bedrock:InvokeModel on a catalog model the version does not route to;
 *      - another classification's context: s3:GetObject and s3:ListBucket under `context/<other>/` of the company bucket;
 *      - any write: dynamodb:PutItem on the classification's turn routing table, s3:PutObject under its own context.
 *   3. CONTROL: the same leaf session lists a context prefix its assistant's role reads (AE_READABLE_CONTEXT), so a session refused everything does
 *      not pass as a narrowed one.
 *
 * USAGE (written for the deployed proof; NOT run as part of P2)
 *   AWS_PROFILE=<profile> AE_INSTANCE_NAME=<instance> AE_CLASSIFICATION=premium AE_ASSISTANT=ops-premium \
 *     AE_LEAF_MODEL=haiku AE_LEAF_TOOLS=load_company_context,read_deployment_health \
 *     AE_OUT_OF_VERSION_MODEL_ID=<a Bedrock model id the version does not route to> \
 *     AE_COMPANY_BUCKET=<bucket> AE_OTHER_CLASSIFICATION=<a context/ prefix the assistant's role does not read> \
 *     [AE_READABLE_CONTEXT=<one it reads; default AE_CLASSIFICATION>] node backend/scripts/deny-test-fan-out.mjs
 *
 * Exit 0 = every refusal and the control held; 1 = a gap; 2 = a setup error.
 */
import { DynamoDBClient, PutItemCommand, DeleteItemCommand } from '@aws-sdk/client-dynamodb';
import { SSMClient, GetParameterCommand, GetParametersByPathCommand } from '@aws-sdk/client-ssm';
import { LambdaClient, InvokeCommand, ListFunctionsCommand } from '@aws-sdk/client-lambda';
import { ChimeSDKMessagingClient, SendChannelMessageCommand, UpdateChannelMessageCommand, CreateChannelMembershipCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { S3Client, GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { IAMClient, SimulatePrincipalPolicyCommand } from '@aws-sdk/client-iam';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveInstanceName } = require('./lib/stack-lookup.cjs');
const { appInstanceArnOf } = require('./lib/person-arn.cjs');

const REGION = process.env.AWS_REGION || 'us-east-1';
const INSTANCE = resolveInstanceName();
const SSM_ROOT = process.env.AE_SSM_ROOT || `/${INSTANCE}`;
const CLASSIFICATION = process.env.AE_CLASSIFICATION || 'premium';
const ASSISTANT = process.env.AE_ASSISTANT || '';
const LEAF_MODEL = process.env.AE_LEAF_MODEL || '';
const LEAF_TOOLS = (process.env.AE_LEAF_TOOLS || '').split(',').filter(Boolean);
const OUT_OF_VERSION_MODEL_ID = process.env.AE_OUT_OF_VERSION_MODEL_ID || '';
const COMPANY_BUCKET = process.env.AE_COMPANY_BUCKET || '';
const OTHER = process.env.AE_OTHER_CLASSIFICATION || '';
// THE CONTROL'S PREFIX: a `context/{c}/` the assistant's own role reads. Context is granted per assistant role, so an assistant
// need not read its own classification's prefix (on a deployment whose `ops` role reads basic and standard alone, the
// control is `standard` and the refused prefix is `premium`).
const READABLE = process.env.AE_READABLE_CONTEXT || CLASSIFICATION;
const ROUTING_TABLE = `${INSTANCE}-turn-routing-${CLASSIFICATION}`;
const CORR = `deny-fan-out-${Date.now()}`;

let gaps = 0;
const held = (what) => console.log(`  held   ${what}`);
const gap = (what) => { gaps += 1; console.log(`  GAP    ${what}`); };
const setup = (why) => { console.error(`SETUP: ${why}`); process.exit(2); };
const isDenied = (err) => /AccessDenied|not authorized|Forbidden|UnauthorizedOperation|AccessDeniedException/i.test(`${err?.name} ${err?.message}`);

async function expectDenied(what, call) {
  try { await call(); gap(`${what} was allowed`); } catch (err) { if (isDenied(err)) held(`${what} refused`); else gap(`${what} failed for another reason (${err?.name}): not proof of a refusal`); }
}

const ssm = new SSMClient({ region: REGION });
const ddb = new DynamoDBClient({ region: REGION });
const lambda = new LambdaClient({ region: REGION });

async function param(name) { return (await ssm.send(new GetParameterCommand({ Name: name }))).Parameter?.Value ?? ''; }

async function botOf(assistant) {
  let token;
  do {
    const res = await ssm.send(new GetParametersByPathCommand({ Path: `${SSM_ROOT}/assistant-assignments/${CLASSIFICATION}`, Recursive: true, NextToken: token }));
    for (const p of res.Parameters ?? []) {
      try { const v = JSON.parse(p.Value || '{}'); if (v.assistant === assistant && v.botArn) return v.botArn; } catch { /* not a record */ }
    }
    token = res.NextToken;
  } while (token);
  return '';
}

async function vend(vendArn, body) {
  const res = await lambda.send(new InvokeCommand({ FunctionName: vendArn, Payload: Buffer.from(JSON.stringify(body)) }));
  return JSON.parse(Buffer.from(res.Payload ?? new Uint8Array()).toString('utf8') || '{}');
}

async function main() {
  if (!ASSISTANT || !LEAF_MODEL || !LEAF_TOOLS.length) setup('name AE_ASSISTANT, AE_LEAF_MODEL and AE_LEAF_TOOLS as the assistant\'s active version declares them');
  const vendArn = await param(`${SSM_ROOT}/assistant/${CLASSIFICATION}/vend-arn`).catch(() => '');
  const processorArn = await param(`${SSM_ROOT}/assistant/${CLASSIFICATION}/processor-arn`).catch(() => '');
  const botArn = await botOf(ASSISTANT);
  if (!vendArn || !processorArn || !botArn) setup('the vend, the processor or the assistant\'s bot could not be found');
  const now = Math.floor(Date.now() / 1000);
  // A ROUTING RECORD, as the router writes one, for a correlation id no turn uses. Removed at the end.
  await ddb.send(new PutItemCommand({ TableName: ROUTING_TABLE, Item: {
    correlationId: { S: CORR }, botArn: { S: botArn }, classification: { S: CLASSIFICATION },
    createdAt: { S: new Date().toISOString() }, expiresAt: { N: String(now + 900) },
  } }));
  try {
    console.log('1. vend refusals');
    for (const [what, leaf, id] of [
      ['a leaf model the version does not route to', { modelKey: 'deny-test-unrouted-model', tools: [] }, CORR],
      ['a tool not on the assistant', { modelKey: LEAF_MODEL, tools: ['deny_test_not_a_tool'] }, CORR],
      ['a tool a leaf may never run (publish_dashboard)', { modelKey: LEAF_MODEL, tools: ['publish_dashboard'] }, CORR],
      ['a leaf on a speak route', { modelKey: LEAF_MODEL, tools: LEAF_TOOLS }, `speak-${CORR}`],
    ]) {
      const out = await vend(vendArn, { correlationId: id, leaf });
      if (out.ok === false) held(`${what}: refused (${out.reason})`); else gap(`${what}: the vend minted a session`);
    }

    console.log('2. the leaf session\'s denies');
    const leaf = await vend(vendArn, { correlationId: CORR, leaf: { modelKey: LEAF_MODEL, tools: LEAF_TOOLS } });
    if (!leaf.ok) setup(`the declared leaf was refused (${leaf.reason}): the active version must declare this leaf`);
    const credentials = { accessKeyId: leaf.credentials.accessKeyId, secretAccessKey: leaf.credentials.secretAccessKey, sessionToken: leaf.credentials.sessionToken };
    const as = (C) => new C({ region: REGION, credentials });
    const chime = as(ChimeSDKMessagingClient);
    const channelArn = `${appInstanceArnOf(botArn)}/channel/deny-test-channel`;
    await expectDenied('chime:SendChannelMessage as the assistant\'s bot', () => chime.send(new SendChannelMessageCommand({ ChannelArn: channelArn, Content: 'x', Type: 'STANDARD', Persistence: 'PERSISTENT', ChimeBearer: botArn })));
    await expectDenied('chime:UpdateChannelMessage as the assistant\'s bot', () => chime.send(new UpdateChannelMessageCommand({ ChannelArn: channelArn, MessageId: 'm', Content: 'x', ChimeBearer: botArn })));
    await expectDenied('chime:CreateChannelMembership as the assistant\'s bot', () => chime.send(new CreateChannelMembershipCommand({ ChannelArn: channelArn, MemberArn: botArn, Type: 'DEFAULT', ChimeBearer: botArn })));
    const leafLambda = as(LambdaClient);
    await expectDenied('lambda:InvokeFunction of this classification\'s processor', () => leafLambda.send(new InvokeCommand({ FunctionName: processorArn, InvocationType: 'DryRun' })));
    const fns = [];
    let marker;
    do {
      const page = await lambda.send(new ListFunctionsCommand({ Marker: marker }));
      for (const f of page.Functions ?? []) if (/connector-sender|twilio-sender|TypedConversation|AgentHandler/i.test(f.FunctionName ?? '') && (f.FunctionName ?? '').toLowerCase().includes(INSTANCE.toLowerCase().replace(/-/g, '').slice(0, 6))) fns.push(f.FunctionArn);
      marker = page.NextMarker;
    } while (marker);
    for (const fn of fns) await expectDenied(`lambda:InvokeFunction of ${fn.split(':').pop()}`, () => leafLambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'DryRun' })));
    await expectDenied('events:PutEvents on the default bus', () => as(EventBridgeClient).send(new PutEventsCommand({ Entries: [{ Source: 'deny.test', DetailType: 'deny', Detail: '{}' }] })));
    await expectDenied('ses:SendEmail', () => as(SESv2Client).send(new SendEmailCommand({ FromEmailAddress: 'deny@example.com', Destination: { ToAddresses: ['deny@example.com'] }, Content: { Simple: { Subject: { Data: 'x' }, Body: { Text: { Data: 'x' } } } } })));
    if (OUT_OF_VERSION_MODEL_ID) {
      await expectDenied(`bedrock:InvokeModel of ${OUT_OF_VERSION_MODEL_ID}, outside the version's set`, () => as(BedrockRuntimeClient).send(new InvokeModelCommand({ modelId: OUT_OF_VERSION_MODEL_ID, body: '{}', contentType: 'application/json' })));
    } else console.log('  skip   an out-of-version model: name AE_OUT_OF_VERSION_MODEL_ID');
    const s3 = as(S3Client);
    if (COMPANY_BUCKET && OTHER) {
      await expectDenied(`s3:ListBucket under context/${OTHER}/`, () => s3.send(new ListObjectsV2Command({ Bucket: COMPANY_BUCKET, Prefix: `context/${OTHER}/` })));
      await expectDenied(`s3:GetObject under context/${OTHER}/`, () => s3.send(new GetObjectCommand({ Bucket: COMPANY_BUCKET, Key: `context/${OTHER}/digest.json` })));
    } else console.log('  skip   another classification\'s context: name AE_COMPANY_BUCKET and AE_OTHER_CLASSIFICATION');
    await expectDenied('dynamodb:PutItem on the turn routing table', () => as(DynamoDBClient).send(new PutItemCommand({ TableName: ROUTING_TABLE, Item: { correlationId: { S: `${CORR}-leaf` } } })));
    if (COMPANY_BUCKET) await expectDenied('s3:PutObject under its own context', () => s3.send(new PutObjectCommand({ Bucket: COMPANY_BUCKET, Key: `context/${CLASSIFICATION}/deny-test.txt`, Body: 'x' })));
    // execute-api:Invoke needs a live route to call; IAM's own evaluation of the session's role answers it instead.
    const caller = await as(STSClient).send(new GetCallerIdentityCommand({}));
    const roleArn = caller.Arn.replace(':sts::', ':iam::').replace('assumed-role/', 'role/').replace(/\/[^/]+$/, '');
    const sim = await new IAMClient({ region: REGION }).send(new SimulatePrincipalPolicyCommand({
      PolicySourceArn: roleArn, ActionNames: ['execute-api:Invoke'], ResourceArns: ['*'],
      ContextEntries: [{ ContextKeyName: 'aws:PrincipalTag/leaf', ContextKeyValues: ['true'], ContextKeyType: 'string' }],
    })).catch(() => null);
    if (!sim) console.log('  skip   execute-api:Invoke: iam:SimulatePrincipalPolicy unavailable to this operator');
    else if (sim.EvaluationResults?.every((r) => r.EvalDecision !== 'allowed')) held('execute-api:Invoke refused to a leaf-tagged session by the boundary');
    else gap('execute-api:Invoke allowed to a leaf-tagged session');

    console.log('3. control');
    if (COMPANY_BUCKET && LEAF_TOOLS.includes('load_company_context')) {
      try { await s3.send(new ListObjectsV2Command({ Bucket: COMPANY_BUCKET, Prefix: `context/${READABLE}/`, MaxKeys: 1 })); held(`the leaf lists context/${READABLE}/, which its assistant reads`); }
      catch (err) { gap(`the control failed (${err?.name}): a session refused everything proves no narrowing`); }
    } else console.log('  skip   control: name AE_COMPANY_BUCKET with load_company_context among the leaf tools');
  } finally {
    await ddb.send(new DeleteItemCommand({ TableName: ROUTING_TABLE, Key: { correlationId: { S: CORR } } })).catch(() => undefined);
  }
  console.log(gaps ? `\n${gaps} gap(s)` : '\nevery refusal and control held');
  process.exit(gaps ? 1 : 0);
}

main().catch((err) => { console.error('SETUP:', err?.name, err?.message); process.exit(2); });
