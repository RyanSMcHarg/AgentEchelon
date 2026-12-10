/**
 * THE INTEGRATED EDITION'S SETUP IS A PLAN BEFORE IT IS A CALL (demo/portable-assistants/integrated/PLAN.md Phase 1 steps 5, 6 and 12).
 *
 *  - `npm run ops-assistant -- import --edition integrated`: the edition's templates are put, then its version (the client edition's
 *    with the delta, and the Incident response process with the PagerDuty stages linked) is imported and activated, then the
 *    PagerDuty trigger is attached on the service team's conversation and each watch on the team's incident type: every workflow a
 *    trigger names is on the version first.
 *  - `--edition client` takes every PagerDuty trigger and watch off first, then imports the client edition's version over it.
 *  - DENY: a plan that is not told the service team's conversation type and classification is refused.
 *  - `npm run demo:outage -- setup --integrated`: the alarm notifies one topic that PagerDuty's fixed CloudWatch endpoint is
 *    subscribed to, on ALARM and OK; the key is read from the deployer's file and a malformed one is refused.
 * Each is a pure function: nothing here calls AWS.
 */
import { EVERY_EDITION_CONVERSATION_TYPES } from '../../../demo/portable-assistants/service-team';
import { readFileSync } from 'fs';
import { join } from 'path';
import { INTEGRATED_TEMPLATES, PAGERDUTY_TRIGGERS, PAGERDUTY_WATCHES, integratedOpsAssistantManifest, integratedOpsIncidentProcessManifest } from '../../../demo/portable-assistants/integrated/integrated-workflows';
import { pagerDutyStageWorkflows } from '../../../demo/portable-assistants/integrated/pagerduty-stages';
import { opsAssistantManifest } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { INTEGRATED_SERVICE_TEAM, INTEGRATED_CONVERSATION_TYPES } from '../../../demo/portable-assistants/integrated/deployment-config';
import { installDeploymentConversationTypes } from '../../lib/config/conversation-types';

// THE SERVICE TEAM'S CONVERSATION TYPES ARE THE DEPLOYMENT'S, as its registry rows install them in every handler.
beforeAll(() => installDeploymentConversationTypes(EVERY_EDITION_CONVERSATION_TYPES));
afterAll(() => installDeploymentConversationTypes({}));

/* eslint-disable @typescript-eslint/no-var-requires */
const edition = require('../../scripts/lib/integrated-edition.cjs');
const outage = require('../../scripts/lib/network-outage.cjs');
const ROOT = join(__dirname, '..', '..', '..');
const sources = { templates: INTEGRATED_TEMPLATES, triggers: PAGERDUTY_TRIGGERS, watches: PAGERDUTY_WATCHES, teamType: INTEGRATED_SERVICE_TEAM.teamType, classification: INTEGRATED_SERVICE_TEAM.classification };

describe('switching to the integrated edition', () => {
  const plan = edition.opsEditionPlan('integrated', sources);
  const kinds = plan.map((s: { kind: string }) => s.kind);

  it('puts every template, then imports the version, then attaches the trigger and every watch', () => {
    expect(kinds).toEqual([...INTEGRATED_TEMPLATES.map(() => 'template'), 'import', ...PAGERDUTY_TRIGGERS.map(() => 'attach'), ...PAGERDUTY_WATCHES.map(() => 'attach')]);
    expect(plan.filter((s: { kind: string }) => s.kind === 'template').map((s: { command: string[] }) => s.command)).toEqual(INTEGRATED_TEMPLATES.map((t) => [
      'npm', 'run', 'template', '--', 'put', 'premium', `../demo/portable-assistants/integrated/templates/${t}.md`, '--assistant', 'ops-premium', '--activate',
    ]));
    // ACTIVATED, not only stored: the version's import checks every template it names through the active pointer, so a body put
    // without --activate left the import refused on dev (2026-12-01: "not a message template ... this assistant holds").
    for (const t of INTEGRATED_TEMPLATES) expect(readFileSync(join(ROOT, 'demo', 'portable-assistants', 'integrated', 'templates', `${t}.md`), 'utf8').length).toBeGreaterThan(0);
  });

  it('attaches the page on the service team\'s conversation and each stage as a watch of the PagerDuty incident id', () => {
    const attaches = plan.filter((s: { kind: string }) => s.kind === 'attach');
    expect(attaches[0]).toEqual({ kind: 'attach', route: '/admin/event-triggers/integrated-checkout-team/premium', body: { workflow: 'incident-triage', platformEvent: { source: 'ae.connector', detailType: 'pagerduty.incident.trigger' } } });
    for (const w of attaches.slice(1)) {
      expect(w.route).toBe('/admin/event-triggers/integrated-checkout-incident/premium');
      expect(w.body).toMatchObject({ target: 'watched', kind: 'pagerduty', platformEvent: { source: 'ae.connector' } });
    }
  });

  it('every workflow a trigger names is on the version it imports, and the process links the stages', () => {
    const version = integratedOpsAssistantManifest().body.eventWorkflows as Record<string, unknown>;
    for (const s of plan.filter((x: { kind: string }) => x.kind === 'attach')) expect(Object.keys(version)).toContain(s.body.workflow);
    const process = (integratedOpsIncidentProcessManifest() as unknown as { process: { workflows: string[] } }).process;
    for (const stage of Object.keys(pagerDutyStageWorkflows())) expect(process.workflows).toContain(stage);
    // THE CLIENT EDITION'S VERSION IS UNCHANGED by the edition's manifests.
    expect(Object.keys(opsAssistantManifest().body.eventWorkflows as object)).not.toContain('incident-acknowledged');
  });
});

describe('switching back to the client edition', () => {
  const plan = edition.opsEditionPlan('client', sources);

  it('detaches every PagerDuty trigger and watch first, from the service team\'s conversations, then imports the client edition\'s version over the active one', () => {
    expect(plan.map((s: { kind: string }) => s.kind)).toEqual([...PAGERDUTY_TRIGGERS.map(() => 'detach'), ...PAGERDUTY_WATCHES.map(() => 'detach'), 'import']);
    expect(plan.at(-1)).toEqual({ kind: 'import', edition: 'client', assistant: 'ops-premium', replace: true });
    expect(plan.slice(0, -1).map((s: { route: string }) => s.route)).toEqual(['/admin/event-triggers/integrated-checkout-team/premium', ...PAGERDUTY_WATCHES.map(() => '/admin/event-triggers/integrated-checkout-incident/premium')]);
  });

  it('detaches only a listed rule of its own workflow whose pattern names its event', () => {
    const step = plan[0];
    const listed = { triggers: [
      { id: 'r1', workflow: 'incident-triage', pattern: '{"source":["ae.connector"],"detail-type":["pagerduty.incident.trigger"]}' },
      { id: 'r2', workflow: 'incident-triage', pattern: '{"source":["aws.cloudwatch"],"detail-type":["CloudWatch Alarm State Change"]}' },
      { id: 'r3', workflow: 'ops-room', pattern: '{"detail-type":["pagerduty.incident.trigger"]}' },
    ] };
    expect(edition.rulesToDetach(step, listed)).toEqual(['r1']);
  });

  it('DENY: an edition it does not know is refused', () => {
    expect(() => edition.opsEditionPlan('slack', sources)).toThrow(/client or integrated/);
    expect(() => edition.opsEditionPlan('classic', sources)).toThrow(/client or integrated/);
  });

  it('DENY: a plan that is not told the service team\'s conversation type and classification is refused', () => {
    expect(() => edition.opsEditionPlan('integrated', { ...sources, teamType: undefined })).toThrow(/INTEGRATED_SERVICE_TEAM/);
    expect(() => edition.opsEditionPlan('client', { ...sources, classification: undefined })).toThrow(/INTEGRATED_SERVICE_TEAM/);
  });
});

describe('the outage alarm pages through PagerDuty', () => {
  const KEY = '0123456789abcdef0123456789abcdef';

  it('subscribes PagerDuty\'s fixed CloudWatch endpoint to one topic, and pages on ALARM and resolves on OK', () => {
    const plan = outage.pagerDutyAlarmPlan(KEY);
    expect(plan.createTopic).toEqual(['sns', 'create-topic', '--name', 'ae-demo-outage-pagerduty', '--output', 'json']);
    expect(plan.subscribe('arn:t')).toEqual(['sns', 'subscribe', '--topic-arn', 'arn:t', '--protocol', 'https', '--notification-endpoint', `https://events.pagerduty.com/integration/${KEY}/enqueue`, '--output', 'json']);
    expect(plan.alarmActions('arn:t')).toEqual({ AlarmActions: ['arn:t'], OKActions: ['arn:t'] });
  });

  it('reads the key from the deployer\'s file and refuses a placeholder, a malformed key or no key, never echoing it', () => {
    expect(outage.pagerDutyIntegrationOf(JSON.stringify({ integrationKey: KEY }))).toBe(KEY);
    const example = readFileSync(join(ROOT, 'demo', 'portable-assistants', 'integrated', 'pagerduty-integration.example.json'), 'utf8');
    expect(() => outage.pagerDutyIntegrationOf(example)).toThrow(/names no integrationKey/);
    expect(() => outage.pagerDutyIntegrationOf('{"integrationKey":"https://evil.example.com/x"}')).toThrow(/names no integrationKey/);
    expect(() => outage.pagerDutyIntegrationOf('not json')).toThrow(/not JSON/);
    expect(() => outage.pagerDutyAlarmPlan('../../x')).toThrow();
  });

  it('the file is never committed', () => {
    expect(readFileSync(join(ROOT, '.gitignore'), 'utf8')).toContain('demo/portable-assistants/integrated/pagerduty-integration.json');
  });

  it('reset empties the alarm\'s actions and removes each confirmed subscription, then the topic', () => {
    const plan = outage.pagerDutyResetPlan('arn:t', ['arn:s1', 'PendingConfirmation']);
    expect(plan.alarmActions).toEqual({ AlarmActions: [], OKActions: [] });
    expect(plan.unsubscribe).toEqual([['sns', 'unsubscribe', '--subscription-arn', 'arn:s1']]);
    expect(plan.deleteTopic).toEqual(['sns', 'delete-topic', '--topic-arn', 'arn:t']);
  });

  it('only setup and reset take --integrated', () => {
    expect(outage.parseArgs(['setup', '--integrated']).integrated).toBe(true);
    expect(() => outage.parseArgs(['outage', '--integrated'])).toThrow(/unknown option/);
  });
});
