/**
 * A FORGED CONNECTOR FACT MOVES NOTHING (ADR-069 decision 2; tenet D3).
 *
 * Any principal the default bus admits can put an event with the receiver's source, `ae.connector`. So a fact is acted on only
 * where the receiver's own replay record, which no other principal writes, says the same: published, at this classification, of
 * the same vendor and event type, for the same external record. Every target is held to it: a team conversation's trigger, a
 * watched key, a pattern conversation and a conversation the fact names. What this proves, each against the real record check:
 *
 *  - DENY: a fact with no receipt record, or carrying no references to check, starts nothing in a team conversation or a
 *    watching one;
 *  - DENY: a fact whose type differs from its record's starts nothing;
 *  - DENY: a fact whose record id differs from its record's starts nothing, and a watched key that is not the recorded record
 *    reaches no conversation;
 *  - DENY: a fact naming a person the receiver did not admit starts nothing; one naming a person admitted beside others takes
 *    no person;
 *  - DENY: a replayed fact, put again under a later time and another resource, carries the record's time and no resource, so it
 *    is the same run (one run per rule per window) and ages out as the original does;
 *  - a team conversation's run on a confirmed fact is keyed by the fact's external record as well as its rule and window, so two
 *    vendor incidents inside one window are two runs and a replay of one is its own run again;
 *  - a deploy-time opener cannot name the receiver's source, so nothing opens a conversation from an unconfirmed fact;
 *  - the second layer (synth): the default bus's policy denies `ae.connector` to every principal whose role is not a connector
 *    receiver's, and the receiver's role is created at that path.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { connectorRecordConfirms, type FactClaim } from '../../lambda/src/lib/connector-fact-record';
import { handleRuleEvent, handleWatchEvent, teamRunRef, trustedConnectorFact } from '../../lambda/src/lib/router/watch-events';
import { runNaturalKey } from '../../lambda/src/lib/event-natural-key';
import { eventAgeRefusal } from '../../lambda/src/lib/router/watch-events';
import { readFileSync } from 'fs';
import { join } from 'path';
import { eventTriggerWindow, triggerTargetInput, watchTargetInput } from '../../lambda/src/lib/event-triggers';
import { CONNECTOR_FACT_KEY_PATH } from '../../lib/config/conversation-types';
import { ConnectorsStack, CONNECTOR_RECEIVER_ROLE_PATH, connectorFactPublishersOnly } from '../../lib/stacks/connectors-stack';
import { resolveEventOpeners } from '../../lib/config/event-openers';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const LEAD = `${APP}/user/p-lead`;
const INCIDENT = 'PABC123';
const NOW_S = Math.floor(Date.now() / 1000);

/** The receiver's record of one PagerDuty fact, as `connector-ingest.ts` writes it. */
const RECORD = {
  state: 'published', publishedAt: NOW_S - 30, factClassification: '', factVendor: 'pagerduty', factType: 'incident.resolve',
  factRecordId: INCIDENT, admittedPeople: ['p-lead'], admittedRoles: [{ person: 'p-lead', role: 'assignee' }],
};
/** The real record check, over a replay table that holds `rec` under the fact's key, or nothing. */
const against = (rec: Record<string, unknown> | undefined) => {
  const keys: string[] = [];
  const confirms = (claim: FactClaim) => connectorRecordConfirms(claim, { table: async () => 'replay', get: async (_t, pk) => { keys.push(pk); return rec; } });
  return { confirms, keys };
};
const fact = (over: Record<string, unknown> = {}) => ({ connectorId: 'pagerduty', eventId: 'ev-1', recordId: INCIDENT, person: LEAD, ...over });

const savedApp = process.env.APP_INSTANCE_ARN;
beforeAll(() => { process.env.APP_INSTANCE_ARN = APP; });
afterAll(() => { process.env.APP_INSTANCE_ARN = savedApp; });

describe('a team conversation\'s trigger on a connector fact (handleRuleEvent)', () => {
  const ruleEvent = (over: Record<string, unknown> = {}) => ({
    rule: 'abcdef012345', channelArn: `${APP}/channel/ops-team`, workflow: 'incident-triage', at: new Date().toISOString(),
    source: 'ae.connector', detailType: 'pagerduty.incident.resolve', resource: '', fact: fact(), ...over,
  });

  it('DENY: a forged fact with no receipt record starts nothing', async () => {
    const { confirms, keys } = against(undefined);
    expect(await handleRuleEvent(ruleEvent(), { confirms })).toEqual({ ran: false, reason: 'the receiver did not record this fact' });
    expect(keys).toEqual(['pagerduty#ev-1']);
  });

  it('DENY: a fact that carries no references to check starts nothing, and nothing is read for it', async () => {
    const { confirms, keys } = against(RECORD);
    expect(await handleRuleEvent(ruleEvent({ fact: undefined }), { confirms })).toEqual({ ran: false, reason: 'the connector fact carries no record to confirm' });
    expect(await handleRuleEvent(ruleEvent({ fact: fact({ recordId: undefined }) }), { confirms })).toEqual({ ran: false, reason: 'the connector fact carries no record to confirm' });
    expect(keys).toEqual([]);
  });

  it('DENY: a fact whose type differs from its record starts nothing', async () => {
    const { confirms } = against({ ...RECORD, factType: 'incident.acknowledge' });
    expect(await handleRuleEvent(ruleEvent(), { confirms })).toEqual({ ran: false, reason: 'the receiver did not record this fact' });
    const otherVendor = against({ ...RECORD, factVendor: 'salesforce' });
    expect(await handleRuleEvent(ruleEvent(), { confirms: otherVendor.confirms })).toEqual({ ran: false, reason: 'the receiver did not record this fact' });
  });

  it('DENY: a fact whose record id differs from its record starts nothing', async () => {
    const { confirms } = against(RECORD);
    expect(await handleRuleEvent(ruleEvent({ fact: fact({ recordId: 'POTHER9' }) }), { confirms })).toEqual({ ran: false, reason: 'the receiver did not record this fact' });
  });

  it('DENY: a fact published at another classification, or a record not yet published, starts nothing', async () => {
    expect(await handleRuleEvent(ruleEvent(), { confirms: against({ ...RECORD, factClassification: 'other' }).confirms })).toEqual({ ran: false, reason: 'the receiver did not record this fact' });
    expect(await handleRuleEvent(ruleEvent(), { confirms: against({ ...RECORD, state: 'claimed' }).confirms })).toEqual({ ran: false, reason: 'the receiver did not record this fact' });
  });

  it('DENY: a record written before the receiver recorded the type and the record id confirms nothing', async () => {
    const { factVendor: _v, factType: _t, factRecordId: _r, admittedRoles: _a, ...older } = RECORD;
    expect(await handleRuleEvent(ruleEvent(), { confirms: against(older).confirms })).toEqual({ ran: false, reason: 'the receiver did not record this fact' });
  });

  it('DENY: a fact naming a person who was not admitted starts nothing', async () => {
    const { confirms } = against(RECORD);
    expect(await handleRuleEvent(ruleEvent({ fact: fact({ person: `${APP}/user/p-intruder` }) }), { confirms }))
      .toEqual({ ran: false, reason: 'the fact names a person the receiver did not admit' });
    // The admitted person's id under another deployment's app instance is not that person.
    expect(await handleRuleEvent(ruleEvent({ fact: fact({ person: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/user/p-lead' }) }), { confirms }))
      .toEqual({ ran: false, reason: 'the fact names a person the receiver did not admit' });
  });
});

describe('a watched conversation\'s trigger on a connector fact (handleWatchEvent)', () => {
  const BINDING = { workflow: 'ops-room', type: 'ops', kind: 'pagerduty', source: 'ae.connector', detailType: 'pagerduty.incident.resolve' };
  const watchEvent = (over: Record<string, unknown> = {}) => ({
    rule: 'abcdef012345', at: new Date().toISOString(), source: 'ae.connector', detailType: 'pagerduty.incident.resolve', resource: '', key: INCIDENT, fact: fact(), ...over,
  });
  const lookups = () => {
    const watchOf = jest.fn(async () => ({ room: `${APP}/channel/inc-1`, classification: '' }));
    return { binding: async () => BINDING, watchOf, watches: async () => true, roomTags: async () => null };
  };

  it('DENY: a forged fact with no receipt record reaches no conversation, and no watch is looked up for it', async () => {
    const deps = lookups();
    expect(await handleWatchEvent(watchEvent(), { ...deps, confirms: against(undefined).confirms })).toEqual({ ran: false, reason: 'the receiver did not record this fact' });
    expect(deps.watchOf).not.toHaveBeenCalled();
  });

  it('DENY: a fact whose type or record id differs from its record reaches no conversation', async () => {
    const deps = lookups();
    expect(await handleWatchEvent(watchEvent(), { ...deps, confirms: against({ ...RECORD, factType: 'incident.trigger' }).confirms })).toEqual({ ran: false, reason: 'the receiver did not record this fact' });
    expect(await handleWatchEvent(watchEvent({ fact: fact({ recordId: 'POTHER9' }) }), { ...deps, confirms: against(RECORD).confirms })).toEqual({ ran: false, reason: 'the receiver did not record this fact' });
    expect(deps.watchOf).not.toHaveBeenCalled();
  });

  it('DENY: a watched key that is not the record the receiver recorded reaches no conversation', async () => {
    const deps = lookups();
    expect(await handleWatchEvent(watchEvent({ key: 'POTHER9' }), { ...deps, confirms: against(RECORD).confirms }))
      .toEqual({ ran: false, reason: 'the key is not the record the receiver recorded for the fact' });
    expect(deps.watchOf).not.toHaveBeenCalled();
  });

  it('DENY: a fact naming a person who was not admitted reaches no conversation', async () => {
    const deps = lookups();
    expect(await handleWatchEvent(watchEvent({ fact: fact({ person: `${APP}/user/p-intruder` }) }), { ...deps, confirms: against(RECORD).confirms }))
      .toEqual({ ran: false, reason: 'the fact names a person the receiver did not admit' });
    expect(deps.watchOf).not.toHaveBeenCalled();
  });

  it('a confirmed fact goes on to the watch, by the recorded key', async () => {
    const deps = lookups();
    expect(await handleWatchEvent(watchEvent(), { ...deps, confirms: against(RECORD).confirms })).toEqual({ ran: false, reason: 'the conversation that watches the key is gone' });
    expect(deps.watchOf).toHaveBeenCalledTimes(1);
  });
});

describe('what a confirmed fact gives a run', () => {
  const raw = (over: Record<string, unknown> = {}) => ({ at: new Date().toISOString(), resource: '', fact: fact(), ...over });

  it('DENY: a fact naming a person admitted beside others takes no person', async () => {
    const two = against({ ...RECORD, admittedPeople: ['p-lead', 'p-second'], admittedRoles: [{ person: 'p-lead', role: 'assignee' }, { person: 'p-second', role: 'assignee' }] });
    const out = await trustedConnectorFact(raw(), 'ae.connector', 'pagerduty.incident.resolve', two.confirms);
    expect(out && 'fact' in out ? out.fact.person : 'refused').toBeUndefined();
    const one = await trustedConnectorFact(raw(), 'ae.connector', 'pagerduty.incident.resolve', against(RECORD).confirms);
    expect(one && 'fact' in one ? one.fact.person : undefined).toBe(LEAD);
  });

  it('DENY: a replayed fact carries the record\'s time, so a later put of it is the same run and ages out as the first did', async () => {
    const { confirms } = against(RECORD);
    const first = await trustedConnectorFact(raw(), 'ae.connector', 'pagerduty.incident.resolve', confirms);
    const replay = await trustedConnectorFact(raw({ at: new Date(Date.now() + 45 * 60_000).toISOString(), resource: 'arn:aws:x:::other' }), 'ae.connector', 'pagerduty.incident.resolve', confirms);
    expect(first && 'fact' in first && replay && 'fact' in replay).toBe(true);
    const [a, b] = [first, replay].map((o) => (o as { fact: { at: string } }).fact.at);
    expect(a).toBe(new Date(RECORD.publishedAt * 1000).toISOString());
    expect(b).toBe(a);
    expect(eventTriggerWindow(b)).toBe(eventTriggerWindow(a));
    // A fact the receiver published two hours ago is two hours old, whatever time a replay of it carries.
    const old = await trustedConnectorFact(raw(), 'ae.connector', 'pagerduty.incident.resolve', against({ ...RECORD, publishedAt: NOW_S - 7200 }).confirms);
    expect(eventAgeRefusal((old as { fact: { at: string } }).fact.at, 3600)).toBe('the event is older than the policy allows');
  });

  it('a team run on a confirmed fact is keyed by its record: two incidents in one window are two runs, a replay is the same run', async () => {
    const TEAM = `${APP}/channel/ops-team`;
    const keyOf = async (recordId: string, over: Record<string, unknown> = {}) => {
      const out = await trustedConnectorFact(raw({ fact: fact({ recordId }), ...over }), 'ae.connector', 'pagerduty.incident.resolve', against({ ...RECORD, factRecordId: recordId }).confirms);
      const f = (out as { fact: Parameters<typeof teamRunRef>[2] & { at: string } }).fact;
      return runNaturalKey('event-received', TEAM, { ruleEvent: teamRunRef('abcdef012345', eventTriggerWindow(f!.at)!, f) });
    };
    const first = await keyOf(INCIDENT);
    const second = await keyOf('PXYZ789');
    expect(first).toMatch(/^fact-abcdef012345-[a-f0-9]{12}-\d+$/);
    expect(second).not.toBe(first);
    // A replay put again later and under another resource is the run the first put started.
    expect(await keyOf(INCIDENT, { at: new Date(Date.now() + 45 * 60_000).toISOString(), resource: 'arn:aws:x:::other' })).toBe(first);
    // The record is the confirmed one: a fact claiming another record than its receipt starts nothing at all.
    const forged = await trustedConnectorFact(raw({ fact: fact({ recordId: 'PXYZ789' }) }), 'ae.connector', 'pagerduty.incident.resolve', against(RECORD).confirms);
    expect(forged && 'refused' in forged).toBe(true);
    // Without a fact the key is the rule's and the window's, as it always was.
    expect(runNaturalKey('event-received', TEAM, { ruleEvent: teamRunRef('abcdef012345', 7) })).toBe('rule-abcdef012345-7');
  });

  it('any other source is not a connector fact, and is left to its own checks', async () => {
    expect(await trustedConnectorFact(raw(), 'aws.cloudwatch', 'CloudWatch Alarm State Change', against(undefined).confirms)).toBeUndefined();
  });
});

describe('every connector fact\'s rule carries the references the router confirms', () => {
  it('a team conversation\'s rule and a watch rule on a connector fact each carry its connector, event id and record id', () => {
    const team = triggerTargetInput({ rule: 'abcdef012345', channelArn: `${APP}/channel/ops-team`, workflow: 'incident-triage', connector: true });
    const watch = watchTargetInput({ rule: 'abcdef012345', keyPath: CONNECTOR_FACT_KEY_PATH, connector: true });
    for (const input of [team, watch]) {
      expect(input.InputPathsMap).toMatchObject({ connectorId: '$.detail.connectorId', eventId: '$.detail.eventId', recordId: '$.detail.ref.recordId', person: '$.detail.admitted[0].personArn' });
      expect(input.InputTemplate).toContain('"fact":{"connectorId":<connectorId>,"eventId":<eventId>,"recordId":<recordId>,');
    }
    // Any other rule carries none.
    expect(triggerTargetInput({ rule: 'abcdef012345', channelArn: `${APP}/channel/ops-team`, workflow: 'incident-triage' }).InputTemplate).not.toContain('"fact"');
  });

  it('DENY: the trigger service refuses a connector fact\'s rule that mixes in another source, or reads its key anywhere but the record', () => {
    const api = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'event-triggers-api.ts'), 'utf8');
    expect(api.match(/if \(factRule && \(pattern as EventPattern\)\.source\.length !== 1\) return respond\(event, 400, CONNECTOR_FACT_SOURCE_ALONE\);/g)).toHaveLength(1);
    expect(api).toMatch(/if \(factRule && p\.source\.length !== 1\) return respond\(event, 400, CONNECTOR_FACT_SOURCE_ALONE\);/);
    expect(api).toMatch(/if \(factRule && !named && \(!byPattern \|\| usesKey\) && keyPath !== CONNECTOR_FACT_KEY_PATH\)/);
    expect(api).toMatch(/\.\.\.\(factRule \? \{ connector: true \} : \{\}\)/);
    expect(api).toMatch(/\.\.\.\(needsFact \|\| factRule \? \{ connector: true \} : \{\}\)/);
  });
});

describe('nothing opens a conversation from an unconfirmed fact', () => {
  it('DENY: a deploy-time opener cannot name the connector receiver\'s source', () => {
    expect(() => resolveEventOpeners({
      'test-incident': {
        classifications: ['premium'], initiation: 'system',
        openedBy: [{ source: 'ae.connector', detailType: 'pagerduty.incident.trigger', values: { forPerson: 'x' } }],
      } as never,
    })).toThrow(/the source ae\.connector is a connector fact, which reaches a conversation only through an attached trigger/);
  });
});

describe('the second layer: only a connector receiver puts a connector fact (synth)', () => {
  const ENV = { account: '111122223333', region: 'us-east-1' };

  it('the default bus denies ae.connector to every principal whose role is not a connector receiver\'s', () => {
    const stack = new cdk.Stack(new cdk.App(), 'S', { env: ENV });
    connectorFactPublishersOnly(stack);
    const policies = Object.values(Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; Properties: any }>)
      .filter((r) => r.Type === 'AWS::Events::EventBusPolicy');
    expect(policies).toHaveLength(1);
    const { Properties: p } = policies[0];
    expect(p.EventBusName).toBe('default');
    expect(p.Statement).toMatchObject({
      Effect: 'Deny', Principal: '*', Action: 'events:PutEvents',
      Condition: { StringEquals: { 'events:source': 'ae.connector' } },
    });
    // The receivers' path in this account, under whatever partition the stack is in.
    expect(JSON.stringify(p.Statement.Condition.ArnNotLike['aws:PrincipalArn'])).toContain(`:iam::111122223333:role${CONNECTOR_RECEIVER_ROLE_PATH}*`);
    expect(Object.keys(p.Statement.Condition)).toEqual(['StringEquals', 'ArnNotLike']);
    expect(p.StatementId).toBe(p.Statement.Sid);
  });

  it('the Connectors stack writes that statement, and creates its receiver\'s role at the receivers\' path', () => {
    const connectors = [{ id: 'pagerduty', vendor: 'pagerduty', subscribes: ['incident.trigger'], classification: 'standard', eventSource: 'aws.partner/pagerduty.com/example-oncall' }];
    const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors } });
    const stack = new ConnectorsStack(app, 'Connectors', {
      env: ENV, appInstanceArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/test', selfPoolId: 'us-east-1_Self',
      identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' }, offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
    });
    const res = Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; Properties: any }>;
    const receiver = Object.entries(res).find(([id, r]) => r.Type === 'AWS::IAM::Role' && id.startsWith('ConnectorEventReceiverRole'))![1];
    expect(receiver.Properties.Path).toBe(CONNECTOR_RECEIVER_ROLE_PATH);
    expect(Object.values(res).filter((r) => r.Type === 'AWS::Events::EventBusPolicy' && r.Properties.EventBusName === 'default')).toHaveLength(1);
    // No other role in the stack is at the receivers' path.
    expect(Object.values(res).filter((r) => r.Type === 'AWS::IAM::Role' && r.Properties.Path === CONNECTOR_RECEIVER_ROLE_PATH)).toHaveLength(1);
  });
});
