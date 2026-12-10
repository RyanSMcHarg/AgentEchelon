/**
 * A ROLE'S LIMIT, AS A PERMISSIONS BOUNDARY (tenet D3, two layers; docs/overview/STACKS.md "Permissions
 * boundaries").
 *
 * A boundary is a customer managed policy the role carries as its `PermissionsBoundary`: whatever its
 * identity policy holds now or is given later, by this stack or by another stack attaching a grant to it,
 * and whatever a session policy leaves standing, the role reaches no further than the boundary allows. The
 * guest and `link` session roles and every assistant acting role take one; so does every role a credential is
 * vended on and every role that sits on a request path a person reaches (the edge authorizer, the connector
 * runtime).
 *
 * Two shapes are used, as the existing boundaries use them:
 *
 *  - THE SAME STATEMENTS AS THE IDENTITY POLICY, for a role whose reach is written in one place (a vend role, a
 *    session role): the boundary is today's reach, so a grant added to the role later changes nothing until the
 *    boundary changes with it;
 *  - THE SERVICES A ROLE USES, WITH DENIES, for a role whose grants several helpers add (the assistant acting
 *    role, the connector runtime): the allow names services, never `*`, and each Deny names what the role must
 *    never reach whatever its grants become.
 *
 * Applied with `iam.PermissionsBoundary.of(role).apply(boundary)` where the role is one CDK creates for a
 * function, and with the role's `permissionsBoundary` where the stack creates the role.
 */
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

/** What every Lambda execution role writes: its own log group and stream (`AWSLambdaBasicExecutionRole`). */
export function functionLogsBoundary(): iam.PolicyStatement {
  return new iam.PolicyStatement({
    sid: 'BoundaryItsOwnLogs',
    actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
    resources: inThisAccount(['logs:CreateLogGroup']),
  });
}

/**
 * THE RESOURCES A BOUNDARY'S ACTIONS MAY REACH, IN THIS DEPLOYMENT'S ACCOUNT AND REGION ALONE: one ARN pattern per service the
 * actions name, so a boundary that lists services never reaches another account's or region's resource whatever an inline
 * policy grants. Cognito narrows further to the pools given (the deployment's own and those its issuers trust). The
 * Cognito actions must name their pools; none named, none reached. The statements beside it (each connector's own secrets, its own roles, its own functions) narrow further still.
 *
 * `cloudwatch:DescribeAlarms` keeps `*`: it reads alarm state, never data, and is the one listed action IAM evaluates on `*`.
 */
export function inThisAccount(actions: readonly string[], opts: { pools?: readonly string[] } = {}): string[] {
  const p = cdk.Aws.PARTITION, r = cdk.Aws.REGION, a = cdk.Aws.ACCOUNT_ID;
  const out = new Set<string>();
  for (const service of new Set(actions.map((x) => x.split(':')[0]))) {
    switch (service) {
      case 'dynamodb': out.add(`arn:${p}:dynamodb:${r}:${a}:table/*`); break;
      case 'kms': out.add(`arn:${p}:kms:${r}:${a}:key/*`); out.add(`arn:${p}:kms:${r}:${a}:alias/*`); break;
      case 'secretsmanager': out.add(`arn:${p}:secretsmanager:${r}:${a}:secret:*`); break;
      case 'ssm': out.add(`arn:${p}:ssm:${r}:${a}:parameter/*`); break;
      // AN INVOKE IS NOT LISTED HERE: a function name pattern is this instance's prefix conditioned on its tag, or a named
      // function, never `function:*`. A boundary keeps `lambda:InvokeFunction` in a statement of its own, narrowed by the
      // inline grants and the deny statements beside it.
      case 'lambda': throw new Error('inThisAccount: lambda:InvokeFunction keeps a statement of its own');
      case 'sqs': out.add(`arn:${p}:sqs:${r}:${a}:*`); break;
      case 'events': out.add(`arn:${p}:events:${r}:${a}:event-bus/*`); break;
      case 'chime': out.add(`arn:${p}:chime:${r}:${a}:app-instance/*`); break;
      case 'logs': out.add(`arn:${p}:logs:${r}:${a}:log-group:*`); break;
      case 'sts': out.add(`arn:${p}:iam::${a}:role/*`); break;
      case 'cognito-idp':
        // THE POOLS NAMED, and none where none is: a deployment with no pool of its own reaches no pool.
        if (opts.pools) for (const pool of opts.pools) out.add(`arn:${p}:cognito-idp:${r}:${a}:userpool/${pool}`);
        else throw new Error('inThisAccount: a cognito-idp action names its pools');
        break;
      case 'cloudwatch': out.add('*'); break;
      default: throw new Error(`inThisAccount: no account-scoped resource for ${service}; name its resources`);
    }
  }
  return [...out];
}

/** A permissions boundary: what a role cannot exceed, named by what it is for. */
export function permissionsBoundary(
  scope: Construct,
  id: string,
  description: string,
  statements: iam.PolicyStatement[],
): iam.ManagedPolicy {
  return new iam.ManagedPolicy(scope, id, { description, statements });
}

/** The boundary each role `boundRole` bounded, so an aspect that adds to every function role's reach finds it. */
const bounded = new WeakMap<iam.IRole, iam.IManagedPolicy>();

/** Bound a role CDK created for a function (or any role it did not create here) by `boundary`. */
export function boundRole(role: iam.IRole | undefined, boundary: iam.IManagedPolicy): void {
  if (!role) throw new Error('boundRole: the function has no role to bound');
  iam.PermissionsBoundary.of(role).apply(boundary);
  bounded.set(role, boundary);
}

/** The permissions boundary a role carries: the one `boundRole` applied, or the one the role was created with. */
export function boundaryOf(role: iam.IRole | undefined): iam.IManagedPolicy | undefined {
  if (!role) return undefined;
  return bounded.get(role) ?? (role instanceof iam.Role ? role.permissionsBoundary : undefined);
}
