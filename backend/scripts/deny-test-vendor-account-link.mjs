#!/usr/bin/env node
/**
 * DENY-TEST: A VENDOR ACCOUNT IS LINKED ONLY THROUGH THE LINK ROUTES' OWN ROLE, ONLY UNDER A LINKING CONNECTOR'S OWN ROWS, AND ONLY
 * FROM A PERSON'S OWN SESSION (P-13; demo/portable-assistants/integrated/PLAN.md section 6.2, C9, C10, C15).
 *
 * Against the DEPLOYED `Identity` and `PersonApi` stacks. The linking connectors are read from the deployed link function's own
 * configuration (`CONNECTORS`), so a connector declared later is covered without an edit here.
 *
 *   1. THE ROLE IS BOUNDED: the link routes' role carries a permissions boundary.
 *   2. NEVER A SIGN-IN: a put, update or delete of an `Identities` row under each registry issuer's namespace, or of an offboarded
 *      marker, or with no key at all, is denied (`iam:SimulatePrincipalPolicy`, with `dynamodb:LeadingKeys`).
 *   3. NOTHING BEYOND ITS REACH: no Amazon Chime SDK, KMS, Lambda or EventBridge action; no secret outside the connectors' own.
 *   4. CONTROL, for each linking connector: a put and a delete of `<connector id>|<user id>` are allowed, and its OAuth client
 *      secret may be read. With no linking connector, the same put under a connector-shaped key is denied: the routes exist and
 *      reach nothing.
 *   5. NO SESSION, NO LINK: each link route answers 401 or 403 to a request with no token and to one with a forged token, at the
 *      deployed edge authorizer.
 *   6. A VENDOR ACCOUNT LINKED FROM A CLIENT SURFACE'S APP HOME (integrated edition PLAN, Phase 4b step 1), where a slack connector and
 *      a connector declaring `link.surfaceRedirectUri` are declared: CONTROL an offer started, verified and taken, a pending link
 *      written, each sender's `link-confirm` alias invoked and each slack connector's OAuth client read for Sign in with Slack (allowed);
 *      REFUSED an offer or a Slack link token minted here, a link token updated, another key in the token table, an update of
 *      `Identities`, each sender's `vend`, `mirror` and `pin` aliases, and each slack connector's bot token; a forged offer, no offer, a
 *      forged Slack state with no binding cookie or a forged one, and a forged vendor state with no binding or a forged one, answer 400
 *      with no redirect, no binding set, a strict CSP and no referrer, at the person pages (`PersonPagesUrl`), whose web ACL and its
 *      association with their stage are deployed, while PersonApi's HTTP API serves no offer page; the confirm route answers 403 to an
 *      unsigned call. With `--prove-limit`, one address is refused 429 with `Retry-After: 300` past the per-address limit (this holds
 *      the address out of the link pages for five minutes).
 *      A pending link decided by an update, and an unlinked account's removal reading a conversation's surfaces by its key, are
 *      allowed. Built 2026-11-25, never run: UNPROVEN, awaiting deploy.
 *
 * Nothing is linked and nothing is sent to a vendor.
 *
 * USAGE
 *   AWS_PROFILE=<profile> AE_INSTANCE_NAME=<instance> node backend/scripts/deny-test-vendor-account-link.mjs
 *
 * Needs the backend built (`npm run build`). Exit 0 = every refusal held; 1 = a gap; 2 = a setup error.
 */
import { createRequire } from 'node:module';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { IAMClient, GetRoleCommand, SimulatePrincipalPolicyCommand } from '@aws-sdk/client-iam';
import { LambdaClient, GetFunctionConfigurationCommand } from '@aws-sdk/client-lambda';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';

const require = createRequire(import.meta.url);
const { listStackResources } = require('./lib/stack-resources.cjs');
const { resolveStackPrefix, resolveInstanceName } = require('./lib/stack-lookup.cjs');
const { PERSON_PAGES_PER_ADDRESS: PER_ADDRESS } = require('../lib/constructs/person-pages-api.js');
const { VENDOR_OFFER_PREFIX, VENDOR_PENDING_PREFIX, connectorSecretNames, surfaceLinkableConnectors, surfaceSenderFunctionName } = require('../lib/config/connectors.js');

const REGION = process.env.AWS_REGION || 'us-east-1';
const PREFIX = resolveStackPrefix(process.env);
const RES_PREFIX = resolveInstanceName(process.env);
const cfn = new CloudFormationClient({ region: REGION });
const iam = new IAMClient({ region: REGION });
const lambda = new LambdaClient({ region: REGION });
const sts = new STSClient({ region: REGION });

const failures = [];
const pass = (m) => console.log(`  PASS  ${m}`);
const fail = (m) => { failures.push(m); console.error(`  FAIL  ${m}`); };
const ctx = (key, value) => ({ ContextKeyName: key, ContextKeyValues: [value], ContextKeyType: 'string' });
const ctxList = (key, values) => ({ ContextKeyName: key, ContextKeyValues: values, ContextKeyType: 'stringList' });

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
  const roleName = find('AWS::IAM::Role', /^VendorAccountLinkRole/);
  const fnName = find('AWS::Lambda::Function', /^VendorAccountLinkVendorAccountLinkRoutes/);
  const identitiesTable = find('AWS::DynamoDB::Table', /^IdentitiesTable/);
  if (!roleName || !fnName || !identitiesTable) { console.error('the Identity stack has no vendor-account link role, function or Identities table: deploy this build'); process.exit(2); }
  const roleArn = `arn:aws:iam::${account}:role/${roleName}`;
  const table = `arn:aws:dynamodb:${REGION}:${account}:table/${identitiesTable}`;
  const env = (await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: fnName }))).Environment?.Variables || {};
  const linking = JSON.parse(env.CONNECTORS || '[]');
  const issuers = (() => { try { return JSON.parse(env.TRUSTED_ISSUERS || '[]').map((i) => i.id ?? i.i).filter(Boolean); } catch { return []; } })();

  console.log(`link role ${roleArn}; linking connectors: ${linking.map((c) => c.id).join(', ') || 'none'}`);
  // 1.
  (await iam.send(new GetRoleCommand({ RoleName: roleName }))).Role?.PermissionsBoundary?.PermissionsBoundaryArn
    ? pass('the role carries a permissions boundary') : fail('the link role carries no permissions boundary');
  // 2.
  for (const issuer of issuers.length ? issuers : ['deployment']) {
    for (const action of ['dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:UpdateItem']) {
      await denied(`a sign-in row of ${issuer}`, roleArn, action, table, [ctx('dynamodb:LeadingKeys', `${issuer}|deny-test`)]);
    }
  }
  await denied('an offboarded marker', roleArn, 'dynamodb:PutItem', table, [ctx('dynamodb:LeadingKeys', 'revoked#pagerduty#deny-test')]);
  await denied('a write naming no key', roleArn, 'dynamodb:PutItem', table);
  // 3.
  await denied('a conversation', roleArn, 'chime:SendChannelMessage', `arn:aws:chime:${REGION}:${account}:app-instance/deny-test/channel/deny-test`);
  await denied('a key', roleArn, 'kms:Decrypt', `arn:aws:kms:${REGION}:${account}:key/deny-test`);
  await denied('a function', roleArn, 'lambda:InvokeFunction', `arn:aws:lambda:${REGION}:${account}:function:deny-test`);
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
  await denied('the default bus', roleArn, 'events:PutEvents', `arn:aws:events:${REGION}:${account}:event-bus/default`);
  await denied('another secret', roleArn, 'secretsmanager:GetSecretValue', `arn:aws:secretsmanager:${REGION}:${account}:secret:${RES_PREFIX}/analytics-db/master-AbCdEf`);
  await denied('an undeclared connector\'s secret', roleArn, 'secretsmanager:GetSecretValue', `arn:aws:secretsmanager:${REGION}:${account}:secret:${connectorSecretNames(RES_PREFIX, 'deny-test-other').oauthClient}-AbCdEf`);
  // 4.
  for (const c of linking) {
    await allowed(`${c.id}'s own row`, roleArn, 'dynamodb:PutItem', table, [ctx('dynamodb:LeadingKeys', `${c.id}|PDENYTEST`)]);
    await allowed(`${c.id}'s own row`, roleArn, 'dynamodb:DeleteItem', table, [ctx('dynamodb:LeadingKeys', `${c.id}|PDENYTEST`)]);
    await allowed(`${c.id}'s OAuth client`, roleArn, 'secretsmanager:GetSecretValue', `arn:aws:secretsmanager:${REGION}:${account}:secret:${connectorSecretNames(RES_PREFIX, c.id).oauthClient}-AbCdEf`);
  }
  if (!linking.length) await denied('a connector-shaped row with no linking connector', roleArn, 'dynamodb:PutItem', table, [ctx('dynamodb:LeadingKeys', 'pagerduty|PDENYTEST')]);
  // 5.
  const outputs = (await cfn.send(new DescribeStacksCommand({ StackName: `${PREFIX}PersonApi` }))).Stacks?.[0]?.Outputs || [];
  const base = (outputs.find((o) => o.OutputKey === 'PersonApiUrl')?.OutputValue || '').replace(/\/$/, '');
  if (!base) { console.error('the PersonApi stack publishes no PersonApiUrl'); process.exit(2); }
  const id = linking[0]?.id || 'pagerduty';
  const routes = [['GET', '/connectors/links'], ['POST', `/connectors/${id}/link`], ['POST', `/connectors/${id}/link/callback`], ['DELETE', `/connectors/${id}/link`]];
  for (const [method, path] of routes) {
    for (const [label, headers] of [['no token', {}], ['a forged token', { Authorization: 'Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJkZW55LXRlc3QifQ.' }]]) {
      const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: method === 'POST' ? JSON.stringify({ codeChallenge: 'x'.repeat(43), code: 'c', state: 's'.repeat(43), codeVerifier: 'v'.repeat(43) }) : undefined });
      [401, 403].includes(res.status) ? pass(`${method} ${path} with ${label}: ${res.status}`) : fail(`${method} ${path} with ${label} answered ${res.status}`);
    }
  }
  // 6. A VENDOR ACCOUNT LINKED FROM A CLIENT SURFACE'S APP HOME, where its routes are served.
  // THE CONFIGURATION'S OWN RULE (`surfaceLinkableConnectors`), the one the deployed routes and the vend's buttons are built from.
  const surfaceLinkable = surfaceLinkableConnectors(linking);
  if (env.SURFACE_LINK_TABLE && surfaceLinkable.length) {
    const tokens = `arn:aws:dynamodb:${REGION}:${account}:table/${env.SURFACE_LINK_TABLE}`;
    const keyed = (k) => [ctx('dynamodb:LeadingKeys', k)];
    const offerKey = `${VENDOR_OFFER_PREFIX}deny-test`;
    const pendingKey = `${VENDOR_PENDING_PREFIX}deny-test`;
    await allowed('an offer started once', roleArn, 'dynamodb:UpdateItem', tokens, keyed(offerKey));
    await allowed('an offer taken once', roleArn, 'dynamodb:DeleteItem', tokens, keyed(offerKey));
    await allowed('a pending link written', roleArn, 'dynamodb:PutItem', tokens, keyed(pendingKey));
    // A PENDING LINK IS DECIDED ONCE BY AN UPDATE, which the same press retried decides again.
    await allowed('a pending link decided', roleArn, 'dynamodb:UpdateItem', tokens, keyed(pendingKey));
    await denied('an offer minted by the link routes', roleArn, 'dynamodb:PutItem', tokens, keyed(offerKey));
    await denied('a link token updated', roleArn, 'dynamodb:UpdateItem', tokens, keyed('surface-link#deny-test'));
    await denied('another key in the token table', roleArn, 'dynamodb:UpdateItem', tokens, keyed('deny-test#x'));
    await denied('an update of Identities', roleArn, 'dynamodb:UpdateItem', table, keyed(`${surfaceLinkable[0].id}|PDENYTEST`));
    // THE SIGN IN WITH SLACK LEG: the offer is marked verified by the same update grant, and the link routes mint no Slack link token.
    await denied('a Slack link token minted by the link routes', roleArn, 'dynamodb:PutItem', tokens, keyed('surface-link#deny-test'));
    for (const s of linking.filter((c) => c.vendor === 'slack')) {
      const sender = (alias) => `arn:aws:lambda:${REGION}:${account}:function:${surfaceSenderFunctionName(RES_PREFIX, s.id)}:${alias}`;
      await allowed(`${s.id}'s card alias`, roleArn, 'lambda:InvokeFunction', sender('link-confirm'));
      for (const alias of ['vend', 'mirror', 'pin']) await denied(`${s.id}'s ${alias} alias`, roleArn, 'lambda:InvokeFunction', sender(alias));
      // Sign in with Slack proves the presser in the browser that opened the offer, through this app's own client.
      await allowed(`${s.id}'s Sign in with Slack client`, roleArn, 'secretsmanager:GetSecretValue', `arn:aws:secretsmanager:${REGION}:${account}:secret:${connectorSecretNames(RES_PREFIX, s.id).oauthClient}-AbCdEf`);
      await denied(`${s.id}'s bot token`, roleArn, 'secretsmanager:GetSecretValue', `arn:aws:secretsmanager:${REGION}:${account}:secret:${connectorSecretNames(RES_PREFIX, s.id).slackBotToken}-AbCdEf`);
    }
    // AN UNLINKED ACCOUNT'S REMOVAL reads a conversation's surfaces by its key, and nothing else of the row.
    const channelContext = `arn:aws:dynamodb:${REGION}:${account}:table/${PREFIX}Conversations-ChannelContextTable-DENYTEST`;
    const channelKey = ctx('dynamodb:LeadingKeys', `${env.APP_INSTANCE_ARN}/channel/deny-test`);
    await allowed('a conversation\'s surfaces, read by its key', roleArn, 'dynamodb:GetItem', channelContext, [channelKey, ctxList('dynamodb:Attributes', ['channelArn', 'surfaces'])]);
    await denied('a conversation\'s other attributes', roleArn, 'dynamodb:GetItem', channelContext, [channelKey, ctxList('dynamodb:Attributes', ['channelArn', 'participantRoles'])]);
    // THE PAGES ARE THE PERSON PAGES', behind AWS WAF: PersonApi publishes their URL and holds the web ACL and its association with
    // their stage, and PersonApi's own HTTP API serves none of them.
    const pagesBase = (outputs.find((o) => o.OutputKey === 'PersonPagesUrl')?.OutputValue || '').replace(/\/$/, '');
    if (!pagesBase) { fail('the PersonApi stack publishes no PersonPagesUrl, so no per-address limit stands in front of the link pages'); process.exit(1); }
    const personApi = await listStackResources(cfn, `${PREFIX}PersonApi`);
    const deployed = (type) => personApi.filter((r) => r.ResourceType === type && /_COMPLETE$/.test(r.ResourceStatus || '') && !/DELETE/.test(r.ResourceStatus || ''));
    deployed('AWS::WAFv2::WebACL').length === 1 && deployed('AWS::WAFv2::WebACLAssociation').length === 1
      ? pass('the person pages\' web ACL and its association with their stage are deployed')
      : fail(`the person pages' web ACL (${deployed('AWS::WAFv2::WebACL').length}) or its stage association (${deployed('AWS::WAFv2::WebACLAssociation').length}) is not deployed`);
    // THE ROUTES: a forged offer or state, or Slack's return with no binding cookie, answers the refusal page, never a redirect, under a
    // CSP, and sets no binding; the confirm route refuses an unsigned call.
    const c = surfaceLinkable[0].id;
    {
      const res = await fetch(`${base}/connectors/${c}/link/offer?offer=${'x'.repeat(43)}`, { redirect: 'manual' });
      [403, 404].includes(res.status) ? pass(`PersonApi's HTTP API serves no offer page: ${res.status}`) : fail(`PersonApi's HTTP API answered the offer page ${res.status}`);
    }
    for (const [label, path, cookie] of [
      ['a forged offer', `/connectors/${c}/link/offer?offer=${'x'.repeat(43)}`],
      ['no offer', `/connectors/${c}/link/offer`],
      ['a forged Slack state and no binding', `/connectors/${c}/link/signed-in?code=c&state=${'s'.repeat(43)}`],
      ['a forged Slack state and a forged binding', `/connectors/${c}/link/signed-in?code=c&state=${'s'.repeat(43)}`, `__Host-ae-vendor-link-${c}=${'b'.repeat(43)}`],
      ['a forged state', `/connectors/${c}/link/return?code=c&state=${'s'.repeat(43)}`],
      ['a forged state and a forged binding', `/connectors/${c}/link/return?code=c&state=${'s'.repeat(43)}`, `__Host-ae-vendor-link-${c}=${'b'.repeat(43)}`],
    ]) {
      const res = await fetch(`${pagesBase}${path}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
      const csp = res.headers.get('content-security-policy') || '';
      const setsBinding = /__(?:Host|Secure)-ae-vendor-link[^=]*=[^;]/.test(res.headers.get('set-cookie') || '');
      res.status === 400 && !res.headers.get('location') && !setsBinding && csp.includes("default-src 'none'") && res.headers.get('referrer-policy') === 'no-referrer'
        ? pass(`GET ${path.split('?')[0]} with ${label}: 400, no redirect, no binding, a strict CSP`)
        : fail(`GET ${path.split('?')[0]} with ${label} answered ${res.status} (location ${res.headers.get('location') ?? 'none'}, set-cookie ${res.headers.get('set-cookie') ?? 'none'}, CSP "${csp}")`);
    }
    const confirm = await fetch(`${base}/surface/premium/people/deny-test/vendor-links/${'l'.repeat(43)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'confirm' }) });
    confirm.status === 403 ? pass('POST the confirm route unsigned: 403') : fail(`POST the confirm route unsigned answered ${confirm.status}`);
    // THE PER-ADDRESS LIMIT, ONLY WHEN ASKED (`--prove-limit`): this address opens a forged offer until AWS WAF answers 429, which holds
    // this address out of the link pages for up to five minutes. AWS WAF counts with a short lag, so the requests run past the limit.
    if (process.argv.includes('--prove-limit')) {
      let limited;
      for (let i = 0; i < PER_ADDRESS * 3 && !limited; i++) {
        const res = await fetch(`${pagesBase}/connectors/${c}/link/offer?offer=${'x'.repeat(43)}`, { redirect: 'manual' });
        if (res.status === 429) limited = { at: i + 1, retryAfter: res.headers.get('retry-after') };
        else if (i % 25 === 24) await new Promise((r) => setTimeout(r, 2000));
      }
      limited && limited.at > PER_ADDRESS / 2 && limited.retryAfter === '300'
        ? pass(`one address is refused 429 after ${limited.at} requests, with Retry-After 300 (limit ${PER_ADDRESS} in five minutes)`)
        : fail(limited ? `the 429 came after ${limited.at} requests, Retry-After ${limited.retryAfter}` : `no 429 after ${PER_ADDRESS * 3} requests from one address`);
    } else {
      console.log('the per-address limit itself is proven with --prove-limit, which holds this address out of the link pages for five minutes');
    }
  } else {
    console.log('no connector is linkable from a client surface here: section 6 has nothing to prove');
  }
  console.log(failures.length ? `\n${failures.length} gap(s)` : '\nevery refusal held');
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => { console.error(err?.message ?? err); process.exit(2); });
