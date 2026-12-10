/**
 * A DEPLOY REFUSES A FUNCTION WHOSE ENVIRONMENT PASSES LAMBDA'S LIMIT, AT SYNTH, ON ITS OWN CONTEXT (`enforceFunctionEnvironmentLimit`).
 *
 * `a-function-environment-fits-lambdas-limit` holds every function under a margin on fixed configurations. A deployment's own
 * context can put more into a function than any of them: dev's declared connectors took the meeting scheduler to 4,130 bytes, and
 * Lambda refused it mid-deploy (2026-12-05), leaving its new stack to be deleted before it could be created again.
 *
 *  - The synth is refused, naming the stack, the function and its largest variables.
 *  - The scheduler carries the one connector it reads the owner's calendar through, never the whole declaration.
 */
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { enforceFunctionEnvironmentLimit, LAMBDA_ENVIRONMENT_LIMIT_BYTES } from '../lib/constructs/lambda-env-size';
import { ownConnectorJson } from '../lib/stacks/meeting-requests-stack';

const ENV = { account: '123456789012', region: 'us-east-1' };

function withEnvironment(bytes: number): cdk.App {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'Heavy', { env: ENV });
  new lambda.Function(stack, 'Carrier', {
    runtime: lambda.Runtime.NODEJS_20_X,
    handler: 'index.handler',
    code: lambda.Code.fromInline('exports.handler = async () => {};'),
    environment: { DECLARED: 'x'.repeat(bytes) },
  });
  enforceFunctionEnvironmentLimit(app);
  return app;
}

describe('a deploy refuses a function environment over the limit', () => {
  it('DENY: refuses the synth, naming the function and its largest variable', () => {
    expect(() => withEnvironment(LAMBDA_ENVIRONMENT_LIMIT_BYTES).synth())
      .toThrow(/Heavy: function Carrier[0-9A-F]+'s environment measures \d+ bytes, over Lambda's 4096-byte limit\. Largest: DECLARED/);
  });

  it('passes an environment under the limit', () => {
    expect(() => withEnvironment(3_000).synth()).not.toThrow();
  });

  it('the scheduler carries its own connector alone, and refuses one that is not declared', () => {
    const declared = JSON.stringify([{ id: 'google-calendar', kind: 'google-calendar' }, { id: 'twilio', kind: 'twilio' }, { id: 'slack', kind: 'slack' }]);
    expect(JSON.parse(ownConnectorJson(declared, 'google-calendar'))).toEqual([{ id: 'google-calendar', kind: 'google-calendar' }]);
    expect(() => ownConnectorJson(declared, 'outlook')).toThrow(/no declared connector is "outlook"/);
  });
});
