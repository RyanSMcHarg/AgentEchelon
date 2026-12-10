/**
 * A POLICY NEVER REPEATS A STATEMENT ID (`enforceUniqueSids`, `alertEmitterWiring`).
 *
 * IAM refuses a policy whose statements repeat a Sid, and says so only when CloudFormation reaches it mid-deploy. The notification
 * bridge raises its own admin notices and, where a Twilio connector texts, the SMS fan-out's, and each wiring granted it a
 * `RaiseAdminNotice` statement: the Notifications stack rolled back on dev (2026-12-05).
 *
 *  - Two alert grants to one role are one statement naming every notice either named.
 *  - The synth refuses a policy that repeats a Sid, naming the stack, the policy and the Sid.
 */
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Template } from 'aws-cdk-lib/assertions';
import { alertEmitterWiring, alertDetailTypes } from '../lib/stacks/agent-classification-common';
import { enforceUniqueSids } from '../lib/constructs/inline-policy-budget';

const ENV = { account: '123456789012', region: 'us-east-1' };

describe('a policy never repeats a statement id', () => {
  it('two alert grants to one role are one statement naming every notice', () => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, 'Raiser', { env: ENV });
    const role = new iam.Role(stack, 'Bridge', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    alertEmitterWiring(stack).grant(role, ['surface-original-remains', 'surface-member-unidentified']);
    alertEmitterWiring(stack).grant(role, ['telephony-call-limit']);
    enforceUniqueSids(app);
    expect(() => app.synth()).not.toThrow();
    const statements = Object.values(Template.fromStack(stack).findResources('AWS::IAM::Policy'))
      .flatMap((p: any) => [].concat(p.Properties.PolicyDocument.Statement)) as any[];
    const raise = statements.filter((s) => s.Sid === 'RaiseAdminNotice');
    expect(raise).toHaveLength(1);
    expect([...raise[0].Condition.StringEquals['events:detail-type']].sort())
      .toEqual(alertDetailTypes(['surface-original-remains', 'surface-member-unidentified', 'telephony-call-limit']).sort());
  });

  it('DENY: refuses the synth of a policy that repeats a Sid', () => {
    const app = new cdk.App();
    const stack = new cdk.Stack(app, 'Twice', { env: ENV });
    const role = new iam.Role(stack, 'Granted', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    for (const table of ['first', 'second']) {
      role.addToPolicy(new iam.PolicyStatement({ sid: 'ReadsATable', actions: ['dynamodb:GetItem'], resources: [`arn:aws:dynamodb:us-east-1:123456789012:table/${table}`] }));
    }
    enforceUniqueSids(app);
    expect(() => app.synth()).toThrow(/Twice: policy GrantedDefaultPolicy[0-9A-F]+ repeats the Sid ReadsATable/);
  });
});
