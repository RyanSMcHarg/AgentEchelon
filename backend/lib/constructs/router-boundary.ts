/**
 * THE ROUTER'S LIMIT, AS A PERMISSIONS BOUNDARY (tenet D3, two layers; docs/overview/STACKS.md "Permissions boundaries").
 *
 * The router (`AgentHandlerRole` in each `Assistants-<classification>`) is the function every turn enters through, and its role
 * gathers grants from many helpers: the abuse controls, the directory, the task service, the deadlines, the contact center and
 * telephony, the connectors' senders, the archive's data plane, meetings, battle and experiments. Its boundary is the shape the
 * connector runtime and the assistant acting role use, "the services the role uses, with denies":
 *
 *  - the allow names the router's actions one by one (`ROUTER_BOUNDARY_ACTIONS`), never a service wildcard, so an action no helper
 *    grants today is outside the boundary until this list names it;
 *  - each Deny names what the router never reaches, whatever its grants become: a bearer but a bot or the service admin (D1); a
 *    channel or a bot of another classification (D12); a tag write on anything but this instance's channels (the app instance,
 *    the service admin and every bot included), or one that requests another classification or none, or that lands on a channel
 *    already of another classification (D12); an IAM write, a role to assume, a role to pass but its own deadline scheduler
 *    role; a secret but a telephony connector's salt; a function but its targets; a parameter write but the abuse circuit;
 *    and a write to `Identities`.
 *
 * ITS TARGETS ARE TAGGED, SO THE BOUNDARY'S SIZE IS CONSTANT. A function the router invokes that serves one classification carries
 * `ae-router-target` = `<instance>/<classification>` (`tagRouterTarget`), and the boundary denies every invoke of a function that
 * does not carry this router's own value, so a new target is a tag and never a longer policy, and another instance's function of
 * the same classification in the account and Region is refused like any other. Lambda evaluates `aws:ResourceTag` for
 * `InvokeFunction` on a function, an alias and a version alike (the Service Authorization Reference lists the condition key on all
 * three resource types), with the function's own tags. A target that cannot carry one classification's value is named instead:
 * conversation management, one function every classification archives through, by this classification's `meeting-archive` alias;
 * the connectors' senders, by their `router` aliases, so the boundary keeps each sender to the one alias the router is granted; and a
 * profile store a deployment declares, which is not this platform's function.
 *
 * The boundary bounds actions, invokes, secrets, IAM, parameter writes, Amazon Chime SDK bearers, and the classification of the
 * Amazon Chime SDK resources the router acts on or tags. It does not name the router's tables, buckets or keys: the router's data
 * reach is bounded by its identity grants, each conditioned on its classification where the service supports one.
 *
 * The boundary is the same whatever capabilities and connectors a classification declares: it names the router's targets by their
 * fixed names or by this stack's own resources, so declaring a capability or a connector adds the grant alone and changes no
 * boundary (the deploy matrix's additivity). A profile store declared in place of the built-in table (`userProfileService`, C6) is
 * the one target named by its own ARN. Its denies are mirrored at synthesis (`routerGrantsOutsideTheBoundary`): a grant the
 * boundary would refuse fails the synth rather than deploying clean and being denied at runtime.
 */
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { IConstruct } from 'constructs';
import { Construct } from 'constructs';
import { functionLogsBoundary, permissionsBoundary, boundRole } from './permissions-boundary';
import { INSTANCE_NAME } from '../stacks/agent-classification-common';

/** Every action the router's grants hold, by name. A grant of any other action is refused at synthesis. */
export const ROUTER_BOUNDARY_ACTIONS: readonly string[] = [
  'bedrock:InvokeModel',
  // Routing reads, and a drift conversation's creation as the service admin.
  'chime:DescribeChannel', 'chime:GetChannelMessage', 'chime:ListChannelMemberships', 'chime:ListChannelMessages',
  'chime:ListTagsForResource', 'chime:SearchChannels', 'chime:DescribeAppInstanceUser', 'chime:GetMeeting',
  'chime:CreateChannel', 'chime:TagResource', 'chime:AssociateChannelFlow', 'chime:PutChannelExpirationSettings', 'chime:DeleteChannel',
  'chime:CreateChannelMembership', 'chime:DeleteChannelMembership', 'chime:CreateChannelModerator', 'chime:DeleteChannelModerator',
  'cloudwatch:DescribeAlarms',
  'cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser', 'cognito-idp:ListUsers',
  'connect:StartTaskContact',
  'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:Query', 'dynamodb:Scan',
  'events:PutEvents', 'events:ListTagsForResource',
  'iam:PassRole',
  'kms:Decrypt',
  'lambda:InvokeFunction',
  's3:GetObject', 's3:ListBucket',
  'scheduler:CreateSchedule', 'scheduler:DeleteSchedule',
  'secretsmanager:GetSecretValue',
  'ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath', 'ssm:GetParameterHistory', 'ssm:PutParameter',
  // A failed asynchronous invoke's record, sent to the function's own failure queue by Lambda on the function's role.
  'sqs:SendMessage', 'sqs:GetQueueAttributes', 'sqs:GetQueueUrl',
];

/** The Amazon Chime SDK actions that name a bearer or change a resource's tags: the router takes them as a bot or the service admin alone. */
export const ROUTER_BEARER_ACTIONS: readonly string[] = ['chime:*Channel*', 'chime:Connect', 'chime:TagResource', 'chime:UntagResource'];
/** The tag writes: each requests the router's own classification and lands only on its own classification's resources. */
export const ROUTER_TAG_ACTIONS: readonly string[] = ['chime:TagResource', 'chime:UntagResource'];
/**
 * The D1 deny's actions: the bearer actions but the tag writes, which the tag denies keep to this instance's channels (a tag) and
 * refuse everywhere (an untag, which requests no classification).
 */
export const ROUTER_BEARER_DENY_ACTIONS: readonly string[] = ROUTER_BEARER_ACTIONS.filter((a) => !ROUTER_TAG_ACTIONS.includes(a));
/**
 * The channel actions the router takes on an existing channel (a routing read, a drift conversation's membership and flow), each
 * gated by the channel's classification tag. `CreateChannel` is not one: the channel it names has no tag yet, so its own grant pins
 * the requested tag instead.
 */
export const ROUTER_CHANNEL_ACTIONS: readonly string[] = [
  'chime:DescribeChannel', 'chime:GetChannelMessage', 'chime:ListChannelMemberships', 'chime:ListChannelMessages',
  'chime:CreateChannelMembership', 'chime:DeleteChannelMembership', 'chime:CreateChannelModerator', 'chime:DeleteChannelModerator',
  'chime:AssociateChannelFlow', 'chime:PutChannelExpirationSettings',
];
/**
 * The D12 denies' actions: families that cover every one of {@link ROUTER_CHANNEL_ACTIONS} and never `CreateChannel`, `TagResource`,
 * `ListTagsForResource` or `SearchChannels`. A family also names a channel action the router is not allowed, which the deny
 * refuses as well; that keeps the boundary inside IAM's managed-policy size.
 */
export const ROUTER_CHANNEL_DENY_ACTIONS: readonly string[] = [
  'chime:DescribeChannel', 'chime:*ChannelMessage*', 'chime:*ChannelMembership*', 'chime:*ChannelModerator*',
  'chime:AssociateChannelFlow', 'chime:PutChannelExpirationSettings',
];
const INVOKE = 'lambda:Invoke*';

/** The tag a function the router may invoke carries: the one instance and classification whose router invokes it. */
export const ROUTER_TARGET_TAG = 'ae-router-target';

/** The tag's value for this instance's router of `classification`: `<instance>/<classification>`. */
export const routerTargetValue = (classification: string, instance: string = INSTANCE_NAME): string => `${instance}/${classification}`;

/** Mark a function as a target of this instance's `classification` router: its boundary admits an invoke of it, and no other's does. */
export function tagRouterTarget(target: Construct, classification: string): void {
  cdk.Tags.of(target).add(ROUTER_TARGET_TAG, routerTargetValue(classification));
}

/** What the router reaches, named once for its boundary and for the synth check of its grants. */
export interface RouterReach {
  classification: string;
  appInstanceArn: string;
  /**
   * Every app instance of this account and Region, as an ARN pattern (`arn:aws:chime:<region>:<account>:app-instance/*`). The D12
   * denies name a channel or a bot of any of them, which reaches this instance's and refuses another's as well.
   */
  appInstances: string;
  /** The service admin, the one user the router bears (a drift conversation's creation, a scope search). */
  serviceAdminArn: string;
  /** The classification tags of the channels the router acts in (`channelsAnAssistantMayActIn`). */
  channelClassifications: readonly string[];
  /**
   * The targets the boundary NAMES, each one that cannot carry one classification's `ae-router-target`: conversation management's
   * `meeting-archive-<classification>` alias, a connector's and a telephony connector's sender by their `router` aliases, and a
   * declared profile store. Every other target is tagged (`tagRouterTarget`) and named nowhere in the boundary.
   */
  invokes: readonly string[];
  /**
   * The tagged targets of another stack, by their fixed names (a classification's meeting run and summary): read by the synth check
   * alone, which cannot see another stack's tags. A target in this stack is checked by its own tag instead.
   */
  tagged: readonly string[];
  /**
   * The routers' shared name pattern (`<prefix>*-AgentHandler*`): the turn function invokes itself, which it cannot name by
   * reference (its own function depends on this role). The pattern reaches this instance's turn functions; the tags keep it to
   * this one. Absent on the workflows and notices functions, which invoke no router (DESIGN-ROUTER-DECOMPOSITION section 4.3).
   */
  routerPattern?: string;
  /** The tag keys and values a router invoked by the pattern must carry. */
  routerTags: Readonly<Record<string, string>>;
  /** The turn function's own ARN, which its self-invoke grant names and the pattern covers at runtime. Read by the synth check alone. */
  self?: string;
  /** The roles it passes, each to one service. */
  passes: readonly string[];
  /** The secrets it reads. */
  secrets: readonly string[];
  /** The parameters it writes. */
  parameterWrites: readonly string[];
  /** The queues it sends to: the workflows function's own failure queue, and no other (DESIGN-ROUTER-DECOMPOSITION section 5). */
  queueWrites?: readonly string[];
  /** The `Identities` table, which only the exchange and offboarding write. */
  identitiesTableArn: string;
}

/**
 * The boundary's statements. One managed policy carries at most 6,144 characters, so each Deny names the actions the allow holds
 * (an action outside the allow is refused already), by family where a family is shorter, and Sids are short.
 */
export function routerBoundaryStatements(reach: RouterReach): iam.PolicyStatement[] {
  const app = reach.appInstanceArn;
  const deny = (sid: string, actions: string[], where: { resources?: string[]; notResources?: string[] }, conditions?: Record<string, unknown>) =>
    new iam.PolicyStatement({ sid, effect: iam.Effect.DENY, actions, ...where, ...(conditions ? { conditions } : {}) });
  const except = (list: readonly string[]) => (list.length ? { notResources: [...list] } : { resources: ['*'] });
  const ownOnly = reach.channelClassifications.length === 1 && reach.channelClassifications[0] === reach.classification;
  const notTagged = (values: string | string[]) => ({ StringNotEquals: { 'aws:ResourceTag/classification': values } });
  // A channel or a bot of any app instance in the account and Region: a D12 deny refuses another instance's as well as another
  // classification's.
  const channels = `${reach.appInstances}/channel/*`;
  const bots = `${reach.appInstances}/bot/*`;
  return [
    functionLogsBoundary(),
    new iam.PolicyStatement({ sid: 'RouterActions', actions: [...ROUTER_BOUNDARY_ACTIONS], resources: ['*'] }),
    // D1: the router bears its classification's bots, to route, and the service admin, to create and to search. Never a person.
    // `/channel*` is this instance's channels and channel flows, the two resource types whose path starts so.
    deny('NoPersonBearer', [...ROUTER_BEARER_DENY_ACTIONS], { notResources: [app, `${app}/channel*`, `${app}/bot/*`, reach.serviceAdminArn] }),
    // D12: a channel or a bot of another classification is refused, and an untagged one with it (a negated condition denies on an
    // absent key). Where its channels are its own classification alone, one statement names both.
    ...(ownOnly
      ? [deny('OwnClassificationOnly', [...ROUTER_CHANNEL_DENY_ACTIONS], { resources: [channels, bots] }, notTagged(reach.classification))]
      : [
        deny('OwnChannelsOnly', [...ROUTER_CHANNEL_DENY_ACTIONS], { resources: [channels] }, notTagged([...reach.channelClassifications])),
        deny('OwnBotsOnly', [...ROUTER_CHANNEL_DENY_ACTIONS], { resources: [bots] }, notTagged(reach.classification)),
      ]),
    // D12 for tags: a tag write lands on this instance's channels alone. The router creates a drift conversation untagged and
    // then tags the new channel (`createConversationCore`), so it never tags the app instance, the service admin or a bot: a tag
    // on the service admin would make it a bearer that this classification's roles admit. Every tag write requests this
    // classification, and one that requests another or none is refused (a negated condition denies on an absent key, and an
    // untag requests none, so `OwnTagRequestOnly` refuses every untag on every resource). A channel that already carries another
    // classification is refused too; one with no tag yet is the channel a create is stamping, which the request condition binds.
    // The two tag-write denies name `TagResource` alone, since every untag is refused already, and `OwnTaggedOnly` names every
    // resource, since `OwnChannelTagsOnly` keeps a tag write to this instance's channels; both keep the boundary inside IAM's
    // managed-policy size.
    deny('OwnChannelTagsOnly', ['chime:TagResource'], { notResources: [`${app}/channel/*`] }),
    deny('OwnTagRequestOnly', [...ROUTER_TAG_ACTIONS], { resources: ['*'] }, { StringNotEquals: { 'aws:RequestTag/classification': reach.classification } }),
    deny('OwnTaggedOnly', ['chime:TagResource'], { resources: ['*'] },
      { StringNotEquals: { 'aws:ResourceTag/classification': reach.classification }, Null: { 'aws:ResourceTag/classification': 'false' } }),
    // A delete only of a channel that carries no classification: the one its own create could not tag (`createConversationCore`).
    // On channels alone: the delete bears the service admin, which carries `classification=admin` and must not match.
    deny('UntaggedDeleteOnly', ['chime:DeleteChannel'], { resources: [channels] }, { Null: { 'aws:ResourceTag/classification': 'false' } }),
    // No IAM write and no role assumed. The allow's one IAM action is passing its own roles, so every IAM action is denied on
    // every other role, and the allow keeps those roles to the pass.
    deny('NoIam', ['iam:*'], except(reach.passes)),
    deny('NoAssume', ['sts:*'], { resources: ['*'] }),
    deny('OwnSecretsOnly', ['secretsmanager:*'], except(reach.secrets)),
    // Every function but the named targets and the routers' pattern is refused unless it is tagged as this router's target (a
    // negated condition denies on an absent tag).
    deny('DeclaredTargetsOnly', [INVOKE], except([...reach.invokes, ...(reach.routerPattern ? [reach.routerPattern] : [])]), { StringNotEquals: { [`aws:ResourceTag/${ROUTER_TARGET_TAG}`]: routerTargetValue(reach.classification) } }),
    ...(reach.routerPattern ? Object.entries(reach.routerTags).map(([key, value]) =>
      deny(`OwnRouterOnly${key[0].toUpperCase()}${key.slice(1).replace(/[^A-Za-z0-9]/g, '')}`, [INVOKE], { resources: [reach.routerPattern!] }, { StringNotEquals: { [`aws:ResourceTag/${key}`]: value } })) : []),
    deny('OwnParametersOnly', ['ssm:PutParameter'], except(reach.parameterWrites)),
    deny('OwnQueuesOnly', ['sqs:*'], except(reach.queueWrites ?? [])),
    deny('NoIdentitiesWrite', ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'], { resources: [reach.identitiesTableArn] }),
  ];
}

/**
 * Bound the router's role by its boundary, and refuse at synthesis any grant on the role the boundary would refuse at runtime.
 * Called once every grant of the stack is in place; a grant another construct adds later is still checked, since the check runs
 * at validation, after every construct is built.
 */
export function boundTheRouter(scope: Construct, role: iam.Role, reach: RouterReach, fn: 'turns' | 'workflows' | 'notices' = 'turns'): iam.ManagedPolicy {
  // One boundary per router function (DESIGN-ROUTER-DECOMPOSITION section 4.3); the turn function's keeps the router's id.
  const boundary = permissionsBoundary(scope, fn === 'turns' ? 'RouterBoundary' : `Router${fn[0].toUpperCase()}${fn.slice(1)}Boundary`,
    `The boundary of the ${reach.classification} router's ${fn} function: the actions it takes, as its own bots or the service admin, in its own classification`,
    routerBoundaryStatements(reach));
  boundRole(role, boundary);
  role.node.addValidation({ validate: () => routerGrantsOutsideTheBoundary(role, reach) });
  return boundary;
}

/* ─── the synth check ─────────────────────────────────────────────────────────────────────────── */

type Statement = { Effect?: string; Action?: string | string[]; Resource?: unknown; Condition?: Record<string, Record<string, unknown>> };
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const glob = (pattern: string) => new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
/** Whether an action is one a pattern names (`chime:*Channel*` names `chime:CreateChannel`). */
export const actionMatches = (pattern: string, action: string): boolean => glob(pattern).test(action);

/**
 * A synthesized value as one string: a `Fn::Join` joined, and a reference written as itself, so an ARN whose account or region is
 * a deploy-time reference compares to a pattern built the same way.
 */
function flat(v: unknown): string {
  if (typeof v === 'string') return v;
  const join = (v as { 'Fn::Join'?: [string, unknown[]] })?.['Fn::Join'];
  if (join) return join[1].map(flat).join(join[0]);
  return `<${JSON.stringify(v)}>`;
}

/** Whether a resource, as synthesized, is one of `allowed`: the same value, or an ARN a pattern with `*` matches. */
export function resourceWithin(resource: unknown, allowed: readonly unknown[]): boolean {
  const value = flat(resource);
  return allowed.some((a) => flat(a) === value || (flat(a).includes('*') && glob(flat(a)).test(value)));
}

/**
 * Every statement a role holds, as synthesized: its inline policies, each policy naming it, each managed policy of its own stack
 * attached to it, and each policy any other stack attaches to it by its fixed name. An AWS managed policy
 * (`AWSLambdaBasicExecutionRole`) is its logs alone, which the boundary allows.
 */
export function statementsOfRole(role: iam.Role): Statement[] {
  const stack = cdk.Stack.of(role);
  const cfnRole = role.node.defaultChild as iam.CfnRole;
  const ref = JSON.stringify(stack.resolve(cfnRole.ref));
  const out: Statement[] = [];
  for (const p of list(stack.resolve(cfnRole.policies)) as Array<{ policyDocument?: { Statement?: Statement[] }; PolicyDocument?: { Statement?: Statement[] } }>) {
    out.push(...list((p.PolicyDocument ?? p.policyDocument)?.Statement));
  }
  const attached = new Set((list(stack.resolve(cfnRole.managedPolicyArns)) as unknown[]).map((a) => JSON.stringify(a)));
  for (const node of stack.node.findAll()) {
    if (node instanceof iam.CfnPolicy || node instanceof iam.CfnManagedPolicy) {
      const roles = (list(stack.resolve(node.roles)) as unknown[]).map((r) => JSON.stringify(r));
      const named = roles.includes(ref) || (node instanceof iam.CfnManagedPolicy && attached.has(JSON.stringify(stack.resolve(node.ref))));
      if (named) out.push(...list((stack.resolve(node.policyDocument) as { Statement?: Statement[] }).Statement));
    }
  }
  // AND WHAT ANOTHER STACK ATTACHES TO IT BY ITS FIXED NAME (the Connectors stack's `RouterIntegrationGrants-<classification>`): IAM
  // grants it to the role all the same, so the boundary check reads it as one of the role's own.
  const name = stack.resolve(cfnRole.roleName);
  if (typeof name === 'string') {
    for (const other of stack.node.root.node.findAll()) {
      if (!(other instanceof iam.CfnPolicy || other instanceof iam.CfnManagedPolicy)) continue;
      const owner = cdk.Stack.of(other);
      if (owner === stack) continue;
      if ((list(owner.resolve(other.roles)) as unknown[]).includes(name)) out.push(...list((owner.resolve(other.policyDocument) as { Statement?: Statement[] }).Statement));
    }
  }
  return out;
}

/** This stack's functions, by logical id and by function name. */
function functionsOf(stack: cdk.Stack): { byId: Map<string, lambda.CfnFunction>; byName: Map<string, lambda.CfnFunction> } {
  const byId = new Map<string, lambda.CfnFunction>();
  const byName = new Map<string, lambda.CfnFunction>();
  for (const node of stack.node.findAll()) {
    if (!(node instanceof lambda.CfnFunction)) continue;
    byId.set(stack.resolve(node.logicalId), node);
    const name = stack.resolve(node.functionName);
    if (typeof name === 'string') byName.set(name, node);
  }
  return { byId, byName };
}

/** The function of this stack an invoke grant's resource names, by its `Arn` attribute or its fixed name, with any qualifier. */
function functionOf(fns: ReturnType<typeof functionsOf>, resource: unknown): lambda.CfnFunction | undefined {
  const att = (resource as { 'Fn::GetAtt'?: [string, string] })?.['Fn::GetAtt'];
  if (att && att[1] === 'Arn') return fns.byId.get(att[0]);
  const name = /:function:([^:]+)/.exec(flat(resource))?.[1];
  return name ? fns.byName.get(name) : undefined;
}

/** THE FUNCTION AN ALIAS OF THIS STACK POINTS AT, for a grant that names the alias by its `{ Ref }` (the task service's `router`). */
function aliasedFunction(stack: cdk.Stack, fns: ReturnType<typeof functionsOf>, resource: unknown): lambda.CfnFunction | undefined {
  const ref = (resource as { Ref?: string })?.Ref;
  if (!ref) return undefined;
  for (const node of stack.node.findAll()) {
    if (!(node instanceof lambda.CfnAlias) || stack.resolve(node.logicalId) !== ref) continue;
    const of = stack.resolve(node.functionName) as { Ref?: string } | string;
    return typeof of === 'string' ? fns.byName.get(of) : of?.Ref ? fns.byId.get(of.Ref) : undefined;
  }
  return undefined;
}

/**
 * THE FUNCTION A VERSION REFERENCE IS OF, in any stack of the app: a `{ Ref }` to an `AWS::Lambda::Version`, with the function it
 * versions and that function's fixed name. Lambda authorizes a call through an alias against the version behind it too, so a grant
 * on a named alias carries that version beside it (`routerIntegrations` in the Connectors stack).
 */
function versionTarget(root: IConstruct, resource: unknown): { fn: lambda.CfnFunction; name: string } | undefined {
  const ref = (resource as { Ref?: string })?.Ref;
  if (!ref) return undefined;
  for (const node of root.node.findAll()) {
    if (!(node instanceof lambda.CfnVersion)) continue;
    const owner = cdk.Stack.of(node);
    if (owner.resolve(node.logicalId) !== ref) continue;
    const of = owner.resolve(node.functionName) as { Ref?: string } | string;
    const fn = owner.node.findAll().find((n): n is lambda.CfnFunction => n instanceof lambda.CfnFunction && owner.resolve(n.logicalId) === (typeof of === 'string' ? of : of?.Ref));
    const name = fn ? owner.resolve(fn.functionName) : undefined;
    return fn && typeof name === 'string' ? { fn, name } : undefined;
  }
  return undefined;
}

/** Each grant on the router's role its boundary would refuse, as one line each. Empty when every grant is inside it. */
export function routerGrantsOutsideTheBoundary(role: iam.Role, reach: RouterReach): string[] {
  const stack = cdk.Stack.of(role);
  const r = (v: unknown) => stack.resolve(v);
  const invokes = [...reach.invokes, ...(reach.routerPattern ? [reach.routerPattern] : []), ...(reach.self ? [reach.self] : [])].map(r);
  const tagged = reach.tagged.map(r);
  const fns = functionsOf(stack);
  const passes = reach.passes.map(r);
  const secrets = reach.secrets.map(r);
  const writes = reach.parameterWrites.map(r);
  const queues = (reach.queueWrites ?? []).map(r);
  const admin = r(reach.serviceAdminArn);
  const out: string[] = [];
  const say = (what: string, s: Statement) => out.push(`the ${reach.classification} router's grant ${JSON.stringify(s.Action)} on ${JSON.stringify(s.Resource)}: ${what}`);
  for (const s of statementsOfRole(role)) {
    if (s.Effect !== 'Allow') continue;
    const actions = list(s.Action);
    const resources = list(s.Resource as unknown);
    const outside = actions.filter((a) => !ROUTER_BOUNDARY_ACTIONS.some((p) => actionMatches(p, a)) && !/^logs:/.test(a));
    if (outside.length) say(`${outside.join(', ')} is not an action its boundary allows (ROUTER_BOUNDARY_ACTIONS)`, s);
    const takes = (family: readonly string[]) => actions.some((a) => family.some((p) => actionMatches(p, a)));
    const beyond = (allowed: unknown[]) => resources.filter((x) => !resourceWithin(x, allowed));
    if (takes([INVOKE])) {
      for (const x of resources) {
        if (resourceWithin(x, invokes)) continue;
        // THE VERSION BEHIND A NAMED ALIAS: admitted only beside a grant, in the same statement, on that function's alias that is a
        // named target, and only where the function carries this router's target tag, which is what the boundary admits it by.
        const version = versionTarget(stack.node.root, x);
        if (version) {
          const aliasGranted = resources.some((y) => y !== x && resourceWithin(y, invokes) && new RegExp(`:function:${version.name}:[^:]+$`).test(flat(y)));
          const tag = version.fn.tags.tagValues()[ROUTER_TARGET_TAG];
          if (!aliasGranted) say('a function version granted without its named alias beside it', s);
          else if (tag !== routerTargetValue(reach.classification)) say(`a function version whose function is tagged ${ROUTER_TARGET_TAG}=${tag ?? '(none)'}, not its own instance and classification's target`, s);
          continue;
        }
        // A function of this stack is its target only by its own tag; one of another stack only by its fixed name in `tagged`. An
        // alias of this stack's function is admitted by that function's tag, which Lambda evaluates for an alias's invoke too.
        const fn = functionOf(fns, x) ?? aliasedFunction(stack, fns, x);
        if (fn) {
          const tag = fn.tags.tagValues()[ROUTER_TARGET_TAG];
          if (tag !== routerTargetValue(reach.classification)) say(`a function tagged ${ROUTER_TARGET_TAG}=${tag ?? '(none)'}, not its own instance and classification's target`, s);
        } else if (!resourceWithin(x, tagged)) say('a function that is neither a named target nor a tagged one', s);
      }
    }
    if (takes(['iam:PassRole']) && beyond(passes).length) say('a role it does not pass', s);
    if (takes(['secretsmanager:*']) && beyond(secrets).length) say('a secret that is not its own', s);
    if (takes(['ssm:PutParameter']) && beyond(writes).length) say('a parameter it does not write', s);
    if (takes(['sqs:*']) && beyond(queues).length) say('a queue that is not its own', s);
    if (takes(ROUTER_BEARER_ACTIONS) && resources.some((x) => /\/user\//.test(JSON.stringify(x)) && JSON.stringify(x) !== JSON.stringify(admin))) {
      say('a bearer that is a person (D1)', s);
    }
    if (takes(ROUTER_CHANNEL_ACTIONS) && resources.some((x) => /\/channel\/\*/.test(JSON.stringify(x)))) {
      const tagged = list(s.Condition?.StringEquals?.['aws:ResourceTag/classification'] as string | string[] | undefined);
      if (!tagged.length || tagged.some((t) => !reach.channelClassifications.includes(t))) say('a channel outside its classification (D12)', s);
    }
    if (takes(ROUTER_TAG_ACTIONS)) {
      if (resources.some((x) => !/\/channel\/\*$/.test(flat(x)))) say('a tag write on something other than a channel: the app instance, the service admin or a bot (D12)', s);
      const requested = list(s.Condition?.StringEquals?.['aws:RequestTag/classification'] as string | string[] | undefined);
      if (requested.length !== 1 || requested[0] !== reach.classification) say('a tag write that does not request its own classification alone (D12)', s);
      const onExisting = s.Condition?.StringEqualsIfExists?.['aws:ResourceTag/classification'] ?? s.Condition?.StringEquals?.['aws:ResourceTag/classification'];
      if (list(onExisting as string | string[] | undefined).some((t) => t !== reach.classification)) say('a tag write on a resource of another classification (D12)', s);
    }
    if (takes(ROUTER_CHANNEL_ACTIONS) && resources.some((x) => /\/bot\/\*/.test(JSON.stringify(x)))) {
      const tagged = list(s.Condition?.StringEquals?.['aws:ResourceTag/classification'] as string | string[] | undefined);
      if (tagged.length !== 1 || tagged[0] !== reach.classification) say('a bot outside its classification (D12)', s);
    }
  }
  return out;
}
