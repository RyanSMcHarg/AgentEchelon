#!/usr/bin/env node
/**
 * DENY-TEST: AN EMAIL REPLY IS POSTED ONLY INTO A CONVERSATION OF ITS OWN CLASSIFICATION (DESIGN-CONNECTOR-PERSON-MESSAGES section 2,
 * tenets D3 and D12).
 *
 * The email-reply poster's own role sends nothing; each reply is posted on a session of the reply poster role of the conversation's
 * classification (`EmailReplyRelayPoster-<classification>`, `notification-stack.ts`). Those roles trust only the poster's role and
 * cannot be assumed here, so each DEPLOYED role (read from the `Notifications` stack's resources) is evaluated by IAM itself,
 * through `iam:SimulatePrincipalPolicy`, with the conversation's `classification` tag as the request's resource tag. Every row
 * below must be denied:
 *
 *   1. A post or a membership read into a conversation tagged with another classification.
 *   2. A post bearing another classification's relay, or a person.
 *   3. The poster's own role posting anything at all.
 *
 * The control: each role's post into its own classification's conversation, bearing its own relay, is ALLOWED. A role the
 * simulator denies everything would pass the rows above while proving nothing, so a denied control fails the run.
 *
 * USAGE
 *   AWS_PROFILE=<profile> AE_INSTANCE_NAME=<instance> node backend/scripts/deny-test-email-reply-poster.mjs
 *
 * Exit 0 = every refusal held; 1 = a gap; 2 = a setup error. Never run yet: UNPROVEN, awaiting deploy.
 */
import { createRequire } from 'node:module';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { IAMClient, SimulatePrincipalPolicyCommand, GetRoleCommand } from '@aws-sdk/client-iam';

const require = createRequire(import.meta.url);
const { listStackResources } = require('./lib/stack-resources.cjs');
const { resolveStackPrefix } = require('./lib/stack-lookup.cjs');
const { userArnFor } = require('./lib/person-arn.cjs');

const REGION = process.env.AWS_REGION || 'us-east-1';
const PREFIX = resolveStackPrefix(process.env);
const cfn = new CloudFormationClient({ region: REGION });
const iam = new IAMClient({ region: REGION });

const failures = [];
const pass = (m) => console.log(`  PASS  ${m}`);
const fail = (m) => { failures.push(m); console.error(`  FAIL  ${m}`); };
const ctx = (key, value) => ({ ContextKeyName: key, ContextKeyValues: [value], ContextKeyType: 'string' });

async function simulate(roleArn, action, resource, context = []) {
  const r = await iam.send(new SimulatePrincipalPolicyCommand({ PolicySourceArn: roleArn, ActionNames: [action], ResourceArns: [resource], ContextEntries: context }));
  return r.EvaluationResults?.[0]?.EvalDecision || 'unknown';
}

async function main() {
  const resources = await listStackResources(cfn, `${PREFIX}Notifications`);
  const messaging = (await cfn.send(new DescribeStacksCommand({ StackName: `${PREFIX}Messaging` }))).Stacks?.[0]?.Outputs || [];
  const app = messaging.find((o) => /AppInstanceArn/.test(o.OutputKey || ''))?.OutputValue;
  const posters = resources.filter((r) => r.ResourceType === 'AWS::IAM::Role' && r.LogicalResourceId.startsWith('EmailReplyRelayPoster'));
  if (!app || !posters.length) { console.error('no app instance, or no reply poster roles (is a reply domain declared?)'); process.exit(2); }
  const roles = [];
  for (const r of posters) {
    const role = (await iam.send(new GetRoleCommand({ RoleName: r.PhysicalResourceId }))).Role;
    const cls = /Posts an email reply into a "([^"]+)"/.exec(role?.Description ?? '')?.[1];
    if (!role?.Arn || !cls) { console.error(`cannot read role ${r.PhysicalResourceId}`); process.exit(2); }
    roles.push({ arn: role.Arn, cls });
  }
  const relay = (cls) => userArnFor(app, `ae-transcriber-${cls}`);
  const channel = `${app}/channel/deny-test-email-reply`;
  for (const { arn, cls } of roles) {
    for (const action of ['chime:SendChannelMessage', 'chime:DescribeChannelMembership']) {
      const own = await simulate(arn, action, channel, [ctx('aws:ResourceTag/classification', cls)]);
      own === 'allowed' ? pass(`CONTROL ${cls}: ${action} into its own classification`) : fail(`CONTROL ${cls}: ${action} into its own classification is ${own}`);
      for (const other of roles.map((r) => r.cls).filter((c) => c !== cls)) {
        const d = await simulate(arn, action, channel, [ctx('aws:ResourceTag/classification', other)]);
        d === 'allowed' ? fail(`${cls}: ${action} into a "${other}" conversation is ALLOWED`) : pass(`${cls}: ${action} into "${other}" denied (${d})`);
        const b = await simulate(arn, action, relay(other));
        b === 'allowed' ? fail(`${cls}: ${action} bearing the "${other}" relay is ALLOWED`) : pass(`${cls}: bearing the "${other}" relay denied (${b})`);
      }
      const person = await simulate(arn, action, userArnFor(app, 'deny-test-person'));
      person === 'allowed' ? fail(`${cls}: ${action} bearing a person is ALLOWED`) : pass(`${cls}: bearing a person denied (${person})`);
    }
  }
  if (failures.length) { console.error(`\n${failures.length} gap(s)`); process.exit(1); }
  console.log('\nEvery refusal held.');
}

main().catch((err) => { console.error(err?.message || err); process.exit(2); });
