/**
 * A PERSON'S OWN CONVERSATION HOLDS ONE ONBOARDING, WHICHEVER PATH BEGAN IT (SPEC-PROCESSES P16; DESIGN-PROCESSES section 14.1).
 *
 * What it proves:
 *  - a process declares the workflows it joins (`joins`) beside the ones it links: a joined workflow is one the version declares and
 *    the process does not also link, and one process still links each workflow (P15);
 *  - a workflow a process only joins starts no process: a run of it joins the process recorded on its conversation where that
 *    process serves it, and otherwise carries none;
 *  - in a person's own conversation every run joins the recorded process that links or joins its workflow, whatever its event, so
 *    the welcome and the sign-up answers run under `chat-onboarding` or `form-onboarding`, whichever was recorded first;
 *  - DENY: a recorded process that serves neither the workflow joins nothing, a conversation that is not a person's own joins
 *    nothing on an event other than a keyed watch's, and a record that cannot be read joins nothing;
 *  - the first run in a person's own conversation that carries a process records it, a received hand-off's included, and a
 *    conversation the creator opened for an event takes the event's process as a workflow-opened one does.
 */
import {
  PROCESS_REFUSALS, anyProcessServes, processServesWorkflow, versionProcessServes, versionProcessesErrors, type RunProcess, type VersionProcess,
} from '../../lambda/src/lib/event-workflow';
import { startedProcess } from '../../lambda/src/lib/process-start';
import { watchedConversationProcess } from '../../lambda/src/lib/router/workflow-runs';
import { personsOwnConversation } from '../../lambda/src/lib/router/workflow-engine';
import * as fs from 'fs';
import * as path from 'path';
import { routerSource } from '../helpers/router-source';
import * as conversationTypes from '../../lib/config/conversation-types';

const done = { disposition: 'success' };
const eventWorkflows = {
  welcome: { on: 'conversation-opened', types: ['customer-engagement'], initial: 'done', states: { done } },
  'sign-up-answers': { on: 'event-received', types: ['customer-engagement'], initial: 'done', states: { done } },
  'account-desk': { on: 'event-received', types: ['general'], initial: 'done', states: { done } },
};
const processes: Record<string, VersionProcess> = {
  'chat-onboarding': { label: 'Chat onboarding', workflows: ['welcome'], joins: ['sign-up-answers'] },
  'form-onboarding': { label: 'Form onboarding', workflows: ['sign-up-answers'], joins: ['welcome'] },
};
const codes = (p: unknown) => versionProcessesErrors(p, eventWorkflows).map((e) => e.split(': ')[1]);

describe('a process joins workflows it does not link', () => {
  it('two processes that each link one workflow and join the other\'s are accepted', () => {
    expect(codes(processes)).toEqual([]);
  });

  it('DENY: a joined name the version does not declare', () => {
    expect(codes({ 'chat-onboarding': { ...processes['chat-onboarding'], joins: ['nope'] } })).toEqual(['PROCESS_WORKFLOW_UNDECLARED']);
  });

  it('DENY: a process joining a workflow it also links, or naming one twice', () => {
    expect(codes({ a: { label: 'A', workflows: ['welcome'], joins: ['welcome'] } })).toEqual(['PROCESS_WORKFLOW_LINKED_TWICE']);
    expect(codes({ a: { label: 'A', workflows: ['welcome'], joins: ['sign-up-answers', 'sign-up-answers'] } })).toContain('PROCESS_WORKFLOW_LINKED_TWICE');
  });

  it('DENY: joins that is not a non-empty list', () => {
    expect(codes({ a: { label: 'A', workflows: ['welcome'], joins: [] } })).toEqual(['PROCESSES_SHAPE']);
    expect(codes({ a: { label: 'A', workflows: ['welcome'], joins: 'sign-up-answers' } })).toEqual(['PROCESSES_SHAPE']);
  });

  it('P15 holds: one workflow linked by two processes is still refused', () => {
    expect(codes({ a: { label: 'A', workflows: ['welcome'] }, b: { label: 'B', workflows: ['welcome'] } })).toEqual(['PROCESS_WORKFLOW_LINKED_TWICE']);
  });

  it('every refusal a joined workflow is given has its copy already', () => {
    expect(PROCESS_REFUSALS).toEqual(expect.arrayContaining(['PROCESS_WORKFLOW_UNDECLARED', 'PROCESS_WORKFLOW_LINKED_TWICE', 'PROCESSES_SHAPE']));
  });

  it('a process serves the workflows it links and the ones it joins', () => {
    expect(processServesWorkflow(processes['chat-onboarding'], 'welcome')).toBe(true);
    expect(processServesWorkflow(processes['chat-onboarding'], 'sign-up-answers')).toBe(true);
    expect(processServesWorkflow(processes['chat-onboarding'], 'account-desk')).toBe(false);
    expect(versionProcessServes(processes, 'form-onboarding', 'welcome')).toBe(true);
    expect(versionProcessServes(processes, 'no-such', 'welcome')).toBe(false);
    expect(anyProcessServes(processes, 'account-desk')).toBe(false);
  });

  it('a run starts only the process that links its workflow, never one that joins it', () => {
    expect(startedProcess(processes, 'welcome', 'k')?.name).toBe('chat-onboarding');
    expect(startedProcess(processes, 'sign-up-answers', 'k')?.name).toBe('form-onboarding');
    expect(startedProcess({ 'form-onboarding': processes['form-onboarding'] }, 'welcome', 'k')).toBeUndefined();
  });
});

describe('every run in a person\'s own conversation joins its recorded onboarding', () => {
  const CHANNEL = 'arn:aws:chime:us-east-1:1:app-instance/i/channel/main-p';
  const who = { version: { processes } } as never;
  const chat: RunProcess = { id: 'a1b2c3d4e5f6', name: 'chat-onboarding', edition: '0123456789ab' };
  const form: RunProcess = { id: 'f6e5d4c3b2a1', name: 'form-onboarding', edition: '0123456789ab' };
  const answers = { event: 'event-received' as const, channelArn: CHANNEL, ruleEvent: { rule: 'abcdef012345', window: 1 } };
  const opened = { event: 'conversation-opened' as const, channelArn: CHANNEL };

  it.each([
    ['the sign-up answers in a conversation chat onboarding began', answers, 'sign-up-answers', chat],
    ['the sign-up answers in a conversation the form began', answers, 'sign-up-answers', form],
    ['the welcome in a conversation the form began', opened, 'welcome', form],
    ['the welcome in a conversation chat onboarding began', opened, 'welcome', chat],
  ])('%s joins it', async (_l, ctx, wf, recorded) => {
    expect(await watchedConversationProcess(ctx as never, who, wf as string, async () => recorded as RunProcess, { personsOwn: true })).toEqual(recorded);
  });

  it('DENY: a recorded process that serves neither the workflow joins nothing', async () => {
    const other: RunProcess = { id: 'abcabcabcabc', name: 'account-briefs' };
    expect(await watchedConversationProcess(answers as never, who, 'sign-up-answers', async () => other, { personsOwn: true })).toBeUndefined();
  });

  it('DENY: a workflow no process serves reads no record and joins nothing', async () => {
    const read = jest.fn(async () => chat);
    expect(await watchedConversationProcess(answers as never, who, 'account-desk', read, { personsOwn: true })).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('DENY: outside a person\'s own conversation an unkeyed event joins nothing and reads nothing', async () => {
    const read = jest.fn(async () => chat);
    expect(await watchedConversationProcess(answers as never, who, 'sign-up-answers', read)).toBeUndefined();
    expect(await watchedConversationProcess(opened as never, who, 'welcome', read, { personsOwn: false })).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('a run that already holds a process, a received hand-off\'s, joins nothing here', async () => {
    const read = jest.fn(async () => chat);
    expect(await watchedConversationProcess({ ...answers, process: { ...chat, received: 'chat-onboarding.new-person' } } as never, who, 'sign-up-answers', read, { personsOwn: true })).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('DENY: a record that cannot be read joins nothing', async () => {
    expect(await watchedConversationProcess(answers as never, who, 'sign-up-answers', async () => { throw new Error('down'); }, { personsOwn: true })).toBeUndefined();
  });

  it('a person\'s own conversation is one whose type names {person}, read from its row where the caller holds none', async () => {
    const own = jest.spyOn(conversationTypes, 'isPersonsOwnType').mockImplementation((t: string) => t === 'customer-engagement');
    try {
      expect(await personsOwnConversation(CHANNEL, 'general')).toBe(false);
      expect(await personsOwnConversation(CHANNEL, 'customer-engagement')).toBe(true);
      expect(await personsOwnConversation(CHANNEL, undefined, async () => ({ conversationType: 'customer-engagement' }))).toBe(true);
      expect(await personsOwnConversation(CHANNEL, undefined, async () => { throw new Error('down'); })).toBe(false);
      expect(await personsOwnConversation(CHANNEL, undefined, async () => null)).toBe(false);
    } finally { own.mockRestore(); }
  });
});

describe('the first run in a person\'s own conversation records its process', () => {
  const router = routerSource();
  const run = router.slice(router.indexOf('async function runWorkflowFor('), router.indexOf('const roles = await participantRolesForRun(name, wf, ctx, who, held);'));

  it('reads whether the conversation is a person\'s own only where the run may carry a process, before it joins', () => {
    expect(run).toContain('const personsOwn = (ctx.process || anyProcessServes(who.version?.processes, name)) ? await personsOwnConversation(ctx.channelArn, held.conversationType) : false;');
    expect(run.indexOf('const personsOwn =')).toBeLessThan(run.indexOf('watchedConversationProcess('));
  });

  it('records any process a run carries there, a received hand-off\'s included, once, where it joined none', () => {
    expect(run).toContain("if (proc && !joined && ((ctx.event === 'conversation-opened' && !proc.received) || holdsOne)) await recordConversationProcess(ctx.channelArn, proc);");
  });

  it("records the process, never how the run joined it: a later run there is its own trigger's, not the hand-off's", () => {
    const record = router.slice(router.indexOf('export async function recordConversationProcess('));
    expect(record.slice(0, 600)).toContain('const { ownerTeam: _team, received: _received, reopen: _reopen, ...named } = proc;');
  });

  it('a conversation the creator opened for an event inherits the event\'s process and records it before its run', () => {
    const opened = router.slice(router.indexOf('export async function handleConversationOpened('), router.indexOf('async function noticeSelection('));
    expect(opened).toContain("const inherited = openedBy === 'workflow' || openedBy === 'event' ? runProcessOf(req.process) : undefined;");
    expect(opened.indexOf('if (inherited) await recordConversationProcess(channelArn, inherited);')).toBeLessThan(opened.indexOf('runWorkflowFor('));
  });
});

describe("a visitor's conversation holds the onboarding its registration began", () => {
  const router = routerSource();
  const run = router.slice(router.indexOf('async function runWorkflowFor('), router.indexOf('const roles = await participantRolesForRun(name, wf, ctx, who, held);'));

  it("a visit's own events hold one process there, beside a person's own conversation", () => {
    expect(run).toContain('const holdsOne = personsOwn || isVisitEvent(ctx.event);');
    expect(run).toContain('const joined = await watchedConversationProcess(ctx, who, name, undefined, { personsOwn: holdsOne });');
  });

  it("so the registration's run records chat-onboarding, and the claim's visit-became-person run joins it rather than starting another", async () => {
    const recorded: RunProcess = { id: 'aaaaaaaaaaaa', name: 'chat-onboarding' };
    const guest = { version: { processes: { 'chat-onboarding': { label: 'Chat', workflows: ['registered', 'became-person'] } } } } as never;
    const claim = { event: 'visit-became-person', channelArn: 'arn:aws:chime:us-east-1:1:app-instance/i/channel/visit-v' };
    expect(await watchedConversationProcess(claim as never, guest, 'became-person', async () => recorded, { personsOwn: true })).toEqual(recorded);
  });

  it("DENY: the router names the hand-off's person from the creator's verified naming alone, as an id", () => {
    const visit = fs.readFileSync(path.join(__dirname, '../../lambda/src/lib/router/visit-events.ts'), 'utf8');
    expect(visit).toContain("person: personIdFromArn(req.personArn) ?? '',");
  });
});
