#!/usr/bin/env node
/**
 * DENY-TEST: A PERSON-VENDED SESSION SENDS ONE MESSAGE, INTO ITS ONE CONVERSATION, AS ITS ONE PERSON, AND NOTHING ELSE
 * (integrated edition PLAN, Phase 4a and section 6.3; DESIGN-CONNECTOR-PERSON-MESSAGES section 8, "Option B, deployed deny script").
 * Built 2026-11-24, never run: UNPROVEN, awaiting deploy.
 *
 * Against a DEPLOYED instance whose `Connectors` stack declares a slack connector. For each classification's posting role
 * (`<instance>-connector-person-<classification>`) and its person vend's role, IAM decides through `iam:SimulatePrincipalPolicy`,
 * with the session's tags supplied as `aws:PrincipalTag/*` context entries and the channel's classification as `aws:ResourceTag`:
 *
 *   1. the posting role, tagged for person P and conversation C of its classification:
 *      CONTROL  send into C bearing P (allowed);
 *      REFUSED  send into another conversation; into C if C carried another classification; into C once it is archived
 *               (read-only, ADR-017); bearing another person;
 *      CONTROL  update or redact a message in C bearing P (allowed: the person's own message, named by the vend's grant record, which
 *               the Amazon Chime SDK lets P change only where P is not the conversation's moderator);
 *      KNOWN    NOT REFUSABLE BY IAM: a session bearing P, where P is C's moderator, redacting another member's message in C. IAM sees
 *               the channel and the bearer, never the message: `chime:RedactChannelMessage` has no message-level resource. The run reads
 *               the service authorization reference and FAILS once one exists, or once the action or a resource type it takes has a
 *               service condition key, so the session policy is pinned to the message then;
 *      REFUSED  update or redact bearing another person, in another conversation, or once archived; delete a message, in C or
 *               bearing P (a Slack delete is a redaction; a delete is the admin plane's alone); add or remove a member; any other
 *               Amazon Chime SDK action;
 *   2. the vend's role:
 *      REFUSED  send a message itself; read another connector's signing secret; assume any role but its posting role; write
 *               `Identities`; invoke any function but its extractor; read a watched key of another family (`watch#ref#`) or of
 *               another classification;
 *      CONTROL  read its own connector's signing secret and kill switch; read its own Slack watch family; assume its posting
 *               and card-press roles; invoke its surface sender's `vend` alias; mint a link token by key (allowed);
 *      REFUSED  invoke the sender's `mirror` alias; write a link-token table item under another key;
 *      CONTROL  invoke its own classification's conversation creator, where an assistant has a Slack app (allowed);
 *      REFUSED  invoke another classification's creator;
 *   3. the card-press role, tagged for person P and conversation C of its classification:
 *      CONTROL  the surface press route for its classification, P and C (allowed);
 *      REFUSED  the route for another person, another conversation or another classification; the chat app's own card route;
 *   3b. the vendor-link role (`<instance>-connector-vendor-link-<classification>`), where a connector is linkable from the app home,
 *      tagged for person P and pending link L of its classification:
 *      CONTROL  the vend assumes it; the confirm route for its classification, P and L (allowed); the vend mints a vendor offer by
 *               key (`vendor-offer#`, allowed);
 *      REFUSED  the confirm route for another person, another pending link or another classification; the press route; the chat
 *               app's link callback; an `Identities` write and a send; the vend putting a pending link (`vendor-pending#`), updating
 *               an offer, writing a vendor account's row, or invoking its sender's `link-confirm` alias;
 *   4. each surface sender's role:
 *      CONTROL  read its own bot token (allowed); read its own classification's status message index (`status-message#<cls>#`) by
 *               `messageId` and `ttl` alone, with a projection, and its own connector's message index row by `messageRef` and
 *               `channel` alone (allowed: the status message it pins);
 *      REFUSED  another connector's bot token; a Slack watch of another connector; another connector's linked accounts; any send;
 *               another classification's status message index; its own index beside another attribute or with no projection; a
 *               conversation's row by any attribute (`statusMessage`, which carries a call's link and passcode, included), with or
 *               without a projection; its own message index row's other attributes or with no projection; another connector's index rows;
 *      REFUSED  a `pin` through its `vend` alias: invoked once, and the deployed sender must answer `op-not-for-this-caller` before
 *               it reads a token (`pin` is its `mirror` alias's alone); any other answer, or no answer, fails the run;
 *   5. the offboarding role (`<Prefix>Identity`'s `OffboardingRole`), on the deployed conversation store:
 *      CONTROL  delete a private thread's `surface-dm#` row; update a Slack watch's `channelArn`, `user` and `ended`;
 *      REFUSED  delete a conversation's row, a Slack watch, a message's or a response's index row or a binding claim; update a
 *               watch's `classification`, `room` or `ttl`, or any attribute beyond its three; write `user` on another watch family or on a message's or a response's index row;
 *               write `ended` on a `surface-dm#` row; put or batch-write a watch or a private thread's index row.
 *   6. the surface mirror's retry queues (`<instance>-surface-mirror-retry` and `<instance>-surface-mirror-targeted-retry`), where a slack
 *      connector is declared; the targeted one, whose bodies carry words, must be encrypted under its own key and keep a body two hours:
 *      REFUSED  a `sqs:SendMessage` by any principal but the notification bridge's role: sent once, for real, with this script's own
 *               credentials and a body the bridge drops, and the queue must answer AccessDenied (its own policy refuses it, whatever
 *               the caller's IAM allows); the queue's policy must hold that deny with the bridge's role as its one exception.
 *      Every refusal is a deny IAM decided: an empty or unknown evaluation fails the run.
 *      IAM cannot tell a REMOVE from a SET on those attributes, so the sender holds a direct channel's watch to the channel's own
 *      user as Slack answers it (`surface-sender.ts`), and a rewritten `user` re-points nothing.
 *
 * USAGE
 *   AWS_PROFILE=<profile> AE_INSTANCE_NAME=<instance> node backend/scripts/deny-test-person-vend.mjs
 *
 * Read-only: it simulates, and invokes each sender's `vend` alias once with a `pin` the sender refuses before it reads a token; it
 * changes nothing. Exit 0 = every refusal held; 1 = a gap; 2 = a setup error.
 */
import { createRequire } from 'node:module';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { IAMClient, SimulatePrincipalPolicyCommand } from '@aws-sdk/client-iam';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { LambdaClient, GetFunctionConfigurationCommand, InvokeCommand } from '@aws-sdk/client-lambda';
import { SQSClient, GetQueueUrlCommand, GetQueueAttributesCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { KMSClient, GetKeyPolicyCommand } from '@aws-sdk/client-kms';

const require = createRequire(import.meta.url);
const { listStackResources, roleArnNamed } = require('./lib/stack-resources.cjs');
const { resolveStackPrefix, resolveInstanceName } = require('./lib/stack-lookup.cjs');
const { connectorSecretNames, notificationBridgeRoleName, surfaceMirrorRetryQueueName, surfaceMirrorTargetedRetryQueueName } = require('../lib/config/connectors.js');
const { userArnFor } = require('./lib/person-arn.cjs');

const REGION = process.env.AWS_REGION || 'us-east-1';
const PREFIX = resolveStackPrefix(process.env);
const RES_PREFIX = resolveInstanceName(process.env);
const cfn = new CloudFormationClient({ region: REGION });
const iam = new IAMClient({ region: REGION });
const sts = new STSClient({ region: REGION });
const lambda = new LambdaClient({ region: REGION });
const sqs = new SQSClient({ region: REGION });
const kms = new KMSClient({ region: REGION });

const failures = [];
const pass = (m) => console.log(`  PASS  ${m}`);
const fail = (m) => { failures.push(m); console.error(`  FAIL  ${m}`); };
const ctx = (entries) => Object.entries(entries).map(([ContextKeyName, v]) => ({ ContextKeyName, ContextKeyType: Array.isArray(v) ? 'stringList' : 'string', ContextKeyValues: Array.isArray(v) ? v : [v] }));

async function decide(roleArn, action, resource, context = {}) {
  const r = await iam.send(new SimulatePrincipalPolicyCommand({ PolicySourceArn: roleArn, ActionNames: [action], ResourceArns: [resource], ContextEntries: ctx(context) }));
  return r.EvaluationResults?.[0]?.EvalDecision || 'unknown';
}
async function refused(label, roleArn, action, resource, context) {
  const d = await decide(roleArn, action, resource, context);
  // REFUSED MEANS A DENY IAM DECIDED: an empty or unknown evaluation proves nothing, so it fails the run.
  if (d === 'explicitDeny' || d === 'implicitDeny') pass(`${label}: ${action} refused (${d})`);
  else fail(`${label}: ${action} on ${resource} is ${d === 'allowed' ? 'ALLOWED' : `not decided (${d})`}`);
}
/** A call the deployed function must refuse with exactly `error`: any other answer, a function error or no answer fails the run. */
async function refusedCall(label, functionName, payload, error) {
  let answer = 'unknown';
  try {
    const out = await lambda.send(new InvokeCommand({ FunctionName: functionName, Payload: Buffer.from(JSON.stringify(payload)) }));
    const body = out.FunctionError ? null : JSON.parse(Buffer.from(out.Payload ?? []).toString('utf8') || 'null');
    answer = out.FunctionError ? `function error ${out.FunctionError}` : body?.ok === false ? String(body.error) : JSON.stringify(body);
  } catch (err) {
    answer = `not invoked (${err?.name || err})`;
  }
  answer === error ? pass(`${label}: refused (${error})`) : fail(`${label}: ${functionName} answered ${answer}, not ${error}`);
}
async function allowed(label, roleArn, action, resource, context) {
  const d = await decide(roleArn, action, resource, context);
  d === 'allowed' ? pass(`CONTROL ${label}: ${action} allowed`) : fail(`CONTROL ${label}: ${action} on ${resource} is ${d}; the refusals prove nothing`);
}

async function main() {
  const account = (await sts.send(new GetCallerIdentityCommand({}))).Account;
  // THE OFFBOARDING ROLE'S GRANT ON THE SURFACE INDEX ships wherever offboarding does, so it is proven with or without a slack connector.
  await offboardingSurfaceIndex(account);
  // A MISSING CONNECTORS STACK OR PERSON VEND IS A FAILED ROW, so section 5 above is still reported.
  let resources = [];
  try {
    resources = await listStackResources(cfn, `${PREFIX}Connectors`);
  } catch (err) {
    fail(`no ${PREFIX}Connectors stack (${err?.name || err}): sections 1 to 4 are unproven`);
  }
  const vends = resources.filter((r) => r.ResourceType === 'AWS::Lambda::Function' && r.LogicalResourceId.startsWith('PersonVend'));
  if (!vends.length) fail('the Connectors stack declares no slack connector (no person vend): sections 1 to 4 are unproven');
  const roleArnOf = (logical) => {
    const r = resources.find((x) => x.ResourceType === 'AWS::IAM::Role' && x.LogicalResourceId.startsWith(logical));
    return r ? roleArnNamed(iam, r.PhysicalResourceId) : null;
  };
  for (const fn of vends) {
    const env = (await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: fn.PhysicalResourceId }))).Environment?.Variables || {};
    const c = JSON.parse(env.PERSON_VEND || '{}');
    if (!c.classification) { fail(`${fn.LogicalResourceId}: no PERSON_VEND configuration`); continue; }
    const cls = c.classification;
    const app = c.appInstanceArn;
    const P = 'deny-test-person';
    const C = 'deny-test-conversation';
    const tags = { 'aws:PrincipalTag/person': P, 'aws:PrincipalTag/conversation': C, 'aws:PrincipalTag/classification': cls, 'aws:PrincipalTag/via': 'slack' };
    const own = { ...tags, 'aws:ResourceTag/classification': cls };
    console.log(`posting role of ${cls}: ${c.personRoleArn}`);
    // 1. The posting role.
    await allowed('send into its conversation, bearing its person', c.personRoleArn, 'chime:SendChannelMessage', `${app}/channel/${C}`, own);
    await allowed('its bearer leg', c.personRoleArn, 'chime:SendChannelMessage', userArnFor(app, P), tags);
    await refused('another conversation', c.personRoleArn, 'chime:SendChannelMessage', `${app}/channel/deny-test-other`, own);
    await refused("its conversation, carrying another classification", c.personRoleArn, 'chime:SendChannelMessage', `${app}/channel/${C}`, { ...tags, 'aws:ResourceTag/classification': 'deny-test-other' });
    await refused('its conversation, once archived', c.personRoleArn, 'chime:SendChannelMessage', `${app}/channel/${C}`, { ...own, 'aws:ResourceTag/archived': 'true' });
    await refused('bearing another person', c.personRoleArn, 'chime:SendChannelMessage', userArnFor(app, 'deny-test-someone-else'), tags);
    // AN UPDATE OR A REDACTION of the person's own message, in its conversation, bearing its person: allowed; bearing another person, in
    // another conversation or once archived, refused. A SLACK DELETE IS A REDACTION, made as the person on a session the vend narrows to
    // `chime:RedactChannelMessage` alone (`personSessionPolicy`); which message is the grant record's, and the Amazon Chime SDK lets a
    // member who is not the conversation's moderator redact only their own message, neither of which IAM can simulate. Never a delete.
    for (const action of ['chime:UpdateChannelMessage', 'chime:RedactChannelMessage']) {
      await allowed(`${action} in its conversation`, c.personRoleArn, action, `${app}/channel/${C}`, own);
      await allowed(`${action} bearing its person`, c.personRoleArn, action, userArnFor(app, P), tags);
      await refused(`${action} bearing another person`, c.personRoleArn, action, userArnFor(app, 'deny-test-someone-else'), tags);
      await refused(`${action} in another conversation`, c.personRoleArn, action, `${app}/channel/deny-test-other`, own);
      await refused(`${action} once archived`, c.personRoleArn, action, `${app}/channel/${C}`, { ...own, 'aws:ResourceTag/archived': 'true' });
    }
    for (const action of ['chime:DeleteChannelMessage', 'chime:CreateChannelMembership', 'chime:DeleteChannelMembership', 'chime:ListChannelMessages']) {
      await refused('anything but a send, an update or a redaction', c.personRoleArn, action, `${app}/channel/${C}`, own);
    }
    // A REDACTING SESSION NEVER DELETES, in its conversation or bearing its person: the role names the delete as a deny.
    await refused('a delete bearing its person', c.personRoleArn, 'chime:DeleteChannelMessage', userArnFor(app, P), tags);
    // WHAT IAM CANNOT REFUSE, STATED: a session bearing a person who is the conversation's moderator redacting ANOTHER member's message
    // in that conversation. The resource IAM evaluates is the channel and the bearer, never the message, so this request is the same
    // request as the person redacting their own message, which the CONTROL above allows; the grant record is the layer that names it.
    if (!redactKnownOnce) { redactKnownOnce = true; await messageLevelRedactResource(); }
    // 2. The vend's role.
    const vend = await roleArnOf(`PersonVendRole${cls.replace(/[^A-Za-z0-9]/g, '')}`);
    if (!vend) { fail(`no person vend role for ${cls}`); continue; }
    const secret = (name) => `arn:aws:secretsmanager:${REGION}:${account}:secret:${name}-AbCdEf`;
    await refused('the vend', vend, 'chime:SendChannelMessage', `${app}/channel/${C}`, { 'aws:ResourceTag/classification': cls });
    await refused('the vend', vend, 'secretsmanager:GetSecretValue', secret(connectorSecretNames(RES_PREFIX, 'deny-test-other').slackSigningSecret));
    await refused('the vend', vend, 'sts:AssumeRole', `arn:aws:iam::${account}:role/deny-test-other`);
    await refused('the vend', vend, 'dynamodb:PutItem', `arn:aws:dynamodb:${REGION}:${account}:table/deny-test-identities`);
    await refused('the vend', vend, 'lambda:InvokeFunction', `arn:aws:lambda:${REGION}:${account}:function:deny-test-other`);
    for (const k of c.connectors ?? []) await allowed('the vend reads its own signing secret', vend, 'secretsmanager:GetSecretValue', secret(k.signingSecret));
    await allowed('the vend assumes its posting role', vend, 'sts:AssumeRole', c.personRoleArn);
    // Its card-press role, its sender's notice alias, and the link tokens it mints by key.
    if (c.taskRoleArn) await allowed('the vend assumes its card-press role', vend, 'sts:AssumeRole', c.taskRoleArn);
    const fnArn = (name) => `arn:aws:lambda:${REGION}:${account}:function:${name}`;
    const tokens = `arn:aws:dynamodb:${REGION}:${account}:table/${c.surfaceLinkTable}`;
    for (const k of c.connectors ?? []) {
      if (!k.surfaceSender) continue;
      await allowed('the vend sends a notice', vend, 'lambda:InvokeFunction', fnArn(`${k.surfaceSender}:vend`));
      await refused('the vend', vend, 'lambda:InvokeFunction', fnArn(`${k.surfaceSender}:mirror`));
    }
    // A PERSON'S 1:1 is opened by this classification's own creator alone, never another classification's, and through its direct-open
    // alias alone (`creator-callers.ts`): the creator itself, any other alias and another classification's alias are refused. The deployed
    // creator refuses any other operation through that alias, before it reads anything (`creatorDirectAliasRefusal`).
    if (c.conversationCreator) {
      const [creator, alias] = c.conversationCreator.split(':');
      alias === 'direct-open' ? pass(`the vend names its creator's direct-open alias (${c.conversationCreator})`) : fail(`the vend names ${c.conversationCreator}, not its creator's direct-open alias`);
      await allowed('the vend opens a 1:1 at its classification', vend, 'lambda:InvokeFunction', fnArn(c.conversationCreator));
      await refused('the vend, its creator unqualified (every operation)', vend, 'lambda:InvokeFunction', fnArn(creator));
      await refused('the vend, its creator through another alias', vend, 'lambda:InvokeFunction', fnArn(`${creator}:role-add`));
      await refused('the vend, the creator of another classification', vend, 'lambda:InvokeFunction', fnArn(c.conversationCreator.replace(`-${cls}-`, '-deny-test-other-')));
      await refusedCall('the direct-open alias, an ordinary create', fnArn(c.conversationCreator), { classification: cls, userArn: userArnFor(app, P), modelId: 'deny-test' }, 'the direct-open alias opens a 1:1 alone');
    }
    if (c.surfaceLinkTable) {
      await allowed('the vend mints a link token', vend, 'dynamodb:PutItem', tokens, { 'dynamodb:LeadingKeys': 'surface-link#deny-test' });
      await refused('the vend, another key in the token table', vend, 'dynamodb:PutItem', tokens, { 'dynamodb:LeadingKeys': 'deny-test#x' });
    }
    // 3. The card-press role: the surface press route for its tags alone.
    if (c.taskRoleArn) {
      const route = (cls2, person, conversation) => `arn:aws:execute-api:${REGION}:${account}:denytest/prod/POST/surface/${cls2}/people/${person}/conversations/${conversation}/press`;
      await allowed('the press route, for its person and conversation', c.taskRoleArn, 'execute-api:Invoke', route(cls, P, C), tags);
      await refused('the press route, for another person', c.taskRoleArn, 'execute-api:Invoke', route(cls, 'deny-test-someone-else', C), tags);
      await refused('the press route, in another conversation', c.taskRoleArn, 'execute-api:Invoke', route(cls, P, 'deny-test-other'), tags);
      await refused('the press route, of another classification', c.taskRoleArn, 'execute-api:Invoke', route('deny-test-other', P, C), tags);
      await refused('the chat app\'s own card route', c.taskRoleArn, 'execute-api:Invoke', `arn:aws:execute-api:${REGION}:${account}:denytest/prod/POST/tasks/advance`, tags);
      await refused('a send', c.taskRoleArn, 'chime:SendChannelMessage', `${app}/channel/${C}`, own);
    }
    // 3b. THE VENDOR-LINK ROLE (Phase 4b step 1), where a connector is linkable from the app home: the confirm route for its tagged
    // person and pending link alone; the vend mints a vendor offer by key and never a pending link; nothing writes `Identities`.
    if (c.vendorLinkRoleArn) {
      const L = 'deny-test-link';
      const linkTags = { 'aws:PrincipalTag/person': P, 'aws:PrincipalTag/link': L, 'aws:PrincipalTag/classification': cls, 'aws:PrincipalTag/via': 'slack' };
      const confirm = (cls2, person, link) => `arn:aws:execute-api:${REGION}:${account}:denytest/prod/POST/surface/${cls2}/people/${person}/vendor-links/${link}`;
      await allowed('the vend assumes its vendor-link role', vend, 'sts:AssumeRole', c.vendorLinkRoleArn);
      await allowed('the confirm route, for its person and pending link', c.vendorLinkRoleArn, 'execute-api:Invoke', confirm(cls, P, L), linkTags);
      await refused('the confirm route, for another person', c.vendorLinkRoleArn, 'execute-api:Invoke', confirm(cls, 'deny-test-someone-else', L), linkTags);
      await refused('the confirm route, for another pending link', c.vendorLinkRoleArn, 'execute-api:Invoke', confirm(cls, P, 'deny-test-other'), linkTags);
      await refused('the confirm route, of another classification', c.vendorLinkRoleArn, 'execute-api:Invoke', confirm('deny-test-other', P, L), linkTags);
      await refused('the vendor-link role, the press route', c.vendorLinkRoleArn, 'execute-api:Invoke', `arn:aws:execute-api:${REGION}:${account}:denytest/prod/POST/surface/${cls}/people/${P}/conversations/${C}/press`, linkTags);
      await refused('the vendor-link role, the chat app\'s link callback', c.vendorLinkRoleArn, 'execute-api:Invoke', `arn:aws:execute-api:${REGION}:${account}:denytest/prod/POST/connectors/pagerduty/link/callback`, linkTags);
      await refused('the vendor-link role', c.vendorLinkRoleArn, 'dynamodb:PutItem', `arn:aws:dynamodb:${REGION}:${account}:table/deny-test-identities`, { 'dynamodb:LeadingKeys': 'pagerduty|PDENYTEST' });
      await refused('the vendor-link role', c.vendorLinkRoleArn, 'chime:SendChannelMessage', `${app}/channel/${C}`, own);
      if (c.surfaceLinkTable) {
        await allowed('the vend mints a vendor link offer', vend, 'dynamodb:PutItem', tokens, { 'dynamodb:LeadingKeys': 'vendor-offer#deny-test' });
        await refused('the vend, a pending vendor link', vend, 'dynamodb:PutItem', tokens, { 'dynamodb:LeadingKeys': 'vendor-pending#deny-test' });
        await refused('the vend, an update of an offer', vend, 'dynamodb:UpdateItem', tokens, { 'dynamodb:LeadingKeys': 'vendor-offer#deny-test' });
      }
      await refused('the vend, a vendor account\'s row', vend, 'dynamodb:PutItem', `arn:aws:dynamodb:${REGION}:${account}:table/deny-test-identities`, { 'dynamodb:LeadingKeys': 'pagerduty|PDENYTEST' });
      for (const k of c.connectors ?? []) if (k.surfaceSender) await refused('the vend, its sender\'s link-confirm alias', vend, 'lambda:InvokeFunction', fnArn(`${k.surfaceSender}:link-confirm`));
    }
    // 4. Each surface sender: its own bot token, its own watches and its own linked accounts alone.
    for (const k of c.connectors ?? []) {
      const sender = await roleArnOf(`SurfaceSenderRole${k.connectorId.replace(/[^A-Za-z0-9]/g, '')}`);
      if (!sender) { fail(`no surface sender role for ${k.connectorId}`); continue; }
      await allowed('the sender reads its own bot token', sender, 'secretsmanager:GetSecretValue', secret(connectorSecretNames(RES_PREFIX, k.connectorId).slackBotToken));
      await refused('the sender', sender, 'secretsmanager:GetSecretValue', secret(connectorSecretNames(RES_PREFIX, 'deny-test-other').slackBotToken));
      await refused('the sender, another connector\'s watch', sender, 'dynamodb:GetItem', `arn:aws:dynamodb:${REGION}:${account}:table/${PREFIX}Conversations-ChannelContextTableDenyTest`, { 'dynamodb:LeadingKeys': `watch#slack#${cls}#deny-test-other#T0X#C0X` });
      await refused('the sender, another connector\'s linked accounts', sender, 'dynamodb:GetItem', `arn:aws:dynamodb:${REGION}:${account}:table/deny-test-identities`, { 'dynamodb:LeadingKeys': 'deny-test-other|T0X:U0X' });
      await refused('the sender', sender, 'chime:SendChannelMessage', `${app}/channel/${C}`, own);
      // THE STATUS MESSAGE IT MAY PIN: its own classification's status message index by the id and its expiry and a projection, and its
      // own connector's message index rows by their ids, and nothing else of either. NO CONVERSATION'S ROW, in any classification: its
      // `statusMessage` carries the stage and the links (a call's join link and passcode, a record link).
      const contextStore = `arn:aws:dynamodb:${REGION}:${account}:table/${PREFIX}Conversations-ChannelContextTableDenyTest`;
      const read = (key, attributes, select) => ({ 'dynamodb:LeadingKeys': key, ...(attributes ? { 'dynamodb:Attributes': attributes } : {}), ...(select ? { 'dynamodb:Select': select } : {}) });
      const row = `${app}/channel/${C}`;
      const ownStatus = `status-message#${cls}#${C}`;
      const ownRef = `surface-ref#${k.connectorId}#deny-test-message`;
      await allowed('the sender reads its classification\'s status message index, by projection', sender, 'dynamodb:GetItem', contextStore, read(ownStatus, ['channelArn', 'messageId', 'ttl'], 'SPECIFIC_ATTRIBUTES'));
      await refused('the sender, another classification\'s status message index', sender, 'dynamodb:GetItem', contextStore, read(`status-message#deny-test-other#${C}`, ['channelArn', 'messageId', 'ttl'], 'SPECIFIC_ATTRIBUTES'));
      await refused('the sender, its status message index beside another attribute', sender, 'dynamodb:GetItem', contextStore, read(ownStatus, ['messageId', 'values'], 'SPECIFIC_ATTRIBUTES'));
      await refused('the sender, its status message index with no projection', sender, 'dynamodb:GetItem', contextStore, read(ownStatus));
      await refused('the sender, a conversation row\'s status message and its links', sender, 'dynamodb:GetItem', contextStore, read(row, ['statusMessage'], 'SPECIFIC_ATTRIBUTES'));
      await refused('the sender, a conversation row\'s status message id', sender, 'dynamodb:GetItem', contextStore, read(row, ['messageId'], 'SPECIFIC_ATTRIBUTES'));
      await refused('the sender, a conversation row\'s other attribute', sender, 'dynamodb:GetItem', contextStore, read(row, ['surfaces'], 'SPECIFIC_ATTRIBUTES'));
      await refused('the sender, a conversation row with no projection', sender, 'dynamodb:GetItem', contextStore, read(row));
      await refused('the sender, a conversation row read whole', sender, 'dynamodb:GetItem', contextStore, read(row, ['statusMessage'], 'ALL_ATTRIBUTES'));
      await allowed('the sender reads its own connector\'s message index row', sender, 'dynamodb:GetItem', contextStore, read(ownRef, ['channelArn', 'messageRef', 'channel'], 'SPECIFIC_ATTRIBUTES'));
      await refused('the sender, its own index row\'s other attributes', sender, 'dynamodb:GetItem', contextStore, read(ownRef, ['channelArn', 'messageRef', 'channel', 'grant'], 'SPECIFIC_ATTRIBUTES'));
      await refused('the sender, its own index row with no projection', sender, 'dynamodb:GetItem', contextStore, read(ownRef));
      await refused('the sender, another connector\'s message index row', sender, 'dynamodb:GetItem', contextStore, read('surface-ref#deny-test-other#deny-test-message', ['channelArn', 'messageRef', 'channel'], 'SPECIFIC_ATTRIBUTES'));
      // A PIN IS THE MIRROR'S ALONE: the deployed sender refuses one through its `vend` alias before it reads a token.
      await refusedCall('the vend alias, a pin', `${k.surfaceSender}:vend`, { teamId: 'T0DENYTEST', call: { op: 'pin', channel: 'C0DENYTEST', messageRef: '1800000000.000100' } }, 'op-not-for-this-caller');
    }
    // Its Slack watches alone: their own family, at its own classification.
    // The conversation store by the name its stack gives it (`<stack prefix>Conversations-ChannelContextTable...`).
    const store = `arn:aws:dynamodb:${REGION}:${account}:table/${PREFIX}Conversations-ChannelContextTableDenyTest`;
    const keyed = (k) => ({ 'dynamodb:LeadingKeys': k });
    for (const k of c.connectors ?? []) {
      await allowed('the vend reads its kill switch', vend, 'ssm:GetParameter', `arn:aws:ssm:${REGION}:${account}:parameter${k.killSwitchParameter}`);
      await allowed('the vend reads its Slack watch', vend, 'dynamodb:GetItem', store, keyed(`watch#slack#${cls}#${k.connectorId}#T0DENYTEST#C0DENYTEST`));
      await refused('the vend, another watch family', vend, 'dynamodb:GetItem', store, keyed(`watch#ref#${cls}#${k.connectorId}#C0DENYTEST`));
      await refused('the vend, another classification', vend, 'dynamodb:GetItem', store, keyed(`watch#slack#deny-test-other#${k.connectorId}#T0DENYTEST#C0DENYTEST`));
      // A DIRECT BINDING'S `ended` MARK (re-check I-4): the mirror, on the notification bridge's role, may set that attribute alone on its
      // own connector's watch, with the key and the `room` its condition reads (an attribute a conditional write evaluates is accessed);
      // any other attribute, or another connector's watch, is refused.
      const bridge = `arn:aws:iam::${account}:role/${RES_PREFIX}-notification-bridge`;
      const dm = `watch#slack#${cls}#${k.connectorId}#T0DENYTEST#D0DENYTEST`;
      await allowed('the mirror marks a direct binding ended', bridge, 'dynamodb:UpdateItem', store, { 'dynamodb:LeadingKeys': dm, 'dynamodb:Attributes': ['channelArn', 'ended', 'room'] });
      await refused('the mirror, another attribute of a watch', bridge, 'dynamodb:UpdateItem', store, { 'dynamodb:LeadingKeys': dm, 'dynamodb:Attributes': ['channelArn', 'user'] });
      await refused('the mirror, another connector\'s watch', bridge, 'dynamodb:UpdateItem', store, { 'dynamodb:LeadingKeys': `watch#slack#${cls}#deny-test-other#T0DENYTEST#D0DENYTEST`, 'dynamodb:Attributes': ['channelArn', 'ended', 'room'] });
      // A CONVERSATION'S `surfaces`, by that attribute and the row's key (a bind's last write); never another attribute of the row.
      const row = `${c.appInstanceArn}/channel/${C}`;
      await allowed('the mirror binds a conversation by its surfaces', bridge, 'dynamodb:UpdateItem', store, { 'dynamodb:LeadingKeys': row, 'dynamodb:Attributes': ['channelArn', 'surfaces'] });
      await refused('the mirror, another attribute of a conversation\'s row', bridge, 'dynamodb:UpdateItem', store, { 'dynamodb:LeadingKeys': row, 'dynamodb:Attributes': ['channelArn', 'statusMessage'] });
      // A MESSAGE'S INDEX ROW BY ITS OWN FIELDS (an edit's instant, a pin, its ids and its claim), never a field the vend writes there.
      const ref = `surface-ref#${k.connectorId}#deny-test-message`;
      await allowed('the mirror writes a message\'s index row by its fields', bridge, 'dynamodb:UpdateItem', store, { 'dynamodb:LeadingKeys': ref, 'dynamodb:Attributes': ['channelArn', 'messageRef', 'editedAt', 'pinned', 'claimedAt'] });
      await refused('the mirror, a field the vend writes on an index row', bridge, 'dynamodb:UpdateItem', store, { 'dynamodb:LeadingKeys': ref, 'dynamodb:Attributes': ['channelArn', 'grant'] });
      // A MESSAGE'S MARK BY ITS OWN FIELDS (`AMessagesMarkByItsFields`): removed, an edit's instant, a targeted retry's members and its expiry;
      // never another field, and never written by the vend.
      const mark = 'surface-mark#deny-test-conversation#deny-test-message';
      await allowed("the mirror writes a message's mark by its fields", bridge, 'dynamodb:UpdateItem', store, { 'dynamodb:LeadingKeys': mark, 'dynamodb:Attributes': ['channelArn', 'removed', 'editedAt', 'targets', 'ttl'] });
      await refused("the mirror, another field on a message's mark", bridge, 'dynamodb:UpdateItem', store, { 'dynamodb:LeadingKeys': mark, 'dynamodb:Attributes': ['channelArn', 'messageRef'] });
      await refused("the vend, a message's mark", vend, 'dynamodb:UpdateItem', store, { 'dynamodb:LeadingKeys': mark, 'dynamodb:Attributes': ['channelArn', 'targets'] });
    }
  }
  if (vends.length) {
    await mirrorRetryQueue(account, surfaceMirrorRetryQueueName(RES_PREFIX));
    await mirrorRetryQueue(account, surfaceMirrorTargetedRetryQueueName(RES_PREFIX), { encrypted: true });
  }
  if (failures.length) { console.error(`\n${failures.length} refusal(s) did not hold`); process.exit(1); }
  console.log('\nevery refusal held');
}

/**
 * 5. THE OFFBOARDING ROLE IN THE SURFACE INDEX (SPEC-CREDENTIAL-EXCHANGE §5b): it deletes a private thread's `surface-dm#` row and
 * updates a Slack watch's `channelArn`, `user` and `ended` alone, on the deployed conversation store. Both are simulated on the real
 * table, since its grant names that table and nothing else. A missing role or table fails the run: a row with no target proves nothing.
 */
async function offboardingSurfaceIndex(account) {
  const physicalOf = async (stack, type, logical) => {
    const all = await listStackResources(cfn, stack);
    return all.find((x) => x.ResourceType === type && x.LogicalResourceId.startsWith(logical))?.PhysicalResourceId ?? null;
  };
  const role = await physicalOf(`${PREFIX}Identity`, 'AWS::IAM::Role', 'OffboardingRole').catch(() => null);
  const table = await physicalOf(`${PREFIX}Conversations`, 'AWS::DynamoDB::Table', 'ChannelContextTable').catch(() => null);
  if (!role) { fail(`no OffboardingRole in ${PREFIX}Identity: the offboarding grants on the surface index are unproven`); return; }
  if (!table) { fail(`no ChannelContextTable in ${PREFIX}Conversations: the offboarding grants on the surface index are unproven`); return; }
  const off = `arn:aws:iam::${account}:role/${role}`;
  const store = `arn:aws:dynamodb:${REGION}:${account}:table/${table}`;
  const watch = 'watch#slack#deny-test#deny-test-connector#T0DENYTEST#D0DENYTEST:1800000000.000001';
  const at = (key, attributes) => ({ 'dynamodb:LeadingKeys': key, ...(attributes ? { 'dynamodb:Attributes': attributes } : {}) });
  console.log(`offboarding role: ${off}`);
  await allowed('offboarding deletes a private thread\'s index row', off, 'dynamodb:DeleteItem', store, at('surface-dm#deny-test-connector#deny-test-conversation#U0DENYTEST'));
  await refused('offboarding, a delete of a conversation\'s row', off, 'dynamodb:DeleteItem', store, at('arn:aws:chime:us-east-1:000000000000:app-instance/deny-test/channel/deny-test'));
  await refused('offboarding, a delete of a Slack watch', off, 'dynamodb:DeleteItem', store, at(watch));
  await refused('offboarding, a delete of a message\'s index row', off, 'dynamodb:DeleteItem', store, at('surface-ref#deny-test-connector#m-1'));
  await allowed('offboarding strips a Slack watch\'s user and marks it ended', off, 'dynamodb:UpdateItem', store, at(watch, ['channelArn', 'user', 'ended']));
  await refused('offboarding, another attribute of a Slack watch (its classification)', off, 'dynamodb:UpdateItem', store, at(watch, ['channelArn', 'classification']));
  await refused('offboarding, another attribute of a Slack watch (its conversation)', off, 'dynamodb:UpdateItem', store, at(watch, ['channelArn', 'room']));
  await refused('offboarding, a Slack watch\'s expiry', off, 'dynamodb:UpdateItem', store, at(watch, ['channelArn', 'ttl']));
  await refused('offboarding, its own attributes and one more on a Slack watch', off, 'dynamodb:UpdateItem', store, at(watch, ['channelArn', 'user', 'ended', 'ttl']));
  // ANOTHER KEY FAMILY: the older member-lookup statement admits `memberIdentities` and `onboardingIntake` on any key, never `user`.
  await refused('offboarding, a user on another watch family', off, 'dynamodb:UpdateItem', store, at('watch#ref#deny-test#deny-test-connector#R0DENYTEST', ['channelArn', 'user']));
  await refused('offboarding, a user on a message\'s index row', off, 'dynamodb:UpdateItem', store, at('surface-ref#deny-test-connector#m-1', ['channelArn', 'user']));
  await refused('offboarding, an ended mark on a private thread\'s index row', off, 'dynamodb:UpdateItem', store, at('surface-dm#deny-test-connector#deny-test-conversation#U0DENYTEST', ['channelArn', 'ended']));
  // NO OTHER WRITE: no put, no batch, and no delete of a response's or a binding's index row.
  await refused('offboarding, a put of a Slack watch', off, 'dynamodb:PutItem', store, at(watch, ['channelArn', 'user', 'ended']));
  await refused('offboarding, a batch write of a Slack watch', off, 'dynamodb:BatchWriteItem', store, at(watch));
  await refused('offboarding, a batch write of a private thread\'s index row', off, 'dynamodb:BatchWriteItem', store, at('surface-dm#deny-test-connector#deny-test-conversation#U0DENYTEST'));
  await refused('offboarding, a delete of a response\'s index row', off, 'dynamodb:DeleteItem', store, at('surface-group#deny-test-connector#deny-test-conversation#grp-1'));
  await refused('offboarding, a delete of a binding claim', off, 'dynamodb:DeleteItem', store, at('surface-bind#deny-test-connector#deny-test-conversation'));
  await refused('offboarding, a user on a response\'s index row', off, 'dynamodb:UpdateItem', store, at('surface-group#deny-test-connector#deny-test-conversation#grp-1', ['channelArn', 'user']));
}

let redactKnownOnce = false;
/**
 * WHAT IAM CAN NAME FOR A REDACTION: the Amazon Chime SDK's resource types for `chime:RedactChannelMessage`, from the programmatic
 * service authorization reference. Today they are a channel and an app instance user or bot, so a moderator person's session can redact
 * another member's message in its conversation and IAM cannot refuse it (stated, not passed). The action takes no condition key of
 * its own, and its resource types none but the global `aws:` keys. A message-level resource or a service condition key appearing (on
 * the action or on a resource type it takes), or a reference that cannot be read, fails the run: either means the redact session
 * policy may now be able to name the one message.
 */
async function messageLevelRedactResource() {
  let resources;
  let keys;
  try {
    const ref = await (await fetch('https://servicereference.us-east-1.amazonaws.com/v1/chime/chime.json')).json();
    const action = (ref.Actions || []).find((x) => x.Name === 'RedactChannelMessage');
    resources = action?.Resources?.map((r) => r.Name);
    const own = action?.ActionConditionKeys ?? [];
    const ofResources = (ref.Resources || []).filter((r) => Array.isArray(resources) && resources.includes(r.Name)).map((r) => r.ConditionKeys ?? []);
    keys = [own, ...ofResources].every(Array.isArray) ? [own, ...ofResources].flat() : null;
  } catch (err) {
    fail(`the service authorization reference could not be read (${err?.name || err}): what IAM can name for a redaction is unchecked`);
    return;
  }
  const known = ['app-instance-bot', 'app-instance-user', 'channel'];
  if (!Array.isArray(resources)) fail('the service authorization reference names no RedactChannelMessage action');
  else if (resources.some((r) => !known.includes(r))) fail(`chime:RedactChannelMessage now takes ${resources.join(', ')}: pin the vend's redact session policy to the one message`);
  else if (!keys) fail('the service authorization reference lists RedactChannelMessage\'s condition keys in a shape this check does not read');
  else if (keys.some((k) => typeof k !== 'string' || !k.startsWith('aws:'))) fail(`chime:RedactChannelMessage now takes the condition key(s) ${keys.filter((k) => !String(k).startsWith('aws:')).join(', ')}: pin the vend's redact session policy to the one message where one names it`);
  else console.log('  KNOWN NOT REFUSABLE BY IAM  a moderator person\'s session redacting another member\'s message in its conversation: chime:RedactChannelMessage takes no message-level resource; the vend\'s grant record names the message');
}

/**
 * 6. THE MIRROR'S RETRY QUEUE HAS ONE PRODUCER, the notification bridge's role. A send from this script's own credentials (an operator,
 * not the bridge) must be refused by the queue: a real call, whose body the bridge would drop as malformed were it ever admitted. The
 * queue's own policy must also hold the deny, with the bridge's role as its one exception, so the refusal is the queue's and not the
 * caller's missing grant.
 */
async function mirrorRetryQueue(account, name, o = {}) {
  const bridge = `arn:aws:iam::${account}:role/${notificationBridgeRoleName(RES_PREFIX)}`;
  let url;
  try {
    url = (await sqs.send(new GetQueueUrlCommand({ QueueName: name }))).QueueUrl;
  } catch (err) {
    fail(`no ${name} queue (${err?.name || err}): ${name}'s one producer is unproven`);
    return;
  }
  const attributes = (await sqs.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ['Policy', 'KmsMasterKeyId', 'MessageRetentionPeriod'] }))).Attributes || {};
  const policy = JSON.parse(attributes.Policy || '{}');
  // A TARGETED RETRY CARRIES WORDS: its queue is encrypted under a customer key (never SQS's own), and keeps them two hours at most.
  if (o.encrypted) {
    attributes.KmsMasterKeyId && !attributes.KmsMasterKeyId.endsWith('alias/aws/sqs') ? pass(`${name} is encrypted under its own key`) : fail(`${name} is not encrypted under its own key (${attributes.KmsMasterKeyId ?? 'none'})`);
    Number(attributes.MessageRetentionPeriod) <= 7200 ? pass(`${name} keeps a body two hours at most`) : fail(`${name} keeps a body ${attributes.MessageRetentionPeriod} seconds`);
    if (attributes.KmsMasterKeyId) await targetedKeyPolicy(attributes.KmsMasterKeyId, bridge, name);
  }
  const deny = (policy.Statement || []).find((x) => x.Effect === 'Deny' && [].concat(x.Action).includes('sqs:SendMessage'));
  const except = [].concat(deny?.Condition?.ArnNotEquals?.['aws:PrincipalArn'] ?? []);
  deny && (deny.Principal === '*' || JSON.stringify(deny.Principal) === '{"AWS":"*"}') && except.length === 1 && except[0] === bridge
    ? pass(`${name}'s policy refuses every sender but ${bridge}`)
    : fail(`${name}'s policy does not hold the one-producer deny: ${JSON.stringify(deny ?? null)}`);
  try {
    await sqs.send(new SendMessageCommand({ QueueUrl: url, MessageBody: JSON.stringify({ denyTest: true }) }));
    fail(`a send to ${name} by ${(await sts.send(new GetCallerIdentityCommand({}))).Arn}, not the bridge, was ADMITTED`);
  } catch (err) {
    const name2 = err?.name || '';
    /AccessDenied/.test(name2) ? pass(`a send to ${name} by another principal: refused (${name2})`) : fail(`a send to ${name} failed as ${name2 || err}, not AccessDenied`);
  }
}

/**
 * THE TARGETED RETRY KEY'S POLICY, as deployed: the bridge's role is the one principal that may encrypt, decrypt or generate a data key
 * with it, and the account, which administers the key so CloudFormation can update it, holds no action that creates a grant around the
 * policy (`kms:Create*`, `kms:CreateGrant`, `kms:*`).
 */
async function targetedKeyPolicy(keyId, bridge, name) {
  let doc;
  try {
    doc = JSON.parse((await kms.send(new GetKeyPolicyCommand({ KeyId: keyId, PolicyName: 'default' }))).Policy || '{}');
  } catch (err) {
    fail(`${name}'s key policy could not be read (${err?.name || err}): who may decrypt its words is unproven`);
    return;
  }
  const actions = (st) => [].concat(st.Action ?? []);
  const principals = (st) => [].concat(st.Principal?.AWS ?? st.Principal ?? []);
  const users = (doc.Statement || []).filter((st) => st.Effect === 'Allow' && actions(st).some((a) => /^kms:(\*|Decrypt|Encrypt|GenerateDataKey|ReEncrypt)/.test(a)));
  users.length === 1 && principals(users[0]).length === 1 && principals(users[0])[0] === bridge
    ? pass(`${name}'s key: the bridge's role is the one principal that encrypts or decrypts with it`)
    : fail(`${name}'s key: encrypt or decrypt is granted to ${JSON.stringify(users.map(principals))}`);
  const grants = (doc.Statement || []).filter((st) => st.Effect === 'Allow' && actions(st).some((a) => a === 'kms:*' || a === 'kms:Create*' || a === 'kms:CreateGrant'));
  grants.length ? fail(`${name}'s key: ${JSON.stringify(grants.map((st) => st.Sid))} may create a grant around its policy`) : pass(`${name}'s key: no principal may create a grant around its policy`);
  const admin = (doc.Statement || []).find((st) => st.Effect === 'Allow' && actions(st).includes('kms:Put*'));
  admin ? pass(`${name}'s key: the account administers it (CloudFormation can update it)`) : fail(`${name}'s key: no statement lets the account change its policy; CloudFormation cannot update it`);
}

main().catch((err) => { console.error(err); process.exit(2); });
