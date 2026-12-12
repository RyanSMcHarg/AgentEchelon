/**
 * THE RELAY, BUILT WHERE A DEPLOYMENT CARRIES SOMETHING TO RELAY (DESIGN-CONVERSATION-TYPES, `relays`).
 *
 * A classification's relay (`ae-transcriber-<classification>`, `relayed-message.ts`) posts what a person said somewhere other than
 * the chat app: an email reply, a text, a call's line, a meeting's speech. It exists in a deployment that carries one of those:
 *  - a relayed transport (`deploymentTransportsOf`): an email reply with `notifications` and a `replyDomain`, and each transport of a
 *    declared connector's vendor (`transports` in `lib/config/connectors.ts`);
 *  - or `meetings`, whose transcripts it posts.
 * A deployment carrying none builds no relay identity, stamps no transport, and no conversation adds a relay member.
 *
 * Each capability that needs the relay builds it in its own stack (`RelayIdentities`): `meetings` for its transcripts, `notifications`
 * with a `replyDomain` for email replies, and `connectors` with a vendor that declares transports. The identity has a fixed id and
 * its creation is idempotent, so two of them in one deployment create it once; none of them changes a core stack's resources. The
 * two that relay a person's turn attach the channel flow's read of that turn's membership to its role from their own stack
 * (`attachRelayedTurnReads`), the way `battle` attaches its grants.
 *
 * Every function is told the transports the deployment carries (`RelayedTransportsEnv`, the `DeploymentLanguagesEnv` pattern), so
 * a creator adds the relay only for a type relaying a carried transport, the archive records only a transport it carries, and the
 * router, the flow and the bridge read one set. A deployment carrying none is told nothing.
 */
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import { Construct, type IConstruct } from 'constructs';
import { anyConversationTagged } from '../stacks/agent-classification-common';
import { parseCapabilities } from '../config/capabilities';
import { deploymentRelayTransports } from '../config/connectors';
import { RELAYED_TRANSPORTS_ENV, formatRelayedTransports, type RelayTransport } from '../../lambda/src/lib/relay-vias';
import { transcriberArnFor } from '../../lambda/src/lib/meeting-transcriber';
import { TRANSCRIBER_ID_PREFIX } from '../../lambda/src/lib/person-arn';
import { connectorsOf } from './connectors';


/** The reply subdomain this deployment receives replies on, from `replyDomain`; empty when it takes none. */
export function replyDomainOf(node: { tryGetContext(key: string): unknown }): string {
  return String(node.tryGetContext('replyDomain') || '').trim().toLowerCase();
}

/** The transports this deployment carries, from its declared capabilities, `replyDomain` and connectors. */
export function deploymentTransportsOf(scope: Construct): RelayTransport[] {
  const capabilities = parseCapabilities(scope.node.tryGetContext('capabilities'));
  return deploymentRelayTransports({
    emailReplies: capabilities.includes('notifications') && Boolean(replyDomainOf(scope.node)),
    connectors: capabilities.includes('connectors') ? connectorsOf(scope).entries : [],
  });
}


/** Tells every function the transports the deployment carries. A deployment carrying none is told nothing. */
export class RelayedTransportsEnv implements cdk.IAspect {
  constructor(private readonly transports: readonly RelayTransport[]) {}

  visit(node: IConstruct): void {
    if (!this.transports.length) return;
    if (node instanceof lambda.Function) node.addEnvironment(RELAYED_TRANSPORTS_ENV, formatRelayedTransports(this.transports));
  }
}

/**
 * EACH CLASSIFICATION'S RELAY IDENTITY, an AppInstanceUser with a fixed id, created once and kept, the way the service admin is
 * (`create-app-instance-admin.ts`). Its creator may create those identities alone, and no role here may bear one.
 */
export class RelayIdentities extends Construct {
  constructor(scope: Construct, id: string, props: { appInstanceArn: string; classifications: readonly string[] }) {
    super(scope, id);
    const fn = new lambdaNodeJs.NodejsFunction(this, 'Function', {
      entry: path.join(__dirname, '../../lambda/src/create-transcriber-identity.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      environment: { APP_INSTANCE_ARN: props.appInstanceArn },
      bundling: { minify: false, forceDockerBundling: false },
    });
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'CreateTheRelays',
      actions: ['chime:CreateAppInstanceUser', 'chime:TagResource'],
      resources: [props.appInstanceArn, ...props.classifications.map((c) => transcriberArnFor(props.appInstanceArn, c))],
    }));
    const provider = new cdk.custom_resources.Provider(this, 'Provider', { onEventHandler: fn });
    for (const classification of props.classifications) {
      new cdk.CustomResource(this, `Relay-${classification}`, {
        serviceToken: provider.serviceToken,
        properties: { Classification: classification },
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
    }
  }
}

/**
 * A RELAYED TURN'S PERSON IS A MEMBER NOW (`relayedTurnOf`): the channel flow reads their membership bearing a classification's
 * relay, in a classified conversation, never bearing the person. Attached to the flow's role from the stack of the capability
 * that relays a turn, so a deployment that relays none leaves the flow's role without it.
 */
export function attachRelayedTurnReads(scope: Construct, a: { role: iam.IRole; appInstanceArn: string; classifications: readonly string[] }): iam.Policy {
  return new iam.Policy(scope, 'ChannelFlowReadsRelayedTurns', {
    roles: [a.role],
    statements: [
      new iam.PolicyStatement({
        sid: 'ARelayedTurnsMembershipInAClassifiedConversation',
        actions: ['chime:DescribeChannelMembership'],
        resources: [`${a.appInstanceArn}/channel/*`],
        conditions: anyConversationTagged(),
      }),
      // BEARING A RELAY OF THIS APP INSTANCE: the relays' one id prefix (`ae-transcriber-<classification>`), never a person's id,
      // since a person's AppInstanceUser id is minted and never takes it. One resource for every classification, so the flow's role
      // does not grow by a cross-stack ARN with each classification declared.
      new iam.PolicyStatement({
        sid: 'ARelayedTurnsMembershipAsARelay',
        actions: ['chime:DescribeChannelMembership'],
        resources: [`${a.appInstanceArn}/user/${TRANSCRIBER_ID_PREFIX}*`],
      }),
    ],
  });
}
