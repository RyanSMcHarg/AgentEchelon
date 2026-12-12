/**
 * THE FIELD-SERVICE DEMO'S DEPLOYMENT CONFIGURATION PASSES THE SYNTH RULES A DEPLOY APPLIES
 * (`demo/field-service/deployment-config.ts`, the example its README shows for deploy.config.json).
 *
 *  - The `profiles` set validates, and declares the access table: a customer reaches `shared` alone, a technician `shared`
 *    and `field`, a support employee the internal set and both, every other employee the internal set alone.
 *  - The customer pool and the Okta entries pass the issuer registry's rules against that set.
 *  - Its conversation types pass the rules a deployment's declared types are held to, and the `service-visit` type is served at
 *    `shared`, its participant roles synthesize, and nothing it names is undeclared.
 */
import { resolveDeploymentProfiles } from '../../lib/config/profiles';
import { ProfileRegistry } from '../../lib/profile-registry';
import { issuerErrors } from '../../lib/config/issuers';
import { classificationDeclarationErrors, typeIsServed } from '../../lib/config/declared-classifications';
import { participantRoleDeclarationErrors } from '../../lib/config/participant-roles';
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import { AMAZON_CONNECT_CONNECTOR, CUSTOMER_POOL_ISSUER, DEPLOYMENT_POOL_ISSUER, FIELD_SERVICE_PROFILES, OKTA_ISSUER, TWILIO_CONNECTOR } from '../../../demo/field-service/deployment-config';
import { connectorErrors } from '../../lib/config/connectors';
import { deploymentConversationTypeErrors } from '../../lib/config/deployment-conversation-types';
import { FIELD_SERVICE_CONVERSATION_TYPES } from '../../../demo/field-service/deployment-config';
import { useDefaultDeployment, useFieldServiceDeployment } from '../helpers/field-service-deployment';

// THE DEMO'S WHOLE SET AND ITS DECLARED TYPES, as its deployment runs them.
useFieldServiceDeployment();
afterAll(() => { useDefaultDeployment(); });
import { heldWithinIssuer } from '../../lib/config/issuers';

const config = resolveDeploymentProfiles(FIELD_SERVICE_PROFILES);
const registry = new ProfileRegistry(config);
const SELF = DEPLOYMENT_POOL_ISSUER;
const reach = (groups: string[]) => registry.reachOf(registry.holderForGroups(groups));

describe('the field-service profiles set', () => {
  it('validates, with shared as a shared audience and field as a member classification', () => {
    expect(registry.audienceOf('shared')).toBe('shared');
    expect(registry.audienceOf('field')).toBe('members');
    expect(registry.failClosedContentValue).not.toBe('shared');
  });

  it('declares the access table', () => {
    expect(registry.reachOf(registry.holderOf(['shared']))).toEqual(['shared']);
    expect(reach(['field'])).toEqual(['shared', 'field']);
    expect(reach(['premium', 'support'])).toEqual(expect.arrayContaining(['basic', 'standard', 'premium', 'shared', 'field']));
    expect(reach(['premium'])).toEqual(['basic', 'standard', 'premium']);
  });

  it('DENY: a customer reaches no field conversation, and an employee in neither group reaches none either', () => {
    expect(registry.holderReaches(registry.holderOf(['shared']), 'field')).toBe(false);
    for (const g of [['basic'], ['standard'], ['premium']]) expect(reach(g)).not.toContain('field');
  });

  it('an employee in premium and field holds both, and acts in a field conversation through a field session (ADR-073)', () => {
    const both = registry.holderForGroups(['premium', 'field']);
    expect(both.token).toBe('premium');
    expect(registry.vendTokenFor(both, 'field')).toBe('field');
  });
});

describe('the issuers', () => {
  it('accepts the customer pool and the Okta org beside the deployment pool', () => {
    expect(issuerErrors([SELF, CUSTOMER_POOL_ISSUER, OKTA_ISSUER], registry, { capabilities: ['admin'] })).toEqual([]);
  });

  it('the deployment pool lists shared and field, so a support employee keeps their clearance through it', () => {
    expect(heldWithinIssuer(SELF as never, ['support'], registry)).toEqual(['support']);
    // Without the list a pool reaches no shared classification, and support's grants would be dropped.
    expect(heldWithinIssuer({ clearance: { groups: true }, admin: true }, ['support'], registry)).toEqual([]);
  });

  it('DENY: the customer pool, whose people reach only shared conversations, can never be an admin issuer', () => {
    expect(issuerErrors([SELF, { ...CUSTOMER_POOL_ISSUER, admin: true }], registry, {}).join('\n')).toMatch(/cannot declare admin: true/);
  });
});

describe('the service-visit type on this set', () => {
  it("the demo's conversation types pass the rules a deployment's declared types are held to", () => {
    expect(deploymentConversationTypeErrors(FIELD_SERVICE_CONVERSATION_TYPES, {
      classifications: registry.classificationValues(), membershipGroups: registry.membershipGroups(),
      outside: registry.outsideClassificationValues(), shared: registry.sharedClassificationValues(),
    })).toEqual([]);
  });

  it('is served at shared, and everything it names is declared', () => {
    expect(typeIsServed('service-visit', registry)).toBe(true);
    expect(classificationDeclarationErrors([SELF, CUSTOMER_POOL_ISSUER, OKTA_ISSUER], registry)).toEqual([]);
    expect(participantRoleDeclarationErrors(CONVERSATION_TYPES, {
      membershipGroups: registry.membershipGroups(), outside: registry.outsideClassificationValues(), shared: registry.sharedClassificationValues(),
      classifications: registry.classificationValues(),
    })).toEqual([]);
  });

  it('declares its twilio connector at shared, where the visit is, beside its contact center, and both pass the connector rules', () => {
    const ctx = { issuers: [{ id: 'deployment', classifications: ['shared', 'field'] }], isConversational: () => true, grantsFor: (c: string) => [c] };
    expect(connectorErrors([TWILIO_CONNECTOR, AMAZON_CONNECT_CONNECTOR], ctx, ['connectors'])).toEqual([]);
    expect(TWILIO_CONNECTOR.telephony.classification).toBe('shared');
    expect(CONVERSATION_TYPES['service-visit'].relays).toEqual(expect.arrayContaining(['sms', 'call']));
  });
});
