/**
 * THE HELP-CENTER SPECIALIST HOLDS THE TECHNICIAN'S WORKSPACE FOR THE CALL ALONE (demo/field-service, Phase 4).
 *
 * What it proves:
 *  - the technician alone starts the call (`meeting_offer` held by and decided by `technician`), the workspace's meeting starts,
 *    and the on-duty specialist is added to the workspace with `during: 'meeting'`; every failure tells the workspace and ends failed;
 *  - the specialist is a participant role from a membership group that requires `field`, so a customer is never called or added;
 *  - a call's add needs the running meeting, records a time-bound holding (the meeting, its conversation, `until`) BEFORE the
 *    membership, gives none to a person who was there before the call, keeps the first `until` on the same call's add, and gives
 *    a later call a fresh holding of its own;
 *  - revocation removes the moderation, the meeting conversation's membership and the workspace's, then the holding; the
 *    meeting's end and the backstop are the same act; a later call's holding outlives an earlier call's backstop;
 *  - an expired holding is read as nothing even before its revocation runs, and a revoked person is no member, so a read is refused;
 *  - the router schedules the backstop before it asks for the add, and the creator serves a revocation through its router's
 *    alias alone;
 *  - a still is asked of the technician, who posts it as their own attachment: a key under the technician's id sent from the
 *    specialist's device is refused (`senderOwnsAttachmentKey`).
 */
import * as fs from 'fs';
import * as path from 'path';
import { validateDefinitionBody } from '../../lambda/src/lib/active-profile';
import { eventWorkflowErrors, ADD_STEP_ADDED } from '../../lambda/src/lib/event-workflow';
import { addRoleHolders, type RoleAdditionDeps } from '../../lambda/src/lib/role-additions';
import {
  CALL_HOLDING_GRACE_MINUTES, callHoldingFiringOf, callHoldingUntil, hasCallHoldingFor, revokeCallHoldings, type CallRevokeDeps,
} from '../../lambda/src/lib/call-holdings';
import { parseHoldings } from '../../lambda/src/lib/participant-roles';
import { createTaskDeadlineSchedule, taskDeadlineScheduleName } from '../../lambda/src/lib/event-deadlines';
import { creatorAliasRefusal } from '../../lambda/src/lib/creator-callers';
import { senderOwnsAttachmentKey } from '../../lambda/src/lib/attachment-bytes';
import { participantRolesOf } from '../../lib/config/participant-roles';
import {
  CALL_HELP_CENTER_INTENT, STILL_INTENT, fieldTechAssistantManifest, fieldTechIntentWorkflows,
} from '../../../demo/field-service/field-tech-assistant-manifest';
import { FIELD_SERVICE_PROFILES } from '../../../demo/field-service/deployment-config';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';
import { routerSource } from '../helpers/router-source';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const WORKSPACE = `${APP}/channel/workspace-1`;
const MEETING_CONV = `${APP}/channel/meeting-1`;
const person = (id: string) => `${APP}/user/${id}`;
const M1 = '11111111-1111-1111-1111-111111111111';
const M2 = '22222222-2222-2222-2222-222222222222';
const STARTED = '2026-11-22T10:00:00.000Z';
const NOW = Date.parse('2026-11-22T10:05:00.000Z');
const UNTIL = new Date(Date.parse(STARTED) + (90 + CALL_HOLDING_GRACE_MINUTES) * 60_000).toISOString();
type Step = Record<string, any>;

describe('the help-center call, as the troubleshooting assistant\'s version declares it', () => {
  const states = fieldTechIntentWorkflows()[CALL_HELP_CENTER_INTENT].states as Record<string, Step>;

  it('is valid as the profile API validates it', () => {
    expect(validateDefinitionBody(fieldTechAssistantManifest().body as never)).toEqual([]);
  });

  it('the person who asked starts it, the meeting starts, and the specialist is added for the call alone', () => {
    // The request's own task, so its requester holds it (ADR-067); no role is named.
    expect(states['offer-call'].task).toMatchObject({ machine: CALL_HELP_CENTER_INTENT });
    expect(states['offer-call'].task).not.toHaveProperty('by');
    expect(fieldTechAssistantManifest().body.intentPack?.machines?.[CALL_HELP_CENTER_INTENT]?.states.offered?.choices).toEqual(['start', 'declined']);
    expect(states['offer-call'].onSuccess).toContainEqual({ to: 'start-call', when: { 'task:state': 'start' } });
    expect(states['start-call'].action).toMatchObject({ tool: 'start_meeting' });
    expect(states['start-call'].onSuccess).toBe('add-specialist');
    expect(states['add-specialist'].add).toEqual({ role: 'specialist', during: 'meeting' });
  });

  it('nobody on duty, or a call that could not start, tells the workspace and ends failed', () => {
    expect(states['start-call'].onFailure).toBe('tell-call-failed');
    expect(states['add-specialist'].onFailure).toBe('tell-no-specialist');
    for (const s of ['tell-call-failed', 'tell-no-specialist']) expect(states[s]).toMatchObject({ onSuccess: 'failed', onFailure: 'failed' });
  });

  it('the specialist is a membership group\'s role that requires field, and confers no moderation', () => {
    const roles = participantRolesOf('visit-workspace');
    expect(roles.specialist).toMatchObject({ from: [{ group: 'fs-help-center-on-duty' }] });
    expect(roles.specialist.confers?.moderator).not.toBe(true);
    expect(FIELD_SERVICE_PROFILES.membershipGroups?.['fs-help-center-on-duty']).toBe('field');
  });

  it('a still is asked of the technician alone, privately, with their camera offered', () => {
    const ask = (fieldTechIntentWorkflows()[STILL_INTENT].states as Record<string, Step>)['ask-still'];
    expect(ask.send).toEqual({ to: { participantRole: 'technician' }, template: 'still-requested', asks: 'photo' });
    expect(ask.onFailure).toBe('tell-still-not-asked');
  });
});

describe('the add step for a call', () => {
  const wf = (add: unknown) => ({ on: 'event-received', types: ['visit-workspace'], initial: 'a', states: { a: { add, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } } });
  it('takes during: meeting, and nothing else', () => {
    expect(eventWorkflowErrors('w', wf({ role: 'specialist', during: 'meeting' }) as never)).toEqual([]);
    expect(eventWorkflowErrors('w', wf({ role: 'specialist', during: 'forever' }) as never).join('\n')).toMatch(/during/);
    expect(eventWorkflowErrors('w', wf({ role: 'agent', person: 'event:person', during: 'meeting' }) as never).join('\n')).toMatch(/never a person/);
  });
});

/** A workspace whose rows and memberships the fakes hold. */
function workspace(opts: { members?: string[]; holdings?: Record<string, Record<string, unknown>>; running?: { meetingId: string; startedAt: string } | null; cleared?: (arn: string) => boolean } = {}) {
  const members = new Map<string, Set<string>>([[WORKSPACE, new Set(opts.members ?? [person('tech-1')])], [MEETING_CONV, new Set(opts.members ?? [person('tech-1')])]]);
  const moderators = new Set<string>();
  const holdings: Record<string, Record<string, any>> = JSON.parse(JSON.stringify(opts.holdings ?? { technician: { 'tech-1': { origin: 'event', moderation: 'participantRole:technician' } } }));
  const order: string[] = [];
  const running = opts.running === undefined ? { meetingId: M1, startedAt: STARTED } : opts.running;
  const add: RoleAdditionDeps = {
    appInstanceArn: APP, classification: 'field',
    closedCode: async () => undefined,
    typeOf: async () => 'visit-workspace',
    groupAdmitted: async () => [person('spec-1')],
    admits: async (arn) => (opts.cleared ?? (() => true))(arn),
    serviceAdmin: async () => person('admin'),
    addMember: async ({ channelArn, inviteeArn }) => { order.push(`member:${inviteeArn}`); members.get(channelArn)!.add(inviteeArn); },
    recordHolding: async (_c, role, id, origin, call) => { order.push(`holding:${id}`); (holdings[role] ??= {})[id] = { origin, ...(call ? { call } : {}) }; },
    runningCallOf: async () => (running ? { meetingId: running.meetingId, meetingConversationArn: MEETING_CONV, startedAt: running.startedAt } : undefined),
    isMember: async (channelArn, arn) => members.get(channelArn)!.has(arn),
    storedHolding: async (_c, role, id) => holdings[role]?.[id],
    maxMinutes: 90,
    now: () => NOW,
  };
  const revoke: CallRevokeDeps = {
    appInstanceArn: APP,
    notThisClassification: async (arn) => !members.has(arn),
    storedHoldings: async () => holdings,
    serviceAdmin: async () => person('admin'),
    removeModerator: async ({ personArn }) => { order.push(`unmoderate:${personArn}`); moderators.delete(personArn); },
    removeMember: async ({ channelArn, personArn }) => { order.push(`remove:${channelArn.split('/channel/')[1]}:${personArn.split('/user/')[1]}`); members.get(channelArn)?.delete(personArn); },
    dropHolding: async (_c, role, id, meetingId) => {
      if (holdings[role]?.[id]?.call?.meeting !== meetingId) return false;
      order.push(`drop:${id}`); delete holdings[role][id]; return true;
    },
    now: () => NOW,
  };
  /** A read the way Amazon Chime SDK decides it: the caller must be a member of the channel, read with the caller as bearer. */
  const read = (channelArn: string, callerArn: string): 'ok' | 'refused' => (members.get(channelArn)!.has(callerArn) ? 'ok' : 'refused');
  return { add, revoke, members, moderators, holdings, order, read };
}

describe('a call\'s add', () => {
  it('records a time-bound holding before the membership, naming the meeting and its conversation', async () => {
    const w = workspace();
    expect(await addRoleHolders({ channelArn: WORKSPACE, role: 'specialist', during: 'meeting' }, w.add)).toEqual({ outcome: ADD_STEP_ADDED, added: 1, notAdmitted: 0 });
    expect(w.order).toEqual(['holding:spec-1', `member:${person('spec-1')}`]);
    expect(w.holdings.specialist['spec-1']).toEqual({ origin: 'group', call: { meeting: M1, meetingConversation: MEETING_CONV, until: UNTIL } });
    expect(callHoldingUntil(STARTED, 90, NOW)).toBe(UNTIL);
  });

  it('DENY: with no meeting running, nobody is added', async () => {
    const w = workspace({ running: null });
    expect(await addRoleHolders({ channelArn: WORKSPACE, role: 'specialist', during: 'meeting' }, w.add)).toMatchObject({ outcome: 'refused', code: 'NO_MEETING' });
    expect(w.order).toEqual([]);
  });

  it('DENY: a customer is never called or added, because the group\'s people are admitted against field', async () => {
    const w = workspace({ cleared: (arn) => arn !== person('spec-1') });
    w.add.groupAdmitted = async () => [person('spec-1')];
    expect(await addRoleHolders({ channelArn: WORKSPACE, role: 'specialist', during: 'meeting' }, w.add)).toMatchObject({ outcome: 'not-cleared', added: 0 });
    expect(w.members.get(WORKSPACE)!.has(person('spec-1'))).toBe(false);
    // No role of the workspace is filled from a customer: the technician from the opening event, the specialist from a field group.
    expect(Object.values(participantRolesOf('visit-workspace')).flatMap((r) => r.from)).toEqual([{ event: 'person', field: 'technician' }, { group: 'fs-help-center-on-duty' }]);
  });

  it('a person in the workspace before the call is given no holding, so the call\'s end never removes them', async () => {
    const w = workspace({ members: [person('tech-1'), person('spec-1')] });
    expect(await addRoleHolders({ channelArn: WORKSPACE, role: 'specialist', during: 'meeting' }, w.add)).toMatchObject({ outcome: 'no-holder' });
    expect(w.holdings.specialist).toBeUndefined();
  });

  it('DENY: the same call\'s add again keeps its first until, and a later call\'s is a fresh holding, never an extension', async () => {
    const w = workspace();
    await addRoleHolders({ channelArn: WORKSPACE, role: 'specialist', during: 'meeting' }, w.add);
    w.add.now = () => NOW + 60 * 60_000;
    await addRoleHolders({ channelArn: WORKSPACE, role: 'specialist', during: 'meeting' }, w.add);
    expect(w.holdings.specialist['spec-1'].call.until).toBe(UNTIL);
    const later = '2026-11-22T13:00:00.000Z';
    w.add.runningCallOf = async () => ({ meetingId: M2, meetingConversationArn: MEETING_CONV, startedAt: later });
    w.add.now = () => Date.parse(later);
    await addRoleHolders({ channelArn: WORKSPACE, role: 'specialist', during: 'meeting' }, w.add);
    expect(w.holdings.specialist['spec-1'].call).toEqual({ meeting: M2, meetingConversation: MEETING_CONV, until: callHoldingUntil(later, 90, Date.parse(later)) });
  });
});

describe('a call\'s holdings are revoked', () => {
  async function inCall() {
    const w = workspace();
    await addRoleHolders({ channelArn: WORKSPACE, role: 'specialist', during: 'meeting' }, w.add);
    w.members.get(MEETING_CONV)!.add(person('spec-1'));
    return w;
  }

  it('DENY: after the meeting ends the specialist is in neither conversation and is refused a read; the technician stays', async () => {
    const w = await inCall();
    expect(w.read(WORKSPACE, person('spec-1'))).toBe('ok');
    expect(hasCallHoldingFor(w.holdings, M1, NOW)).toBe(true);
    expect(await revokeCallHoldings({ channelArn: WORKSPACE, meetingId: M1, why: 'ended' }, w.revoke)).toEqual({ revoked: 1, kept: 0 });
    expect(w.order.slice(-3)).toEqual(['remove:meeting-1:spec-1', 'remove:workspace-1:spec-1', 'drop:spec-1']);
    expect(w.read(WORKSPACE, person('spec-1'))).toBe('refused');
    expect(w.read(MEETING_CONV, person('spec-1'))).toBe('refused');
    expect(w.read(WORKSPACE, person('tech-1'))).toBe('ok');
    expect(w.holdings.technician['tech-1']).toBeDefined();
  });

  it('DENY: the backstop removes them where the end was missed, and an expired holding is read as nothing before it runs', async () => {
    const w = await inCall();
    const after = Date.parse(UNTIL) + 1;
    expect(parseHoldings(w.holdings, 'visit-workspace', after).specialist).toBeUndefined();
    expect(parseHoldings(w.holdings, 'visit-workspace', NOW).specialist?.['spec-1']).toBeDefined();
    w.revoke.now = () => after;
    expect(await revokeCallHoldings({ channelArn: WORKSPACE, meetingId: M1, why: 'deadline' }, w.revoke)).toEqual({ revoked: 1, kept: 0 });
    expect(w.read(WORKSPACE, person('spec-1'))).toBe('refused');
  });

  it('DENY: a later call\'s holding is not ended by an earlier call\'s backstop', async () => {
    const w = await inCall();
    await revokeCallHoldings({ channelArn: WORKSPACE, meetingId: M1, why: 'ended' }, w.revoke);
    w.add.runningCallOf = async () => ({ meetingId: M2, meetingConversationArn: MEETING_CONV, startedAt: '2026-11-22T10:30:00.000Z' });
    w.add.now = () => Date.parse('2026-11-22T10:30:00.000Z');
    await addRoleHolders({ channelArn: WORKSPACE, role: 'specialist', during: 'meeting' }, w.add);
    w.revoke.now = () => Date.parse('2026-11-22T11:41:00.000Z');
    expect(await revokeCallHoldings({ channelArn: WORKSPACE, meetingId: M1, why: 'deadline' }, w.revoke)).toEqual({ revoked: 0, kept: 0 });
    expect(w.read(WORKSPACE, person('spec-1'))).toBe('ok');
  });

  it('removes a moderation the holding conferred, and keeps a member who holds another role', async () => {
    const w = workspace({ members: [person('tech-1'), person('spec-1')], holdings: {
      technician: { 'tech-1': { origin: 'event' } },
      specialist: { 'spec-1': { origin: 'group', moderation: 'participantRole:specialist', call: { meeting: M1, until: UNTIL } } },
      observer: { 'spec-1': { origin: 'group' } },
    } });
    expect(await revokeCallHoldings({ channelArn: WORKSPACE, meetingId: M1, why: 'ended' }, w.revoke)).toEqual({ revoked: 1, kept: 1 });
    expect(w.order).toEqual([`unmoderate:${person('spec-1')}`, 'drop:spec-1']);
    expect(w.read(WORKSPACE, person('spec-1'))).toBe('ok');
  });

  it('keeps the moderation of a person whose remaining holding also made them a moderator', async () => {
    const w = workspace({ members: [person('tech-1'), person('spec-1')], holdings: {
      technician: { 'tech-1': { origin: 'event' } },
      specialist: { 'spec-1': { origin: 'group', moderation: 'participantRole:specialist', call: { meeting: M1, until: UNTIL } } },
      lead: { 'spec-1': { origin: 'group', moderation: 'participantRole:lead' } },
    } });
    expect(await revokeCallHoldings({ channelArn: WORKSPACE, meetingId: M1, why: 'ended' }, w.revoke)).toEqual({ revoked: 1, kept: 1 });
    expect(w.order).toEqual(['drop:spec-1']);
  });

  it('DENY: a conversation of another classification or another app instance is refused before anything is read', async () => {
    const w = await inCall();
    expect(await revokeCallHoldings({ channelArn: `${APP}/channel/elsewhere`, meetingId: M1, why: 'ended' }, w.revoke)).toMatchObject({ code: 'NOT_THIS_CLASSIFICATION' });
    expect(await revokeCallHoldings({ channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/x/channel/workspace-1', meetingId: M1, why: 'ended' }, w.revoke)).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(w.read(WORKSPACE, person('spec-1'))).toBe('ok');
  });
});

describe('the backstop and who may revoke', () => {
  it('the backstop is a one-shot schedule naming the conversation and the meeting alone', async () => {
    const sent: any[] = [];
    await createTaskDeadlineSchedule({ group: 'g', routerArn: 'arn:aws:lambda:us-east-1:111122223333:function:r', roleArn: 'arn:aws:iam::111122223333:role/s' } as never,
      { kind: 'call-holding', channelArn: WORKSPACE, meetingId: M1 }, new Date(UNTIL), { send: async (c: any) => { sent.push(c.input); return {}; } });
    expect(sent[0].Name).toBe(taskDeadlineScheduleName(WORKSPACE, `hold-${M1}`));
    expect(JSON.parse(sent[0].Target.Input)).toEqual({ aeDeadline: { kind: 'call-holding', channelArn: WORKSPACE, meetingId: M1 } });
    expect(callHoldingFiringOf({ kind: 'call-holding', channelArn: WORKSPACE, meetingId: M1 })).toEqual({ kind: 'call-holding', channelArn: WORKSPACE, meetingId: M1 });
    expect(callHoldingFiringOf({ kind: 'call-holding', channelArn: WORKSPACE, meetingId: 'x y' })).toBeNull();
  });

  const SRC = path.join(__dirname, '..', '..', 'lambda', 'src');
  it('the router schedules the backstop before it asks for the add, and the meeting\'s end asks for the revocation', () => {
    const router = routerSource();
    const step = router.slice(router.indexOf('async function addRoleStep('), router.indexOf('\n}\n', router.indexOf('async function addRoleStep(')));
    expect(step.indexOf('scheduleCallHoldingBackstop(')).toBeGreaterThan(0);
    expect(step.indexOf('scheduleCallHoldingBackstop(')).toBeLessThan(step.indexOf('new InvokeCommand('));
    expect(router).toMatch(/h\.event === 'meeting-ended' && hasCallHoldingFor\([^)]*\)\) await askCallRevoke\(room, h\.meetingId, 'ended'\)/);
  });

  it('DENY: a revocation is served only through the router\'s alias', () => {
    const creator = fs.readFileSync(path.join(SRC, 'typed-conversation-from-event.ts'), 'utf8');
    // THE ALIAS GUARDS EVERY REQUEST ONLY THE ROUTER MAY MAKE: a role add, a call's revocation, and a call's transcript conversation.
    expect(creator).toContain('creatorAliasRefusal(isRoleAddRequest(event) || isRoleReplaceRequest(event) || isCallRevokeRequest(event) || isCallTranscriptRequest(event), context?.invokedFunctionArn)');
    expect(creatorAliasRefusal(true, 'arn:aws:lambda:us-east-1:111122223333:function:creator')).toBe('NOT_THE_ROUTER');
  });
});

describe('a still is the technician\'s own post', () => {
  const key = (sender: string) => `attachments/field/workspace-1/${sender}/still.jpg`;
  it('DENY: the specialist\'s device never posts as the technician', () => {
    expect(senderOwnsAttachmentKey(key('tech-1'), WORKSPACE, person('tech-1'), 'field')).toBe(true);
    expect(senderOwnsAttachmentKey(key('tech-1'), WORKSPACE, person('spec-1'), 'field')).toBe(false);
  });
});
