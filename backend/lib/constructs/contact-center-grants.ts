/**
 * THE ONE GRANT A CONTACT-CENTER CONNECTOR'S TASK START HOLDS (DESIGN-AMAZON-CONNECT): `connect:StartTaskContact` on its one
 * declared instance and its one declared contact flow, and nothing else. No queue, quick connect or task template is named, so
 * a task the connector starts runs its declared flow, which puts it in the support queue, and it can start none on another
 * instance or another flow. Which resource types StartTaskContact authorizes on is **UNVERIFIED** against the service
 * authorization reference; the spike in DESIGN-AMAZON-CONNECT section 9 checks it. The grant is attached to the router role of the classification the connector names, and no other (`contactCentersAt`).
 */
import type * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { CONNECT_FLOW_ID, CONNECT_INSTANCE_ARN, twilioSenderArn, type ConnectorConfig, type ContactCenterSettings } from '../config/connectors';
import { twilioSenderAliasArn } from '../../lambda/src/lib/telephony/twilio-sender-callers';
import { callLimitsOf } from '../../lambda/src/lib/telephony/call-limits';
import { RES_PREFIX, SHARED_SSM } from '../stacks/agent-classification-common';
import { connectorsOf } from './connectors';

/** The contact flow's ARN under its instance. */
export function contactFlowArn(cc: Pick<ContactCenterSettings, 'instanceArn' | 'contactFlowId'>): string {
  return `${cc.instanceArn}/contact-flow/${cc.contactFlowId}`;
}

/** The task-start statement, scoped to the declared instance and flow. Throws for a malformed declaration. */
export function contactCenterTaskStatements(cc: Pick<ContactCenterSettings, 'instanceArn' | 'contactFlowId'>): iam.PolicyStatement[] {
  if (!CONNECT_INSTANCE_ARN.test(cc.instanceArn)) throw new Error('contactCenterTaskStatements: the instance is a Connect instance ARN');
  if (!CONNECT_FLOW_ID.test(cc.contactFlowId)) throw new Error('contactCenterTaskStatements: the flow is a contact flow id');
  return [new iam.PolicyStatement({
    sid: 'StartATaskInTheDeclaredFlowOnly',
    actions: ['connect:StartTaskContact'],
    resources: [cc.instanceArn, contactFlowArn(cc)],
  })];
}

/**
 * THE CONTACT CENTERS A CLASSIFICATION'S ESCALATIONS ARE ROUTED BY: each declared amazon-connect connector that names it, as its
 * router reads one (`contactCenterOf`). Empty for every other classification, whose router then holds no Connect grant.
 */
export function contactCentersAt(
  scope: Construct, classification: string,
  entries: () => ReadonlyArray<Pick<ConnectorConfig, 'vendor' | 'classification' | 'contactCenter'>> = () => connectorsOf(scope).entries,
): Array<Pick<ContactCenterSettings, 'instanceArn' | 'contactFlowId' | 'appOrigin'>> {
  const raw = scope.node.tryGetContext('connectors');
  if (!raw || (Array.isArray(raw) && !raw.length)) return [];
  return entries()
    .filter((c) => c.vendor === 'amazon-connect' && c.classification === classification && c.contactCenter)
    .map((c) => ({ instanceArn: c.contactCenter!.instanceArn, contactFlowId: c.contactCenter!.contactFlowId, appOrigin: c.contactCenter!.appOrigin }));
}

/**
 * THE CONNECTOR'S ACCOUNT ON A ROUTER WHOSE CLASSIFICATION ROUTES CALLS TO A CONTACT CENTER (DESIGN-AMAZON-CONNECT CC11), only where
 * one twilio connector carries this classification's calls, and for this classification alone:
 *  - `TWILIO_SMS` and `TWILIO_CALLS`, the same shape the notification bridge reads (`placeCallDepsFromEnv`): the connector's account,
 *    pool and secrets, the IngressApi URL's parameter, and the declared hold (`telephony.limits.holdMinutes`);
 *  - the invoke of the connector's sender (`twilio-sender.ts`), which holds the auth token and ends a hold that timed out and places
 *    the agent's leg, and its salt, which hashes the agent's number for their consent and names the conference; no secret but the salt;
 *  - the IngressApi URL's parameter alone, which the agent's leg's webhooks are built on;
 *  - the release of one call leg of this classification by its key (`releaseRefWatch`), and nothing else of the store's deleted.
 * Undefined where no twilio connector carries the classification's calls: the router then holds no telephony grant.
 */
export function contactCenterCallWiring(
  scope: cdk.Stack, classification: string, channelContextArn: string,
  entries: () => ReadonlyArray<Pick<ConnectorConfig, 'vendor' | 'id' | 'telephony'>> = () => connectorsOf(scope).entries,
): { env: Record<string, string>; statements: iam.PolicyStatement[] } | undefined {
  const raw = scope.node.tryGetContext('connectors');
  if (!raw || (Array.isArray(raw) && !raw.length)) return undefined;
  const carriers = entries().filter((c) => c.vendor === 'twilio' && c.telephony?.classification === classification);
  if (carriers.length !== 1) return undefined;
  const c = carriers[0];
  const t = c.telephony!;
  // THE ROUTER'S OWN ALIAS of the sender (`twilio-sender-callers.ts`): a connected agent's leg, and a held caller's hang-up with the
  // callback line said first, alone.
  const sender = twilioSenderAliasArn(twilioSenderArn(scope, RES_PREFIX, c.id), 'router');
  const saltName = `${RES_PREFIX}/connector/${c.id}/ingress-salt`;
  const secret = (name: string) => `arn:aws:secretsmanager:${scope.region}:${scope.account}:secret:${name}-??????`;
  return {
    env: {
      TWILIO_SMS: JSON.stringify({ connectorId: c.id, accountSid: t.accountSid, numbers: [...t.numbers], classification, sender, saltSecret: saltName }),
      TWILIO_CALLS: JSON.stringify({ ingressUrlParameter: SHARED_SSM.ingressApiUrl, holdMinutes: callLimitsOf(t.limits).holdMinutes }),
    },
    statements: [
      new iam.PolicyStatement({ sid: 'TheCallConnectorsSaltAlone', actions: ['secretsmanager:GetSecretValue'], resources: [secret(saltName)] }),
      new iam.PolicyStatement({ sid: 'TheCallConnectorsSenderAlone', actions: ['lambda:InvokeFunction'], resources: [sender] }),
      new iam.PolicyStatement({
        sid: 'TheIngressApiUrlAlone', actions: ['ssm:GetParameter'],
        resources: [`arn:aws:ssm:${scope.region}:${scope.account}:parameter${SHARED_SSM.ingressApiUrl}`],
      }),
      new iam.PolicyStatement({
        sid: 'ReleaseOneCallLegOfThisClassification', actions: ['dynamodb:DeleteItem'], resources: [channelContextArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`watch#ref#${classification}#call-leg#*`] } },
      }),
    ],
  };
}
