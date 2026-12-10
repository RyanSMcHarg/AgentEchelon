/**
 * A DEPLOYMENT DECLARES ITS OWN CONVERSATION TYPES (`conversationTypes` in deploy.config.json, DESIGN-CONVERSATION-TYPES
 * section 8), and gets nothing it did not declare.
 *
 * What it proves:
 *  - a default deployment runs the core types alone: no visit, no workspace, no Help Center, no own event bus, and a registry
 *    row that carries no type; a classification named `support` is given no conversation of its own;
 *  - the field-service demo's declaration gets them: each type rides the row of each classification it is permitted at, the
 *    rows assemble back to the same set, and installing it stands up the `service` bus its openers name;
 *  - DENY: a key that is a core type, a classification the deployment does not declare, a type naming none, and a manual stage
 *    that takes a platform command or carries a label that is not one short line are refused at synth, and an install over a
 *    core type throws;
 *  - a stage may carry its own label, which rides the creator's display hint; a stage declared by its detail type alone carries none;
 *  - additivity, proven by a second shape: a differently named type at another classification, opening from its own bus with
 *    its own stages, is declared the same way, sends its own stage on its own bus, and is granted that put alone.
 */
import * as cdk from 'aws-cdk-lib';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  CONVERSATION_TYPES, CORE_CONVERSATION_TYPE_KEYS, MANUAL_STAGE_LABEL_MAX, installDeploymentConversationTypes, manualStageLabels, sourcedTypes, typesWithManualStages,
  type ConversationTypeConfig,
} from '../lib/config/conversation-types';
import { ownBusOfSource, ownBusesInUse, ownEventBuses } from '../lib/config/event-openers';
import {
  DEFAULT_PROFILES_CONFIG, canonicalProfilesConfig, profilesConfigFromPublishedRows, registryRowValue, registryRowsOf, resolveDeploymentProfiles,
} from '../lib/config/profiles';
import { deploymentConversationTypeErrors, withDeclaredConversationTypes } from '../lib/config/deployment-conversation-types';
import { ProfileRegistry, useDeploymentProfiles } from '../lib/profile-registry';
import { putManualStageStatements } from '../lib/stacks/agent-classification-common';
import { sendManualStage, type ManualStageDeps } from '../lambda/src/lib/manual-stage';
import { manualStageCommand } from '../lambda/src/lib/stop-target';
import { FIELD_SERVICE_CONVERSATION_TYPES, FIELD_SERVICE_PROFILES } from '../../demo/field-service/deployment-config';
import { FIELD_SERVICE_DEPLOYMENT, useDefaultDeployment, useFieldServiceDeployment } from './helpers/field-service-deployment';

const FIELD_SERVICE_TYPES = ['help-center', 'service-visit', 'visit-workspace'];

/** The second shape: a delivery run at `standard`, opened from the deployment's own `fleet` bus, with two stages of its own. */
const DELIVERY_RUN: Record<string, ConversationTypeConfig> = {
  'delivery-run': {
    name: '{{label}}',
    classifications: ['standard'],
    driftEnabled: false,
    initiation: 'alert',
    standalone: true,
    openedBy: [{
      eventBus: 'ae:fleet', source: 'ae.fleet', detailType: 'run.assigned', matchInstance: true,
      fields: { forPerson: '$.detail.driver', topicLabel: '$.detail.label' },
      people: { driver: '$.detail.driver' },
      watches: { kind: 'delivery-run', path: '$.detail.runId' },
    }],
    manualStages: { role: 'driver', kind: 'delivery-run', eventBus: 'ae:fleet', source: 'ae.fleet', stages: { 'picked-up': 'run.picked_up', 'dropped-off': 'run.dropped_off' } },
    participants: { participantRoles: { driver: { from: [{ event: 'person', field: 'driver' }], holders: 'one', confers: { moderator: true } } } },
    expiration: { days: 30, criterion: 'LAST_MESSAGE_TIMESTAMP' },
  },
};

const SHIPPED = resolveDeploymentProfiles(undefined);
const ctxOf = (config = SHIPPED) => {
  const r = new ProfileRegistry(config);
  return { classifications: r.classificationValues(), membershipGroups: r.membershipGroups(), outside: r.outsideClassificationValues(), shared: r.sharedClassificationValues() };
};

afterEach(() => { useDefaultDeployment(); });

describe('a default deployment runs the core types alone', () => {
  it('has no visit, no workspace, no Help Center and no own event bus', () => {
    useDeploymentProfiles(SHIPPED);
    expect(Object.keys(CONVERSATION_TYPES).sort()).toEqual([...CORE_CONVERSATION_TYPE_KEYS].sort());
    for (const key of FIELD_SERVICE_TYPES) expect(CONVERSATION_TYPES[key]).toBeUndefined();
    expect(ownEventBuses()).toEqual({});
    expect(ownBusesInUse(CONVERSATION_TYPES, SHIPPED.classifications.map((c) => c.value))).toEqual([]);
    expect(typesWithManualStages()).toEqual([]);
    expect(registryRowsOf(SHIPPED).every((r) => r.conversationTypes === undefined)).toBe(true);
  });

  it('a classification named support is given no conversation of its own', () => {
    useDeploymentProfiles(DEFAULT_PROFILES_CONFIG);
    expect(Object.values(CONVERSATION_TYPES).some((t) => (t.classifications ?? []).includes('support'))).toBe(false);
    expect(sourcedTypes('support')).toEqual([]);
  });
});

describe('the field-service declaration gets its types', () => {
  it('each type rides the row of each classification it is permitted at, and the rows assemble to the same set', () => {
    const rows = registryRowsOf(FIELD_SERVICE_DEPLOYMENT);
    const carried = Object.fromEntries(rows.map((r) => [r.classification.value, Object.keys(r.conversationTypes ?? {})]));
    expect(carried).toMatchObject({ shared: ['service-visit'], field: ['visit-workspace'], support: ['help-center'], basic: [], standard: [], premium: [] });
    const { config, dropped } = profilesConfigFromPublishedRows(rows.map(registryRowValue));
    expect(dropped).toEqual([]);
    expect(canonicalProfilesConfig(config)).toEqual(canonicalProfilesConfig(FIELD_SERVICE_DEPLOYMENT));
  });

  it('installed, they join the core types and stand up the service bus their openers name', () => {
    useFieldServiceDeployment();
    for (const key of FIELD_SERVICE_TYPES) expect(CONVERSATION_TYPES[key]).toEqual(FIELD_SERVICE_CONVERSATION_TYPES[key]);
    expect(ownEventBuses()).toEqual({ service: { sources: ['ae.service'] } });
    expect(ownBusesInUse(CONVERSATION_TYPES, ['shared', 'field'])).toEqual(['service']);
    // A DEFAULT INSTALL AFTER IT REMOVES THEM AGAIN: the types a process runs are always its set's.
    useDefaultDeployment();
    for (const key of FIELD_SERVICE_TYPES) expect(CONVERSATION_TYPES[key]).toBeUndefined();
    expect(ownEventBuses()).toEqual({});
  });
});

describe('DENY: what a deployment may not declare is refused at synth', () => {
  it('a key that is a core type, and an install over one', () => {
    expect(deploymentConversationTypeErrors({ ops: { ...CONVERSATION_TYPES.ops } }, ctxOf()).join('\n')).toMatch(/"ops" is a core type/);
    expect(() => installDeploymentConversationTypes({ general: { driftEnabled: true } })).toThrow(/general is a core type/);
    expect(CONVERSATION_TYPES.general.relays).toEqual(['email']);
  });

  it('a classification the deployment does not declare, and a type that names none', () => {
    expect(deploymentConversationTypeErrors(FIELD_SERVICE_CONVERSATION_TYPES, ctxOf()).join('\n')).toMatch(/names the classification "shared", which the deployment does not declare/);
    expect(deploymentConversationTypeErrors({ loose: { driftEnabled: true } }, ctxOf()).join('\n')).toMatch(/names no classification/);
    expect(() => withDeclaredConversationTypes(SHIPPED, FIELD_SERVICE_CONVERSATION_TYPES)).toThrow(/conversationTypes is invalid/);
  });

  it('a manual stage that takes a platform command, or a role the type does not declare', () => {
    const run = DELIVERY_RUN['delivery-run'];
    const bad = { 'delivery-run': { ...run, manualStages: { ...run.manualStages!, role: 'courier', stages: { stop: 'run.stopped' } } } };
    const errors = deploymentConversationTypeErrors(bad, ctxOf()).join('\n');
    expect(errors).toMatch(/stages\.stop is a command the platform reads itself/);
    expect(errors).toMatch(/role "courier" is not a participant role the type declares/);
  });

  it('a stage label that is empty, longer than one short line, or more than one line', () => {
    const run = DELIVERY_RUN['delivery-run'];
    for (const label of ['', ' ', 'x'.repeat(MANUAL_STAGE_LABEL_MAX + 1), 'Picked\nup', 7]) {
      const bad = { 'delivery-run': { ...run, manualStages: { ...run.manualStages!, stages: { 'picked-up': { detailType: 'run.picked_up', label } as never } } } };
      expect(deploymentConversationTypeErrors(bad, ctxOf()).join('\n')).toMatch(/stages\.picked-up\.label is one line of 1 to 24 characters/);
    }
    const missing = { 'delivery-run': { ...run, manualStages: { ...run.manualStages!, stages: { 'picked-up': { label: 'Picked up' } as never } } } };
    expect(deploymentConversationTypeErrors(missing, ctxOf()).join('\n')).toMatch(/stages\.picked-up names no detail type/);
  });

  it('one source named on two own buses', () => {
    const run = DELIVERY_RUN['delivery-run'];
    const twice = { ...DELIVERY_RUN, 'delivery-run-2': { ...run, openedBy: [{ ...run.openedBy![0], eventBus: 'ae:trucks', watches: { kind: 'delivery-run-2', path: '$.detail.runId' } }], manualStages: undefined } };
    expect(deploymentConversationTypeErrors(twice, ctxOf()).join('\n')).toMatch(/a source is carried by one bus/);
  });
});

describe('additivity: a second, differently named shape is declared the same way', () => {
  const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/run-room';
  const DRIVER = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/driver-1';

  it('passes the synth rules on the shipped set, and its stages are commands only where it is declared', () => {
    const config = withDeclaredConversationTypes(SHIPPED, DELIVERY_RUN);
    expect(registryRowsOf(config).find((r) => r.classification.value === 'standard')?.conversationTypes).toEqual(DELIVERY_RUN);
    useDeploymentProfiles(config);
    expect(ownEventBuses()).toEqual({ fleet: { sources: ['ae.fleet'] } });
    expect(manualStageCommand('/picked-up')).toBe('picked-up');
    expect(manualStageCommand('/arrived')).toBeUndefined();
    useDefaultDeployment();
    expect(manualStageCommand('/picked-up')).toBeUndefined();
  });

  it('sends its own stage on its own bus, with its own source and the id at its own field', async () => {
    useDeploymentProfiles(withDeclaredConversationTypes(SHIPPED, DELIVERY_RUN));
    const puts: Array<{ EventBusName: string; Source: string; DetailType: string; Detail: string }> = [];
    const deps: ManualStageDeps = {
      instance: 'dev',
      busName: (bus) => (bus === 'ae:fleet' ? 'Dev-fleet' : undefined),
      closed: async () => undefined,
      row: async () => ({ conversationType: 'delivery-run', participantRoles: { driver: { 'driver-1': {} } }, watchedRefs: ['delivery-run#R-7'] }),
      watches: async (room, kind, id, type) => room === ROOM && kind === 'delivery-run' && id === 'R-7' && type === 'delivery-run',
      put: async (e) => { puts.push(e); return true; },
    };
    expect(await sendManualStage({ room: ROOM, senderArn: DRIVER, stage: 'picked-up' }, deps)).toEqual({ sent: true, detailType: 'run.picked_up' });
    expect(puts).toEqual([{ EventBusName: 'Dev-fleet', Source: 'ae.fleet', DetailType: 'run.picked_up', Detail: JSON.stringify({ instance: 'dev', runId: 'R-7' }) }]);
    // DENY: the visit's stage is not this type's.
    expect(await sendManualStage({ room: ROOM, senderArn: DRIVER, stage: 'arrived' }, deps)).toEqual({ sent: false, reason: 'stage-not-declared' });
  });

  it('a stage carries its own label where it declares one, and a stage declared by its detail type alone carries none', async () => {
    const labelled = { 'delivery-run': { ...DELIVERY_RUN['delivery-run'], manualStages: { ...DELIVERY_RUN['delivery-run'].manualStages!, stages: { 'picked-up': { detailType: 'run.picked_up', label: 'Picked up' }, 'dropped-off': 'run.dropped_off' } } } };
    expect(deploymentConversationTypeErrors(labelled, ctxOf())).toEqual([]);
    expect(manualStageLabels(labelled['delivery-run'].manualStages)).toEqual({ 'picked-up': 'Picked up' });
    expect(manualStageLabels(DELIVERY_RUN['delivery-run'].manualStages)).toEqual({});
    // THE LABEL RIDES THE DISPLAY HINT the creator writes beside the stage names, and only where a stage declares one.
    const creator = readFileSync(join(__dirname, '../lambda/src/lib/channel-creation.ts'), 'utf8');
    expect(creator).toContain('{ manualStageLabels: manualStageLabels(manualStagesOf(core.typeKey)) }');
    // The labelled stage still puts its declared detail type.
    useDeploymentProfiles(withDeclaredConversationTypes(SHIPPED, labelled));
    const puts: string[] = [];
    const deps: ManualStageDeps = {
      instance: 'dev', busName: () => 'Dev-fleet', closed: async () => undefined,
      row: async () => ({ conversationType: 'delivery-run', participantRoles: { driver: { 'driver-1': {} } }, watchedRefs: ['delivery-run#R-7'] }),
      watches: async () => true, put: async (e) => { puts.push(e.DetailType); return true; },
    };
    expect(await sendManualStage({ room: ROOM, senderArn: DRIVER, stage: 'picked-up' }, deps)).toEqual({ sent: true, detailType: 'run.picked_up' });
    expect(puts).toEqual(['run.picked_up']);
    useDefaultDeployment();
  });

  it('beside the field-service types, each keeps its own bus and its own grant', () => {
    useDeploymentProfiles(withDeclaredConversationTypes(resolveDeploymentProfiles(FIELD_SERVICE_PROFILES), { ...FIELD_SERVICE_CONVERSATION_TYPES, ...DELIVERY_RUN }));
    expect(Object.keys(ownEventBuses())).toEqual(['fleet', 'service']);
    expect(ownBusOfSource('ae.fleet')).toBe('fleet');
    expect(ownBusOfSource('ae.service')).toBe('service');
    const stack = new cdk.Stack(new cdk.App(), 'S', { env: { account: '123456789012', region: 'us-east-1' } });
    const statements = putManualStageStatements(stack, typesWithManualStages().filter((t) => t.typeKey === 'delivery-run').map((t) => t.manualStages))
      .map((s) => stack.resolve(s.toStatementJson()));
    expect(statements).toHaveLength(1);
    expect(statements[0].Condition).toEqual({ StringEquals: { 'events:source': ['ae.fleet'] } });
    expect(JSON.stringify(statements[0].Resource)).toMatch(/event-bus\/[^"]*-fleet/);
    expect(JSON.stringify(statements[0].Resource)).not.toMatch(/-service/);
  });
});

describe('a published row SSM accepts', () => {
  it('a name template\'s double braces are escaped, so SSM takes the row, and it reads back as declared', () => {
    const row = { classification: { value: 'shared' }, conversationTypes: { visit: { name: '{{label}}' } } } as never;
    const value = registryRowValue(row);
    // SSM refuses `{{` in a value: its parameter-reference syntax ("Parameter value can't nest another parameter").
    expect(value).not.toContain('{{');
    expect(JSON.parse(value)).toEqual(row);
  });
});
