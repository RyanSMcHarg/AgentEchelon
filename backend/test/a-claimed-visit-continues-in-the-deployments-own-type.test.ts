/**
 * A VISIT LANDS IN THE PERSON'S OWN CONVERSATION, THE DEPLOYMENT'S OWN TYPE WHEN IT DECLARES ONE (DESIGN-PROCESSES section 14).
 *
 * A visit that became a new person continues in their own conversation at their classification, the type whose pattern names
 * `{person}` alone there (`ownConversationTypeOf`). The core `customer-engagement` is that type at `customer`. A deployment that
 * wants more for its people (tasks, attachments, a role naming its owner, drift) declares a person's own type of its own at that
 * classification, and the claim and the bind land there instead, changing nothing for any other deployment.
 *
 *  - Declared, the deployment's type is where a claim and a bind land, at its classification.
 *  - Absent, the core type stands.
 *  - A bind at a classification that declares no person's own type names none, and a bind at the visitor's names nothing.
 *  - DENY: two declared person's own types at one classification are refused at synth, so where a visit lands is never ambiguous.
 */
import { bindTargetOf, claimTargetOf, GUEST_VISITOR_TYPE, installDeploymentConversationTypes, ownClassificationWithin, type ConversationTypeConfig } from '../lib/config/conversation-types';
import { ownTypeDeclarationErrors } from '../lib/config/deployment-conversation-types';

const SITE_MAIN: ConversationTypeConfig = {
  classifications: ['customer'],
  driftEnabled: true,
  initiation: 'system',
  conversationPattern: 'main:{person}',
  capabilities: { tasks: true, attachments: true, sharing: false, battle: false },
} as ConversationTypeConfig;

afterEach(() => installDeploymentConversationTypes({}));

describe('where a visit lands', () => {
  it('in the core person\'s own type when the deployment declares none of its own', () => {
    installDeploymentConversationTypes({});
    expect(claimTargetOf(GUEST_VISITOR_TYPE)).toEqual({ typeKey: 'customer-engagement', classification: 'customer' });
    expect(bindTargetOf(GUEST_VISITOR_TYPE, 'customer')).toEqual({ typeKey: 'customer-engagement', classification: 'customer' });
  });

  it('in the deployment\'s own person\'s type when it declares one, for a claim and a bind alike', () => {
    installDeploymentConversationTypes({ 'site-main': SITE_MAIN });
    expect(claimTargetOf(GUEST_VISITOR_TYPE)).toEqual({ typeKey: 'site-main', classification: 'customer' });
    expect(bindTargetOf(GUEST_VISITOR_TYPE, 'customer')).toEqual({ typeKey: 'site-main', classification: 'customer' });
  });

  it('a declared type that is not a person\'s own is not where a visit lands', () => {
    installDeploymentConversationTypes({ 'site-room': { ...SITE_MAIN, conversationPattern: undefined, initiation: 'user' } as ConversationTypeConfig });
    expect(claimTargetOf(GUEST_VISITOR_TYPE)?.typeKey).toBe('customer-engagement');
  });

  it('a bind at a classification with no person\'s own type names none, and at the visitor\'s names nothing', () => {
    expect(bindTargetOf(GUEST_VISITOR_TYPE, 'basic')).toEqual({ typeKey: undefined, classification: 'basic' });
    expect(bindTargetOf(GUEST_VISITOR_TYPE, 'guest')).toBeNull();
    expect(bindTargetOf('general', 'basic')).toBeNull();
  });
});

describe('DENY: an ambiguous landing is refused at synth', () => {
  it('accepts one person\'s own type at a classification', () => {
    expect(ownTypeDeclarationErrors({ 'site-main': SITE_MAIN })).toEqual([]);
  });

  it('two declared person\'s own types at one classification', () => {
    expect(ownTypeDeclarationErrors({ a: SITE_MAIN, b: SITE_MAIN }).join('\n')).toMatch(/a, b are each a person's own conversation at "customer"/);
  });
});

describe('a person\'s own conversation at the shared classification their clearance reaches', () => {
  // The site: visitors are cleared for `customer`, which grants the shared `site`, where the deployment declares their own
  // conversation, so the deployment's own people meet them there. The owner holds a member classification granting `site`.
  const AT_SITE = { ...SITE_MAIN, classifications: ['site'] } as ConversationTypeConfig;
  const grants: Record<string, string[]> = { customer: ['customer', 'site'], owner: ['basic', 'standard', 'premium', 'site', 'owner'], premium: ['basic', 'standard', 'premium'] };
  const grantsOf = (c: string) => grants[c] ?? [c];

  it('a visitor\'s own conversation is the deployment\'s own type at the shared classification, not the core one at their own', () => {
    installDeploymentConversationTypes({ 'site-main': AT_SITE });
    expect(ownClassificationWithin(grantsOf('customer'), 'customer')).toBe('site');
    expect(claimTargetOf(GUEST_VISITOR_TYPE, grantsOf)).toEqual({ typeKey: 'site-main', classification: 'site' });
    expect(bindTargetOf(GUEST_VISITOR_TYPE, 'customer', grantsOf)).toEqual({ typeKey: 'site-main', classification: 'site' });
  });

  it('the classification a person holds stands where it declares the deployment\'s own type itself', () => {
    installDeploymentConversationTypes({ 'site-main': SITE_MAIN });
    expect(ownClassificationWithin(grantsOf('customer'), 'customer')).toBe('customer');
  });

  it('a member classification that declares no own conversation finds none, and is never given one by guess', () => {
    installDeploymentConversationTypes({ 'site-main': AT_SITE });
    expect(ownClassificationWithin(grantsOf('premium'), 'premium')).toBeUndefined();
  });

  it('two classifications at the same preference both declaring one is ambiguous, and names none', () => {
    installDeploymentConversationTypes({ 'site-main': AT_SITE, 'desk-main': { ...SITE_MAIN, classifications: ['premium'], conversationPattern: 'desk:{person}' } as ConversationTypeConfig });
    expect(ownClassificationWithin(grantsOf('owner'), 'owner')).toBeUndefined();
  });

  it('without the grants, a claim lands where it always did', () => {
    installDeploymentConversationTypes({ 'site-main': AT_SITE });
    expect(claimTargetOf(GUEST_VISITOR_TYPE)).toEqual({ typeKey: 'customer-engagement', classification: 'customer' });
  });
});
