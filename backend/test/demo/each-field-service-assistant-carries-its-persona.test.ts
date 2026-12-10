/**
 * EACH FIELD-SERVICE ASSISTANT CARRIES ITS OWN COMPLETE PERSONA (`demo/stratum-company/personas.ts`).
 *
 * The troubleshooting and support manifests once carried a one-paragraph persona of their own while a fuller one sat unused,
 * and the customer assistant had no manifest at all, so it answered as the bare seeded profile. This holds every manifest to
 * the persona and boundary authored for it, and every persona to the contract the shipped Stratum personas keep.
 */
import { VISIT_DESK_PERSONA, DISPATCH_PERSONA, FIELD_ASSIST_PERSONA, SUPPORT_DESK_PERSONA } from '../../../demo/stratum-company/personas';
import { VISIT_DESK_BOUNDARY, DISPATCH_BOUNDARY, FIELD_ASSIST_BOUNDARY, SUPPORT_DESK_BOUNDARY } from '../../../demo/stratum-company/boundaries';
import { visitDeskAssistantManifest } from '../../../demo/field-service/visit-desk-assistant-manifest';
import { dispatchAssistantManifest } from '../../../demo/field-service/dispatch-assistant-manifest';
import { fieldTechAssistantManifest } from '../../../demo/field-service/field-tech-assistant-manifest';
import { supportDeskAssistantManifest } from '../../../demo/field-service/support-desk-assistant-manifest';
import * as fs from 'fs';
import * as path from 'path';

const ASSISTANTS = [
  { name: 'visit-desk', manifest: visitDeskAssistantManifest, persona: VISIT_DESK_PERSONA, boundary: VISIT_DESK_BOUNDARY },
  { name: 'dispatch-shared', manifest: dispatchAssistantManifest, persona: DISPATCH_PERSONA, boundary: DISPATCH_BOUNDARY },
  { name: 'field-assist', manifest: fieldTechAssistantManifest, persona: FIELD_ASSIST_PERSONA, boundary: FIELD_ASSIST_BOUNDARY },
  { name: 'support-desk', manifest: supportDeskAssistantManifest, persona: SUPPORT_DESK_PERSONA, boundary: SUPPORT_DESK_BOUNDARY },
];

describe('each field-service assistant carries its persona', () => {
  it.each(ASSISTANTS)('$name\'s manifest carries the persona and boundary authored for it', ({ name, manifest, persona, boundary }) => {
    const m = manifest();
    expect(m.profileName).toBe(name);
    expect(m.body.persona).toBe(persona);
    expect(m.body.boundary).toBe(boundary);
  });

  it.each(ASSISTANTS)('$name\'s persona says who it serves and keeps the shared contract', ({ persona }) => {
    expect(persona).toMatch(/Stratum/);
    expect(persona).toMatch(/You are (speaking|writing) (with|to)|only Stratum's/);
    expect(persona).toMatch(/as an AI assistant/);
    expect(persona).toMatch(/DECIDE ONCE, THEN COMMIT/);
    expect(persona).toMatch(/never both in one reply, in either order/i);
  });

  it.each(ASSISTANTS.filter((a) => a.name !== 'dispatch-shared'))('$name grounds in the turn\'s context and names the platform without naming a model', ({ persona }) => {
    expect(persona).toMatch(/context provided to you this turn/);
    expect(persona).toMatch(/[Nn]ever invent/);
    expect(persona).toMatch(/AI model behind you is a setting Stratum chooses/);
  });

  it('no persona tells a customer, or anyone, where a technician is', () => {
    expect(VISIT_DESK_PERSONA).toMatch(/never a map or where the technician is/);
    expect(DISPATCH_PERSONA).toMatch(/never know or state where anyone is/);
    expect(SUPPORT_DESK_PERSONA).toMatch(/location is never yours to read or state/);
    expect(FIELD_ASSIST_PERSONA).toMatch(/technician's location are not yours to read/);
  });

  it('the customer assistant offers a person on request, and its customer guide is in the shared classification\'s corpus', () => {
    const intents = visitDeskAssistantManifest().body.intentPack!.intents as Array<{ key: string; tools?: string[] }>;
    expect(intents.find((i) => i.key === 'talk_to_person')?.tools).toEqual(['propose_person']);
    const guide = path.join(__dirname, '..', '..', '..', 'demo', 'stratum-company', 'context', 'shared', 'edge-gateway-customer-guide.json');
    const doc = JSON.parse(fs.readFileSync(guide, 'utf8'));
    expect(doc.audience).toMatch(/customers/);
    // THE CUSTOMER GUIDE NAMES NO MANUAL SECTION: those are the field team's, and a customer could not read them.
    expect(JSON.stringify(doc)).not.toMatch(/"(2\.1|4\.1|4\.3|5\.2|6\.4|7\.1|9\.0)"/);
  });
});

/**
 * EACH MANIFEST'S INTENT WORKFLOWS PASS THE CHECK AN IMPORT RUNS (`versionIntentWorkflowsErrors`), against the pack it carries:
 * an intent whose workflow opens a task or waits is multi-step. The field technician's was refused at its first import on dev
 * because two such intents were declared single-turn.
 */
import { versionIntentWorkflowsErrors } from '../../lambda/src/lib/intent-workflow';
import { DEFAULT_TASK_STATE_MACHINES } from '../../lambda/src/lib/task-state-machines';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

describe('each field-service manifest\'s intent workflows pass the import\'s check', () => {
  // THE DEMO'S DECLARED TYPES, as the deployment that imports these manifests declares them.
  beforeAll(() => { useFieldServiceTypes(); });
  afterAll(() => { useDefaultDeployment(); });

  it.each([
    ['visit-desk', visitDeskAssistantManifest],
    ['dispatch-shared', dispatchAssistantManifest],
    ['field-assist', fieldTechAssistantManifest],
    ['support-desk', supportDeskAssistantManifest],
  ])('%s', (_name, manifest) => {
    const body = (manifest() as any).body ?? (manifest() as any);
    const pack = body.intentPack ?? { intents: [] };
    const intents = (pack.intents ?? []) as Array<{ key: string; delivery?: string }>;
    const errors = versionIntentWorkflowsErrors(body.intentWorkflows, {
      multiStepIntents: intents.filter((i) => i.delivery === 'TASK_MULTI_STEP').map((i) => i.key),
      intents: intents.map((i) => i.key),
      machines: { ...DEFAULT_TASK_STATE_MACHINES, ...(pack.machines ?? {}) },
      templatesInStore: true,
    });
    expect(errors).toEqual([]);
  });
});
