/**
 * A DEPLOYMENT DECLARES THE MEMBERSHIP GROUPS ITS OWN TYPES TAKE THEIR PEOPLE FROM, AND A TYPE ANOTHER TYPE'S WORKFLOW OPENS
 * (DESIGN-CONVERSATION-TYPES section 8; `lib/config/deployment-membership-groups.ts`, `openedByWorkflow` in
 * `lib/config/conversation-types.ts`).
 *
 *  - `membershipGroups` joins the profile set's own, whether the set is the shipped one or a deployment's: each group names the
 *    classification its members must already be cleared for, and grants nothing;
 *  - DENY: a clearance group, the admin plane's group, a classification the deployment does not declare, a group name that is not
 *    one, and one of the set's own groups with another requirement are each refused at synth;
 *  - composing two fragments keeps each group, and refuses one group with two requirements;
 *  - a type another type's workflow opens (`openedByWorkflow`) opens with a run, and is reached by events through the key its
 *    opening records;
 *  - DENY: an open step of it from a workflow of any other type is refused, and so is one that records no key where the type
 *    declares one; a declaration naming an unknown or a leaf type, a malformed key kind, or a leaf is refused.
 */
import {
  installDeploymentConversationTypes, opensWithARun, eventUnreachableReason, type ConversationTypeConfig,
} from '../lib/config/conversation-types';
import { deploymentConversationTypeErrors } from '../lib/config/deployment-conversation-types';
import { parseMembershipGroupsContext, withDeclaredMembershipGroups } from '../lib/config/deployment-membership-groups';
import { resolveDeploymentProfiles } from '../lib/config/profiles';
import { ProfileRegistry } from '../lib/profile-registry';
import { eventWorkflowErrors, type EventWorkflow } from '../lambda/src/lib/event-workflow';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const compose = require('../scripts/lib/deploy-config-compose.cjs');

const SHIPPED = () => resolveDeploymentProfiles(['basic', 'standard', 'premium', 'ops-premium']);
const TEAM: ConversationTypeConfig = {
  classifications: ['premium'], membershipSource: { group: 'team-a' }, driftEnabled: true, initiation: 'system',
  participants: { participantRoles: { 'on-call:a': { from: [{ group: 'team-a-on-call' }], holders: 'one', confers: { moderator: true } } } },
};
const INCIDENT: ConversationTypeConfig = {
  classifications: ['premium'], membershipSource: { group: 'team-a' }, driftEnabled: false, initiation: 'alert', relation: 'thread',
  openedByWorkflow: { from: ['team-a-room'], watches: 'pagerduty' },
  participants: {
    participantRoles: {
      lead: { from: [{ event: 'forPerson' }], holders: 'one', confers: { moderator: true } },
      'on-call:a': { from: [{ group: 'team-a-on-call' }], holders: 'one', confers: { moderator: true } },
    },
  },
};
const DECLARED = { 'team-a-room': TEAM, 'team-a-incident': INCIDENT };
const GROUPS = { 'team-a': 'premium', 'team-a-on-call': 'premium' };
const ctx = () => {
  const r = new ProfileRegistry(withDeclaredMembershipGroups(SHIPPED(), GROUPS));
  return { classifications: r.classificationValues(), membershipGroups: r.membershipGroups(), outside: r.outsideClassificationValues(), shared: r.sharedClassificationValues() };
};

describe('a deployment declares its own membership groups', () => {
  it('joins them to the shipped set beside its own, and a declaration of none changes nothing', () => {
    const set = withDeclaredMembershipGroups(SHIPPED(), GROUPS);
    expect(new ProfileRegistry(set).membershipGroups()).toEqual({ ...SHIPPED().membershipGroups, ...GROUPS });
    expect(withDeclaredMembershipGroups(SHIPPED(), undefined)).toEqual(SHIPPED());
    // One of the set's own groups, declared with the requirement it already has, is the same group.
    expect(() => withDeclaredMembershipGroups(SHIPPED(), { ops: 'premium' })).not.toThrow();
  });

  it.each([
    ['a clearance group', { premium: 'premium' }, /is a clearance group/],
    ['the admin plane\'s group', { admins: 'admin' }, /is a clearance group/],
    ['a classification the deployment does not declare', { 'team-a': 'field' }, /not a classification the deployment declares/],
    ['a name that is not a group name', { 'Team A': 'premium' }, /is not a group name/],
    ['one of the set\'s own groups with another requirement', { ops: 'standard' }, /already requires "premium"/],
  ])('DENY: %s is refused at synth', (_why, declared, refused) => {
    expect(() => withDeclaredMembershipGroups(SHIPPED(), declared as Record<string, string>)).toThrow(refused);
  });

  it('reads the context as an object or its JSON, and refuses any other shape', () => {
    expect(parseMembershipGroupsContext(JSON.stringify(GROUPS))).toEqual(GROUPS);
    expect(parseMembershipGroupsContext(GROUPS)).toEqual(GROUPS);
    expect(parseMembershipGroupsContext(undefined)).toBeUndefined();
    expect(() => parseMembershipGroupsContext(['team-a'])).toThrow(/maps a group/);
  });

  it('two fragments compose by group, and one group with two requirements is refused', () => {
    expect(compose.composeDeployConfig({ membershipGroups: { a: 'premium' } }, { membershipGroups: { b: 'standard', a: 'premium' } }).membershipGroups).toEqual({ a: 'premium', b: 'standard' });
    expect(() => compose.composeDeployConfig({ membershipGroups: { a: 'premium' } }, { membershipGroups: { a: 'standard' } })).toThrow(/membership group "a"/);
  });
});

describe('a person\'s own conversation opens with a run', () => {
  it('a welcome on conversation-opened is accepted for the type, which the new-person hand-off opens', () => {
    expect(opensWithARun('customer-engagement')).toBe(true);
    const welcome = {
      on: 'conversation-opened', types: ['customer-engagement'], initial: 'hello',
      states: { hello: { send: { to: 'room', template: 'hello' }, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } },
    } as unknown as EventWorkflow;
    expect(eventWorkflowErrors('welcome', welcome).join('\n')).not.toMatch(/which no event opens/);
  });
});

describe('a type another type\'s workflow opens', () => {
  beforeAll(() => installDeploymentConversationTypes(DECLARED));
  afterAll(() => installDeploymentConversationTypes({}));

  it('is a valid declaration that opens with a run and that events reach through the key its opening records', () => {
    expect(deploymentConversationTypeErrors(DECLARED, ctx())).toEqual([]);
    expect(opensWithARun('team-a-incident')).toBe(true);
    expect(eventUnreachableReason('team-a-incident')).toBeUndefined();
  });

  const triage = (types: string[], open: Record<string, unknown>): EventWorkflow => ({
    on: 'event-received', types, initial: 'open',
    states: { open: { open: { type: 'team-a-incident', for: { typeRole: 'on-call:a' }, ...open } as never, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } },
  } as EventWorkflow);

  it('is opened by a workflow of its declared types, recording its key', () => {
    expect(eventWorkflowErrors('triage', triage(['team-a-room'], { watches: 'fact' }))).toEqual([]);
  });

  it('DENY: an open of it from a workflow of another type, or with no key recorded, is refused', () => {
    expect(eventWorkflowErrors('triage', triage(['ops-team'], { watches: 'fact' })).join('\n')).toMatch(/which a workflow of team-a-room alone opens/);
    expect(eventWorkflowErrors('triage', triage(['team-a-room'], {})).join('\n')).toMatch(/is reached through the key its opening records/);
  });

  it('DENY: without a key kind it opens with a run but no event reaches it', () => {
    installDeploymentConversationTypes({ ...DECLARED, 'team-a-incident': { ...INCIDENT, openedByWorkflow: { from: ['team-a-room'] } } });
    expect(opensWithARun('team-a-incident')).toBe(true);
    expect(eventUnreachableReason('team-a-incident')).toBe('noWatchedKey');
    installDeploymentConversationTypes(DECLARED);
  });

  it.each([
    ['an unknown type', { from: ['nobody'] }, /names the core or declared types/],
    ['a leaf type', { from: ['customer-messaging'] }, /names a leaf type/],
    ['a key kind that is not one', { from: ['team-a-room'], watches: 'Pager Duty' }, /watches is the kind of key/],
  ])('DENY: a declaration naming %s is refused', (_why, openedByWorkflow, refused) => {
    const errors = deploymentConversationTypeErrors({ ...DECLARED, 'team-a-incident': { ...INCIDENT, openedByWorkflow } as ConversationTypeConfig }, ctx());
    expect(errors.join('\n')).toMatch(refused);
  });

  it('DENY: a leaf declared opened by a workflow is refused', () => {
    const errors = deploymentConversationTypeErrors({ ...DECLARED, 'team-a-incident': { ...INCIDENT, leaf: true } }, ctx());
    expect(errors.join('\n')).toMatch(/is a leaf and openedByWorkflow at once/);
  });
});
