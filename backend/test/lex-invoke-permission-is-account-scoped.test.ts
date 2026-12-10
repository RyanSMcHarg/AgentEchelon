/**
 * Every Lambda permission granted to a SERVICE principal carries a source condition.
 *
 * WHY THIS IS NOT HYGIENE. `lambda:InvokeFunction` granted to `lexv2.amazonaws.com` with no
 * `SourceAccount` accepts an invoke the Lex service makes ON BEHALF OF ANY ACCOUNT - the confused-deputy
 * shape these conditions exist for. What made it load-bearing here is ADR-025: a Lex fulfillment code
 * hook controls the request attributes it sends, and `isFlowEntry(event)` reads one of them
 * (`AE.entry`) to decide whether the handler POSTS A MESSAGE ITSELF, as a resolved bot identity
 * (`postAsAssistant`). Before ADR-025 that flag only chose a response SHAPE and the handler held no
 * `chime:SendChannelMessage` at all; after it, the flag gates message AUTHORSHIP. So an unconditioned
 * service grant became the one route into the authorship path from outside the two sanctioned callers
 * (the channel flow and the battle orchestrator, both identity-based grants).
 *
 * Asserted on the SYNTHESIZED template, not the source: the condition only means something if it
 * survives synth, and a source scan would pass on a construct that never rendered it.
 *
 * `SourceArn` satisfies this too (Cognito's trigger permissions use it, which is tighter than an
 * account). The requirement is A source condition, not a specific one.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BattleStack } from '../lib/stacks/battle-stack';
import { ChannelFlowStack } from '../lib/stacks/channel-flow-stack';
import { assistantClassifications } from '../lib/config/profiles';
import { IdentityStack } from '../lib/stacks/identity-stack';
import { assistantsOf } from './helpers/assistants';
import { adminAnalyticsTemplate, adminServicesTemplate, assistantAdministrationTemplate } from './helpers/synth';

const env = { account: '123456789012', region: 'us-east-1' };
const appInstanceArn = 'arn:aws:chime:us-east-1:123456789012:app-instance/test';

const classificationProps = {
  env,
  appInstanceArn,
  attachmentsBucketName: 'agent-echelon-attachments-test',
  attachmentsBucketArn: 'arn:aws:s3:::agent-echelon-attachments-test',
  companyBucketName: 'agent-echelon-company-test',
  companyBucketArn: 'arn:aws:s3:::agent-echelon-company-test',
  profileBucketName: 'agent-echelon-profile-test',
  profileBucketArn: 'arn:aws:s3:::agent-echelon-profile-test',
};

/** Every stack that creates an `AWS::Lambda::Permission`, each synthesized in its own app. */
function stacksWithLambdaPermissions(): Array<{ name: string; template: Template }> {
  const out: Array<{ name: string; template: Template }> = [];

  const add = (name: string, build: (app: cdk.App) => cdk.Stack) => {
    const app = new cdk.App();
    out.push({ name, template: Template.fromStack(build(app)) });
  };

  add('AgentEchelonBattle', (app) => new BattleStack(app, 'AgentEchelonBattle', {
    env, appInstanceArn, selfPoolId: 'us-east-1_testpool', appUrl: 'https://app.example.com',
  }));
  add('Assistants-basic', (app) => assistantsOf('basic')(app, 'AgentEchelonAssistants-basic', classificationProps));
  add('Assistants-standard', (app) => assistantsOf('standard')(app, 'AgentEchelonAssistants-standard', classificationProps));
  add('Assistants-premium', (app) => assistantsOf('premium')(app, 'AgentEchelonAssistants-premium', classificationProps));
  add('Identity', (app) => new IdentityStack(app, 'AgentEchelonIdentity', { env, appInstanceArn }));
  add('ChannelFlow', (app) => new ChannelFlowStack(app, 'AgentEchelonChannelFlow', { env, classifications: assistantClassifications(), appInstanceArn } as never));
  // THE SWEEP IS ONLY AS WIDE AS THIS LIST, and that is how the admin plane's own Lex handler shipped
  // unconditioned while this file stayed green: it creates an `AWS::Lambda::Permission` and was not
  // enumerated here. A stack that creates one belongs in this list on the commit that creates it.
  // The admin backend: the admin assistant's Lex handler, the alert rule's target and every admin API's invoke.
  out.push({ name: 'AdminServices', template: adminServicesTemplate() });
  out.push({ name: 'AdminServices/AssistantAdministration', template: assistantAdministrationTemplate() });
  out.push({ name: 'AdminServices/Analytics', template: adminAnalyticsTemplate() });

  return out;
}

describe('service-principal Lambda permissions are source-scoped', () => {
  const stacks = stacksWithLambdaPermissions();

  it('at least one Lambda permission exists to check, so this cannot pass vacuously', () => {
    const total = stacks.reduce((n, s) => n + Object.keys(s.template.findResources('AWS::Lambda::Permission')).length, 0);
    expect(total).toBeGreaterThan(0);
  });

  it('none grants a service principal without SourceAccount or SourceArn', () => {
    const offenders: string[] = [];

    for (const { name, template } of stacks) {
      for (const [logicalId, res] of Object.entries(template.findResources('AWS::Lambda::Permission'))) {
        const props = (res as { Properties?: Record<string, unknown> }).Properties ?? {};
        const principal = props.Principal;
        // Only SERVICE principals are at issue: an account or role principal is already specific.
        if (typeof principal !== 'string' || !principal.endsWith('.amazonaws.com')) continue;
        if (props.SourceAccount === undefined && props.SourceArn === undefined) {
          offenders.push(`${name} / ${logicalId} -> Principal ${principal}`);
        }
      }
    }

    if (offenders.length > 0) {
      throw new Error(
        'Lambda permission(s) grant a service principal with NO SourceAccount/SourceArn, so that service '
          + 'may invoke the function on behalf of any account:\n  '
          + offenders.join('\n  ')
          + '\n\nAdd `sourceAccount: cdk.Stack.of(this).account`, or a tighter `sourceArn`. If a grant must '
          + 'genuinely stay open, record why at the call site rather than leaving it to be re-found.',
      );
    }
  });

  it('the channel-flow processor is invoked by the Amazon Chime SDK for the channels of this app instance alone', () => {
    // THE SOURCE CHIME PRESENTS IS THE CHANNEL, not the flow: a `channel-flow/*` source admitted no invoke on dev, and the flow's
    // CONTINUE fallback passed every message through unprocessed with no error anywhere (2026-11-30).
    const template = stacks.find((s) => s.name === 'ChannelFlow')!.template;
    const chime = Object.values(template.findResources('AWS::Lambda::Permission'))
      .map((r) => (r as { Properties?: Record<string, unknown> }).Properties ?? {})
      .filter((p) => p.Principal === 'chime.amazonaws.com');
    expect(chime.length).toBeGreaterThan(0);
    for (const p of chime) {
      expect(p.SourceAccount).toBe(env.account);
      expect(p.SourceArn).toBe(`${appInstanceArn}/channel/*`);
    }
  });

  it('no stack admits Amazon Lex to the router or the admin handler: the provisioner admits each bot alias alone', () => {
    // Named rather than left to the sweep above: the router is the handler every assistant's Amazon Lex bot reaches a
    // turn through, a duel's alt included, and it gates message authorship. A source-account permission admitted every
    // bot in the account; each provisioned bot's alias is now admitted alone, by a permission the provisioner writes
    // (`allowLexToFulfill`, test/lib/a-bot-may-invoke-only-its-own-fulfillment.test.ts), so no template carries one.
    for (const { name, template } of stacks) {
      const lex = Object.values(template.findResources('AWS::Lambda::Permission'))
        .map((r) => (r as { Properties?: Record<string, unknown> }).Properties ?? {})
        .filter((p) => p.Principal === 'lexv2.amazonaws.com');
      expect({ name, lex }).toEqual({ name, lex: [] });
    }
  });
});
