/**
 * A ROOM SEND PINGS ONLY THE PEOPLE IT DECLARES (`ping` on a send step; ADR-060 decision 7 and ADR-061 decision 6, for that field alone).
 *
 * A workflow names, by declared sources (a role, the run's subject or event person), who a room message addresses. The platform
 * builds each address from the person's member id, `@<Name|id>`, which a surface turns into its own notification; a name a template
 * renders stays inert. What this proves:
 *  - the people a send pings are its sources' people in this run, each once, capped, and a role not said in this room pings nobody;
 *  - DENY: a ping is refused on a send to people, in another conversation, on a status message or a release, from an undeclared
 *    source, or past its cap;
 *  - the router addresses the pinged people by mentions built from their ids alone, never on a status message;
 *  - DENY: a value a template renders carries no address, whatever it holds;
 *  - the incident's team conversation pings the on-call, and the incident's call link pings its lead and responders.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  MAX_PINGED, MAX_PING_SOURCES, SHIPPED_EVENT_WORKFLOWS, eventWorkflowErrors, inertMention, pingedPeople, type EventRunContext, type SendStep,
} from '../../lambda/src/lib/event-workflow';
import { delimitedMentionTokens } from '../../lambda/src/lib/flow-bypass';
import { cleanMessageValue } from '../../lambda/src/lib/message-template';
import { integratedOpsEventWorkflows } from '../../../demo/portable-assistants/integrated/integrated-workflows';
import { CALL_PINGED, startCallWorkflow } from '../../../demo/portable-assistants/integrated/zoom-call';

const I = 'arn:aws:chime:us-east-1:1:app-instance/i';
const person = (id: string) => `${I}/user/${id}`;
const ctx = (over: Partial<EventRunContext> = {}): EventRunContext => ({
  event: 'conversation-opened', channelArn: `${I}/channel/c`, values: {},
  roles: { lead: [person('jordan')], responder: [person('priya'), person('jordan')] }, ...over,
} as EventRunContext);
const send = (over: Record<string, unknown> = {}) => ({ to: 'room', template: 'incident-zoom-call', ping: ['participantRole:lead', 'participantRole:responder'], ...over }) as SendStep;
const wf = (s: Record<string, unknown>, on = 'conversation-opened') => ({ on, initial: 'say', states: { say: { send: s, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } } });

describe('who a send pings', () => {
  it("its sources' people in this run, in order, each once", () => {
    expect(pingedPeople(send(), ctx())).toEqual([person('jordan'), person('priya')]);
    expect(pingedPeople(send({ ping: ['subject'] }), ctx({ subject: person('sam') }))).toEqual([person('sam')]);
    expect(pingedPeople(send({ ping: undefined }), ctx())).toEqual([]);
  });

  it('at most MAX_PINGED people, and a role not said in this room pings nobody', () => {
    const many = Array.from({ length: MAX_PINGED + 5 }, (_, i) => person(`p${i}`));
    expect(pingedPeople(send(), ctx({ roles: { lead: many } }))).toHaveLength(MAX_PINGED);
    expect(pingedPeople(send(), ctx({ roleSaidInRoom: (r) => r !== 'responder' }))).toEqual([person('jordan')]);
  });
});

describe('DENY: a ping is declared on a room message alone', () => {
  const errs = (s: Record<string, unknown>, on?: string) => eventWorkflowErrors('w', wf(s, on)).filter((e) => /\.ping/.test(e));
  it('is accepted on a send to the room', () => {
    expect(errs(send() as never)).toEqual([]);
  });
  it('is refused to people, in another conversation, on a status message or a release', () => {
    expect(errs({ ...send(), to: 'subject' })).not.toEqual([]);
    expect(errs({ ...send(), in: 'opener' })).not.toEqual([]);
    expect(errs({ ...send(), status: 'open' })).not.toEqual([]);
    expect(errs({ ...send(), release: 'event:text' }, 'event-received')).not.toEqual([]);
  });
  it('is refused from an undeclared source, empty, or past its cap', () => {
    expect(errs({ ...send(), ping: ['everyone'] })).not.toEqual([]);
    expect(errs({ ...send(), ping: ['invitation:inviter'] })).not.toEqual([]);
    expect(errs({ ...send(), ping: [] })).not.toEqual([]);
    expect(errs({ ...send(), ping: Array(MAX_PING_SOURCES + 1).fill('subject') })).not.toEqual([]);
  });
});

describe('the router addresses them by their ids alone', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router', 'workflow-sends.ts'), 'utf8');
  it('several people a send is for, or the people a room send pings, never on a status message', () => {
    expect(src).toContain("const addressees = args.to.length > 1 ? args.to : !args.to.length && !args.status ? (args.ping ?? []).filter((arn) => isPersonArn(arn)) : [];");
    expect(src).toContain('await mentionsOf(args.channelArn, args.botArn, addressees)');
  });
  it('each address is built from the member id, its name stripped of what could close it', () => {
    expect(src).toContain("`@<${(names.get(arn) || personIdFromArn(arn) || '').replace(/[<>|\\n]/g, ' ').trim()}|${personIdFromArn(arn)}>`");
  });
  it('a name a template renders stays inert', () => {
    expect(inertMention('@<Jordan|U123> <@U999>')).toBe('JordanU123 U999');
  });
});

describe('DENY: a value a template renders carries no address', () => {
  it.each(['@<Jordan|U123>', '@@<Jordan|U123>', '@ <Jordan|U123>', '@<!-- -->@<Jordan|U123>', 'see @<Jordan|U123> now'])('%s', (raw) => {
    const out = cleanMessageValue('text', raw);
    expect('value' in out && delimitedMentionTokens(out.value).tokens).toEqual([]);
    expect('value' in out && out.value).toContain('Jordan');
  });
});

describe('an incident pings who it needs', () => {
  it("the team's conversation pings the on-call when the incident opens", () => {
    expect(SHIPPED_EVENT_WORKFLOWS['incident-triage'].states.tell.send?.ping).toEqual(['participantRole:on-call:ops']);
  });
  it("the call's link pings the lead and the responders, from the offer and from a request", () => {
    expect(CALL_PINGED).toEqual(['participantRole:lead', 'participantRole:responder']);
    expect(integratedOpsEventWorkflows()['ops-room'].states['tell-call'].send?.ping).toEqual(CALL_PINGED);
    expect((startCallWorkflow().states as Record<string, { send?: SendStep }>).tell.send?.ping).toEqual(CALL_PINGED);
  });
});
