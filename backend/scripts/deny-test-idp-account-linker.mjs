#!/usr/bin/env node
/**
 * DENY-TEST: THE IDENTITY PROVIDER'S ACCOUNT LINKER WRITES ONLY ITS DECLARED CONNECTORS' ROWS, READS ONLY ITS ISSUERS' API CLIENTS, AND
 * IS REACHED ONLY BY ITS ISSUERS' RULES (SPEC-CONNECTORS, "Linking from the identity provider's assignment", controls I1 to I7).
 *
 * Against the DEPLOYED `Identity` stack. The provisioning and its connectors are read from the deployed linker's own configuration
 * (`IDP_PROVISIONING`, `CONNECTORS`), so an issuer or a connector declared later is covered without an edit here.
 *
 *   1. THE ROLE IS BOUNDED: the linker's role carries a permissions boundary.
 *   2. NEVER A SIGN-IN: a put, update or delete of an `Identities` row under each provisioning issuer's namespace and the deployment's,
 *      an offboarded marker, and a write naming no key, are denied (`iam:SimulatePrincipalPolicy`, with `dynamodb:LeadingKeys`).
 *   3. NEVER ANOTHER CONNECTOR'S ROW: a put of a connector-shaped row no provisioned connector owns is denied, and an update of its
 *      own row is denied.
 *   3b. NO SCAN, AND ITS CONNECTORS' NAMESPACES ALONE: a Scan of `Identities` and of each of its indexes is denied; a Query of the
 *      `byIssuer` index for a provisioning issuer's namespace (its sign-in rows), another connector's or no key is denied; a Query of
 *      `byIssuer` for each provisioned connector's namespace, the key and person alone, is allowed (CONTROL).
 *   4. NOTHING BEYOND ITS REACH: no Amazon Chime SDK send, no KMS, no other function, no event of another source, no other secret
 *      (another issuer's API client, a connector's OAuth client, the database's).
 *   5. CONTROL, for each provisioned connector: a put and a delete of `<connector id>|<user id>` are allowed; for each issuer, its own
 *      row is readable and its API client secret may be read; `ae.alert` may be put on the default bus.
 *   6. REACHED BY ITS RULES ALONE: the function's resource policy admits `events.amazonaws.com` alone, each statement conditioned on a
 *      rule's ARN, and each rule is on its issuer's declared partner event bus with the declared source.
 *
 * Built 2026-11-25, never run: UNPROVEN, awaiting deploy. Nothing is linked and the identity provider is not called.
 *
 * USAGE
 *   AWS_PROFILE=<profile> AE_INSTANCE_NAME=<instance> node backend/scripts/deny-test-idp-account-linker.mjs
 *
 * Needs the backend built (`npm run build`). Exit 0 = every refusal held; 1 = a gap; 2 = a setup error.
 */
import { createRequire } from 'node:module';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { IAMClient, GetRoleCommand, SimulatePrincipalPolicyCommand } from '@aws-sdk/client-iam';
import { LambdaClient, GetFunctionConfigurationCommand, GetPolicyCommand } from '@aws-sdk/client-lambda';
import { EventBridgeClient, ListRuleNamesByTargetCommand, DescribeRuleCommand } from '@aws-sdk/client-eventbridge';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';

const require = createRequire(import.meta.url);
const { listStackResources, roleArnNamed } = require('./lib/stack-resources.cjs');
const { resolveStackPrefix, resolveInstanceName } = require('./lib/stack-lookup.cjs');
const { connectorSecretNames } = require('../lib/config/connectors.js');
const { idpApiClientSecretName, idpAccountLinkerFunctionName } = require('../lib/config/idp-provisioning.js');

const REGION = process.env.AWS_REGION || 'us-east-1';
const PREFIX = resolveStackPrefix(process.env);
const RES_PREFIX = resolveInstanceName(process.env);
const cfn = new CloudFormationClient({ region: REGION });
const iam = new IAMClient({ region: REGION });
const lambda = new LambdaClient({ region: REGION });
const eventbridge = new EventBridgeClient({ region: REGION });
const sts = new STSClient({ region: REGION });

const failures = [];
const pass = (m) => console.log(`  PASS  ${m}`);
const fail = (m) => { failures.push(m); console.error(`  FAIL  ${m}`); };
const ctx = (key, value) => ({ ContextKeyName: key, ContextKeyValues: [value], ContextKeyType: 'string' });

async function decision(roleArn, action, resource, context = []) {
  const r = await iam.send(new SimulatePrincipalPolicyCommand({ PolicySourceArn: roleArn, ActionNames: [action], ResourceArns: [resource], ContextEntries: context }));
  return r.EvaluationResults?.[0]?.EvalDecision || 'unknown';
}
async function denied(label, roleArn, action, resource, context) {
  const d = await decision(roleArn, action, resource, context);
  d === 'allowed' ? fail(`${label}: ${action} is ALLOWED`) : pass(`${label}: ${action} denied (${d})`);
}
async function allowed(label, roleArn, action, resource, context) {
  const d = await decision(roleArn, action, resource, context);
  d === 'allowed' ? pass(`CONTROL ${label}: ${action} allowed`) : fail(`CONTROL ${label}: ${action} is ${d}; the refusals prove nothing`);
}

async function main() {
  const account = (await sts.send(new GetCallerIdentityCommand({}))).Account;
  const identity = await listStackResources(cfn, `${PREFIX}Identity`);
  const find = (type, logical) => identity.find((r) => r.ResourceType === type && logical.test(r.LogicalResourceId))?.PhysicalResourceId;
  const roleName = find('AWS::IAM::Role', /^IdpAccountLinkerRole/);
  const identitiesTable = find('AWS::DynamoDB::Table', /^IdentitiesTable/);
  const fnName = idpAccountLinkerFunctionName(RES_PREFIX);
  if (!roleName || !identitiesTable) {
    console.error('the Identity stack has no identity provider linker: no issuer declares accountProvisioning that a connector names, or this build is not deployed');
    process.exit(2);
  }
  const roleArn = await roleArnNamed(iam, roleName);
  const table = `arn:aws:dynamodb:${REGION}:${account}:table/${identitiesTable}`;
  const config = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: fnName }));
  const env = config.Environment?.Variables || {};
  const provisioning = JSON.parse(env.IDP_PROVISIONING || '[]');
  const connectors = JSON.parse(env.CONNECTORS || '[]');
  console.log(`linker role ${roleArn}; issuers: ${provisioning.map((p) => p.issuerId).join(', ')}; connectors: ${connectors.map((c) => c.id).join(', ')}`);

  // 1.
  (await iam.send(new GetRoleCommand({ RoleName: roleName }))).Role?.PermissionsBoundary?.PermissionsBoundaryArn
    ? pass('the role carries a permissions boundary') : fail('the linker role carries no permissions boundary');
  // 2.
  for (const issuer of [...new Set([...provisioning.map((p) => p.issuerId), 'deployment'])]) {
    for (const action of ['dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:UpdateItem']) {
      await denied(`a sign-in row of ${issuer}`, roleArn, action, table, [ctx('dynamodb:LeadingKeys', `${issuer}|00udenytest0000000000`)]);
    }
  }
  await denied('an offboarded marker', roleArn, 'dynamodb:PutItem', table, [ctx('dynamodb:LeadingKeys', `revoked#${connectors[0]?.id || 'pagerduty'}#deny-test`)]);
  await denied('a write naming no key', roleArn, 'dynamodb:PutItem', table);
  // 3.
  await denied('a row of a connector it does not provision', roleArn, 'dynamodb:PutItem', table, [ctx('dynamodb:LeadingKeys', 'deny-test-other|PDENYTEST')]);
  for (const c of connectors) await denied(`an update of ${c.id}'s row`, roleArn, 'dynamodb:UpdateItem', table, [ctx('dynamodb:LeadingKeys', `${c.id}|PDENYTEST`)]);
  // 3b. NO SCAN, AND A NAMESPACE'S ROWS BY `byIssuer` FOR ITS PROVISIONED CONNECTORS ALONE.
  const byIssuer = `${table}/index/byIssuer`;
  // THE KEYS AND THE PERSON, as the catch-up's Query asks for them: the table's key, the index's own key `issuer`, and `personArn`.
  const keyAndPerson = [ctx('dynamodb:Select', 'SPECIFIC_ATTRIBUTES'), { ContextKeyName: 'dynamodb:Attributes', ContextKeyValues: ['issuerSubject', 'issuer', 'personArn'], ContextKeyType: 'stringList' }];
  for (const r of [table, byIssuer, `${table}/index/byPerson`]) await denied(`a Scan of ${r.split('/').slice(-1)[0]}`, roleArn, 'dynamodb:Scan', r, keyAndPerson);
  for (const p of provisioning) await denied(`the sign-in rows of ${p.issuerId} by byIssuer`, roleArn, 'dynamodb:Query', byIssuer, [ctx('dynamodb:LeadingKeys', p.issuerId), ...keyAndPerson]);
  await denied('the rows of a connector it does not provision, by byIssuer', roleArn, 'dynamodb:Query', byIssuer, [ctx('dynamodb:LeadingKeys', 'deny-test-other'), ...keyAndPerson]);
  await denied('a byIssuer query naming no key', roleArn, 'dynamodb:Query', byIssuer, keyAndPerson);
  for (const c of connectors) await allowed(`${c.id}'s rows by byIssuer, the keys and person alone`, roleArn, 'dynamodb:Query', byIssuer, [ctx('dynamodb:LeadingKeys', c.id), ...keyAndPerson]);
  // 4.
  await denied('a conversation', roleArn, 'chime:SendChannelMessage', `arn:aws:chime:${REGION}:${account}:app-instance/deny-test/channel/deny-test`);
  await denied('a key', roleArn, 'kms:Decrypt', `arn:aws:kms:${REGION}:${account}:key/deny-test`);
  await denied('another function', roleArn, 'lambda:InvokeFunction', `arn:aws:lambda:${REGION}:${account}:function:deny-test`);
  // THE MAIL HAND-OFF (`HandsTheEmailToNotifications`): the transactional mail function by its fixed name, and only where it is
  // deployed; any other function, and an alias of the mail function, refused.
  {
    const mail = `${PREFIX}Notifications-TransactionalMail`;
    const mailArn = `arn:aws:lambda:${REGION}:${account}:function:${mail}`;
    const deployed = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: mail })).then(() => true, () => false);
    if (deployed) {
      await allowed('the transactional mail hand-off', roleArn, 'lambda:InvokeFunction', mailArn);
      await denied('an alias of the mail function', roleArn, 'lambda:InvokeFunction', `${mailArn}:deny-test`);
    } else {
      await denied('the mail function, where notifications is not deployed', roleArn, 'lambda:InvokeFunction', mailArn);
    }
  }
  await denied('a connector fact', roleArn, 'events:PutEvents', `arn:aws:events:${REGION}:${account}:event-bus/default`, [ctx('events:source', 'ae.connector')]);
  await denied('another issuer\'s API client', roleArn, 'secretsmanager:GetSecretValue', `arn:aws:secretsmanager:${REGION}:${account}:secret:${idpApiClientSecretName(RES_PREFIX, 'deny-test-other')}-AbCdEf`);
  await denied('a connector\'s OAuth client', roleArn, 'secretsmanager:GetSecretValue', `arn:aws:secretsmanager:${REGION}:${account}:secret:${connectorSecretNames(RES_PREFIX, connectors[0]?.id || 'pagerduty').oauthClient}-AbCdEf`);
  await denied('the database secret', roleArn, 'secretsmanager:GetSecretValue', `arn:aws:secretsmanager:${REGION}:${account}:secret:${RES_PREFIX}/analytics-db/master-AbCdEf`);
  // 5.
  for (const c of connectors) {
    await allowed(`${c.id}'s own row`, roleArn, 'dynamodb:PutItem', table, [ctx('dynamodb:LeadingKeys', `${c.id}|PDENYTEST`)]);
    await allowed(`${c.id}'s own row`, roleArn, 'dynamodb:DeleteItem', table, [ctx('dynamodb:LeadingKeys', `${c.id}|PDENYTEST`)]);
  }
  for (const p of provisioning) {
    await allowed(`${p.issuerId}'s row of a user`, roleArn, 'dynamodb:GetItem', table, [ctx('dynamodb:LeadingKeys', `${p.issuerId}|00udenytest0000000000`)]);
    await allowed(`${p.issuerId}'s API client`, roleArn, 'secretsmanager:GetSecretValue', `arn:aws:secretsmanager:${REGION}:${account}:secret:${idpApiClientSecretName(RES_PREFIX, p.issuerId)}-AbCdEf`);
  }
  await allowed('an admin notice', roleArn, 'events:PutEvents', `arn:aws:events:${REGION}:${account}:event-bus/default`, [ctx('events:source', 'ae.alert')]);
  // 5b. ONE LINK OF A CONNECTOR AT A TIME PER PERSON: the hold a person's own link claims, put for its provisioned connectors alone.
  if (env.LINK_STATE_TABLE) {
    const holds = `arn:aws:dynamodb:${REGION}:${account}:table/${env.LINK_STATE_TABLE}`;
    for (const c of connectors) await allowed(`${c.id}'s link hold for a person`, roleArn, 'dynamodb:PutItem', holds, [ctx('dynamodb:LeadingKeys', `link-hold#${c.id}#deny-test-person`)]);
    await denied('the link hold of a connector it does not provision', roleArn, 'dynamodb:PutItem', holds, [ctx('dynamodb:LeadingKeys', 'link-hold#deny-test-other#deny-test-person')]);
    await denied('a link state of another family (a pending link, an offer)', roleArn, 'dynamodb:PutItem', holds, [ctx('dynamodb:LeadingKeys', 'vendor-offer#deny-test')]);
    await denied('a delete of a link hold', roleArn, 'dynamodb:DeleteItem', holds, [ctx('dynamodb:LeadingKeys', `link-hold#${connectors[0]?.id || 'pagerduty'}#deny-test-person`)]);
    await denied('a read of the link state', roleArn, 'dynamodb:GetItem', holds, [ctx('dynamodb:LeadingKeys', `link-hold#${connectors[0]?.id || 'pagerduty'}#deny-test-person`)]);
  } else console.log('  NOTE  no person links their own accounts here: the linker holds no link state table');
  // 6.
  const policy = JSON.parse((await lambda.send(new GetPolicyCommand({ FunctionName: fnName }))).Policy || '{"Statement":[]}');
  for (const s of policy.Statement || []) {
    const principal = s.Principal?.Service;
    const source = s.Condition?.ArnLike?.['AWS:SourceArn'];
    principal === 'events.amazonaws.com' && typeof source === 'string' && source.includes(':rule/')
      ? pass(`the resource policy statement ${s.Sid} admits one rule (${source})`) : fail(`the resource policy statement ${s.Sid} admits ${JSON.stringify(s.Principal)} without a rule's ARN`);
  }
  for (const p of provisioning) {
    const names = (await eventbridge.send(new ListRuleNamesByTargetCommand({ TargetArn: config.FunctionArn, EventBusName: p.eventSource }))).RuleNames || [];
    if (!names.length) { fail(`no rule on ${p.eventSource} targets the linker`); continue; }
    for (const name of names) {
      const rule = await eventbridge.send(new DescribeRuleCommand({ Name: name, EventBusName: p.eventSource }));
      const pattern = JSON.parse(rule.EventPattern || '{}');
      JSON.stringify(pattern.source) === JSON.stringify([p.eventSource]) ? pass(`rule ${name} matches ${p.eventSource} alone`) : fail(`rule ${name} matches ${JSON.stringify(pattern.source)}`);
    }
  }

  console.log(failures.length ? `\n${failures.length} refusal(s) did not hold` : '\nevery refusal held');
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => { console.error(err?.name || 'error', err?.message || ''); process.exit(2); });
