/**
 * THE TROUBLESHOOTING ASSISTANT READS A PHOTO IN THE TECHNICIAN'S WORKSPACE (demo/field-service, Phase 2).
 *
 * What it proves:
 *  - its version is valid as the profile API validates one, reads photos (`attachmentsReadable`), and rides the manifest the
 *    portable-profiles route imports;
 *  - the photo's workflow is one judgment recorded as a task state, and every edge after it branches on `task:state`;
 *  - a hazardous step is decided by the technician alone (`decidedBy`), and a reading that could not run tells the workspace and
 *    ends failed;
 *  - every person-facing step sends a template the demo publishes, and every step is labeled;
 *  - the visit hands troubleshooting over on arrival by the visit's id alone, through a hand-off its process declares, and a
 *    hand-off that could not be put tells the technician privately and ends failed;
 *  - the trigger service keys a received hand-off by a declared id field only (`handoffKeyOf`).
 */
import * as fs from 'fs';
import * as path from 'path';
import { validateDefinitionBody } from '../../lambda/src/lib/active-profile';
import { versionProcessesErrors } from '../../lambda/src/lib/event-workflow';
import { handoffKeyOf } from '../../lambda/src/event-triggers-api';
import {
  FIELD_TECH_TEMPLATES, PHOTO_INTENT, PHOTO_READING_MACHINE, fieldTechAssistantManifest, fieldTechEventWorkflows, fieldTechIntentWorkflows,
} from '../../../demo/field-service/field-tech-assistant-manifest';
import { SERVICE_VISIT_HANDOFFS, serviceVisitProcess, visitWorkflows } from '../../../demo/field-service/visit-workflows';
import { FIELD_SERVICE_PROFILES } from '../../../demo/field-service/deployment-config';

const DEMO = path.join(__dirname, '..', '..', '..', 'demo', 'field-service');
type Step = Record<string, any>;

describe('the troubleshooting assistant\'s version', () => {
  const manifest = fieldTechAssistantManifest();

  it('is valid, reads photos, and carries its workflows and its machine', () => {
    expect(validateDefinitionBody(manifest.body as never)).toEqual([]);
    expect(FIELD_SERVICE_PROFILES.profiles.find((p) => p.name === 'field-assist')?.attachmentsReadable).toBe(true);
    expect(manifest.body).toMatchObject({ eventWorkflows: fieldTechEventWorkflows(), intentWorkflows: fieldTechIntentWorkflows() });
    expect((manifest.body.intentPack as { machines?: Record<string, unknown> }).machines?.[PHOTO_INTENT]).toEqual(PHOTO_READING_MACHINE);
    expect(JSON.stringify(manifest)).not.toMatch(/arn:aws|:[0-9]{12}:/);
  });

  it('records the reading as one of four states, and branches on that state alone', () => {
    const reading = PHOTO_READING_MACHINE.states.reading as { transitions: string[] };
    expect(reading.transitions.sort()).toEqual(['hazardous', 'no_match', 'retake', 'step_given']);
    const read = fieldTechIntentWorkflows()[PHOTO_INTENT].states.read as Step;
    expect(read.task).toMatchObject({ machine: PHOTO_INTENT });
    for (const edge of read.onSuccess as Step[]) if (edge.when) expect(Object.keys(edge.when)).toEqual(['task:state']);
    expect(read.onFailure).toBe('tell-not-read');
  });

  it('a hazardous step is the technician\'s to decide, and a reading that could not run ends failed after telling the workspace', () => {
    const states = fieldTechIntentWorkflows()[PHOTO_INTENT].states as Record<string, Step>;
    expect(states['hazard-confirm'].task).toMatchObject({ machine: 'approval', by: { participantRole: 'technician' }, decidedBy: ['technician'] });
    expect(states['tell-not-read']).toMatchObject({ send: { template: 'photo-not-read' }, onSuccess: 'failed', onFailure: 'failed' });
    expect(states.failed).toEqual({ disposition: 'failure' });
  });

  it('labels every step, and sends only templates the demo publishes', () => {
    const all = [...Object.values(fieldTechEventWorkflows()), ...Object.values(fieldTechIntentWorkflows())];
    for (const wf of all) {
      for (const [name, step] of Object.entries(wf.states) as Array<[string, Step]>) {
        if (step.disposition) continue;
        expect([name, typeof step.label]).toEqual([name, 'string']);
        const template = step.send?.template ?? step.task?.assigned?.template;
        if (template) {
          expect(FIELD_TECH_TEMPLATES).toContain(template);
          expect(fs.existsSync(path.join(DEMO, 'templates', `${template}.md`))).toBe(true);
        }
      }
    }
  });
});

describe('the visit hands troubleshooting to the workspace', () => {
  const arriving = visitWorkflows()['visit-arriving'].states as Record<string, Step>;

  it('by the visit\'s id alone, through a hand-off its process declares', () => {
    expect(arriving.troubleshooting.handoff).toEqual({ process: 'service-visit', name: 'troubleshooting', fields: { visit: 'event:key' } });
    expect(SERVICE_VISIT_HANDOFFS.troubleshooting.fields).toEqual({ visit: { type: 'id' } });
    expect(versionProcessesErrors(serviceVisitProcess(), visitWorkflows())).toEqual([]);
  });

  it('a hand-off that could not be put tells the technician privately, and the run ends failed', () => {
    expect(arriving.troubleshooting.onFailure).toBe('tell-not-sent');
    expect(arriving['tell-not-sent']).toMatchObject({ send: { template: 'troubleshooting-not-sent', to: { participantRole: 'assignee' } }, onSuccess: 'failed' });
  });

  it('DENY: the receiving rule is keyed only by a field the hand-off declares as an id', () => {
    const fields = { visit: { type: 'id' }, rating: { type: 'number' } };
    expect(handoffKeyOf({ field: 'visit' }, fields)).toEqual({ field: 'visit' });
    expect(handoffKeyOf({ field: 'rating' }, fields)).toHaveProperty('error');
    expect(handoffKeyOf({ field: 'customer' }, fields)).toHaveProperty('error');
    expect(handoffKeyOf({ field: '../x' }, fields)).toHaveProperty('error');
    expect(handoffKeyOf(undefined, fields)).toHaveProperty('error');
  });
});

describe('the demo\'s setup attaches the hand-off to the workspace by the visit\'s key', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const v = require('../../scripts/lib/demo-visit.cjs');
  it('at field, by the declared visit id field, naming no person', () => {
    const req = v.troubleshootingTriggerRequest({ workflow: 'troubleshooting-ready' });
    expect(req).toEqual({ workflow: 'troubleshooting-ready', target: 'watched', kind: 'service-visit', handoff: { classification: 'shared', process: 'service-visit', name: 'troubleshooting' }, handoffKey: { field: 'visit' } });
    expect(fieldTechEventWorkflows()[req.workflow].types).toEqual(['visit-workspace']);
  });
});
