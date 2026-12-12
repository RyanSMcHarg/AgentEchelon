/**
 * A PAGERDUTY PAGE LEADS THE INCIDENT WITH THE PAGED RESPONDER (ADR-069 decisions 1, 3 and 9; PLAN.md Phase 1).
 *
 * What this proves:
 *  - the integrated Ops version is the client edition's with its changes made by a function, not a copy, for the service team that
 *    owns the PagerDuty service: `incident-triage` runs in the team's conversation and opens the team's incident conversation for the
 *    person the PagerDuty fact admitted, and falls back to the team's on-call; whoever leads holds the owner task, whose step lets a
 *    confirmed `incident.resolve` take its `resolved` edge alone; the client edition, on the same conversations, keeps its on-call leading;
 *  - the acknowledgement, its withdrawal and PagerDuty's resolve are each a labeled stage of the Incident response process, run in
 *    the incident conversation through the PagerDuty incident id it watches, holding nothing;
 *  - the edition starts it with a trigger on the PagerDuty fact, and its connector entry passes the connector rules with the
 *    vendor's eight events, at `premium`, with no `personIssuer`;
 *  - DENY: the preference is taken on `event-received` alone, as `event:person` alone, and nothing else rides on the role form;
 *  - DENY: the person comes only from the receiver's record: the team conversation's run carries it only where the confirmed
 *    fact admitted that person alone, and the open step takes it only as a person of this app instance, else the role leads.
 */
import { EVERY_EDITION_CONVERSATION_TYPES, SERVICE_TEAM } from '../../../demo/portable-assistants/service-team';
import { readFileSync } from 'fs';
import { join } from 'path';
import { eventWorkflowErrors, versionProcessesErrors, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { parseTemplate } from '../../lambda/src/lib/document-template';
import { opsEventWorkflows } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { INTEGRATED_TEMPLATES, PAGERDUTY_TRIGGERS, PAGERDUTY_WATCHES, forTheServiceTeam, integratedOpsEventWorkflows, integratedOpsIncidentProcess } from '../../../demo/portable-assistants/integrated/integrated-workflows';
import { ACKNOWLEDGED_HERE_WORKFLOW, PAGERDUTY_STAGE_WORKFLOW } from '../../../demo/portable-assistants/integrated/pagerduty-stages';
import { INTEGRATED_SERVICE_TEAM } from '../../../demo/portable-assistants/integrated/deployment-config';
import { opsIncidentProcess } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { VENDORS, connectorErrors } from '../../lib/config/connectors';
import { connectorContextOf } from '../../lib/constructs/connectors';
import { routerSource } from '../helpers/router-source';
import { installDeploymentConversationTypes } from '../../lib/config/conversation-types';

// THE SERVICE TEAM'S CONVERSATION TYPES ARE THE DEPLOYMENT'S, as its registry rows install them in every handler.
beforeAll(() => installDeploymentConversationTypes(EVERY_EDITION_CONVERSATION_TYPES));
afterAll(() => installDeploymentConversationTypes({}));

const ROOT = join(__dirname, '..', '..', '..');

describe('the integrated Ops version is the client edition\'s with the paged person leading, for the service team', () => {
  const client = opsEventWorkflows();
  /** The client edition's workflows, already on the service team's conversations: moving them there again changes nothing. */
  // THE CLIENT EDITION'S WORKFLOWS ON THIS EDITION'S OWN TYPES (PLAN.md section 5.2), what the delta is compared against.
  const team = forTheServiceTeam(client, INTEGRATED_SERVICE_TEAM);
  it('the client edition\'s workflows are already its own team\'s, and moved onto this edition\'s they name none of the client edition\'s types', () => {
    expect(forTheServiceTeam(client)).toEqual(client);
    const named = Object.values(team).flatMap((wf) => [...(wf.types ?? []), ...Object.values(wf.states).map((st) => st.open?.type).filter(Boolean)]);
    expect(named.length).toBeGreaterThan(0);
    for (const t of [SERVICE_TEAM.teamType, SERVICE_TEAM.incidentType, SERVICE_TEAM.messagingType]) expect(named).not.toContain(t);
  });
  const integrated = integratedOpsEventWorkflows();

  it('incident-triage opens the team\'s incident for the paged person, falling back to the team\'s on-call, and validates', () => {
    expect(integrated['incident-triage'].states.open.open).toEqual({ type: INTEGRATED_SERVICE_TEAM.incidentType, for: { typeRole: INTEGRATED_SERVICE_TEAM.onCallRole, prefer: 'event:person' }, watches: 'fact' });
    expect(eventWorkflowErrors('incident-triage', integrated['incident-triage'])).toEqual([]);
  });

  it('the owner task is held by whoever leads, and PagerDuty\'s resolve takes its resolved edge alone', () => {
    expect(integrated['ops-room'].states['lead-task'].task).toMatchObject({ by: { participantRole: 'lead' }, movedBy: { 'pagerduty.incident.resolve': 'resolved' } });
    expect(eventWorkflowErrors('ops-room', integrated['ops-room'])).toEqual([]);
  });

  it('changes nothing else, and leaves the client edition leading with the on-call alone on the same service team\'s conversations', () => {
    expect(client['incident-triage'].states.open.open).toEqual({ type: SERVICE_TEAM.incidentType, for: { typeRole: SERVICE_TEAM.onCallRole }, watches: 'fact' });
    expect(client['ops-room'].states['lead-task'].task).toMatchObject({ by: { participantRole: SERVICE_TEAM.onCallRole } });
    expect(client['ops-room'].states['lead-task'].task?.movedBy).toBeUndefined();
    const changed = ['incident-triage', 'ops-room', PAGERDUTY_STAGE_WORKFLOW, ACKNOWLEDGED_HERE_WORKFLOW, 'incident-reopened', 'incident-watch'];
    // THE SENDS BACK TO PAGERDUTY (`every-incident-change-goes-back-to-pagerduty-once`) are taken out, each edge to one going on where it
    // goes on, and so are the vendor events and the status a send carries (`then`, `restatus`), so what is left is compared with the
    // client edition's on the service team's conversations.
    const unsent = (wf: EventWorkflow): EventWorkflow => {
      const c = JSON.parse(JSON.stringify(wf)) as EventWorkflow;
      // THE ZOOM CALL (Phase 5) replaces a step rather than sitting between two, so it is compared on its own below.
      const toPagerDuty = (st: EventWorkflow['states'][string] | undefined) => !!st?.notify && st.notify.connector !== 'zoom';
      const past = (to: string): string => (toPagerDuty(c.states[to]) ? past(String(c.states[to].onSuccess)) : to);
      for (const [k, st] of Object.entries(c.states)) {
        if (toPagerDuty(st)) { delete c.states[k]; continue; }
        if (st.send) { delete st.send.restatus; delete st.send.then; }
        for (const e of ['onSuccess', 'onFailure'] as const) {
          const edge = st[e];
          if (typeof edge === 'string') st[e] = past(edge);
          else if (Array.isArray(edge)) for (const alt of edge) alt.to = past(alt.to);
        }
        if (st.task?.movesTo) st.task.movesTo = past(st.task.movesTo);
      }
      return c;
    };
    const unsentAll = (w: Record<string, EventWorkflow>) => Object.fromEntries(Object.entries(w).map(([k, wf]) => [k, unsent(wf)]));
    const rest = (w: Record<string, EventWorkflow>) => Object.fromEntries(Object.entries(w).filter(([k]) => !changed.includes(k)));
    expect(rest(unsentAll(integrated))).toEqual(rest(team));
    // THE ALARM WATCH IS THE CLIENT EDITION'S ALONE: the integrated incident watches PagerDuty's incident, whose resolve tells the room.
    expect(team['incident-watch']?.on).toBe('alarm-state-changed');
    expect(integrated['incident-watch']).toBeUndefined();
    const strip = (wf: EventWorkflow, step: string, field: 'open' | 'task') => JSON.parse(JSON.stringify({ ...wf, states: { ...wf.states, [step]: { ...wf.states[step], [field]: undefined } } }));
    const triageRest = (wf: EventWorkflow) => { const { open: _o, tell: _t, ['tell-unlinked']: _u, ...rest } = wf.states; return { ...wf, states: rest }; };
    expect(triageRest(integrated['incident-triage'])).toEqual(triageRest(team['incident-triage']));
    expect(integrated['incident-triage'].states.tell.send).toEqual(team['incident-triage'].states.tell.send);
    // THE ASSIGNEES' ADD (decision 9) follows the opening, and the greeting of a person-opened incident, which the service team's
    // incident never is, is gone; nothing else of the opening changes.
    const roomRest = (wf: EventWorkflow) => {
      const { ['add-assignees']: _a, ['start-call']: _s, ['tell-call']: _t, ['greet-lead']: _g, opening, ['review-draft']: draft, ...rest } = strip(wf, 'lead-task', 'task').states;
      // THE REVIEW READS THE ZOOM TRANSCRIPT (Phase 5); nothing else of its draft step changes.
      const { relayFile: _f, ...agent } = draft.agent;
      rest['review-draft'] = { ...draft, agent };
      return { ...wf, states: { ...rest, opening: { ...opening, onSuccess: undefined, onFailure: undefined } } };
    };
    expect(roomRest(unsent(integrated['ops-room']))).toEqual(roomRest(team['ops-room']));
    const room = integrated['ops-room'].states;
    expect(room['greet-lead']).toBeUndefined();
    expect(team['ops-room'].states['greet-lead']).toBeDefined();
    expect(room.opening).toMatchObject({ onSuccess: 'add-assignees', onFailure: 'add-assignees' });
    // THE INCIDENT'S STATUS MESSAGE (Phase 4b step 7) is posted with the opening, at the stage it says already (open where none is said).
    expect(room.opening.send?.restatus).toEqual({ template: 'incident-status', status: 'keep', mention: { lead: 'participantRole:lead' } });
    expect(room['add-assignees']).toMatchObject({ add: { role: 'responder', person: 'event:assignees' }, onSuccess: 'lead-task', onFailure: 'lead-task' });
    // THE CALL IS A ZOOM MEETING (Phase 5): the client edition starts its own meeting; this edition creates one at Zoom and says its link.
    expect(team['ops-room'].states['start-call'].action).toMatchObject({ tool: 'start_meeting' });
    expect(room['start-call']).toMatchObject({
      notify: { connector: 'zoom', event: 'zoom.create_meeting', values: { conversation: 'conversation' } }, onSuccess: 'tell-call', onFailure: 'customer-impact',
    });
    expect(room['start-call'].action).toBeUndefined();
    // THE STATUS MESSAGE GAINS THE CALL'S LINK with the tell, at the stage it says already, then customer impact as before.
    expect(room['tell-call']).toMatchObject({ send: { template: 'incident-zoom-call', to: 'room', restatus: { template: 'incident-status', status: 'keep' } }, onSuccess: 'customer-impact', onFailure: 'customer-impact' });
    // THE RESOLVE: told to the room, the status at resolved, then the Zoom call ended and PagerDuty resolved, in that order.
    expect(room.resolved.send).toMatchObject({ template: 'incident-resolved', restatus: { template: 'incident-status', status: 'resolved' } });
    expect(room.resolved.send?.then?.map((e) => e.event)).toEqual(['zoom.end_meeting', 'pagerduty.resolve']);
    expect(client['ops-room'].states['start-call'].action).toMatchObject({ tool: 'start_meeting' });
    expect(room['review-draft'].agent?.relayFile).toBe('zoom-transcript');
    expect(client['ops-room'].states['review-draft'].agent?.relayFile).toBeUndefined();
    expect(Object.keys(integrated).filter((k) => !(k in client)).sort()).toEqual([PAGERDUTY_STAGE_WORKFLOW, ACKNOWLEDGED_HERE_WORKFLOW, 'incident-reopened'].sort());
  });

  it('is built from the client edition\'s version, never a copy of it', () => {
    const src = readFileSync(join(ROOT, 'demo', 'portable-assistants', 'integrated', 'integrated-workflows.ts'), 'utf8');
    expect(src).toMatch(/\.\.\.wfs \} = opsEventWorkflows\(\);/);
    expect(src).not.toMatch(/states:\s*\{/);
  });

  it('is started by a trigger on the PagerDuty fact, on the service team\'s conversation', () => {
    expect(PAGERDUTY_TRIGGERS).toEqual([{ source: 'ae.connector', detailType: 'pagerduty.incident.trigger', workflow: 'incident-triage' }]);
    expect(integrated['incident-triage'].types).toEqual([INTEGRATED_SERVICE_TEAM.teamType]);
    expect(integrated['ops-room'].types).toEqual([INTEGRATED_SERVICE_TEAM.incidentType]);
    expect(client['incident-triage'].types).toEqual([SERVICE_TEAM.teamType]);
  });
});

describe('the incident\'s PagerDuty stages are recorded without holding the run, by one workflow', () => {
  const integrated = integratedOpsEventWorkflows();
  const wf = integrated[PAGERDUTY_STAGE_WORKFLOW];
  const stages = ['incident-acknowledged', 'incident-unacknowledged', 'incident-resolved-in-pagerduty'];
  const byFact: Array<[string, string, string, string]> = [
    ['acknowledged', 'pagerduty.incident.acknowledge', 'Acknowledged', 'acknowledged'],
    ['unacknowledged', 'pagerduty.incident.unacknowledge', 'Acknowledgement withdrawn', 'open'],
    ['resolved', 'pagerduty.incident.resolve', 'Resolved in PagerDuty', 'resolved'],
  ];

  it('each fact type takes its own labeled send of an edition template, which moves the status, and the workflow validates', () => {
    expect(wf).toMatchObject({ on: 'event-received', types: [INTEGRATED_SERVICE_TEAM.incidentType], initial: 'acknowledged' });
    expect(eventWorkflowErrors(PAGERDUTY_STAGE_WORKFLOW, wf, { templatesInStore: true })).toEqual([]);
    byFact.forEach(([step, detailType, label, status], i) => {
      const st = wf.states[step];
      expect(st).toMatchObject({ label, when: { 'event:detailType': detailType } });
      expect(st.send).toEqual({ template: stages[i], to: 'room', restatus: { template: 'incident-status', status, mention: { lead: 'participantRole:lead' } } });
      // WHERE IT RAN, THE RUN ENDS (A RESOLVE FIRST HAS ITS CHECK); WHERE ITS FACT IS ANOTHER, THE RUN GOES ON TO THE NEXT FACT'S STEP.
      const next = byFact[i + 1]?.[0] ?? 'replace';
      const ran = detailType === 'pagerduty.incident.resolve' ? 'resolve-check' : 'done';
      expect(st.onSuccess).toEqual([{ to: ran, when: { 'event:detailType': detailType } }, { to: next }]);
    });
    // NOTHING HERE WAITS, OPENS OR ASKS FOR A TASK, and the one model turn is the resolve's CloudWatch check, after the resolve was
    // told: this run is the stage workflow's own, so the check never holds the incident's `ops-room` run.
    expect(Object.values(wf.states).some((s) => s.wait || s.task || s.open)).toBe(false);
    expect(Object.entries(wf.states).filter(([, s]) => s.agent).map(([k]) => k)).toEqual(['resolve-check']);
  });

  it('each template is a file of the edition with no field a vendor wrote', () => {
    expect([...INTEGRATED_TEMPLATES].sort()).toEqual([...stages, 'incident-lead-unlinked', 'incident-lead-replaced', 'incident-lead-unchanged', 'incident-zoom-call', 'incident-resolve-check', 'incident-resolve-check-unavailable'].sort());
    for (const t of stages) {
      const parsed = parseTemplate(readFileSync(join(ROOT, 'demo', 'portable-assistants', 'integrated', 'templates', t + '.md'), 'utf8')) as unknown as { name?: string; fields?: Record<string, unknown> };
      expect(parsed.name).toBe(t);
      expect(parsed.fields ?? {}).toEqual({});
    }
  });

  it('a PagerDuty resolve is checked against CloudWatch by the ops assistant, and no other fact reaches that check', () => {
    const resolved = wf.states.resolved;
    const after = [resolved.onSuccess, resolved.onFailure] as Array<Array<{ to: string; when?: Record<string, string> }>>;
    for (const edges of after) {
      expect(edges).toEqual([{ to: 'resolve-check', when: { 'event:detailType': 'pagerduty.incident.resolve' } }, { to: 'replace' }]);
    }
    // ONE TURN OF THE OPS ASSISTANT ITSELF, with the health read alone, posted to the room; a turn that does not answer is said.
    expect(wf.states['resolve-check']).toEqual({
      label: 'Resolution checked', description: 'The ops assistant confirms from CloudWatch that the service recovered.',
      agent: {
        prompt: 'incident-resolve-check', to: 'room', tools: ['read_deployment_health'], deadlineMs: 60_000,
        fallback: { send: { to: 'room', template: 'incident-resolve-check-unavailable' } },
      },
      onSuccess: 'done', onFailure: 'done',
    });
    // DENY: no other stage leads to the check, so an acknowledge or a hand-on never asks for a recovery reading.
    for (const [name, st] of Object.entries(wf.states)) {
      if (name === 'resolved') continue;
      const targets = [st.onSuccess, st.onFailure].flatMap((e) => (Array.isArray(e) ? e.map((x) => (x as { to: string }).to) : [e]));
      expect(targets).not.toContain('resolve-check');
    }
    for (const [name, kind] of [['incident-resolve-check', 'prompt'], ['incident-resolve-check-unavailable', 'message']]) {
      const parsed = parseTemplate(readFileSync(join(ROOT, 'demo', 'portable-assistants', 'integrated', 'templates', name + '.md'), 'utf8')) as unknown as { name?: string; kind?: string; fields?: Record<string, unknown> };
      expect(parsed).toMatchObject({ name, kind });
      expect(parsed.fields ?? {}).toEqual({});
    }
  });

  it('each fact is reached through the PagerDuty incident id the conversation watches, every trigger naming the one workflow', () => {
    expect(PAGERDUTY_WATCHES.map((w) => [w.detailType, w.workflow])).toEqual([
      'pagerduty.incident.acknowledge', 'pagerduty.incident.unacknowledge', 'pagerduty.incident.resolve',
      'pagerduty.incident.assign', 'pagerduty.incident.escalate', 'pagerduty.incident.delegate',
    ].map((d) => [d, PAGERDUTY_STAGE_WORKFLOW]));
    for (const w of PAGERDUTY_WATCHES) expect(w).toMatchObject({ source: 'ae.connector', kind: 'pagerduty', type: INTEGRATED_SERVICE_TEAM.incidentType });
  });

  it('the Incident response process links it, so each stage is measured, and the client edition\'s process is unchanged', () => {
    const proc = integratedOpsIncidentProcess();
    expect(proc['incident-response'].workflows).toEqual([...opsIncidentProcess()['incident-response'].workflows, PAGERDUTY_STAGE_WORKFLOW]);
    expect(versionProcessesErrors(proc, integrated)).toEqual([]);
    expect(opsIncidentProcess()['incident-response'].workflows).toEqual(['incident-triage', 'ops-room', 'customer-messaging']);
  });
});

describe('a handed-on incident is led by the one assignee its fact admitted (decision 10)', () => {
  const wf = integratedOpsEventWorkflows()[PAGERDUTY_STAGE_WORKFLOW];
  it('replaces the lead through the creator, never a fact-sourced add, for the facts the stages before it do not take', () => {
    expect(eventWorkflowErrors(PAGERDUTY_STAGE_WORKFLOW, wf, { templatesInStore: true })).toEqual([]);
    expect(wf.states.resolved.onSuccess).toEqual([{ to: 'resolve-check', when: { 'event:detailType': 'pagerduty.incident.resolve' } }, { to: 'replace' }]);
    expect(wf.states.replace).toMatchObject({ label: 'Lead replaced', add: { role: 'lead', person: 'event:person', replaces: true }, onSuccess: 'tell-replaced', onFailure: 'add-assignees' });
    expect(wf.states.replace.when).toBeUndefined();
  });
  it('several assignees change no lead: each is added as a responder, as at the page (decision 9)', () => {
    expect(wf.states['add-assignees']).toMatchObject({ label: 'Paged responders', add: { role: 'responder', person: 'event:assignees' } });
    expect(wf.states['add-assignees'].add).not.toHaveProperty('replaces');
  });
  it('every outcome tells the room from an edition template naming the lead the row holds, and the status names them', () => {
    for (const [step, template] of [['tell-replaced', 'incident-lead-replaced'], ['tell-unchanged', 'incident-lead-unchanged']]) {
      expect(wf.states[step].send).toEqual({ template, to: 'room', mention: { lead: 'participantRole:lead' }, restatus: { template: 'incident-status', status: 'keep', mention: { lead: 'participantRole:lead' } } });
      const parsed = parseTemplate(readFileSync(join(ROOT, 'demo', 'portable-assistants', 'integrated', 'templates', template + '.md'), 'utf8')) as unknown as { name?: string; fields?: Record<string, unknown> };
      expect(parsed).toMatchObject({ name: template, fields: { lead: 'person:displayName' } });
    }
  });
});

describe('the edition\'s PagerDuty connector entry', () => {
  const example = JSON.parse(readFileSync(join(ROOT, 'demo', 'portable-assistants', 'integrated', 'connectors.example.json'), 'utf8'));
  const entry = example.connectors[0];

  it('subscribes to the vendor\'s eight events at premium, with no personIssuer, and passes the connector rules', () => {
    expect(entry.subscribes).toEqual([...(VENDORS.pagerduty.events as readonly string[])]);
    expect(entry).toMatchObject({ id: 'pagerduty', vendor: 'pagerduty', classification: 'premium' });
    expect(entry.personIssuer).toBeUndefined();
    const ctx = connectorContextOf({ entries: [{ id: 'deployment', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] } }] }, { partition: 'aws', account: '111122223333', region: 'us-east-1' });
    // THE SERVICE THE OPERATOR FILLS IN, with the alarm that pages it in their own account and region (example values).
    const filled = { ...entry, eventSource: 'aws.partner/pagerduty.com/example-incidents', link: { redirectUri: 'https://chat.example.com/connectors/link' }, services: [{ id: 'PEXAMPL', alarms: ['arn:aws:cloudwatch:us-east-1:111122223333:alarm:Customer-API-availability'] }] };
    expect(connectorErrors([filled], ctx, ['connectors'])).toEqual([]);
  });
});

describe('DENY: the preference is narrow', () => {
  const wf = (forValue: unknown, on = 'event-received'): EventWorkflow => ({
    on, types: ['ops-team'], initial: 'open',
    states: { open: { open: { type: 'ops', for: forValue }, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } },
  } as unknown as EventWorkflow);

  it('is event:person alone, on event-received alone, and the role form takes nothing else', () => {
    expect(eventWorkflowErrors('t', wf({ typeRole: 'on-call:ops', prefer: 'subject' })).join('\n')).toMatch(/for\.prefer is event:person/);
    expect(eventWorkflowErrors('t', wf({ typeRole: 'on-call:ops', prefer: 'event:person', also: 'x' })).join('\n')).toMatch(/takes typeRole and prefer alone/);
    expect(eventWorkflowErrors('t', { ...wf({ typeRole: 'on-call:ops', prefer: 'event:person' }), on: 'alarm-state-changed' } as EventWorkflow).join('\n'))
      .toMatch(/prefer is event:person only on event-received/);
  });
});

describe('DENY: the leading person comes only from the receiver\'s record', () => {
  const router = routerSource();

  it('the team conversation\'s run carries a person only from the confirmed fact, admitted alone', () => {
    const fn = router.slice(router.indexOf('export async function handleRuleEvent('), router.indexOf('export async function watchBindingOf('));
    expect(fn).toContain('...(fact?.person ? { eventPerson: fact.person } : {}),');
    expect(fn).not.toMatch(/eventPerson:\s*(str\()?r\./);
    expect(router).toMatch(/if \(admitsAlone\(record, id\)\) person = personArn;/);
  });

  it('the open step takes the preferred person only on event-received, only as a person of this app instance, else the role', () => {
    expect(router).toMatch(/def\.for\.prefer === 'event:person' && ctx\.event === 'event-received'\s*\n\s*&& typeof ctx\.eventPerson === 'string' && isPersonOf\(ctx\.eventPerson, process\.env\.APP_INSTANCE_ARN \?\? ''\) \? ctx\.eventPerson : undefined;/);
    expect(router).toContain("const typeRole = !preferred && typeof def.for === 'object' && 'typeRole' in def.for ? def.for.typeRole : undefined;");
  });
});

describe('a reopened integrated incident stays with its lead', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { SHIPPED_EVENT_WORKFLOWS, declaredWorkflowOn } = require('../../lambda/src/lib/event-workflow');
  const integrated = integratedOpsEventWorkflows();
  const client = opsEventWorkflows();

  it('the version declares the platform reopen as its own, with the owner held by the lead, and a reopen runs it', () => {
    const reopen = integrated['incident-reopened'];
    expect(eventWorkflowErrors('incident-reopened', reopen)).toEqual([]);
    expect(reopen.states.owner.task).toMatchObject({ machine: 'incident_ownership', by: { participantRole: 'lead' }, takes: 'reopened', pinned: true });
    expect(declaredWorkflowOn(integrated, 'task-reopened', 'incident_ownership')).toMatchObject({ name: 'incident-reopened', workflow: reopen });
    // Nothing else of the platform's reopen changes but the service team's incident type and on-call.
    // ITS REVIEW READS THE ZOOM TRANSCRIPT TOO (Phase 5), as the first review does.
    expect(reopen.states['review-draft']?.agent?.relayFile).toBe('zoom-transcript');
    const rest = (wf: EventWorkflow) => JSON.parse(JSON.stringify({ ...wf, states: { ...wf.states, owner: { ...wf.states.owner, task: { ...wf.states.owner.task, by: undefined }, description: undefined }, ...(wf.states['review-draft'] ? { 'review-draft': { ...wf.states['review-draft'], agent: { ...wf.states['review-draft'].agent!, relayFile: undefined } } } : {}) } }));
    expect(rest(reopen)).toEqual(rest(forTheServiceTeam({ 'incident-reopened': SHIPPED_EVENT_WORKFLOWS['incident-reopened'] }, INTEGRATED_SERVICE_TEAM)['incident-reopened']));
    expect(reopen.types).toEqual([INTEGRATED_SERVICE_TEAM.incidentType]);
  });

  it('DENY: the client edition declares no reopen of its own, and the platform reopen stays with the on-call', () => {
    expect(client['incident-reopened']).toBeUndefined();
    expect(SHIPPED_EVENT_WORKFLOWS['incident-reopened'].states.owner.task).toMatchObject({ by: { participantRole: 'on-call:ops' } });
  });
});
