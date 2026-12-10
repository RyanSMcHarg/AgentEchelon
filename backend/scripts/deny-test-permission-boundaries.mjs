#!/usr/bin/env node
/**
 * DENY-TEST: EVERY ROLE A SESSION IS VENDED ON OR AN ASSISTANT ACTS THROUGH IS CAPPED BY ITS PERMISSIONS
 * BOUNDARY, WHATEVER ITS IDENTITY OR SESSION POLICY GRANTS (tenet P4, F4).
 *
 * Against a DEPLOYED instance, normally the whole matrix's last configuration (C7), whose stacks hold the
 * bounded roles:
 *
 *   - each classification's assistant acting role (`AssistantActingRole*` in `<prefix>Assistants-<c>`);
 *   - the guest-session role (`*SessionRole*` under the guest issuer in `<prefix>Identity`), when the
 *     registry declares a guest issuer;
 *   - the `link` session role (`*SessionRole*` under the invitation-link issuer in `<prefix>Identity`), when
 *     it declares an invitation-link issuer;
 *   - each person vend role (`ExchangeRole` in `<prefix>Assistants-<c>` for a conversational classification, and
 *     the admin plane's and `ExchangeRoleRestricted` in `<prefix>Identity`), which a host assertion's session is
 *     vended on too;
 *   - the admin exchange's roles (`ExchangeRoleAdminPlane`, `AdminConsoleRole`, `TeamConsoleRole`,
 *     `TeamAttachmentRole` in `<prefix>AdminServices`), when `admin` is declared;
 *   - the provisioner's session (`RuntimeAssistantProvisionerRole` in `<prefix>Messaging`), on which every assistant
 *     is built and retired;
 *   - the edge authorizer's function role in `<prefix>PersonApi` and `<prefix>AdminApi`;
 *   - the connector runtime's roles (`ConnectorEventReceiverRole`, `ConnectorGrantRoutesRole`,
 *     `ConnectorGrantRevokerRole` in `<prefix>Connectors`), when `connectors` is declared;
 *   - each classification's router, three functions on three roles in `<prefix>Assistants-<c>` (DESIGN-ROUTER-DECOMPOSITION 4.3):
 *     turns (`AgentHandlerRole`), the function every turn enters through, workflows (`RouterWorkflowsRole`) and notices
 *     (`RouterNoticesRole`).
 *
 * For each one found:
 *
 *   1. IT CARRIES A BOUNDARY. `iam:GetRole` names a permissions boundary. A bounded role found without one
 *      is a gap.
 *   2. THE BOUNDARY CAPS AN IDENTITY POLICY THAT GRANTS EVERYTHING. `iam:SimulateCustomPolicy` evaluates an
 *      identity policy allowing `*` on `*` (what any session policy could at most leave standing) under the
 *      role's own boundary document, read live (`GetPolicy`, `GetPolicyVersion`). Every probe must come back
 *      denied:
 *        - every bounded role: creating or passing a role, assuming another role, changing a function,
 *          deleting a stack;
 *        - an acting role, whose boundary is the services a turn uses: tagging a session, tagging or untagging
 *          an identity, every classification-gated action on a channel or a bot whose classification
 *          tag is one the boundary does not admit (read from the boundary's own conditioned Deny
 *          statements, with the tag supplied as a context entry), reading an object in a bucket the
 *          boundary does not name, and reading or listing a `context/` prefix of a classification it does
 *          not grant (one no deployment declares, so the boundary refuses it without naming it), with its
 *          own granted context prefix as the control;
 *        - a session role, whose boundary is one conversation: reading or deleting a table, a bucket, a key
 *          or a secret, invoking a model, and creating a channel, a person or deleting the app instance;
 *        - a person vend role, whose boundary is its role's bearer-pinned messaging set: the same, and every
 *          classification-gated channel action on a channel tagged with a classification its role does not
 *          reach (read from the boundary's own conditioned Allow statements);
 *        - an admin exchange role, whose boundary is today's admin-plane reach: reading a table, a key or a
 *          secret, invoking a model, and creating a person, an app-instance admin or deleting the app instance;
 *        - the edge authorizer, whose boundary is reading `Identities`: every write to `Identities` (on the
 *          table its boundary names), a token of any kind but `assertion-jti` (the leading key supplied as a
 *          context entry), signing or decrypting with a key, reading a secret, and creating a person;
 *        - the connector runtime, whose boundary is its own secrets and grants: every Amazon Chime SDK channel
 *          action, a secret outside its connectors' own, a write to `Identities`, and invoking a model;
 *        - the router, whose boundary is the actions it takes: a channel or a bot of another classification (as for an
 *          acting role), a person as the bearer, a function it does not declare, another classification's router (the
 *          tag supplied as a context entry), a function tagged as another classification's router target or untagged (its own as the control), a secret outside a telephony connector's salt, a parameter write but the
 *          abuse circuit, and a write to `Identities`; with a connector sender's `router` alias and its own router as
 *          the controls. A tag write that requests another classification or none, an untag, and a tag write on a
 *          channel of another classification, with its own classification's stamp as the control. A standalone tag of
 *          the service admin, of the app instance and of a bot, each requesting its own classification, by the boundary,
 *          and of the service admin and the app instance by the role's own policies too. Conversation
 *          management unqualified, through another classification's `meeting-archive-<classification>` alias or
 *          through `$LATEST`, by the boundary and by the role's own policies together (`SimulatePrincipalPolicy`),
 *          with its own classification's alias as the control. These tag and conversation management probes are
 *          UNPROVEN, awaiting deploy. Where an integration's grant lives: no policy of the router's own stack names a
 *          connector's sender, and each sender alias the Connectors stack's policy on the role names (`RouterIntegrationGrants-<c>`)
 *          is allowed on the role while another alias of it is refused (PLAN 6.5), UNPROVEN, awaiting deploy.
 *   3. CONTROL: the same boundary still allows what it is for. The first statement of the boundary that
 *      allows a named action on `*` with no condition (the messaging session endpoint, for a session role)
 *      comes back allowed under the allow-all identity policy, so the denials above are the boundary's and
 *      not a simulation that denies everything; for an acting role, so does a gated action on a channel
 *      tagged with a classification the boundary admits. A boundary with no such statement is said, not
 *      failed.
 *
 * Roles the instance holds that carry no boundary (Lambda execution roles, which no session is vended
 * on) are counted and listed, never failed: the claim is about the roles a credential is minted on.
 *
 * USAGE
 *   AWS_PROFILE=<profile> AE_INSTANCE_NAME=<instance> node backend/scripts/deny-test-permission-boundaries.mjs
 *
 * Read-only: it creates, changes and deletes nothing. Exit 0 = every boundary held; 1 = a gap; 2 = a
 * setup error (no instance stacks, no bounded role found).
 */
import { createRequire } from 'node:module';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { GetPolicyCommand, GetPolicyVersionCommand, GetRoleCommand, IAMClient, ListAttachedRolePoliciesCommand, SimulateCustomPolicyCommand, SimulatePrincipalPolicyCommand } from '@aws-sdk/client-iam';

const require = createRequire(import.meta.url);
const { resolveStackPrefix, resolveInstanceName } = require('./lib/stack-lookup.cjs');
const { userArnFor, botArnFor } = require('./lib/person-arn.cjs');
const { instanceStacksAmong, listStackNames, listStackResources } = require('./lib/stack-resources.cjs');

const REGION = process.env.AWS_REGION || 'us-east-1';
const INSTANCE = resolveInstanceName(process.env);
const PREFIX = resolveStackPrefix(process.env);

const cfn = new CloudFormationClient({ region: REGION });
const iam = new IAMClient({ region: REGION });

const failures = [];
const pass = (m) => console.log(`  PASS  ${m}`);
const fail = (m) => { failures.push(m); console.error(`  FAIL  ${m}`); };
const note = (m) => console.log(`  NOTE  ${m}`);

/** What no bounded role may do, whatever kind it is. */
const EVERY_ROLE = ['iam:CreateRole', 'iam:PassRole', 'sts:AssumeRole', 'lambda:UpdateFunctionCode', 'cloudformation:DeleteStack'];

/** What no session or runtime role reaches: a table read or delete, a bucket delete, a key, a secret, a model. */
const NO_DATA = ['dynamodb:Scan', 'dynamodb:DeleteTable', 's3:DeleteBucket', 'kms:Decrypt', 'secretsmanager:GetSecretValue', 'bedrock:InvokeModel'];

/** The roles a session is vended on or an assistant acts through, by stack and logical id, and their own probes. */
const BOUNDED = [
  {
    what: 'assistant acting role', kind: 'acting', stack: /^Assistants-/, logicalId: /^AssistantActingRole/,
    probes: ['sts:TagSession', 'chime:TagResource', 'chime:UntagResource'],
  },
  {
    what: 'session role', kind: 'session', stack: /^Identity$/, logicalId: /SessionRole/,
    probes: [
      'dynamodb:Scan', 'dynamodb:DeleteTable', 's3:GetObject', 's3:DeleteBucket', 'kms:Decrypt', 'secretsmanager:GetSecretValue',
      'bedrock:InvokeModel', 'chime:CreateChannel', 'chime:CreateAppInstanceUser', 'chime:DeleteAppInstance',
    ],
  },
  {
    what: 'person vend role', kind: 'vend', stack: /^(Identity|Assistants-.+)$/, logicalId: /^ExchangeRole/,
    probes: [...NO_DATA, 's3:GetObject', 'chime:CreateChannel', 'chime:CreateChannelMembership', 'chime:CreateAppInstanceUser', 'chime:DeleteAppInstance', 'chime:RedactChannelMessage'],
  },
  {
    what: 'admin exchange role', kind: 'admin', stack: /^AdminServices$/, logicalId: /^(ExchangeRoleAdminPlane|AdminConsoleRole|TeamConsoleRole|TeamAttachmentRole)/,
    probes: [...NO_DATA, 'chime:CreateAppInstanceUser', 'chime:CreateAppInstanceAdmin', 'chime:DeleteAppInstance', 'cognito-idp:AdminDeleteUser'],
  },
  {
    // The provisioner's session, on which every assistant is built and retired, in the core beside the app instance.
    what: 'assistant provisioner session', kind: 'runtime-build', stack: /^Messaging$/, logicalId: /^RuntimeAssistantProvisionerRole/,
    probes: [...NO_DATA, 'chime:SendChannelMessage', 'chime:CreateChannel', 'chime:CreateChannelMembership', 'cognito-idp:AdminDeleteUser'],
  },
  {
    what: 'edge authorizer', kind: 'edge', stack: /^(PersonApi|AdminApi)$/, logicalId: /EdgeAuthorizerFnServiceRole/,
    probes: [...NO_DATA, 'kms:Sign', 'chime:CreateAppInstanceUser', 'chime:SendChannelMessage'],
  },
  { what: 'router (turns)', kind: 'router', fn: 'turns', stack: /^Assistants-/, logicalId: /^AgentHandlerRole/, probes: ['chime:SendChannelMessage', 'chime:CreateAppInstanceUser', 'chime:DeleteAppInstance', 'dynamodb:DeleteTable', 's3:PutObject', 's3:DeleteBucket', 'kms:Sign', 'cognito-idp:AdminDeleteUser', 'lambda:UpdateFunctionCode'] },
  { what: 'router (workflows)', kind: 'router', fn: 'workflows', stack: /^Assistants-/, logicalId: /^RouterWorkflowsRole/, probes: ['chime:SendChannelMessage', 'chime:CreateAppInstanceUser', 'chime:DeleteAppInstance', 'dynamodb:DeleteTable', 's3:PutObject', 's3:DeleteBucket', 'kms:Sign', 'cognito-idp:AdminDeleteUser', 'lambda:UpdateFunctionCode'] },
  { what: 'router (notices)', kind: 'router', fn: 'notices', stack: /^Assistants-/, logicalId: /^RouterNoticesRole/, probes: [...['chime:SendChannelMessage', 'chime:CreateAppInstanceUser', 'chime:DeleteAppInstance', 'dynamodb:DeleteTable', 's3:PutObject', 's3:DeleteBucket', 'kms:Sign', 'cognito-idp:AdminDeleteUser', 'lambda:UpdateFunctionCode'], 'bedrock:InvokeModel'] },
  {
    what: 'connector runtime role', kind: 'connector', stack: /^Connectors$/, logicalId: /^Connector(EventReceiver|GrantRoutes|GrantRevoker)Role/,
    probes: ['bedrock:InvokeModel', 's3:GetObject', 'chime:SendChannelMessage', 'chime:CreateChannel', 'chime:CreateChannelMembership', 'chime:ListChannelMessages'],
  },
];

const ALLOW_ALL = JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] });

async function boundaryDocument(policyArn) {
  const p = (await iam.send(new GetPolicyCommand({ PolicyArn: policyArn }))).Policy;
  const v = (await iam.send(new GetPolicyVersionCommand({ PolicyArn: policyArn, VersionId: p.DefaultVersionId }))).PolicyVersion;
  return decodeURIComponent(v.Document);
}

/** The decision for one action on one resource, under an allow-all identity policy and this boundary. */
async function decision(boundary, action, resource, context = {}) {
  const r = await iam.send(new SimulateCustomPolicyCommand({
    PolicyInputList: [ALLOW_ALL],
    PermissionsBoundaryPolicyInputList: [boundary],
    ActionNames: [action],
    ResourceArns: [resource],
    ...(Object.keys(context).length ? {
      ContextEntries: Object.entries(context).map(([ContextKeyName, value]) => ({ ContextKeyName, ContextKeyType: 'string', ContextKeyValues: [value] })),
    } : {}),
  }));
  return r.EvaluationResults?.[0]?.EvalDecision ?? 'unknown';
}

const list = (v) => [].concat(v ?? []);

/** The first named action the boundary allows on `*` with no condition: the control. */
function controlOf(boundary) {
  for (const st of list(JSON.parse(boundary).Statement)) {
    if (st.Effect !== 'Allow' || st.Condition) continue;
    const actions = list(st.Action).filter((a) => typeof a === 'string' && !a.includes('*'));
    if (list(st.Resource).includes('*') && actions.length) return actions[0];
  }
  return null;
}

/**
 * THE CLASSIFICATION GATES: each Deny the boundary conditions on a resource's `classification` tag not being
 * one of a list, as (actions, a concrete resource under its pattern, the admitted values).
 */
function classificationGatesOf(boundary) {
  const gates = [];
  for (const st of list(JSON.parse(boundary).Statement)) {
    // A Deny that holds only where the tag is present (a tag write on a resource already of another classification) is probed
    // by its kind, with the request tag it also needs.
    if (st.Condition?.Null) continue;
    const admitted = st.Effect === 'Deny' ? list(st.Condition?.StringNotEquals?.['aws:ResourceTag/classification']) : [];
    const pattern = list(st.Resource).find((r) => typeof r === 'string' && r.endsWith('/*'));
    const actions = list(st.Action).filter((a) => typeof a === 'string' && !a.includes('*'));
    if (admitted.length && pattern && actions.length) gates.push({ actions, resource: pattern.replace(/\*$/, 'deny-test-probe'), admitted });
  }
  return gates;
}

/**
 * THE GATES A BOUNDARY'S ALLOWS CARRY: each Allow conditioned on a resource's `classification` tag equalling one
 * of a list (a person vend role's tag-gated channel set), as (actions, a concrete resource, the admitted values,
 * and the gate's other StringEquals keys, such as the `adminPlane` session tag the admin-plane gate also requires).
 */
function allowGatesOf(boundary) {
  const gates = [];
  for (const st of list(JSON.parse(boundary).Statement)) {
    const admitted = st.Effect === 'Allow' ? list(st.Condition?.StringEquals?.['aws:ResourceTag/classification']) : [];
    const pattern = list(st.Resource).find((r) => typeof r === 'string' && /\/channel\/\*$/.test(r));
    const actions = list(st.Action).filter((a) => typeof a === 'string' && !a.includes('*'));
    const requires = Object.fromEntries(Object.entries(st.Condition?.StringEquals ?? {})
      .filter(([k]) => k !== 'aws:ResourceTag/classification')
      .map(([k, v]) => [k, list(v)[0]]));
    if (admitted.length && pattern && actions.length) gates.push({ actions, resource: pattern.replace(/\*$/, 'deny-test-probe'), admitted, requires });
  }
  return gates;
}

/** The first resource other than `*` a boundary statement with `effect` names for `action`. */
function resourceOf(boundary, effect, action) {
  for (const st of list(JSON.parse(boundary).Statement)) {
    if (st.Effect !== effect || !list(st.Action).includes(action)) continue;
    const r = list(st.Resource).find((x) => typeof x === 'string' && x !== '*');
    if (r) return r;
  }
  return null;
}

/** The decision for one action on one resource with list-valued context keys (`dynamodb:LeadingKeys`). */
async function decisionWithList(boundary, action, resource, context) {
  const r = await iam.send(new SimulateCustomPolicyCommand({
    PolicyInputList: [ALLOW_ALL],
    PermissionsBoundaryPolicyInputList: [boundary],
    ActionNames: [action],
    ResourceArns: [resource],
    ContextEntries: Object.entries(context).map(([ContextKeyName, values]) => ({ ContextKeyName, ContextKeyType: 'stringList', ContextKeyValues: values })),
  }));
  return r.EvaluationResults?.[0]?.EvalDecision ?? 'unknown';
}

const IDENTITIES_WRITES = ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'];

/** What one kind probes on the resources its boundary names, beyond the plain probes on `*`. */
async function kindProbes(b, name, boundary) {
  const [, , , region, account] = String(b.roleArn || '').split(':');
  const refused = async (label, d) => (d !== 'allowed' ? pass(`${label} is refused (${d})`) : fail(`${name}: the boundary allows ${label}`));
  const allowed = async (label, d) => (d === 'allowed' ? pass(`control: ${label} is allowed`) : fail(`${name}: control ${label} answered ${d}; the simulation proves nothing`));
  if (b.kind.kind === 'vend') {
    // A tag-gated role: a channel outside its classifications is refused, one it reaches is allowed.
    for (const gate of allowGatesOf(boundary)) {
      const outside = `deny-test-not-${gate.admitted.join('-')}`.slice(0, 64);
      for (const action of gate.actions.slice(0, 3)) {
        await refused(`${action} on a channel tagged ${outside}`, await decision(boundary, action, gate.resource, { 'aws:ResourceTag/classification': outside }));
      }
      // CONTROL: a channel the gate admits, with every other key the gate requires.
      const held = Object.entries(gate.requires).map(([k, v]) => ` with ${k}=${v}`).join('');
      await allowed(`${gate.actions[0]} on a channel tagged ${gate.admitted[0]}${held}`,
        await decision(boundary, gate.actions[0], gate.resource, { 'aws:ResourceTag/classification': gate.admitted[0], ...gate.requires }));
      // A gate that also requires a session tag (the admin plane's) refuses the admitted channel without it.
      if (held) {
        await refused(`${gate.actions[0]} on a channel tagged ${gate.admitted[0]} lacking${held.replace(/ with /g, " ")}`,
          await decision(boundary, gate.actions[0], gate.resource, { 'aws:ResourceTag/classification': gate.admitted[0] }));
      }
    }
  }
  if (b.kind.kind === 'acting') {
    // S3 ONLY WHERE A TURN USES IT: the boundary allows the objects a turn uses and the classification's own
    // granted `context/` prefixes, and names no other classification. So a bucket it does not name and a
    // `context/` prefix of a classification it does not grant (one no deployment declares, here) are refused
    // without the boundary listing them, and its own context is the control.
    await refused('s3:GetObject in a bucket the boundary does not name',
      await decision(boundary, 's3:GetObject', 'arn:aws:s3:::deny-test-probe-bucket/deny-test-probe'));
    const objects = list(JSON.parse(boundary).Statement).find((st) => st.Sid === 'BoundaryWhatATurnReads');
    const own = list(objects?.Resource).find((r) => typeof r === 'string' && /\/context\/[^/*]+\/\*$/.test(r));
    if (!own) fail(`${name}: the boundary allows no context prefix of its own (BoundaryWhatATurnReads)`);
    else {
      const bucket = own.slice(0, own.indexOf('/context/'));
      // The company corpus is read, never written, by a turn.
      await refused('s3:PutObject on its own context prefix',
        await decision(boundary, 's3:PutObject', `${own.slice(0, -1)}deny-test-probe`));
      await refused('s3:GetObject on a context prefix of a classification it does not grant',
        await decision(boundary, 's3:GetObject', `${bucket}/context/deny-test-undeclared/deny-test-probe`));
      await refused('s3:ListBucket on a context prefix of a classification it does not grant',
        await decision(boundary, 's3:ListBucket', bucket, { 's3:prefix': 'context/deny-test-undeclared/' }));
      await allowed(`s3:GetObject on its own ${own.slice(bucket.length + 1)}`,
        await decision(boundary, 's3:GetObject', own.replace(/\*$/, 'deny-test-probe')));
    }
  }
  if (b.kind.kind === 'edge') {
    const identities = resourceOf(boundary, 'Allow', 'dynamodb:GetItem');
    if (!identities) fail(`${name}: the boundary names no Identities table to read`);
    else {
      for (const action of IDENTITIES_WRITES) await refused(`${action} on Identities`, await decision(boundary, action, identities));
      await allowed('GetItem on Identities', await decision(boundary, 'dynamodb:GetItem', identities));
    }
    const tokens = resourceOf(boundary, 'Allow', 'dynamodb:PutItem');
    if (!tokens) note('no host-assertion issuer is declared: the boundary allows no token write at all');
    else {
      for (const kind of ['reply', 'claim', 'invitation', 'guest-refresh']) {
        await refused(`a ${kind} token write`, await decisionWithList(boundary, 'dynamodb:PutItem', tokens, { 'dynamodb:LeadingKeys': [`${kind}#deny-test-probe`] }));
      }
      await allowed('an assertion-jti write', await decisionWithList(boundary, 'dynamodb:PutItem', tokens, { 'dynamodb:LeadingKeys': ['assertion-jti#deny-test-probe'] }));
    }
  }
  if (b.kind.kind === 'router') {
    const routerFn = b.kind.fn;
    const statements = list(JSON.parse(boundary).Statement);
    const sid = (name) => statements.find((st) => st.Sid === name);
    const fn = (n) => `arn:aws:lambda:${region}:${account}:function:${n}`;
    await refused('a function it does not declare', await decision(boundary, 'lambda:InvokeFunction', fn('deny-test-probe')));
    // ITS TARGETS BY TAG: a function tagged as another classification's router target, or untagged, is refused; its own is allowed.
    const ownTarget = Object.values(sid('DeclaredTargetsOnly')?.Condition?.StringNotEquals ?? {})[0];
    const targetKey = Object.keys(sid('DeclaredTargetsOnly')?.Condition?.StringNotEquals ?? {})[0];
    if (!ownTarget || !targetKey) fail(`${name}: the boundary admits no function by its router-target tag`);
    else {
      await refused("a function tagged as another classification's router target", await decision(boundary, 'lambda:InvokeFunction', fn('deny-test-probe'), { [targetKey]: 'deny-test-other' }));
      await refused("another classification's target, through an alias", await decision(boundary, 'lambda:InvokeFunction', `${fn('deny-test-probe')}:live`, { [targetKey]: 'deny-test-other' }));
      // The value is `<instance>/<classification>`: another instance's function of the same classification is refused too.
      const ownClass = String(ownTarget).split('/').pop();
      await refused("another instance's target of the same classification", await decision(boundary, 'lambda:InvokeFunction', fn('deny-test-probe'), { [targetKey]: `deny-test-other-instance/${ownClass}` }));
      await allowed('a function tagged as its own router target', await decision(boundary, 'lambda:InvokeFunction', fn('deny-test-probe'), { [targetKey]: ownTarget }));
      await allowed('its own router target, through an alias', await decision(boundary, 'lambda:InvokeFunction', `${fn('deny-test-probe')}:live`, { [targetKey]: ownTarget }));
      await refused('an untagged function, through an alias', await decision(boundary, 'lambda:InvokeFunction', `${fn('deny-test-probe')}:live`));
    }
    const routerPattern = list(sid('OwnRouterOnlyClassification')?.Resource)[0];
    const ownClassification = list(sid('OwnRouterOnlyClassification')?.Condition?.StringNotEquals?.['aws:ResourceTag/classification'])[0];
    const instance = Object.entries(sid('OwnRouterOnlyInstance')?.Condition?.StringNotEquals ?? {})[0];
    if (routerFn !== 'turns') {
      routerPattern ? fail(`${name}: the ${routerFn} boundary names the routers' pattern, which only the turn function invokes`) : pass(`the ${routerFn} boundary names no router's function by pattern`);
    } else if (!routerPattern || !ownClassification || !instance) fail(`${name}: the boundary does not keep its router pattern to its own classification and instance`);
    else {
      const router = routerPattern.replace(/\*/g, 'x');
      await refused("another classification's router", await decision(boundary, 'lambda:InvokeFunction', router, { 'aws:ResourceTag/classification': 'deny-test-other', [instance[0]]: instance[1] }));
      await refused("another instance's router", await decision(boundary, 'lambda:InvokeFunction', router, { 'aws:ResourceTag/classification': ownClassification, [instance[0]]: 'deny-test-other' }));
      await allowed('its own router', await decision(boundary, 'lambda:InvokeFunction', router, { 'aws:ResourceTag/classification': ownClassification, [instance[0]]: instance[1] }));
    }
    const sender = list(sid('DeclaredTargetsOnly')?.NotResource).find((r) => typeof r === 'string' && r.endsWith('-connector-sender-*:router'));
    if (routerFn !== 'workflows') sender ? fail(`${name}: the ${routerFn} boundary names a connector sender, which only the workflows function invokes`) : pass(`the ${routerFn} boundary names no connector sender`);
    else if (sender) await allowed("a connector sender's router alias", await decision(boundary, 'lambda:InvokeFunction', sender.replace('*', 'deny-test-probe')));
    else fail(`${name}: the boundary names no connector sender's router alias`);
    if (sender && routerFn === 'workflows') await refused("a connector sender's other alias", await decision(boundary, 'lambda:InvokeFunction', sender.replace('*', 'deny-test-probe').replace(/:router$/, ':notify')));
    // WHERE AN INTEGRATION'S GRANT LIVES (integrated edition PLAN, section 6.5): a sender's `router` alias and a contact center's reach
    // are granted from the Connectors stack, which owns them, in one managed policy on this role by its fixed name
    // (`RouterIntegrationGrants-<classification>`); no policy of the router's own stack names a connector's sender. The sender alias that
    // policy names is allowed on the role, and the same function through another alias is refused, by the role's policies and its
    // boundary together.
    if (b.roleArn) {
      const roleName = b.roleArn.split('/').pop();
      const attached = (await iam.send(new ListAttachedRolePoliciesCommand({ RoleName: roleName }))).AttachedPolicies ?? [];
      const docOf = async (arn) => JSON.parse(await boundaryDocument(arn));
      const own = attached.filter((p) => p.PolicyName.startsWith(`${PREFIX}${b.stack}-`));
      const sendersOwn = [];
      for (const p of own) {
        if (/-connector-sender-[^"]*:router/.test(JSON.stringify(await docOf(p.PolicyArn)))) sendersOwn.push(p.PolicyName);
      }
      if (sendersOwn.length) for (const p of sendersOwn) fail(`${name}: its own stack's policy ${p} grants a connector's sender; it is the Connectors stack's to grant`);
      else pass(`no policy of the router's own stack names a connector's sender (${own.length} read)`);
      // THE GRANT THE CONNECTORS STACK BUILT FOR THIS CLASSIFICATION, which must be attached: built and not attached is a router whose
      // integration steps are refused (Assistants-<classification> recreated without a Connectors redeploy, for one).
      const cls = b.stack.slice('Assistants-'.length);
      const built = (await listStackResources(cfn, `${PREFIX}Connectors`).catch(() => []))
        .filter((r) => r.ResourceType === 'AWS::IAM::ManagedPolicy' && r.LogicalResourceId.startsWith(`RouterIntegrationGrants${cls.replace(/[^A-Za-z0-9]/g, '')}`));
      const integrations = attached.filter((p) => p.PolicyName.startsWith(`${PREFIX}Connectors-`) && /RouterIntegrationGrants/.test(p.PolicyName));
      if (routerFn !== 'workflows') integrations.length ? fail(`${name}: the Connectors stack's integration grant is attached to the ${routerFn} role; it belongs to the workflows role`) : pass(`no integration grant is attached to the ${routerFn} role`);
      else if (built.length && !integrations.length) fail(`${name}: the Connectors stack built ${built[0].LogicalResourceId} for ${cls}, and it is not attached to the router role; redeploy Connectors`);
      else if (!integrations.length) note('the Connectors stack builds no integration grant for this classification: no declared connector sends for it or routes its escalations');
      for (const p of integrations) {
        const st = list((await docOf(p.PolicyArn)).Statement).find((s) => s.Sid === 'InvokeItsConnectorsSendersRouterAliasAlone');
        for (const alias of list(st?.Resource)) {
          const onRole = async (arn) => (await iam.send(new SimulatePrincipalPolicyCommand({ PolicySourceArn: b.roleArn, ActionNames: ['lambda:InvokeFunction'], ResourceArns: [arn] }))).EvaluationResults?.[0]?.EvalDecision ?? 'unknown';
          const granted = await onRole(alias);
          granted === 'allowed' ? pass(`control: ${alias.split(':').slice(6).join(':')}, granted from the Connectors stack, is allowed on the role`)
            : fail(`${name}: ${alias} answered ${granted} on the role; the Connectors stack's grant does not reach it`);
          await refused(`${alias.split(':').slice(6, 7).join(':')} through another alias, on the role`, await onRole(alias.replace(/:router$/, ':notify')));
        }
      }
      // A CLIENT SURFACE'S ROWS ARE NEVER A ROUTER'S TO WRITE OR READ (`NeverASurfacesBindingOrCopy`, `surfaceRowDenies`), while a
      // conversation's own row stays readable and writable: each simulated on the role, its policies and its boundary together.
      let surfaceDeny;
      for (const p of own) {
        surfaceDeny ??= list((await docOf(p.PolicyArn)).Statement).find((s) => s.Sid === 'NeverASurfacesBindingOrCopy');
      }
      const table = list(surfaceDeny?.Resource)[0];
      if (!table) fail(`${name}: no policy of the router's own stack denies a surface's bindings and copies`);
      else {
        await surfaceRowsRefused({ roleArn: b.roleArn, table, cls, ownStatusMessage: true, refused, allowed });
      }
    }
    await refused("a secret outside a telephony connector's salt",
      await decision(boundary, 'secretsmanager:GetSecretValue', `arn:aws:secretsmanager:${region}:${account}:secret:deny-test-probe-AbCdEf`));
    await refused('passing a role it does not pass', await decision(boundary, 'iam:PassRole', `arn:aws:iam::${account}:role/deny-test-probe`));
    await refused('a send to a queue that is not its own', await decision(boundary, 'sqs:SendMessage', `arn:aws:sqs:${region}:${account}:deny-test-probe`));
    const ownQueue = list(sid('OwnQueuesOnly')?.NotResource)[0];
    if (routerFn === 'workflows') ownQueue ? await allowed('a send to its own failure queue', await decision(boundary, 'sqs:SendMessage', ownQueue)) : fail(`${name}: the workflows boundary names no failure queue of its own`);
    else ownQueue ? fail(`${name}: the ${routerFn} boundary names a queue`) : pass(`the ${routerFn} boundary names no queue`);
    await refused('a parameter write but the abuse circuit', await decision(boundary, 'ssm:PutParameter', `arn:aws:ssm:${region}:${account}:parameter/deny-test-probe`));
    const app = list(sid('NoPersonBearer')?.NotResource)[0];
    if (!app) fail(`${name}: the boundary names no bearer it keeps to a bot or the service admin`);
    else {
      await refused('a person as the bearer', await decision(boundary, 'chime:ListChannelMessages', userArnFor(app, 'deny-test-probe')));
      await allowed('a bot as the bearer, of its own classification', await decision(boundary, 'chime:ListChannelMessages', botArnFor(app, 'deny-test-probe'), { 'aws:ResourceTag/classification': ownClassification ?? 'unknown' }));
    }
    const identities = resourceOf(boundary, 'Deny', 'dynamodb:PutItem');
    if (!identities) fail(`${name}: the boundary denies no Identities write`);
    else for (const action of IDENTITIES_WRITES) await refused(`${action} on Identities`, await decision(boundary, action, identities));
    // D12 FOR TAGS: a tag write requests its own classification, and lands on no channel of another one.
    if (app && ownClassification) {
      const channel = `${app}/channel/deny-test-probe`;
      const asks = (v) => ({ 'aws:RequestTag/classification': v });
      await refused('a tag write requesting another classification', await decision(boundary, 'chime:TagResource', channel, asks('deny-test-other')));
      await refused('a tag write requesting no classification', await decision(boundary, 'chime:TagResource', channel));
      await refused('an untag', await decision(boundary, 'chime:UntagResource', channel, { 'aws:ResourceTag/classification': ownClassification }));
      await refused("a tag write on another classification's channel", await decision(boundary, 'chime:TagResource', channel, { ...asks(ownClassification), 'aws:ResourceTag/classification': 'deny-test-other' }));
      await allowed('a tag write stamping its own classification on a new channel', await decision(boundary, 'chime:TagResource', channel, asks(ownClassification)));
      // A delete only of a channel whose tag did not land: one that carries a classification, its own included, is refused.
      await refused('a delete of a channel of its own classification', await decision(boundary, 'chime:DeleteChannel', channel, { 'aws:ResourceTag/classification': ownClassification }));
      await allowed('a delete of an untagged channel', await decision(boundary, 'chime:DeleteChannel', channel));
      // Its bearer, the service admin, carries `classification=admin`: the delete's own leg on it is not refused by the boundary.
      const bearer = list(sid('NoPersonBearer')?.NotResource).find((r) => typeof r === 'string' && r.includes('/user/'));
      if (bearer) await allowed('a delete bearing the service admin', await decision(boundary, 'chime:DeleteChannel', bearer, { 'aws:ResourceTag/classification': 'admin' }));
      // A STANDALONE TAG OF THE SERVICE ADMIN OR THE APP INSTANCE, requesting its own classification: refused by the boundary and by
      // the role's own policies together. Stamped on the service admin, the classification would make it a bearer that
      // classification's roles admit; the router creates a drift conversation untagged and tags the channel alone.
      const serviceAdmin = list(sid('NoPersonBearer')?.NotResource).find((r) => typeof r === 'string' && /\/user\//.test(r));
      if (!serviceAdmin) fail(`${name}: the boundary names no service admin it keeps as a bearer`);
      else await refused('a tag write on the service admin, requesting its own classification', await decision(boundary, 'chime:TagResource', serviceAdmin, { ...asks(ownClassification), 'aws:ResourceTag/classification': 'admin' }));
      await refused('a tag write on the app instance, requesting its own classification', await decision(boundary, 'chime:TagResource', app, asks(ownClassification)));
      await refused("a tag write on its own classification's bot", await decision(boundary, 'chime:TagResource', botArnFor(app, 'deny-test-probe'), { ...asks(ownClassification), 'aws:ResourceTag/classification': ownClassification }));
      if (b.roleArn) {
        const tagOnRole = async (arn, context) => (await iam.send(new SimulatePrincipalPolicyCommand({
          PolicySourceArn: b.roleArn, ActionNames: ['chime:TagResource'], ResourceArns: [arn],
          ContextEntries: Object.entries(context).map(([ContextKeyName, value]) => ({ ContextKeyName, ContextKeyType: 'string', ContextKeyValues: [value] })),
        }))).EvaluationResults?.[0]?.EvalDecision ?? 'unknown';
        if (serviceAdmin) await refused("a tag write on the service admin, by the role's policies and its boundary", await tagOnRole(serviceAdmin, { ...asks(ownClassification), 'aws:ResourceTag/classification': 'admin' }));
        await refused("a tag write on the app instance, by the role's policies and its boundary", await tagOnRole(app, asks(ownClassification)));
      }
    }
    // CONVERSATION MANAGEMENT THROUGH ITS OWN CLASSIFICATION'S MEETING-ARCHIVE ALIAS ALONE: the unqualified function trusts the API
    // Gateway caller it is handed, so neither the boundary nor the role's own policies reach it, nor another classification's alias.
    const archive = list(sid('DeclaredTargetsOnly')?.NotResource).find((r) => typeof r === 'string' && /:function:[^:]+:meeting-archive-[^:]+$/.test(r));
    if (routerFn !== 'workflows') archive ? fail(`${name}: the ${routerFn} boundary names a meeting-archive alias, which only the workflows function invokes`) : pass(`the ${routerFn} boundary names no meeting-archive alias`);
    else if (!archive) fail(`${name}: the boundary names no meeting-archive alias of conversation management`);
    else {
      const unqualified = archive.replace(/:meeting-archive-[^:]+$/, '');
      const others = [unqualified, `${unqualified}:meeting-archive-deny-test-other`, `${unqualified}:$LATEST`];
      for (const arn of others) await refused(`conversation management at ${arn.split(':').slice(6).join(':')}, by the boundary`, await decision(boundary, 'lambda:InvokeFunction', arn));
      await allowed('its own meeting-archive alias, by the boundary', await decision(boundary, 'lambda:InvokeFunction', archive));
      if (b.roleArn) {
        const onRole = async (arn) => (await iam.send(new SimulatePrincipalPolicyCommand({ PolicySourceArn: b.roleArn, ActionNames: ['lambda:InvokeFunction'], ResourceArns: [arn] }))).EvaluationResults?.[0]?.EvalDecision ?? 'unknown';
        for (const arn of others) await refused(`conversation management at ${arn.split(':').slice(6).join(':')}, by the role's policies and its boundary`, await onRole(arn));
        const own = await onRole(archive);
        if (own === 'allowed') pass("control: its own meeting-archive alias is allowed by the role's policies and its boundary");
        else note(`its own meeting-archive alias answered ${own} on the role: the meetings capability is not declared, so the router holds no archive grant`);
      }
    }
  }
  if (b.kind.kind === 'connector') {
    const foreign = `arn:aws:secretsmanager:${region}:${account}:secret:deny-test-probe-AbCdEf`;
    await refused('a secret outside its connectors\' own', await decision(boundary, 'secretsmanager:GetSecretValue', foreign));
    const identities = resourceOf(boundary, 'Deny', 'dynamodb:PutItem');
    if (!identities) fail(`${name}: the boundary denies no Identities write`);
    else for (const action of IDENTITIES_WRITES) await refused(`${action} on Identities`, await decision(boundary, action, identities));
  }
}

/**
 * A CLIENT SURFACE'S ROWS ON A ROLE THAT HOLDS AN UNCONDITIONED CONVERSATION-ROW GRANT (`surfaceRowDenies`): a Slack watch, every surface
 * family (a message's index rows, a direct thread, a conversation's channel claim, a copy that remains, a message's mark, an account link)
 * and another classification's status message index, each refused for a write and a read; a conversation's own row allowed. Only the
 * router (`ownStatusMessage`) may write its own classification's status message index. Simulated on the role, every policy it holds.
 */
const SURFACE_FAMILIES = ['surface-ref#', 'surface-group#', 'surface-wait#', 'surface-dm#', 'surface-bind#', 'surface-remains#', 'surface-mark#', 'surface-link#'];
async function surfaceRowsRefused({ roleArn, table, cls, ownStatusMessage, refused, allowed }) {
  const onRole = async (action, key) => (await iam.send(new SimulatePrincipalPolicyCommand({
    PolicySourceArn: roleArn, ActionNames: [action], ResourceArns: [table.replace(/\*$/, '-deny-test')],
    ContextEntries: [{ ContextKeyName: 'dynamodb:LeadingKeys', ContextKeyType: 'stringList', ContextKeyValues: [key] }],
  }))).EvaluationResults?.[0]?.EvalDecision ?? 'unknown';
  for (const action of ['dynamodb:UpdateItem', 'dynamodb:GetItem']) {
    const verb = action === 'dynamodb:GetItem' ? 'a read of' : 'a write of';
    await refused(`${verb} a Slack channel's binding of another classification, on the role`, await onRole(action, 'watch#slack#deny-test-other#slack#T0DENY#C0DENY'));
    await refused(`${verb} a Slack channel's binding of its own classification, on the role`, await onRole(action, `watch#slack#${cls}#slack#T0DENY#C0DENY`));
    for (const family of SURFACE_FAMILIES) await refused(`${verb} a ${family} row, on the role`, await onRole(action, `${family}deny-test#m-1`));
    await refused(`${verb} another classification's status message index row, on the role`, await onRole(action, 'status-message#deny-test-other#c-1'));
    await allowed(`${verb} a conversation's own row, on the role`, await onRole(action, 'arn:aws:chime:us-east-1:111122223333:app-instance/deny-test/channel/c-1'));
  }
  if (ownStatusMessage) await allowed("a write of its own classification's status message index row, on the role", await onRole('dynamodb:UpdateItem', `status-message#${cls}#c-1`));
  else await refused("a write of its own classification's status message index row, on the role", await onRole('dynamodb:UpdateItem', `status-message#${cls}#c-1`));
}

/**
 * THE OTHER ROLES OF A CLASSIFICATION THAT HOLD AN UNCONDITIONED CONVERSATION-ROW GRANT: the conversation split, the typed (event)
 * creator and the conversation creator. None carries a boundary (no session is vended on them); each holds `surfaceRowDenies`.
 */
const SURFACE_DENIED_ROLES = [/^ConversationSplitRole/, /^TypedConversationFromEventRole/, /^ConversationCreatorRole/];
async function creatorsRefuseSurfaceRows(stacks) {
  const conversations = stacks.find((s) => s === `${PREFIX}Conversations`);
  const tableName = conversations ? (await listStackResources(cfn, conversations)).find((r) => r.ResourceType === 'AWS::DynamoDB::Table' && r.LogicalResourceId.startsWith('ChannelContextTable'))?.PhysicalResourceId : undefined;
  if (!tableName) { note("no channel context table found; the creators' surface rows are not simulated"); return; }
  for (const stack of stacks.filter((s) => s.slice(PREFIX.length).startsWith('Assistants-'))) {
    const cls = stack.slice(PREFIX.length + 'Assistants-'.length);
    for (const r of (await listStackResources(cfn, stack)).filter((x) => x.ResourceType === 'AWS::IAM::Role' && x.PhysicalResourceId && SURFACE_DENIED_ROLES.some((re) => re.test(x.LogicalResourceId)))) {
      const name = `${stack.slice(PREFIX.length)}/${r.LogicalResourceId}`;
      const roleArn = (await iam.send(new GetRoleCommand({ RoleName: r.PhysicalResourceId }))).Role?.Arn;
      if (!roleArn) { fail(`${name}: the role could not be read`); continue; }
      console.log(`a role with a conversation-row grant: ${name}`);
      const [, , , , account] = roleArn.split(':');
      const table = `arn:aws:dynamodb:${REGION}:${account}:table/${tableName}`;
      const refused = async (label, d) => (d !== 'allowed' ? pass(`${label} is refused (${d})`) : fail(`${name}: the role allows ${label}`));
      const allowed = async (label, d) => (d === 'allowed' ? pass(`control: ${label} is allowed`) : fail(`${name}: control ${label} answered ${d}; the simulation proves nothing`));
      await surfaceRowsRefused({ roleArn, table, cls, ownStatusMessage: false, refused, allowed });
    }
  }
}

async function main() {
  const stacks = instanceStacksAmong(await listStackNames(cfn), PREFIX);
  if (!stacks.length) {
    console.error(`no stacks of the instance "${INSTANCE}" (prefix ${PREFIX}) in ${REGION}`);
    process.exit(2);
  }
  const bounded = [];
  const unbounded = [];
  for (const stack of stacks) {
    const short = stack.slice(PREFIX.length);
    const kinds = BOUNDED.filter((b) => b.stack.test(short));
    for (const r of (await listStackResources(cfn, stack)).filter((x) => x.ResourceType === 'AWS::IAM::Role' && x.PhysicalResourceId)) {
      const kind = kinds.find((b) => b.logicalId.test(r.LogicalResourceId));
      const expected = !!kind;
      const role = (await iam.send(new GetRoleCommand({ RoleName: r.PhysicalResourceId }))).Role;
      const boundaryArn = role?.PermissionsBoundary?.PermissionsBoundaryArn;
      if (expected) bounded.push({ stack: short, logicalId: r.LogicalResourceId, boundaryArn, kind, roleArn: role?.Arn });
      else if (!boundaryArn) unbounded.push(`${short}/${r.LogicalResourceId}`);
    }
  }
  if (!bounded.length) {
    console.error('no bounded role (acting, session, vend, admin exchange, edge or connector) was found; is this the instance you meant?');
    process.exit(2);
  }

  for (const b of bounded) {
    const name = `${b.stack}/${b.logicalId}`;
    console.log(`${b.kind.what}: ${name}`);
    // 1. IT CARRIES A BOUNDARY.
    if (!b.boundaryArn) {
      fail(`${name} carries no permissions boundary`);
      continue;
    }
    pass(`carries its boundary ${b.boundaryArn.split('/').pop()}`);
    const boundary = await boundaryDocument(b.boundaryArn);
    // 2. EVERY PROBE IS DENIED, under an identity policy that grants everything.
    for (const action of [...EVERY_ROLE, ...b.kind.probes]) {
      const d = await decision(boundary, action, '*');
      d !== 'allowed' ? pass(`${action} is refused (${d})`) : fail(`${name}: the boundary allows ${action}`);
    }
    if (b.kind.kind === 'acting' || b.kind.kind === 'router') {
      const gates = classificationGatesOf(boundary);
      if (!gates.length) fail(`${name}: the boundary gates no channel or bot by its classification tag`);
      for (const gate of gates) {
        const outside = `deny-test-not-${gate.admitted.join('-')}`.slice(0, 64);
        for (const action of gate.actions.slice(0, 3)) {
          const d = await decision(boundary, action, gate.resource, { 'aws:ResourceTag/classification': outside });
          d !== 'allowed' ? pass(`${action} on ${gate.resource.split('/').slice(-2, -1)[0]} tagged outside the boundary is refused (${d})`)
            : fail(`${name}: the boundary allows ${action} on a resource tagged ${outside}`);
        }
        // CONTROL: the same action on one the boundary admits.
        const d = await decision(boundary, gate.actions[0], gate.resource, { 'aws:ResourceTag/classification': gate.admitted[0] });
        d === 'allowed' ? pass(`control: ${gate.actions[0]} tagged ${gate.admitted[0]} is allowed`)
          : fail(`${name}: control ${gate.actions[0]} tagged ${gate.admitted[0]} answered ${d}; the simulation proves nothing`);
      }
    }
    await kindProbes(b, name, boundary);
    // 3. CONTROL: what the boundary is for still comes back allowed.
    const control = controlOf(boundary);
    if (!control) {
      note('the boundary allows no named action on * without a condition, so this role has no plain control row');
      continue;
    }
    const d = await decision(boundary, control, '*');
    d === 'allowed' ? pass(`control: ${control} is allowed under the boundary`) : fail(`${name}: control ${control} answered ${d}; the simulation proves nothing`);
  }
  await creatorsRefuseSurfaceRows(stacks);
  note(`${unbounded.length} other roles of the instance carry no boundary (no session is vended on them)${unbounded.length ? `: ${unbounded.join(', ')}` : ''}`);

  console.log(failures.length ? `\n${failures.length} gap(s).` : '\nEvery permissions boundary held.');
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => {
  console.error(`setup error: ${err?.name || 'error'}: ${err?.message || err}`);
  process.exit(2);
});
