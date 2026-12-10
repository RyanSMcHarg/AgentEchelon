#!/usr/bin/env node
/**
 * DENY-TEST: A TURN'S FUNCTIONS REACH THE ABUSE-CONTROLS TABLE ONLY BY THE KEY FAMILIES THEY WRITE AND READ (`ABUSE_FAMILIES_OF` in
 * `backend/lib/stacks/agent-classification-common.ts`; tenets P4, D3). Against the DEPLOYED stacks.
 *
 * Simulated on each role, every policy and boundary it holds (`iam:SimulatePrincipalPolicy`), with the row's key as
 * `dynamodb:LeadingKeys`:
 *
 *   1. each classification's router (`AgentHandlerRole`) is allowed its gate's rows and a relayed decision's release (controls), and
 *      refused an operator notice claim and a step-up's code, link and issue rows;
 *   2. each classification's processor (`ProcessorRole`) is allowed its gate's rows and an operator notice claim (controls), and
 *      refused a relayed decision's release and a step-up's code, link and issue rows;
 *   3. the channel flow's processor is allowed its gate's rows (control), and refused an operator notice, a release and a code.
 *
 * USAGE
 *   AWS_PROFILE=<profile> [AE_INSTANCE_NAME=<instance>] node backend/scripts/deny-test-abuse-controls.mjs
 *
 * Exit 0 = every refusal and control held; 1 = a gap; 2 = a setup error.
 */
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { IAMClient, GetRoleCommand, SimulatePrincipalPolicyCommand } from '@aws-sdk/client-iam';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveStackPrefix } = require('./lib/stack-lookup.cjs');
const { classificationStacksAmong, listStackNames, listStackResources } = require('./lib/stack-resources.cjs');

const REGION = process.env.AWS_REGION || 'us-east-1';
const PREFIX = resolveStackPrefix(process.env);
const cfn = new CloudFormationClient({ region: REGION });
const iam = new IAMClient({ region: REGION, maxAttempts: 10 }); // the simulator throttles a run this size

let gaps = 0;
const pass = (what) => console.log(`  held   ${what}`);
const gap = (what) => { gaps += 1; console.log(`  GAP    ${what}`); };
const setup = (why) => { console.error(`SETUP: ${why}`); process.exit(2); };

/** Representative rows of each family, as the writers key them (`ABUSE_KEY_FAMILIES`, `STEP_UP_ROW_PREFIXES`). */
const ROWS = {
  dedup: 'dedup#deny-test-corr', correlation: 'corr#deny-test-corr', budget: 'budget#user#deny-test#2026-01-01T00',
  rateLimit: 'ratelimit#deny-test#2026-01-01T00', noticeOnce: 'notice-once#required-fan-out#deny-test',
  stepUpRelease: 'step-up-release#deny-test', stepUpCode: 'step-up-code#deny-test', stepUpLink: 'step-up-link#deny-test',
  stepUpIssued: 'step-up-issued#deny-test', guestIp: 'guest-ip#deny-test',
};
const GATE = ['dedup', 'correlation', 'budget', 'rateLimit'];
const EXPECTED = {
  router: { allowed: [...GATE, 'stepUpRelease'], refused: ['noticeOnce', 'stepUpCode', 'stepUpLink', 'stepUpIssued', 'guestIp'] },
  processor: { allowed: [...GATE, 'noticeOnce'], refused: ['stepUpRelease', 'stepUpCode', 'stepUpLink', 'stepUpIssued', 'guestIp'] },
  channelFlow: { allowed: GATE, refused: ['noticeOnce', 'stepUpRelease', 'stepUpCode', 'stepUpLink', 'stepUpIssued', 'guestIp'] },
};

async function roleArnOf(stack, logicalId) {
  const name = (await listStackResources(cfn, stack)).find((r) => r.ResourceType === 'AWS::IAM::Role' && logicalId.test(r.LogicalResourceId))?.PhysicalResourceId;
  return name ? (await iam.send(new GetRoleCommand({ RoleName: name }))).Role?.Arn : undefined;
}

async function decision(roleArn, action, table, key) {
  const r = await iam.send(new SimulatePrincipalPolicyCommand({
    PolicySourceArn: roleArn, ActionNames: [action], ResourceArns: [table],
    ContextEntries: [{ ContextKeyName: 'dynamodb:LeadingKeys', ContextKeyType: 'stringList', ContextKeyValues: [key] }],
  }));
  return r.EvaluationResults?.[0]?.EvalDecision ?? 'unknown';
}

async function probe(label, roleArn, table, kind) {
  console.log(`\n${label}`);
  if (!roleArn) { gap(`${label}: the role was not found`); return; }
  for (const family of EXPECTED[kind].allowed) {
    const action = family === 'dedup' || family === 'noticeOnce' ? 'dynamodb:PutItem' : 'dynamodb:UpdateItem';
    const d = await decision(roleArn, action, table, ROWS[family]);
    d === 'allowed' ? pass(`control: ${action} on a ${family} row allowed`) : gap(`control: ${action} on a ${family} row answered ${d}`);
  }
  for (const family of EXPECTED[kind].refused) {
    for (const action of ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:GetItem']) {
      const d = await decision(roleArn, action, table, ROWS[family]);
      d === 'allowed' ? gap(`${action} on a ${family} row was allowed`) : pass(`${action} on a ${family} row refused (${d})`);
    }
  }
}

const names = await listStackNames(cfn).catch((err) => setup(`the stacks could not be listed (${err?.name})`));
const conversations = `${PREFIX}Conversations`;
const tableName = (await listStackResources(cfn, conversations).catch(() => [])).find((r) => r.ResourceType === 'AWS::DynamoDB::Table' && r.LogicalResourceId.startsWith('AbuseControlsTable'))?.PhysicalResourceId;
if (!tableName) setup('the abuse-controls table was not found');
const classStacks = classificationStacksAmong(names, PREFIX);
if (!classStacks.length) setup(`no ${PREFIX}Assistants-<classification> stack is deployed`);
let table;
for (const stack of classStacks) {
  const router = await roleArnOf(stack, /^AgentHandlerRole[0-9A-F]{8}$/);
  table ??= router ? `arn:aws:dynamodb:${REGION}:${router.split(':')[4]}:table/${tableName}` : undefined;
  if (!table) setup('the account could not be read from a router role');
  await probe(`${stack.slice(PREFIX.length)} router`, router, table, 'router');
  await probe(`${stack.slice(PREFIX.length)} processor`, await roleArnOf(stack, /^ProcessorRole[0-9A-F]{8}$/), table, 'processor');
}
if (names.includes(`${PREFIX}ChannelFlow`)) await probe('ChannelFlow processor', await roleArnOf(`${PREFIX}ChannelFlow`, /^ChannelFlowProcessorRole/), table, 'channelFlow');

console.log(gaps ? `\n${gaps} gap(s)` : '\nevery refusal and control held');
process.exit(gaps ? 1 : 0);
