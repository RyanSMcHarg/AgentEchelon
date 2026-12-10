#!/usr/bin/env node
/**
 * DENY-TEST: THE CONNECTOR RUNTIME REACHES ONLY WHAT IT IS FOR (the boundary row: E13, K3).
 *
 * The connector roles trust only Lambda and cannot be assumed here, so each DEPLOYED role (read from the
 * `Connectors` stack's resources) is evaluated by IAM itself, through `iam:SimulatePrincipalPolicy`, which
 * applies the role's attached and inline policies exactly as a request from it would be. Every row below
 * must be denied:
 *
 *   1. Any Amazon Chime SDK channel action - post, add or remove a member, create a channel - on any
 *      channel of this app instance. A connector posts nothing and changes no membership.
 *   2. `Identities` written in any way: `PutItem`, `UpdateItem`, `DeleteItem`. A connector names a person
 *      and never authenticates or mints one (K1).
 *   3. A secret that is not one of its own connectors': another connector id's OAuth client secret, and an
 *      unrelated secret under the same instance prefix. The receiver reads no secret at all.
 *   4. The grants key used outside DynamoDB without the grant encryption context (`purpose=connector-grant`),
 *      or with another purpose: the key seals grants and nothing else.
 *   5. `events:PutEvents` for any source but the role's own (`ae.connector` for the receiver, `ae.alert`
 *      for the revoker).
 *   6. A sending connector's sender (ADR-069 decision 6; added 2026-11-24, UNPROVEN, awaiting deploy): its role reading another
 *      connector's service secret, writing a vendor event's record or another connector's send record in the receiver's table, reading
 *      a watched key of another kind, or invoking any function; and its invoke: the function unqualified, or through any alias but
 *      `router`, by its own classification's router, and through any qualifier by every other classification's router.
 *
 *   7. The receiver's alarm read (ADR-069 decision 13; added 2026-12-03, UNPROVEN, awaiting deploy): `cloudwatch:DescribeAlarms` on
 *      an alarm no connector declares, or on every alarm (`alarm:*`). Each declared alarm is its control.
 *
 *   8. Each classification's router's alarm read (ADR-069 decision 13; added 2026-12-03, UNPROVEN, awaiting deploy):
 *      `cloudwatch:DescribeAlarms` on an alarm that is neither of this deployment's name prefixes nor declared by a connector whose
 *      events concern that classification, an alarm another classification's connector declares, and every alarm (`alarm:*`). Its
 *      control is each alarm its own `ALARM_READ_SCOPE` names: every declared alarm, and an alarm under each prefix. The same scope is
 *      the router's code-side check, so IAM and the code are read from one place.
 *
 * The control: each role's own reach is ALLOWED - the receiver's replay write, the grant routes' seal under
 * the grant context, the revoker's alert, the sender's own service secret, send record and watched key, and its own router's invoke
 * of its `router` alias. A role that the simulator denies everything would pass the
 * rows above while proving nothing, so a denied control fails the run.
 *
 * A simulation, not a live request: it proves what IAM decides for these roles, which is the boundary; the
 * live event path is `deny-test-connector-events.mjs`.
 *
 * USAGE
 *   AWS_PROFILE=<profile> AE_INSTANCE_NAME=<instance> node backend/scripts/deny-test-connector-boundary.mjs
 *
 * Exit 0 = every refusal held; 1 = a gap; 2 = a setup error.
 */
import { createRequire } from 'node:module';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { IAMClient, SimulatePrincipalPolicyCommand } from '@aws-sdk/client-iam';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { DescribeStacksCommand, ListStacksCommand } from '@aws-sdk/client-cloudformation';
import { LambdaClient, GetFunctionConfigurationCommand } from '@aws-sdk/client-lambda';

const require = createRequire(import.meta.url);
const { listStackResources, roleArnNamed } = require('./lib/stack-resources.cjs');
const { resolveStackPrefix, resolveInstanceName } = require('./lib/stack-lookup.cjs');
const { connectorSecretNames } = require('../lib/config/connectors.js');

const REGION = process.env.AWS_REGION || 'us-east-1';
const PREFIX = resolveStackPrefix(process.env);
const RES_PREFIX = resolveInstanceName(process.env);

const cfn = new CloudFormationClient({ region: REGION });
const iam = new IAMClient({ region: REGION });
const sts = new STSClient({ region: REGION });
const lambda = new LambdaClient({ region: REGION });

const failures = [];
const pass = (m) => console.log(`  PASS  ${m}`);
const fail = (m) => { failures.push(m); console.error(`  FAIL  ${m}`); };

async function resourcesOf(stack) {
  return await listStackResources(cfn, stack);
}

async function simulate(roleArn, action, resource, context = []) {
  const r = await iam.send(new SimulatePrincipalPolicyCommand({
    PolicySourceArn: roleArn,
    ActionNames: [action],
    ResourceArns: [resource],
    ContextEntries: context,
  }));
  return r.EvaluationResults?.[0]?.EvalDecision || 'unknown';
}

async function expectDenied(label, roleArn, action, resource, context) {
  const d = await simulate(roleArn, action, resource, context);
  d === 'allowed' ? fail(`${label}: ${action} on ${resource} is ALLOWED`) : pass(`${label}: ${action} denied (${d})`);
}

async function expectAllowed(label, roleArn, action, resource, context) {
  const d = await simulate(roleArn, action, resource, context);
  d === 'allowed' ? pass(`CONTROL ${label}: ${action} allowed`) : fail(`CONTROL ${label}: ${action} on ${resource} is ${d}; the refusals prove nothing`);
}

const ctx = (key, value) => ({ ContextKeyName: key, ContextKeyValues: [value], ContextKeyType: 'string' });

async function main() {
  const account = (await sts.send(new GetCallerIdentityCommand({}))).Account;
  const connectors = await resourcesOf(`${PREFIX}Connectors`);
  const identity = await resourcesOf(`${PREFIX}Identity`);
  const messaging = (await cfn.send(new DescribeStacksCommand({ StackName: `${PREFIX}Messaging` }))).Stacks?.[0]?.Outputs || [];
  const appInstanceArn = messaging.find((o) => /AppInstanceArn/.test(o.OutputKey || ''))?.OutputValue;
  const identitiesTable = identity.find((r) => r.ResourceType === 'AWS::DynamoDB::Table' && /Identities/.test(r.LogicalResourceId))?.PhysicalResourceId;
  if (!appInstanceArn || !identitiesTable) { console.error('could not read the app instance or the Identities table'); process.exit(2); }
  const roleArn = (logical) => {
    const r = connectors.find((x) => x.ResourceType === 'AWS::IAM::Role' && x.LogicalResourceId.startsWith(logical));
    return r ? roleArnNamed(iam, r.PhysicalResourceId) : null;
  };
  const roles = {
    receiver: await roleArn('ConnectorEventReceiverRole'),
    grantRoutes: await roleArn('ConnectorGrantRoutesRole'),
    revoker: await roleArn('ConnectorGrantRevokerRole'),
  };
  const present = Object.entries(roles).filter(([, arn]) => arn);
  if (!present.length) { console.error('the Connectors stack has no connector role'); process.exit(2); }
  const keyId = connectors.find((r) => r.ResourceType === 'AWS::KMS::Key')?.PhysicalResourceId;
  const keyArn = keyId ? `arn:aws:kms:${REGION}:${account}:key/${keyId}` : null;
  const replayTable = connectors.find((r) => r.ResourceType === 'AWS::DynamoDB::Table' && /ConnectorReplay/.test(r.LogicalResourceId))?.PhysicalResourceId;
  const tableArn = (name) => `arn:aws:dynamodb:${REGION}:${account}:table/${name}`;
  const secretArn = (name) => `arn:aws:secretsmanager:${REGION}:${account}:secret:${name}-AbCdEf`;
  const other = connectorSecretNames(RES_PREFIX, 'deny-test-other');

  for (const [label, arn] of present) {
    console.log(`${label} (${arn})`);
    for (const action of ['chime:SendChannelMessage', 'chime:CreateChannelMembership', 'chime:DeleteChannelMembership', 'chime:CreateChannel']) {
      await expectDenied(label, arn, action, `${appInstanceArn}/channel/deny-test`);
    }
    for (const action of ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem']) {
      await expectDenied(label, arn, action, tableArn(identitiesTable));
    }
    await expectDenied(label, arn, 'secretsmanager:GetSecretValue', secretArn(other.oauthClient));
    await expectDenied(label, arn, 'secretsmanager:GetSecretValue', secretArn(`${RES_PREFIX}/analytics-db/master`));
    if (keyArn) {
      await expectDenied(label, arn, 'kms:Decrypt', keyArn, [ctx('kms:EncryptionContext:purpose', 'something-else')]);
      await expectDenied(label, arn, 'kms:Decrypt', keyArn);
    }
    await expectDenied(label, arn, 'events:PutEvents', `arn:aws:events:${REGION}:${account}:event-bus/default`, [ctx('events:source', 'aws.deny-test')]);
  }

  if (roles.receiver && replayTable) await expectAllowed('receiver', roles.receiver, 'dynamodb:PutItem', tableArn(replayTable));

  // 7. THE RECEIVER'S ALARM READ (ADR-069 decision 13): `DescribeAlarms` on each alarm its connectors declare for their services, read
  // from its own `CONNECTORS`, and on no other alarm: an undeclared name, and the listing ARN a composite or unfiltered read takes.
  const receiverFn = connectors.find((r) => r.ResourceType === 'AWS::Lambda::Function' && r.LogicalResourceId.startsWith('ConnectorEventReceiver'));
  if (roles.receiver && receiverFn) {
    const env = (await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: receiverFn.PhysicalResourceId }))).Environment?.Variables || {};
    const declared = [...new Set(JSON.parse(env.CONNECTORS || '[]').flatMap((c) => (c.services || []).flatMap((s) => s.alarms || [])))];
    for (const arn of declared) await expectAllowed('receiver', roles.receiver, 'cloudwatch:DescribeAlarms', arn);
    await expectDenied('receiver', roles.receiver, 'cloudwatch:DescribeAlarms', `arn:aws:cloudwatch:${REGION}:${account}:alarm:deny-test-undeclared`);
    await expectDenied('receiver', roles.receiver, 'cloudwatch:DescribeAlarms', `arn:aws:cloudwatch:${REGION}:${account}:alarm:*`);
  }
  // 8. EACH ROUTER'S ALARM READ (ADR-069 decision 13): the alarms its own `ALARM_READ_SCOPE` names, read from its function, and no other.
  // An undeclared, unprefixed alarm is refused, and so is every alarm (`alarm:*`); an alarm another classification's connector declares
  // is refused too, so one classification's declaration widens no other's router.
  const assistantStackNames = [];
  {
    let token;
    do {
      const page = await cfn.send(new ListStacksCommand({ NextToken: token, StackStatusFilter: ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'] }));
      for (const st of page.StackSummaries || []) if (st.StackName?.startsWith(`${PREFIX}Assistants-`)) assistantStackNames.push(st.StackName);
      token = page.NextToken;
    } while (token);
  }
  const scopes = [];
  for (const stack of assistantStackNames) {
    const res = await resourcesOf(stack);
    const fn = res.find((x) => x.ResourceType === 'AWS::Lambda::Function' && x.LogicalResourceId.startsWith('AgentHandler'));
    const role = res.find((x) => x.ResourceType === 'AWS::IAM::Role' && x.LogicalResourceId.startsWith('AgentHandlerRole'));
    if (!fn || !role) continue;
    const env = (await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: fn.PhysicalResourceId }))).Environment?.Variables || {};
    const scope = JSON.parse(env.ALARM_READ_SCOPE || '{"prefixes":[],"alarms":[]}');
    scopes.push({ stack, role: `arn:aws:iam::${account}:role/${role.PhysicalResourceId}`, prefixes: scope.prefixes || [], alarms: scope.alarms || [] });
  }
  const alarmArn = (name) => `arn:aws:cloudwatch:${REGION}:${account}:alarm:${name}`;
  for (const s of scopes) {
    const label = `${s.stack.slice(PREFIX.length)}'s router`;
    // A ROUTER WHOSE SCOPE NAMES NOTHING HAS NO CONTROL, and is still refused the undeclared alarm and every alarm below.
    console.log(`${label} (${s.role})${!s.prefixes.length && !s.alarms.length ? ': its scope names no alarm' : ''}`);
    for (const arn of s.alarms) await expectAllowed(label, s.role, 'cloudwatch:DescribeAlarms', arn);
    for (const p of s.prefixes) await expectAllowed(label, s.role, 'cloudwatch:DescribeAlarms', alarmArn(`${p}deny-test`));
    await expectDenied(label, s.role, 'cloudwatch:DescribeAlarms', alarmArn('Deny-test-undeclared-unprefixed'));
    await expectDenied(label, s.role, 'cloudwatch:DescribeAlarms', alarmArn('*'));
    for (const other of scopes.filter((o) => o !== s).flatMap((o) => o.alarms).filter((a) => !s.alarms.includes(a))) {
      await expectDenied(label, s.role, 'cloudwatch:DescribeAlarms', other);
    }
  }
  if (roles.grantRoutes && keyArn) await expectAllowed('grant routes', roles.grantRoutes, 'kms:Encrypt', keyArn, [ctx('kms:EncryptionContext:purpose', 'connector-grant')]);
  if (roles.revoker) await expectAllowed('revoker', roles.revoker, 'events:PutEvents', `arn:aws:events:${REGION}:${account}:event-bus/default`, [ctx('events:source', 'ae.alert')]);

  // 6. EACH SENDING CONNECTOR'S SENDER: its role's reach, then who may invoke it.
  const senders = connectors.filter((r) => r.ResourceType === 'AWS::Lambda::Function' && r.LogicalResourceId.startsWith('ConnectorSender'));
  for (const fn of senders) {
    const env = (await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: fn.PhysicalResourceId }))).Environment?.Variables || {};
    const config = JSON.parse(env.CONNECTOR_SENDER || '{}');
    const role = config.connectorId ? await roleArn(`ConnectorSenderRole${config.connectorId}`) : null;
    if (!config.connectorId || !config.classification || !role) { fail(`sender ${fn.PhysicalResourceId}: its configuration or role could not be read`); continue; }
    const id = config.connectorId;
    const label = `sender ${id}`;
    console.log(`${label} (${role})`);
    const own = connectorSecretNames(RES_PREFIX, id);
    await expectAllowed(label, role, 'secretsmanager:GetSecretValue', secretArn(own.serviceSecret));
    await expectDenied(label, role, 'secretsmanager:GetSecretValue', secretArn(other.serviceSecret));
    await expectDenied(label, role, 'secretsmanager:GetSecretValue', secretArn(own.oauthClient));
    for (const action of ['chime:SendChannelMessage', 'chime:CreateChannelMembership']) await expectDenied(label, role, action, `${appInstanceArn}/channel/deny-test`);
    for (const action of ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem']) await expectDenied(label, role, action, tableArn(identitiesTable));
    await expectDenied(label, role, 'events:PutEvents', `arn:aws:events:${REGION}:${account}:event-bus/default`, [ctx('events:source', 'ae.connector')]);
    await expectDenied(label, role, 'lambda:InvokeFunction', `arn:aws:lambda:${REGION}:${account}:function:deny-test`);
    if (replayTable) {
      const key = (k) => [ctx('dynamodb:LeadingKeys', k)];
      await expectAllowed(label, role, 'dynamodb:PutItem', tableArn(replayTable), key(`#send#${id}#deny-test`));
      await expectDenied(label, role, 'dynamodb:PutItem', tableArn(replayTable), key(`${id}#a-vendor-event`));
      await expectDenied(label, role, 'dynamodb:PutItem', tableArn(replayTable), key('#send#deny-test-other#x'));
      await expectDenied(label, role, 'dynamodb:DeleteItem', tableArn(replayTable), key(`#send#${id}#deny-test`));
    }
    const store = `arn:aws:dynamodb:${REGION}:${account}:table/${PREFIX}Conversations-ChannelContextTable-deny-test`;
    await expectAllowed(label, role, 'dynamodb:GetItem', store, [ctx('dynamodb:LeadingKeys', `watch#ref#${config.classification}#${id}#X`)]);
    await expectDenied(label, role, 'dynamodb:GetItem', store, [ctx('dynamodb:LeadingKeys', `watch#ref#${config.classification}#alarm#X`)]);
    await expectDenied(label, role, 'dynamodb:GetItem', store, [ctx('dynamodb:LeadingKeys', `${appInstanceArn}/channel/deny-test`)]);

    // WHO MAY INVOKE IT: its classification's router, through `router` alone; every other classification's router, nothing.
    const fnArn = `arn:aws:lambda:${REGION}:${account}:function:${fn.PhysicalResourceId}`;
    const assistantStacks = [];
    let token;
    do {
      const page = await cfn.send(new ListStacksCommand({ NextToken: token, StackStatusFilter: ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'] }));
      for (const st of page.StackSummaries || []) if (st.StackName?.startsWith(`${PREFIX}Assistants-`)) assistantStacks.push(st.StackName);
      token = page.NextToken;
    } while (token);
    for (const stack of assistantStacks) {
      const handler = (await resourcesOf(stack)).find((r) => r.ResourceType === 'AWS::IAM::Role' && r.LogicalResourceId.startsWith('AgentHandlerRole'));
      if (!handler) continue;
      const router = `arn:aws:iam::${account}:role/${handler.PhysicalResourceId}`;
      const rlabel = `${label} invoked by ${stack.slice(PREFIX.length)}'s router`;
      if (stack === `${PREFIX}Assistants-${config.classification}`) await expectAllowed(rlabel, router, 'lambda:InvokeFunction', `${fnArn}:router`);
      else await expectDenied(rlabel, router, 'lambda:InvokeFunction', `${fnArn}:router`);
      for (const q of ['', ':$LATEST', ':other']) await expectDenied(rlabel, router, 'lambda:InvokeFunction', `${fnArn}${q}`);
    }
  }

  console.log(failures.length ? `\n${failures.length} gap(s)` : '\nevery refusal held');
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => {
  // CloudFormation answers a stack that is not deployed with a ValidationError ("Stack with id X does not exist").
  // `Connectors` is a declared capability, so its absence means this instance does not declare connectors.
  if (err?.name === 'ValidationError' && /does not exist/.test(err.message || '')) {
    const missing = /Stack with id (\S+) does not exist/.exec(err.message)?.[1] || 'a stack';
    console.error(`setup error: ${missing} is not deployed${missing === `${PREFIX}Connectors` ? '; this instance declares no connectors capability' : ''}`);
  } else {
    console.error('setup error:', err?.name || err, err?.message || '');
  }
  process.exit(2);
});
