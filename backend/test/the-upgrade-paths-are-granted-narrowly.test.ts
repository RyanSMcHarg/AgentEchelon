/**
 * THE UPGRADE PATHS AND THE SECOND ISSUER, AS SYNTHESIZED (B6, B7, P-11, P-12).
 *
 * With a guest issuer and a customers' pool declared:
 *  - the exchange may delete a guest-issuer `Identities` row and no other issuer's (path A's bind), and
 *    query the `byPerson` index (B7's check of the issuers a person already holds);
 *  - the exchange verifies a second issuer's token against `LINK_ISSUERS`, which carries every issuer
 *    the edge verifies except a guest and a host;
 *  - the customer classification has its own exchange role, in its own stack, because a signed-in issuer reaches it,
 *    and the guest classification's stack builds none;
 *  - path B's function writes the `registration` and `claim` kinds of `Tokens` and no other, invokes the visitor
 *    classification's creator and no other, and writes a new person's record's visit and profile's facts and nothing else
 *    on the profile;
 *  - offboarding may read a channel's tags and delete messages only in a conversation for outside people, bearing the
 *    service admin (the channel it erases in is the visitor's, which the person's `visit` record or a claimed conversation's
 *    `upgradedFrom` tag names, tagged audience `outside`);
 *  - the exchange records a bound visit on the person's record, its visit and nothing else, and invokes no creator but
 *    the visitor classification's, which names the visit's events to its own router.
 * Without a guest issuer none of the guest-only grants exist.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { conversationsTemplate, identityTemplate, CLASSIFICATION_TEST_PROPS } from './helpers/synth';
import { assistantsOf } from './helpers/assistants';
import { routerRoleName } from '../lib/stacks/agent-classification-common';

/** Every policy attached to a role: inline (`AWS::IAM::Policy`) and managed (a stack grants a role it imports through a managed
 *  policy of its own, `importedRoleGrantedByManagedPolicy`). A boundary is a managed policy attached to no role, and is not one. */
const attachedPolicies = (t: { findResources(type: string): Record<string, any> }): any[] => [
  ...Object.values(t.findResources('AWS::IAM::Policy')),
  ...Object.values(t.findResources('AWS::IAM::ManagedPolicy')).filter((m: any) => m.Properties.Roles),
];

const ALL = ['basic', 'standard', 'premium', 'admin'];
const SELF = { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ALL }, admin: true };
const GUEST = { id: 'guest', kind: 'guest', clearance: { fixed: ['guest'], classifications: ['guest'] } };
const CUSTOMERS = { id: 'customers', kind: 'cognito-pool', pool: 'us-east-1_Customers', audience: 'customers-client', clearance: { fixed: ['customer'], classifications: ['customer'] }, outsidePeople: true };
const WITH = { issuers: [SELF, GUEST, CUSTOMERS] };
const WITHOUT = { issuers: [SELF] };

type Statement = { Sid?: string; Effect?: string; Action: unknown; Resource: unknown; Condition?: Record<string, Record<string, unknown>> };
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
const actions = (st: Statement) => list(st.Action).map(String);
const text = (v: unknown) => JSON.stringify(v);

function statementsOf(t: Template, roleId: string): Statement[] {
  const out: Statement[] = [];
  const role = t.findResources('AWS::IAM::Role')[roleId] as any;
  for (const p of role?.Properties?.Policies ?? []) out.push(...p.PolicyDocument.Statement);
  for (const p of attachedPolicies(t) as any[]) {
    if ((p.Properties.Roles ?? []).some((r: any) => r.Ref === roleId)) out.push(...p.Properties.PolicyDocument.Statement);
  }
  return out;
}
const idOf = (t: Template, type: string, prefix: string): string | undefined => Object.keys(t.findResources(type)).find((k) => k.startsWith(prefix));

describe('Identity', () => {
  const t = identityTemplate(WITH);
  const exchange = statementsOf(t, idOf(t, 'AWS::IAM::Role', 'CredentialExchangeRole')!);

  it('lets the exchange delete a guest-issuer row and no other, for the bind', () => {
    const deletes = exchange.filter((s) => actions(s).includes('dynamodb:DeleteItem'));
    expect(deletes).toHaveLength(1);
    expect(deletes[0].Sid).toBe('BindRemovesTheGuestRow');
    expect(deletes[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['guest|*'] } });
  });

  it('lets the exchange query the byPerson index, and verify a linked token against every issuer but a guest', () => {
    const query = exchange.filter((s) => actions(s).includes('dynamodb:Query'));
    expect(query.map((s) => s.Sid)).toEqual(['LinkReadsThePersonsSubjects']);
    expect(text(query[0].Resource)).toContain('/index/byPerson');
    const fn = Object.values(t.findResources('AWS::Lambda::Function')).find((f: any) => f.Properties.Environment?.Variables?.LINK_ISSUERS) as any;
    const linkIssuers = text(fn.Properties.Environment.Variables.LINK_ISSUERS);
    expect(linkIssuers).toContain('customers');
    expect(linkIssuers).not.toContain('\\"kind\\":\\"guest\\"');
  });

  it('gives the customer classification an exchange role in its own stack, and the guest none', () => {
    const stackOf = (c: string) => Template.fromStack(assistantsOf(c)(new cdk.App({ context: WITH }), `Assistants-${c}`, CLASSIFICATION_TEST_PROPS as never));
    expect(idOf(stackOf('customer'), 'AWS::IAM::Role', 'ExchangeRole')).toBeDefined();
    expect(idOf(stackOf('guest'), 'AWS::IAM::Role', 'ExchangeRole')).toBeUndefined();
    // And nothing in Identity is either's.
    expect(Object.keys(t.findResources('AWS::IAM::Role')).filter((k) => /^ExchangeRole(Customer|Guest)/.test(k))).toEqual([]);
  });

  it('lets offboarding delete messages only in a conversation for outside people, bearing the service admin', () => {
    const offboarding = statementsOf(t, idOf(t, 'AWS::IAM::Role', 'OffboardingRole')!);
    const erase = offboarding.filter((s) => actions(s).includes('chime:DeleteChannelMessage'));
    expect(erase.map((s) => s.Sid).sort()).toEqual(['UpgradeSourceEraseAsItsBearer', 'UpgradeSourceEraseInOutsideConversations']);
    const channelLeg = erase.find((s) => text(s.Resource).includes('/channel/'))!;
    expect(channelLeg.Condition).toEqual({
      StringEquals: { 'aws:ResourceTag/audience': 'outside' },
      Null: { 'aws:ResourceTag/classification': 'false' },
    });
    const bearerLeg = erase.find((s) => !text(s.Resource).includes('/channel/'))!;
    expect(text(bearerLeg.Resource)).not.toContain('*');
    expect(statementsOf(identityTemplate(WITHOUT), idOf(identityTemplate(WITHOUT), 'AWS::IAM::Role', 'OffboardingRole')!)
      .filter((s) => actions(s).includes('chime:DeleteChannelMessage'))).toEqual([]);
  });

  it('holds none of the bind grants without a guest issuer', () => {
    const none = identityTemplate(WITHOUT);
    const ex = statementsOf(none, idOf(none, 'AWS::IAM::Role', 'CredentialExchangeRole')!);
    expect(ex.some((s) => actions(s).includes('dynamodb:DeleteItem'))).toBe(false);
  });
});

describe('Conversations', () => {
  const t = conversationsTemplate(WITH);
  const fnId = idOf(t, 'AWS::Lambda::Function', 'GuestUpgradeFunction');

  it('serves path B from one function, writing its own two token kinds and no other', () => {
    expect(fnId).toBeDefined();
    const fn = t.findResources('AWS::Lambda::Function')[fnId!] as any;
    const roleId = fn.Properties.Role['Fn::GetAtt'][0];
    const st = statementsOf(t, roleId);
    const PROFILE_WRITES = ['ClaimRecordsTheVisit', 'ClaimWritesTheRegisteredFacts'];
    const tokenWrites = st.filter((s) => !PROFILE_WRITES.includes(s.Sid ?? '') && actions(s).some((a) => a.startsWith('dynamodb:Put') || a.startsWith('dynamodb:Update')));
    expect(tokenWrites).toHaveLength(1);
    // A NEW PERSON'S VISIT: the record's visit, and the profile's facts, each limited to its attributes.
    const attrsOf = (sid: string) => {
      const w = st.filter((s) => s.Sid === sid);
      expect(w).toHaveLength(1);
      expect(actions(w[0])).toEqual(['dynamodb:UpdateItem']);
      // AND RETURNS NOTHING, so the write reads no row back (`ReturnValues` would otherwise read the whole profile).
      expect((w[0].Condition as any).StringEqualsIfExists).toEqual({ 'dynamodb:ReturnValues': ['NONE'] });
      // AND A REQUEST NAMING NO ATTRIBUTE, which `ForAllValues` alone would admit, is refused.
      expect((w[0].Condition as any).Null).toEqual({ 'dynamodb:Attributes': 'false' });
      return (w[0].Condition as any)['ForAllValues:StringEquals']['dynamodb:Attributes'];
    };
    expect(attrsOf('ClaimRecordsTheVisit')).toEqual(['personId', 'visit', 'updatedAt']);
    expect(attrsOf('ClaimWritesTheRegisteredFacts')).toEqual(['personId', 'facts', 'updatedAt']);
    expect(tokenWrites[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['registration#*', 'claim#*'] } });
    // The one creator it opens a conversation through; and, for the funnel's stages (B12), this instance's
    // archive data plane alone, bounded by its Instance tag, which is the archive's writer and no creator.
    const invokes = st.filter((s) => s.Effect !== 'Deny' && actions(s).includes('lambda:InvokeFunction'));
    const archive = invokes.filter((s) => s.Sid === 'UpgradeFunnelDataPlane');
    expect(archive).toHaveLength(1);
    expect(text(archive[0].Resource)).toMatch(/Archive\*DataPlaneLambda\*/);
    expect(archive[0].Condition).toEqual({ StringEquals: { 'aws:ResourceTag/Instance': expect.any(String) } });
    // The visitor's own classification's creator alone, which names the visit's events and retires it: no customer's creator.
    const creators = invokes.filter((s) => s.Sid !== 'UpgradeFunnelDataPlane');
    expect(creators.map((s) => s.Sid)).toEqual(['NameAndRetireTheVisit']);
    // By the creators' name pattern and the one classification it may ask.
    expect((creators[0].Condition as any).StringEquals['aws:ResourceTag/classification']).toBe('guest');
    for (const s of creators) expect(text(s.Resource)).toContain('Assistants-*-ConversationCreator');
  });

  it('lets only the visitors\' creator read and delete a visit, of its own classification, bearing the service admin', () => {
    // The creators are their classifications' own stacks'; this stack holds none, and no function in it deletes a channel.
    const inConversations = [
      ...attachedPolicies(t).flatMap((p: any) => p.Properties.PolicyDocument.Statement as Statement[]),
      ...Object.values(t.findResources('AWS::IAM::Role')).flatMap((r: any) => (r.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement as Statement[])),
    ];
    expect(inConversations.filter((s) => actions(s).includes('chime:DeleteChannel'))).toEqual([]);
    const statementsIn = (c: string) => {
      const tpl = Template.fromStack(assistantsOf(c)(new cdk.App({ context: WITH }), `Assistants-${c}`, CLASSIFICATION_TEST_PROPS as never));
      return [
        ...attachedPolicies(tpl).flatMap((p: any) => p.Properties.PolicyDocument.Statement as Statement[]),
        ...Object.values(tpl.findResources('AWS::IAM::Role')).flatMap((r: any) => (r.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement as Statement[])),
      ];
    };
    // Every conversation creator creates a channel untagged and then tags it, so it may delete only a channel that carries no
    // classification yet: the one it just made, when tagging it failed. That pair, once per creator in the stack, is the only
    // delete a creator holds beside the archived pattern conversation it creates again.
    const untaggedOnly = (stmts: Statement[]) => {
      const pair = stmts.filter((s) => s.Sid === 'DeleteAnUntaggedChannel' || s.Sid === 'DeleteAnUntaggedChannelAsTheServiceAdmin');
      const sids = pair.map((s) => s.Sid);
      expect(sids.length).toBeGreaterThan(0);
      expect(sids.filter((x) => x === 'DeleteAnUntaggedChannel')).toHaveLength(sids.length / 2);
      for (const s of pair) expect(actions(s)).toEqual(['chime:DeleteChannel']);
      for (const s of pair.filter((x) => x.Sid === 'DeleteAnUntaggedChannel')) expect(s.Condition).toEqual({ Null: { 'aws:ResourceTag/classification': 'true' } });
      return stmts.filter((s) => !pair.includes(s));
    };
    // THE CUSTOMER'S OWN CONVERSATION is a pattern type (`main:{person}`), so its creators may delete one of its pattern conversations
    // only where it is archived and of its classification, to create it again; and no visit.
    const customerDeletes = untaggedOnly(statementsIn('customer')).filter((s) => actions(s).includes('chime:DeleteChannel'));
    for (const s of customerDeletes) expect(['RecreateAnArchivedPatternConversation', 'RecreateAsTheServiceAdmin']).toContain(s.Sid);
    for (const s of customerDeletes.filter((x) => x.Sid === 'RecreateAnArchivedPatternConversation')) {
      expect(s.Condition).toEqual({ StringEquals: { 'aws:ResourceTag/classification': 'customer', 'aws:ResourceTag/archived': 'true' } });
    }
    const all = untaggedOnly(statementsIn('guest'));
    const channel = all.filter((s) => s.Sid === 'VisitReadAndRetireOwnClassificationChannel');
    expect(channel).toHaveLength(1);
    expect(actions(channel[0]).sort()).toEqual(['chime:DeleteChannel', 'chime:DescribeChannel', 'chime:ListChannelMessages']);
    expect(channel[0].Condition).toEqual({ StringEquals: { 'aws:ResourceTag/classification': 'guest' } });
    // NO MODEL: a visit's events are named to the classification's own router, which runs the visitor assistant's workflow.
    expect(all.filter((s) => /^Visit/.test(s.Sid ?? '') && (actions(s).some((x) => x.startsWith('bedrock:'))))).toEqual([]);
    expect(all.filter((s) => s.Sid === 'VisitAssessedOnTheAssistantsModel' || s.Sid === 'VisitAssessmentPassesTheClassificationsGuardrail')).toEqual([]);
    expect(all.filter((s) => /^NameANoticeToTheRouter/.test(s.Sid ?? ''))).not.toHaveLength(0);
    // No other grant in the visitors' stack may delete a channel.
    const deleters = all.filter((s) => actions(s).includes('chime:DeleteChannel'));
    expect(deleters.map((s) => s.Sid).sort()).toEqual(['VisitReadAndRetireAsTheServiceAdmin', 'VisitReadAndRetireOwnClassificationChannel']);
  });

  it('DENY: the side that hands a visit off writes no visit and no registered facts; a members\' router keeps its claim', () => {
    const routerStatements = (c: string) => {
      const tpl = Template.fromStack(assistantsOf(c)(new cdk.App({ context: WITH }), `Assistants-${c}`, CLASSIFICATION_TEST_PROPS as never));
      return Object.values(tpl.findResources('AWS::IAM::Role'))
        .filter((r: any) => r.Properties.RoleName === routerRoleName(c))
        .flatMap((r: any) => (r.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement as Statement[]));
    };
    const deny = (stmts: Statement[]) => stmts.filter((s) => s.Sid === 'NoVisitOrFactsWriteFromTheSendingSide');
    const guestRouter = routerStatements('guest');
    expect(guestRouter.length).toBeGreaterThan(0);
    const guest = deny(guestRouter);
    expect(guest).toHaveLength(1);
    expect(guest[0].Effect).toBe('Deny');
    expect(actions(guest[0]).sort()).toEqual(['dynamodb:PutItem', 'dynamodb:UpdateItem']);
    expect(guest[0].Condition).toEqual({ 'ForAnyValue:StringEquals': { 'dynamodb:Attributes': ['visit', 'facts'] } });
    const customerRouter = routerStatements('customer');
    expect(customerRouter.length).toBeGreaterThan(0);
    expect(deny(customerRouter)).toEqual([]);
    // EVERY ROUTER'S PROFILE PATCH RETURNS NOTHING, so the claim reads no row back.
    const patches = [...guestRouter, ...customerRouter].filter((s) => s.Effect !== 'Deny' && actions(s).includes('dynamodb:UpdateItem') && /user-?profile-?arn/i.test(JSON.stringify(s.Resource)));
    expect(patches.length).toBeGreaterThanOrEqual(2);
    for (const st of patches) {
      expect((st.Condition as any)?.StringEqualsIfExists).toEqual({ 'dynamodb:ReturnValues': ['NONE'] });
    }
  });

  it('DENY: the visitor router reaches only the profile fields it uses; a members\' router keeps the record', () => {
    const stackOf = (c: string) => Template.fromStack(assistantsOf(c)(new cdk.App({ context: WITH }), `Assistants-${c}`, CLASSIFICATION_TEST_PROPS as never));
    const routerStatements = (tpl: Template, c: string) => Object.values(tpl.findResources('AWS::IAM::Role'))
      .filter((r: any) => r.Properties.RoleName === routerRoleName(c))
      .flatMap((r: any) => (r.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement as Statement[]));
    const onProfile = (stmts: Statement[]) => stmts.filter((s) => s.Effect !== 'Deny' && /user-?profile-?arn/i.test(JSON.stringify(s.Resource)) && actions(s).some((a) => a === 'dynamodb:GetItem' || a === 'dynamodb:UpdateItem'));
    const guestTpl = stackOf('guest');
    const guest = onProfile(routerStatements(guestTpl, 'guest'));
    // EVERY READ NAMES ITS FIELDS, and only these: the onboarding mark, the reply preferences and the notices row's own.
    const reads = guest.filter((s) => actions(s).includes('dynamodb:GetItem'));
    expect(reads).toHaveLength(1);
    expect(reads[0].Sid).toBe('VisitorRouterReadsNamedProfileFieldsOnly');
    expect(actions(reads[0])).toEqual(['dynamodb:GetItem']);
    expect(reads[0].Condition).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['personId', 'onboardedAt', 'preferences', 'muted', 'personArn', 'smsConsent', 'callConsent'] },
      StringEqualsIfExists: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
      Null: { 'dynamodb:Attributes': 'false' },
    });
    // EVERY PATCH NAMES ITS FIELDS: never what a person registered, never the visit.
    const writes = guest.filter((s) => actions(s).includes('dynamodb:UpdateItem'));
    expect(writes).toHaveLength(1);
    expect((writes[0].Condition as any)['ForAllValues:StringEquals']).toEqual({ 'dynamodb:Attributes': ['personId', 'onboardedAt', 'preferences', 'updatedAt'] });
    expect((writes[0].Condition as any).Null).toEqual({ 'dynamodb:Attributes': 'false' });
    expect(JSON.stringify(guest)).not.toMatch(/"facts"|"visit"/);
    // THE CLIENT IS TOLD THE SAME FIELDS, so it asks for exactly what IAM allows.
    const fieldsEnv = (tpl: Template) => Object.values(tpl.findResources('AWS::Lambda::Function')).map((f: any) => f.Properties.Environment?.Variables?.USER_PROFILE_FIELDS).filter(Boolean);
    // Each of the router's three functions reads a person's record, and each is told the same fields.
    expect(fieldsEnv(guestTpl)).toEqual(['onboardedAt,preferences', 'onboardedAt,preferences', 'onboardedAt,preferences']);
    // A MEMBERS' ROUTER is unconditioned on fields: it reads the record whole and claims the visit.
    const customerTpl = stackOf('customer');
    const customer = onProfile(routerStatements(customerTpl, 'customer'));
    expect(customer.some((s) => actions(s).includes('dynamodb:GetItem') && !(s.Condition as any)?.['ForAllValues:StringEquals'])).toBe(true);
    expect(fieldsEnv(customerTpl)).toEqual([]);
  });

  it('lets the exchange record a bound visit on the person\'s record, its visit alone, and invoke no creator but the visitor\'s', () => {
    const all = attachedPolicies(t).flatMap((p: any) => p.Properties.PolicyDocument.Statement as Statement[]);
    const bind = all.filter((s) => s.Sid === 'BindRecordsTheVisit');
    expect(bind).toHaveLength(1);
    expect(actions(bind[0])).toEqual(['dynamodb:UpdateItem']);
    expect(bind[0].Condition).toEqual({ 'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['personId', 'visit', 'updatedAt'] }, StringEqualsIfExists: { 'dynamodb:ReturnValues': ['NONE'] }, Null: { 'dynamodb:Attributes': 'false' } });
    // No creator a visit continues at: the bound account's own conversation is opened by the visitor assistant's hand-off.
    expect(all.filter((s) => s.Sid === 'BindContinuesTheVisit')).toEqual([]);
    expect(all.filter((s) => s.Sid === 'TokenKindsregistration' && actions(s).includes('dynamodb:GetItem'))).toEqual([]);
  });

  it('tags no creator as where a visit continues', () => {
    for (const c of ['basic', 'customer', 'guest']) {
      const tpl = Template.fromStack(assistantsOf(c)(new cdk.App({ context: WITH }), `Assistants-${c}`, CLASSIFICATION_TEST_PROPS as never));
      const fn = Object.entries(tpl.findResources('AWS::Lambda::Function')).find(([id]) => id.startsWith('ConversationCreator'))![1] as any;
      expect((fn.Properties.Tags ?? []).map((x: { Key: string }) => x.Key)).not.toContain('bindTarget');
    }
  });

  it('has no path B without a guest issuer', () => {
    expect(idOf(conversationsTemplate(WITHOUT), 'AWS::Lambda::Function', 'GuestUpgradeFunction')).toBeUndefined();
  });
});
