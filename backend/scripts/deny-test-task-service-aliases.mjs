#!/usr/bin/env node
/**
 * DENY-TEST: A RUN'S STATE AND AN OPERATOR'S CANCEL ARE ASKED OF A TASK SERVICE ONLY THROUGH THE ALIAS THEIR CALLER IS GRANTED
 * (`backend/lambda/src/lib/task-service-callers.ts`; tenets P4, D3). Against the DEPLOYED stacks of every classification.
 *
 * Each classification's task service carries a `router` alias, which serves a run's claims, waits and start fact, and an
 * `operator` alias, which serves an operator's cancels and reassignments. Simulated on each role, every policy and boundary it
 * holds (`iam:SimulatePrincipalPolicy`), with the task service's own tags as the resource tags:
 *
 *   1. the acting role (an assistant's session) is refused both aliases, and allowed the unqualified function (control);
 *   2. the router role is allowed its own `router` alias (control) and refused the `operator` alias;
 *   3. the admin tasks route is allowed the `operator` alias (control) and refused the `router` alias and the unqualified function;
 *   4. the person routes (`UserTasksApi`) are refused both aliases.
 *
 * The handler refuses each op through any other qualifier as well (`taskServiceAliasRefusal`), which `test/task-service.test.ts`
 * proves; this script proves the IAM layer on the deployment.
 *
 * USAGE
 *   AWS_PROFILE=<profile> [AE_INSTANCE_NAME=<instance>] node backend/scripts/deny-test-task-service-aliases.mjs
 *
 * Exit 0 = every refusal and control held; 1 = a gap; 2 = a setup error.
 */
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { IAMClient, GetRoleCommand, SimulatePrincipalPolicyCommand } from '@aws-sdk/client-iam';
import { LambdaClient, ListTagsCommand } from '@aws-sdk/client-lambda';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveStackPrefix } = require('./lib/stack-lookup.cjs');
const { classificationStacksAmong, instanceStacksAmong, listStackNames, listStackResources } = require('./lib/stack-resources.cjs');

const REGION = process.env.AWS_REGION || 'us-east-1';
const PREFIX = resolveStackPrefix(process.env);
const cfn = new CloudFormationClient({ region: REGION });
const iam = new IAMClient({ region: REGION, maxAttempts: 10 }); // the simulator throttles a run this size
const lambda = new LambdaClient({ region: REGION });

let gaps = 0;
const pass = (what) => console.log(`  held   ${what}`);
const gap = (what) => { gaps += 1; console.log(`  GAP    ${what}`); };
const setup = (why) => { console.error(`SETUP: ${why}`); process.exit(2); };

async function roleArnOf(resources, logicalId) {
  const name = resources.find((r) => r.ResourceType === 'AWS::IAM::Role' && logicalId.test(r.LogicalResourceId))?.PhysicalResourceId;
  return name ? (await iam.send(new GetRoleCommand({ RoleName: name }))).Role?.Arn : undefined;
}

/** The decision for one role invoking one ARN, with the function's own tags as its resource tags. */
async function decision(roleArn, arn, tags) {
  const r = await iam.send(new SimulatePrincipalPolicyCommand({
    PolicySourceArn: roleArn, ActionNames: ['lambda:InvokeFunction'], ResourceArns: [arn],
    ContextEntries: Object.entries(tags).map(([k, v]) => ({ ContextKeyName: `aws:ResourceTag/${k}`, ContextKeyType: 'string', ContextKeyValues: [v] })),
  }));
  return r.EvaluationResults?.[0]?.EvalDecision ?? 'unknown';
}
const expectRefused = async (what, d) => (d === 'allowed' ? gap(`${what} was allowed`) : pass(`${what} refused (${d})`));
const expectAllowed = async (what, d) => (d === 'allowed' ? pass(`control: ${what} allowed`) : gap(`control: ${what} answered ${d}`));

const names = await listStackNames(cfn).catch((err) => setup(`the stacks could not be listed (${err?.name})`));
const classStacks = classificationStacksAmong(names, PREFIX);
if (!classStacks.length) setup(`no ${PREFIX}Assistants-<classification> stack is deployed`);
const adminStack = instanceStacksAmong(names, PREFIX).find((n) => n === `${PREFIX}AdminServices`);
const convStack = instanceStacksAmong(names, PREFIX).find((n) => n === `${PREFIX}Conversations`);
const adminRole = adminStack ? await roleArnOf(await listStackResources(cfn, adminStack), /^AdminTasksFnServiceRole/) : undefined;
const personRole = convStack ? await roleArnOf(await listStackResources(cfn, convStack), /^UserTasksApi.*Role/) : undefined;
if (!adminRole) setup('the admin tasks route\'s role was not found');

for (const stack of classStacks) {
  console.log(`\n${stack}`);
  const resources = await listStackResources(cfn, stack);
  const fnName = resources.find((r) => r.ResourceType === 'AWS::Lambda::Function' && /^TaskService[0-9A-F]{8}$/.test(r.LogicalResourceId))?.PhysicalResourceId;
  const acting = await roleArnOf(resources, /^AssistantActingRole[0-9A-F]{8}$/);
  const router = await roleArnOf(resources, /^AgentHandlerRole[0-9A-F]{8}$/);
  if (!fnName || !acting || !router) { gap(`${stack}: the task service, the acting role or the router role was not found`); continue; }
  const account = router.split(':')[4];
  const fn = `arn:aws:lambda:${REGION}:${account}:function:${fnName}`;
  const tags = (await lambda.send(new ListTagsCommand({ Resource: fn }))).Tags ?? {};
  await expectRefused('the acting role through the router alias', await decision(acting, `${fn}:router`, tags));
  await expectRefused('the acting role through the operator alias', await decision(acting, `${fn}:operator`, tags));
  await expectAllowed('the acting role through the unqualified function', await decision(acting, fn, tags));
  await expectAllowed('the router role through its router alias', await decision(router, `${fn}:router`, tags));
  await expectRefused('the router role through the operator alias', await decision(router, `${fn}:operator`, tags));
  await expectAllowed('the admin tasks route through the operator alias', await decision(adminRole, `${fn}:operator`, tags));
  await expectRefused('the admin tasks route through the router alias', await decision(adminRole, `${fn}:router`, tags));
  await expectRefused('the admin tasks route through the unqualified function', await decision(adminRole, fn, tags));
  if (personRole) {
    await expectRefused('the person routes through the router alias', await decision(personRole, `${fn}:router`, tags));
    await expectRefused('the person routes through the operator alias', await decision(personRole, `${fn}:operator`, tags));
  }
}

console.log(gaps ? `\n${gaps} gap(s)` : '\nevery refusal and control held');
process.exit(gaps ? 1 : 0);
