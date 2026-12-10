/**
 * A CUSTOMER NEVER HOSTS A MEETING AT A SHARED CLASSIFICATION (SPEC-CONVERSATION-SECURITY, "The shared audience").
 *
 * A meeting's host mutes and removes people, ends it, reads its transcript and recording, and adds people to it. At a shared
 * classification, whose conversations hold the deployment's own people and its customers, those powers stay with its own
 * people:
 *  - a person from outside the deployment may not start a meeting there, so they are never its starter host;
 *  - a moderator a workflow's start would make a host is not trusted as one there (the customer moderates their own chat);
 *  - the room's host role holders still host (a service visit's assignee), because their sources admitted them;
 *  - a person from outside the deployment never confirms an addition to a meeting, whatever they host or moderate;
 *  - so the host controls, which admit a recorded host alone, never admit a customer.
 */
import { meetingHostsFor, mayStartMeeting, isRecordedHost, type HostPolicy } from '../../lambda/src/lib/meeting-host';
import { mayAddPeople } from '../../lambda/src/lib/meeting-invites';
import { ownPersonAt } from '../../lambda/src/lib/event-named-people';
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import type { ChannelContext } from '../../lambda/src/lib/channel-context-client';
import type { PersonClearance } from '../../lambda/src/lib/membership-source';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const TECH = 'tech';
const CUSTOMER = 'cust';
/** The policy the meeting API builds at a shared classification for a caller: only an own-people caller is not outside. */
const callerPolicy = (callerId: string, callerOwn: boolean): HostPolicy => ({ outside: (id) => id !== callerId || !callerOwn });

const visit = (holdings: Record<string, Record<string, { origin: string }>> = {}): ChannelContext =>
  ({ conversationType: 'service-visit', participantRoles: holdings } as unknown as ChannelContext);
const general = { conversationType: 'general' } as unknown as ChannelContext;

describe('who starts and hosts a meeting at a shared classification', () => {
  it('the service visit names its assignee as the host of its meetings', () => {
    expect(CONVERSATION_TYPES['service-visit'].participants?.meetingHost).toEqual(['assignee']);
  });

  it('DENY: a customer may not start a meeting, so their start makes them neither host nor moderator', () => {
    const policy = callerPolicy(CUSTOMER, false);
    expect(mayStartMeeting(general, CUSTOMER, policy)).toBe(false);
    expect(meetingHostsFor(general, { by: CUSTOMER, via: 'person' }, [], policy)).toEqual({});
    expect(mayStartMeeting(visit(), CUSTOMER, policy)).toBe(false);
  });

  it('one of the deployment\'s own people starts and hosts it, and the visit\'s assignee hosts the visit\'s meeting', () => {
    expect(mayStartMeeting(general, TECH, callerPolicy(TECH, true))).toBe(true);
    expect(meetingHostsFor(general, { by: TECH, via: 'person' }, [], callerPolicy(TECH, true))).toEqual({ hosts: [{ personId: TECH }], hostVia: 'starter' });
    const room = visit({ assignee: { [TECH]: { origin: 'event' } }, customer: { [CUSTOMER]: { origin: 'event' } } });
    expect(meetingHostsFor(room, { by: TECH, via: 'person' }, [], callerPolicy(TECH, true))).toEqual({ hosts: [{ personId: TECH, role: 'assignee' }], hostVia: 'role' });
  });

  it('DENY: a workflow\'s start makes no moderator a host at a shared classification', () => {
    const noCaller = callerPolicy('', false);
    expect(meetingHostsFor(general, { by: 'bot', via: 'workflow' }, [CUSTOMER, TECH], noCaller)).toEqual({});
    // Elsewhere the moderators host it, as before.
    expect(meetingHostsFor(general, { by: 'bot', via: 'workflow' }, [TECH])).toEqual({ hosts: [{ personId: TECH }], hostVia: 'moderators' });
  });

  it('DENY: a customer is never a recorded host, so no host control admits them', () => {
    const hosted = meetingHostsFor(visit({ assignee: { [TECH]: { origin: 'event' } } }), { by: TECH, via: 'person' }, [], callerPolicy(TECH, true));
    const meeting = { ...hosted, createdBy: TECH, startedVia: 'person' as const };
    expect(isRecordedHost(meeting, CUSTOMER)).toBe(false);
    expect(isRecordedHost(meeting, TECH)).toBe(true);
  });
});

describe('who adds people to a meeting at a shared classification', () => {
  const meeting = { hosts: [{ personId: CUSTOMER }], createdBy: CUSTOMER, startedVia: 'person' as const };

  it('DENY: a customer cannot confirm add_to_meeting, even recorded as a host or as a moderator', async () => {
    expect(await mayAddPeople(meeting, CUSTOMER, async () => true, async () => false)).toBe(false);
    // A failed answer denies.
    expect(await mayAddPeople(meeting, CUSTOMER, async () => true, async () => { throw new Error('unreadable'); })).toBe(false);
  });

  it('one of the deployment\'s own people who hosts or moderates may', async () => {
    expect(await mayAddPeople({ hosts: [{ personId: TECH }], createdBy: TECH }, TECH, async () => false, async () => true)).toBe(true);
    expect(await mayAddPeople({ hosts: [], createdBy: 'bot' }, TECH, async () => true, async () => true)).toBe(true);
  });

  it('own people are decided by the clearance at a shared classification, and anyone is elsewhere', async () => {
    const held = (token: string): PersonClearance => ({ state: 'held', token, held: [token], groups: [], admin: false });
    const registry = {
      holderReaches: () => true,
      audienceOf: (v: string) => (v === 'shared' ? 'shared' as const : 'members' as const),
    };
    const clearances: Record<string, PersonClearance> = { tech: held('field'), cust: held('shared') };
    const deps = { clearanceOf: async (arn: string) => clearances[arn] ?? { state: 'none' as const }, registry };
    expect(await ownPersonAt('shared', 'tech', deps)).toBe(true);
    expect(await ownPersonAt('shared', 'cust', deps)).toBe(false);
    expect(await ownPersonAt('shared', 'unknown', deps)).toBe(false);
    expect(await ownPersonAt('field', 'cust', deps)).toBe(true);
  });
});
