/**
 * THE SERVICE-VISIT DEMO DRIVER PUTS WHAT THE VISIT WATCHES (`scripts/demo-visit.mjs`, `scripts/lib/demo-visit.cjs`).
 *
 *  - A recorded route's readings become `visit.eta` events only when the ETA moves by the threshold, so small wobbles post
 *    nothing.
 *  - Each watch trigger `setup` attaches names a workflow the dispatch role's version carries, keyed by the kind and path the
 *    `service-visit` opener records, and each workflow's template is a file the demo publishes.
 *  - The event policy gains only the visit events it lacks, and keeps every other; the policy is read out of the GET's
 *    `{ policy }` envelope, so what is posted back is a policy the server accepts.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import { SERVICE_VISIT_STAGES } from '../../../demo/field-service/deployment-config';
import { VISIT_TEMPLATES, VISIT_TRIGGERS, visitWorkflows } from '../../../demo/field-service/visit-workflows';
import { dispatchAssistantManifest, DISPATCH_ASSISTANT } from '../../../demo/field-service/dispatch-assistant-manifest';
import { contentHashOf } from '../../lambda/src/lib/profile-manifest';
import { DEV_EVENT_POLICY, eventPolicyErrors } from '../../lambda/src/lib/event-policy';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const v = require('../../scripts/lib/demo-visit.cjs');
const DEMO = path.join(__dirname, '..', '..', '..', 'demo', 'field-service');

describe('the route', () => {
  const route = JSON.parse(fs.readFileSync(path.join(DEMO, 'routes', 'austin-north.json'), 'utf8'));

  it('tells the visit only the readings that move the ETA by five minutes or more', () => {
    expect(v.etaEmissions(route.points).map((p: { etaMinutes: number }) => p.etaMinutes)).toEqual([38, 30, 22, 15, 9, 4]);
    expect(v.etaEmissions(route.points, 10).map((p: { etaMinutes: number }) => p.etaMinutes)).toEqual([22, 9]);
    expect(v.etaEmissions([])).toEqual([]);
  });

  it('reads its options, and refuses what it does not know', () => {
    expect(v.parseArgs(['drive', '--speed=120', '--threshold=3'])).toMatchObject({ command: 'drive', speed: 120, threshold: 3 });
    expect(() => v.parseArgs(['teleport'])).toThrow(/Usage/);
    expect(() => v.parseArgs(['drive', '--route=../secrets'])).toThrow(/names a file/);
    expect(() => v.parseArgs(['assign', '--color=red'])).toThrow(/unknown option/);
    expect(v.parseArgs(['setup', '--contact-center=yes'])).toMatchObject({ command: 'setup', contactCenter: true });
    expect(() => v.parseArgs(['setup', '--contact-center=maybe'])).toThrow(/yes or no/);
    expect(v.contactTriggerRequest({ workflow: 'contact-center', detailType: 'amazon-connect.DISCONNECTED' }))
      .toEqual({ workflow: 'contact-center', platformEvent: { source: 'ae.connector', detailType: 'amazon-connect.DISCONNECTED' }, target: 'watched', kind: 'contact-center-contact' });
  });
});

describe('the triggers and the workflows they run', () => {
  const workflows = visitWorkflows();
  const opener = CONVERSATION_TYPES['service-visit'].openedBy![0];

  it('names a workflow the dispatch version carries, keyed as the opener records the visit', () => {
    for (const t of VISIT_TRIGGERS) {
      expect(workflows[t.workflow]?.on).toBe('event-received');
      expect((SERVICE_VISIT_STAGES as readonly string[]).includes(t.detailType)).toBe(true);
      const request = v.watchTriggerRequest({ workflow: t.workflow, source: opener.source, detailType: t.detailType });
      expect(request).toMatchObject({ target: 'watched', kind: opener.watches!.kind, keyPath: opener.watches!.path, platformEvent: { source: opener.source, detailType: t.detailType } });
      expect(request).not.toHaveProperty('rule');
    }
    expect(workflows['visit-assigned'].on).toBe('conversation-opened');
    const manifest = dispatchAssistantManifest();
    expect(manifest).toMatchObject({ kind: 'assistant-profile', profileName: DISPATCH_ASSISTANT, body: { eventWorkflows: workflows } });
    expect(manifest.contentHash).toBe(contentHashOf(manifest.body));
    expect(JSON.stringify(manifest)).not.toMatch(/arn:aws|:[0-9]{12}:/);
  });

  it('sends only templates the demo publishes, each to the room the customer reads', () => {
    // The visit's stages; the contact center's facts run `contact-center` (a-contact-centers-agent-is-added-to-the-conversation-it-watches).
    for (const [key, wf] of Object.entries(workflows).filter(([k]) => k !== 'contact-center')) {
      expect(wf.types).toEqual(['service-visit']);
      const send = wf.states.tell.send as { template: string; to: unknown };
      expect(VISIT_TEMPLATES).toContain(send.template);
      expect(fs.existsSync(path.join(DEMO, 'templates', `${send.template}.md`))).toBe(true);
      expect(send.to).toBe('room');
      expect(key).toMatch(/^visit-/);
    }
  });

  it('adds only the visit events the event policy lacks', () => {
    const before = { enabled: true, allowedEventTypes: [{ source: 'ae.ops', detailType: 'Incident updated' }, { source: 'ae.service', detailType: 'visit.eta' }] };
    const out = v.policyWithVisitEvents(before, 'ae.service', ['visit.eta', 'visit.arrived']);
    expect(out.added).toEqual(['visit.arrived']);
    expect(out.policy.enabled).toBe(true);
    expect(out.policy.allowedEventTypes).toHaveLength(3);
  });

  it('posts back the policy the GET read out of its envelope, which the server accepts, and never the envelope', () => {
    const get = JSON.parse(JSON.stringify({ policy: DEV_EVENT_POLICY }));
    const out = v.policyWithVisitEvents(v.eventPolicyOf(get), 'ae.service', ['visit.arrived']);
    expect(out.policy).not.toHaveProperty('policy');
    expect(eventPolicyErrors(out.policy)).toEqual([]);
    expect(() => v.eventPolicyOf({ error: 'nope' })).toThrow(/without a policy object/);
  });
});
