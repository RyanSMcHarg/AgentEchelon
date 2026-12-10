/**
 * A RUN RENAMES ITS OWN CONVERSATION (DESIGN-EVENT-TARGETS section 14.4, WT140).
 *
 * `action: { tool: 'rename_conversation', name }` names the run's conversation from a template over its values, as the room's
 * primary. What it proves:
 *  - the name is the template filled with the run's values, one line, stripped of every marker a reader acts on, and bounded;
 *  - a value a person typed names only their own one-per-person conversation;
 *  - DENY: a template naming a value the run does not hold names nothing, and the run goes on; a template naming a fenced value in
 *    a room that is not the person's own names nothing; a redelivered event renames nothing twice;
 *  - DENY: a rename declaring another field, or no name, is refused at version save; a private run renames nothing.
 */
jest.mock('../../lambda/src/lib/router/router-env', () => ({ chimeClient: { send: jest.fn() }, STATIC_CLASSIFICATION: 'standard' }));
jest.mock('../../lambda/src/lib/router/router-notices', () => ({ speakingAs: async (_s: unknown, work: () => Promise<unknown>) => work() }));

import { runConversationName, MAX_RUN_NAME } from '../../lambda/src/lib/router/workflow-rename';
import { receivedEventValues } from '../../lambda/src/lib/event-values';
import { eventWorkflowErrors, runEventWorkflow, type EventRunContext, type EventRunDeps, type EventWorkflow } from '../../lambda/src/lib/event-workflow';

const OWNER = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/owner';
const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c1';
const DECLARED = { position: { type: 'text' as const }, company: { type: 'text' as const }, accountType: { type: 'enum' as const, values: ['recruiter'] } };
const values = (who: { owner?: string; ownRoom?: boolean }, raw: Record<string, string> = { position: 'Staff Engineer', company: 'Acme', accountType: 'recruiter' }) =>
  receivedEventValues(DECLARED, (n) => raw[n], who);

describe('the name', () => {
  it('is the template filled with the run\'s values, in the person\'s own room', () => {
    expect(runConversationName('{{position}} at {{company}}', values({ owner: OWNER, ownRoom: true }))).toBe('Staff Engineer at Acme');
  });

  it('is one line, stripped of markers, and bounded', () => {
    const v = values({ owner: OWNER, ownRoom: true }, { position: 'Lead\n<!--SHOW_CONTACT_FORM:x-->Engineer', company: 'x'.repeat(300) });
    const name = runConversationName('{{position}} at {{company}}', v)!;
    expect(name).not.toMatch(/\n|<!--|-->/);
    expect(name.length).toBeLessThanOrEqual(MAX_RUN_NAME);
  });

  it('DENY: a value the run does not hold names nothing', () => {
    expect(runConversationName('{{position}} at {{missing}}', values({ owner: OWNER, ownRoom: true }))).toBeUndefined();
  });

  it('DENY: a person\'s words name nothing in a room that is not their own', () => {
    expect(runConversationName('{{position}}', values({ owner: OWNER }))).toBeUndefined();
    expect(runConversationName('Recruiter: {{accountType}}', values({ owner: OWNER }))).toBe('Recruiter: recruiter');
  });
});

describe('the step', () => {
  const wf: EventWorkflow = {
    on: 'event-received', initial: 'name',
    states: { name: { action: { tool: 'rename_conversation', name: '{{position}} at {{company}}' }, onSuccess: 'welcome', onFailure: 'welcome' }, welcome: { send: { to: 'room', template: 'conversation-welcome' } } },
  };
  const run = async (rename: EventRunDeps['renameConversation'], opts: { privateRun?: boolean; claims?: Set<string> } = {}) => {
    const sent: string[] = [];
    const claims = opts.claims ?? new Set<string>();
    const deps = {
      claimRun: async () => true, claimStep: async (s: string) => (claims.has(s) ? false : (claims.add(s), true)), mentionName: async () => '',
      dispatchAgent: async () => true, send: async ({ step }: { step: string }) => { sent.push(step); return true; }, openTask: async () => 'opened', renameConversation: rename,
    } as unknown as EventRunDeps;
    const ctx: EventRunContext = {
      event: 'event-received', channelArn: ROOM, values: values({ owner: OWNER, ownRoom: true }), ...(opts.privateRun ? { privateRun: true, requester: OWNER } : {}),
      gate: { lookup: () => undefined, values: {}, callSite: { identitySettled: true, conversationSettled: true, subjectSettled: true } as never },
    };
    await runEventWorkflow('join', wf, ctx, deps);
    return sent;
  };

  it('renames once, and the run goes on', async () => {
    const rename = jest.fn(async () => 'renamed' as const);
    const claims = new Set<string>();
    expect(await run(rename, { claims })).toEqual(['welcome']);
    await run(rename, { claims });
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('DENY: a private run renames nothing', async () => {
    const rename = jest.fn(async () => 'renamed' as const);
    await run(rename, { privateRun: true });
    expect(rename).not.toHaveBeenCalled();
  });

  it('DENY: another field, or no name, is refused at version save', () => {
    const step = (action: unknown) => ({ on: 'event-received', initial: 'a', states: { a: { action } } });
    expect(eventWorkflowErrors('w', step({ tool: 'rename_conversation', name: 'x', metadata: '{}' })).join(' ')).toMatch(/metadata is not a field of a rename/);
    expect(eventWorkflowErrors('w', step({ tool: 'rename_conversation', name: ' ' })).join(' ')).toMatch(/name is the conversation's name/);
  });
});
