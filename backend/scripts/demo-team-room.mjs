#!/usr/bin/env node
/**
 * THE SERVICE TEAM'S CONVERSATION, READY FOR A DEMO: its assistants re-added, so each one's welcome is said again
 * (demo/portable-assistants/WALKTHROUGH.md, "Before the demo"). And the deploy.config.json entries that declare it.
 *
 * The incident demo's team conversation is the standing conversation of the team that owns the failing service, each edition's its
 * own (`SERVICE_TEAM` and `INTEGRATED_SERVICE_TEAM`, demo/portable-assistants/service-team.ts), a conversation type the demo declares
 * beside the platform's own.
 *
 * An assistant's welcome is its Amazon Lex `WelcomeIntent`, which Amazon Chime SDK fires when the assistant's AppInstanceBot
 * is added to a channel. This script removes every assistant from the classification's team conversation, then asks the
 * conversation's own creator (`<prefix>Assistants-<classification>-TypedCreator`) to complete it, which adds them back in the
 * order creation does: the primary as a moderator, then the type's other assistants. The welcomes are the team conversation's
 * `welcome-team` on each assistant's active version. A conversation that does not stand yet is created by the same call, so this
 * also opens it. The people are not touched.
 *
 * `config` prints the entries the client edition adds to deploy.config.json (its service team's two conversation types and the
 * membership groups they take their people from; the integrated edition's are printed by `npm run demo:integrated -- config`), composed onto the deployment's own file with `--onto`, every other key kept.
 * Composition is additive and refuses two declarations of one thing that differ, naming it (scripts/lib/deploy-config-compose.cjs).
 * Nothing is written: the result is printed for the deployer to put in place, then deployed with `npm run deploy`.
 *
 * Usage, from backend/:
 *   AWS_PROFILE=<profile> npm run demo:team-room             re-add the assistants to the service team's conversation
 *   AWS_PROFILE=<profile> npm run demo:team-room -- --dry-run   name the assistants it would re-add, and change nothing
 *   --edition=client|integrated   whose team conversation (default: the client edition's; each edition has its own)
 *   --classification=<name>   the conversation's classification (default: the one the service team's type declares)
 *   npm run demo:team-room -- config                            the client edition's deploy.config.json entries alone
 *   npm run demo:team-room -- config --onto=deploy.config.json  composed onto a deployment's own file
 *
 * It reads the demo's compiled declarations, so the npm script compiles first (`tsc`).
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { ChimeSDKMessagingClient, ListChannelMembershipsCommand, DeleteChannelMembershipCommand, DescribeChannelCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';

const require = createRequire(import.meta.url);
const { serviceTeamDeployFragment, serviceTeamOf } = await import('../../demo/portable-assistants/service-team.js');
const argv = process.argv.slice(2);

if (argv[0] === 'config') {
  const onto = argv.slice(1).map((a) => /^--onto=(.+)$/.exec(a)).find(Boolean)?.[1];
  // THE ISSUERS THE TEAM'S PEOPLE SIGN IN THROUGH, by their registry ids: the deployment's own pool unless named.
  const issuers = argv.slice(1).map((a) => /^--issuers=(.+)$/.exec(a)).find(Boolean)?.[1]?.split(',');
  const stray = argv.slice(1).find((a) => !/^--(onto|issuers)=.+$/.test(a));
  if (stray) {
    console.error(`unknown option '${stray}'. Usage: npm run demo:team-room -- config [--onto=<deploy.config.json>] [--issuers=<id>,<id>]`);
    process.exit(2);
  }
  try {
    const compose = require('./lib/deploy-config-compose.cjs');
    const fragment = serviceTeamDeployFragment(issuers);
    const out = onto ? compose.composeOnto(JSON.parse(fs.readFileSync(onto, 'utf8')), fragment) : compose.composeDeployConfig(fragment);
    console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    console.error(err?.message ?? err);
    process.exit(2);
  }
  process.exit(0);
}

const { resolveInstanceName, resolveStackPrefix } = require('./lib/stack-lookup.cjs');
const { appInstanceArnOf, botIdFromArn, isAssistantArn } = require('./lib/person-arn.cjs');

const region = process.env.AWS_REGION || process.env.CDK_DEFAULT_REGION || 'us-east-1';
const dryRun = argv.includes('--dry-run');
// EACH EDITION HAS ITS OWN TEAM CONVERSATION (integrated/PLAN.md section 5.2): the client edition's unless named.
const SERVICE_TEAM = serviceTeamOf(argv.find((a) => a.startsWith('--edition='))?.split('=')[1] || 'client');
// THE TYPE NAMES ITS CLASSIFICATION (`SERVICE_TEAM`), so no classification is written here.
const classification = argv.find((a) => a.startsWith('--classification='))?.split('=')[1] || SERVICE_TEAM.classification;
const teamType = SERVICE_TEAM.teamType;
const instance = resolveInstanceName();
const prefix = resolveStackPrefix();

const ssm = new SSMClient({ region });
const chime = new ChimeSDKMessagingClient({ region });
const adminArn = (await ssm.send(new GetParameterCommand({ Name: `/${instance}/app-instance-admin-arn` }))).Parameter?.Value;
if (!adminArn) throw new Error(`/${instance}/app-instance-admin-arn is not set; is this the right instance?`);
// A TEAM CONVERSATION'S FIXED ID: one per type and classification (`teamRoomChannelId`, lambda/src/lib/event-triggers.ts).
const channelArn = `${appInstanceArnOf(adminArn)}/channel/team-${teamType}-${classification}`;
const creator = `${prefix}Assistants-${classification}-TypedCreator`;

/** The conversation's assistants: its AppInstanceBot members. Null when the conversation does not stand yet. */
async function assistantsIn() {
  try {
    await chime.send(new DescribeChannelCommand({ ChannelArn: channelArn, ChimeBearer: adminArn }));
  } catch (err) {
    if (['NotFoundException', 'ForbiddenException'].includes(err?.name)) return null;
    throw err;
  }
  const bots = [];
  let NextToken;
  do {
    const r = await chime.send(new ListChannelMembershipsCommand({ ChannelArn: channelArn, ChimeBearer: adminArn, MaxResults: 50, NextToken }));
    for (const m of r.ChannelMemberships || []) if (isAssistantArn(m.Member?.Arn)) bots.push({ arn: m.Member.Arn, name: m.Member.Name || botIdFromArn(m.Member.Arn) });
    NextToken = r.NextToken;
  } while (NextToken);
  return bots;
}

const before = await assistantsIn();
console.log(`${channelArn}`);
console.log(before === null ? '  the conversation does not stand yet: completing it creates it, with its assistants' : `  assistants now: ${before.map((b) => b.name).join(', ') || 'none'}`);
if (dryRun) {
  console.log(`--dry-run: would remove ${before?.length ?? 0} assistant(s), then invoke ${creator} to add them back. Nothing changed.`);
  process.exit(0);
}

for (const b of before ?? []) {
  await chime.send(new DeleteChannelMembershipCommand({ ChannelArn: channelArn, MemberArn: b.arn, ChimeBearer: adminArn }));
  console.log(`  - removed ${b.name}`);
}

// THE CONVERSATION'S OWN CREATOR ADDS THEM BACK, the same call that opens it (demo/portable-assistants/README.md).
const payload = { detail: { conversationType: teamType, forRole: SERVICE_TEAM.onCallRole, teamRoom: true } };
const out = await new LambdaClient({ region }).send(new InvokeCommand({ FunctionName: creator, Payload: Buffer.from(JSON.stringify(payload)) }));
const body = out.Payload ? Buffer.from(out.Payload).toString('utf8') : '';
if (out.FunctionError) throw new Error(`${creator} failed: ${body.slice(0, 400)}`);

const after = await assistantsIn();
console.log(`  assistants after: ${(after ?? []).map((b) => b.name).join(', ') || 'none'}`);
if (!after?.length) {
  console.error(`  ✗ the conversation has no assistant after ${creator} completed it: ${body.slice(0, 400)}`);
  process.exit(1);
}
console.log('  ✓ re-added; each assistant\'s welcome posts in the conversation within a few seconds.');
