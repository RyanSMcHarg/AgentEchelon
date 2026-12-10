/**
 * A WATCHED CONVERSATION'S LATER EVENTS JOIN THE PROCESS ITS OPENING RUN STARTED (SPEC-PROCESSES P15).
 *
 * What it proves:
 *  - a run a keyed watch starts joins the process the conversation recorded, where its version links the workflow into that
 *    same process, so a service visit is one process from its assignment to its departure;
 *  - DENY: a run of a workflow its version links into another process, or into none, joins nothing;
 *  - DENY: a team conversation's, a pattern's, a named conversation's or a hand-off's run joins nothing here, and neither does a
 *    run that already holds a process or one that is not an event's;
 *  - a record that cannot be read joins nothing, and the run starts its own process;
 *  - the opening run of a conversation records the process it started, once, so the later events can join it.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { watchedConversationProcess } from '../../lambda/src/lib/router/workflow-runs';
import type { RunProcess, VersionProcess } from '../../lambda/src/lib/event-workflow';
import { routerSource } from '../helpers/router-source';

const CHANNEL = 'arn:aws:chime:us-east-1:1:app-instance/i/channel/visit-1';
const RECORDED: RunProcess = { id: 'a1b2c3d4e5f6', name: 'service-visit', edition: '0123456789ab' };
const processes: Record<string, VersionProcess> = {
  'service-visit': { label: 'Service visit', workflows: ['visit-assigned', 'visit-arriving'] },
  other: { label: 'Other', workflows: ['other-thing'] },
};
const who = { version: { processes } } as never;
const watchRun = { event: 'event-received' as const, channelArn: CHANNEL, ruleEvent: { rule: 'abcdef012345', window: 1, watch: { kind: 'service-visit', key: 'V-1' } } };
const read = async () => RECORDED;

describe('a keyed watch\'s run joins the conversation\'s process', () => {
  it('joins the recorded process where the version links the workflow into it', async () => {
    expect(await watchedConversationProcess(watchRun as never, who, 'visit-arriving', read)).toEqual(RECORDED);
  });

  it('DENY: a workflow linked into another process, or into none, joins nothing', async () => {
    expect(await watchedConversationProcess(watchRun as never, who, 'other-thing', read)).toBeUndefined();
    expect(await watchedConversationProcess(watchRun as never, who, 'unlinked', read)).toBeUndefined();
  });

  it.each([
    ['a team conversation\'s rule event (no watch)', { ...watchRun, ruleEvent: { rule: 'abcdef012345', window: 1 } }],
    ['a hand-off\'s process watch', { ...watchRun, ruleEvent: { rule: 'abcdef012345', window: 1, watch: { kind: 'process', key: 'p#x' } } }],
    ['a run that already holds a process', { ...watchRun, process: { id: 'ffffffffffff', name: 'service-visit' } }],
    ['a run that is not an event\'s', { ...watchRun, event: 'conversation-opened' }],
  ])('DENY: %s joins nothing', async (_l, ctx) => {
    const reader = jest.fn(read);
    expect(await watchedConversationProcess(ctx as never, who, 'visit-arriving', reader)).toBeUndefined();
    expect(reader).not.toHaveBeenCalled();
  });

  it('a record that cannot be read, or none, joins nothing', async () => {
    expect(await watchedConversationProcess(watchRun as never, who, 'visit-arriving', async () => { throw new Error('down'); })).toBeUndefined();
    expect(await watchedConversationProcess(watchRun as never, who, 'visit-arriving', async () => undefined)).toBeUndefined();
  });

  it('a change of the alarm the conversation watches joins the process recorded there, where its version joins the watch into it', async () => {
    const incident: Record<string, VersionProcess> = { 'incident-response': { label: 'Incident response', workflows: ['incident-triage', 'ops-room'], joins: ['incident-watch'] } };
    const recorded: RunProcess = { id: 'a1b2c3d4e5f6', name: 'incident-response', edition: '0123456789ab' };
    const alarmRun = { event: 'alarm-state-changed' as const, channelArn: CHANNEL, alarm: { name: 'checkout-5xx', state: 'OK', changedAt: '2026-12-09T20:00:00.000Z' } };
    const on = { version: { processes: incident } } as never;
    expect(await watchedConversationProcess(alarmRun as never, on, 'incident-watch', async () => recorded)).toEqual(recorded);
    // DENY: a version that neither links nor joins the watch, an alarm run that names no alarm, or a conversation with no record.
    expect(await watchedConversationProcess(alarmRun as never, who, 'incident-watch', async () => recorded)).toBeUndefined();
    const reader = jest.fn(async () => recorded);
    expect(await watchedConversationProcess({ ...alarmRun, alarm: undefined } as never, on, 'incident-watch', reader)).toBeUndefined();
    expect(reader).not.toHaveBeenCalled();
    expect(await watchedConversationProcess(alarmRun as never, on, 'incident-watch', async () => undefined)).toBeUndefined();
  });

  it('a joined alarm watch never starts a process of its own where none is recorded', async () => {
    const { startedProcess } = await import('../../lambda/src/lib/process-start');
    const incident: Record<string, VersionProcess> = { 'incident-response': { label: 'Incident response', workflows: ['ops-room'], joins: ['incident-watch'] } };
    expect(startedProcess(incident, 'incident-watch', 'alarm-state-changed#x#ops')).toBeUndefined();
  });

  it('the opening run records the process it started, and every run reads the join before its process starts', () => {
    const router = routerSource();
    const body = router.slice(router.indexOf('async function runWorkflowFor('), router.indexOf('const roles = await participantRolesForRun(name, wf, ctx, who, held);'));
    // A person's own conversation and a visit's own events each hold one process (DESIGN-PROCESSES section 14.1).
    expect(body).toContain('const holdsOne = personsOwn || isVisitEvent(ctx.event);');
    expect(body).toContain('const joined = await watchedConversationProcess(ctx, who, name, undefined, { personsOwn: holdsOne });');
    expect(body).toContain('const proc = await runProcessFor(joined ? { ...ctx, process: joined } : ctx, who, name, runKey);');
    expect(body).toContain("if (proc && !joined && ((ctx.event === 'conversation-opened' && !proc.received) || holdsOne)) await recordConversationProcess(ctx.channelArn, proc);");
  });
});
