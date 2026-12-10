/**
 * THE EMAIL REPLY FUNCTION'S ROLE IS BOUNDED TO ITS REPLY POSTERS (tenet D3; M-8). The function reads internet mail, so whatever
 * its grants grow to, its role's permissions boundary allows its logs, the reads a reply's checks make, and `sts:AssumeRole` on this
 * instance's per-classification reply posters alone (`EmailReplyPosterBoundary`, Identity). Each reply poster carries the fixed name
 * that boundary names (`emailReplyPosterRoleName`, Notifications). DENY: the boundary allows no send, no membership read, no write
 * but the stored mail's delete, and no role but the reply posters.
 */
import * as cdk from 'aws-cdk-lib';
import * as cxapi from 'aws-cdk-lib/cx-api';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import { Template } from 'aws-cdk-lib/assertions';
import { MessagingStack } from '../../lib/stacks/messaging-stack';
import { IdentityStack } from '../../lib/stacks/identity-stack';
import { NotificationStack } from '../../lib/stacks/notification-stack';
import { emailReplyPosterRoleArns, emailReplyPosterRoleName } from '../../lib/config/email-reply-posters';
import { assistantClassifications, issuerRegistryKeyOf, registryPathOf } from '../../lib/config/profiles';
import { SSM_ROOT } from '../../lib/stacks/agent-classification-common';

type St = { Sid?: string; Effect?: string; Action: string | string[]; Resource: unknown };
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const env = { account: '111122223333', region: 'us-east-1' };
const DEPLOYMENT = { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] }, admin: true };

describe('the email reply function\'s role is bounded to its reply posters', () => {
  const app = new cdk.App({ context: { issuers: [DEPLOYMENT], capabilities: ['chat', 'admin'], replyDomain: 'replies.example.com', replyRuleSet: 'active-set', [cxapi.BUNDLING_STACKS]: [] } });
  const messaging = new MessagingStack(app, 'Messaging', { env, appInstanceName: 'test' });
  const identity = Template.fromStack(new IdentityStack(app, 'Identity', { env, appInstanceArn: messaging.appInstanceArn, emailReplies: true } as never));
  const roles = identity.findResources('AWS::IAM::Role') as Record<string, any>;
  const [, poster] = Object.entries(roles).find(([id]) => id.startsWith('EmailReplyPosterRole'))!;
  const policies = identity.findResources('AWS::IAM::ManagedPolicy') as Record<string, any>;
  const boundary = (): St[] => policies[poster.Properties.PermissionsBoundary.Ref].Properties.PolicyDocument.Statement;
  const allowed = () => boundary().filter((s) => (s.Effect ?? 'Allow') === 'Allow');

  it('carries a boundary', () => {
    expect(poster.Properties.PermissionsBoundary?.Ref).toMatch(/^EmailReplyPosterBoundary/);
  });

  it('assumes this instance\'s reply posters alone', () => {
    const assume = allowed().filter((s) => list(s.Action).includes('sts:AssumeRole'));
    expect(assume).toHaveLength(1);
    expect(JSON.stringify(assume[0].Resource)).toContain(emailReplyPosterRoleArns('111122223333').split(':role/')[1].replace('*', ''));
    expect(allowed().flatMap((s) => list(s.Action)).filter((a) => a.startsWith('sts:'))).toEqual(['sts:AssumeRole']);
  });

  it('DENY: allows no send, no membership read, no write but the stored mail\'s delete, and nothing on every service', () => {
    const actions = allowed().flatMap((s) => list(s.Action));
    expect(actions.filter((a) => /^chime:(Send|Create|Update|Delete|Redact|DescribeChannelMembership|ListChannelMemberships)/.test(a))).toEqual([]);
    expect(actions.filter((a) => !a.startsWith('logs:') && /:(Put|Update|Delete|BatchWrite)/.test(a))).toEqual(['s3:DeleteObject']);
    expect(actions.filter((a) => a === '*' || a.endsWith(':*'))).toEqual([]);
  });

  it('allows the profile registry read the function makes before it decides anything, the issuer registry beside it, and no other SSM read', () => {
    const ssmStatements = allowed().filter((s) => list(s.Action).some((a) => a.startsWith('ssm:')));
    const path = registryPathOf(SSM_ROOT);
    const byPath = ssmStatements.find((s) => list(s.Action).includes('ssm:GetParametersByPath'))!;
    expect(JSON.stringify(byPath.Resource)).toContain(`parameter${path}"`);
    const singles = ssmStatements.filter((s) => list(s.Action).includes('ssm:GetParameter')).map((s) => JSON.stringify(s.Resource));
    expect(singles.some((r) => r.includes(`parameter${path}/*"`))).toBe(true);
    // The trusted-issuer registry, one parameter beside the rows, and nothing wider.
    expect(singles.filter((r) => !r.includes(`parameter${path}/*"`))).toEqual([expect.stringContaining(`parameter${issuerRegistryKeyOf(path)}"`)]);
    expect(ssmStatements.flatMap((s) => list(s.Action)).sort()).toEqual(['ssm:GetParameter', 'ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath']);
  });

  it('each reply poster carries the name the boundary allows', () => {
    const app2 = new cdk.App({ context: { replyDomain: 'replies.example.com', replyRuleSet: 'active-set', [cxapi.BUNDLING_STACKS]: [] } });
    const host = new cdk.Stack(app2, 'Host', { env });
    const n = Template.fromStack(new NotificationStack(app2, 'N', {
      env, appInstanceArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/test', userPoolId: 'us-east-1_PRIMARY', classifications: assistantClassifications(),
      senderEmail: 'assistant@example.com', appUrl: 'https://app.example.com', notifyBridge: true,
      messageStream: kinesis.Stream.fromStreamArn(host, 'S', 'arn:aws:kinesis:us-east-1:111122223333:stream/s'),
      tokens: dynamodb.Table.fromTableArn(host, 'T', 'arn:aws:dynamodb:us-east-1:111122223333:table/tokens'),
      replyPoster: { roleArn: 'arn:aws:iam::111122223333:role/poster' },
    }));
    const posters = Object.entries(n.findResources('AWS::IAM::Role') as Record<string, any>).filter(([id]) => id.startsWith('EmailReplyRelayPoster'));
    expect(posters.length).toBe(assistantClassifications().length);
    for (const cls of assistantClassifications()) {
      expect(posters.map(([, r]) => r.Properties.RoleName)).toContain(emailReplyPosterRoleName(cls));
    }
  });
});
