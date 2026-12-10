/**
 * A SERVICE EVENT REACHES ONLY FROM THE DEPLOYMENT'S OWN SERVICE BUS (`ownEventBuses`, DESIGN-EVENT-TARGETS section 4).
 *
 * What it proves:
 *  - the bus's policy, synthesized: its declared publishers may put `ae.service`; every other principal and every other source
 *    is denied to all; with no publisher declared, every put is denied; and rule writes under the instance's trigger prefix are
 *    denied to every principal but the trigger service's role;
 *  - DENY: an undeclared principal's put is refused by the policy's shape, which names the publishers by ARN, never a tag;
 *  - DENY: an `ae.service` event on the default bus opens nothing: the `service-visit` opener's rule listens on the service bus
 *    alone, and an opener of `ae.service` on any other bus never synthesizes;
 *  - the trigger service writes a visit's watch rule on the service bus and removes it from there, is granted rule writes on
 *    that bus's watch rules alone (tagged with the bus's source), and refuses an own bus's source as a team conversation trigger;
 *  - the router reads a service event's watch binding from the rule on the service bus, and from no other bus;
 *  - the publishers are refused at synth when they name no own bus, or are not an IAM role or user ARN.
 */
const mockRequireAdmin = jest.fn();
const mockChimeSend = jest.fn();
jest.mock('../../lambda/src/lib/auth', () => ({ requireAdmin: (...a: unknown[]) => mockRequireAdmin(...a) }));
jest.mock('../../lib/profile-registry', () => ({ ...jest.requireActual('../../lib/profile-registry'), loadProfileRegistry: jest.fn(async () => undefined) }));
jest.mock('../../lambda/src/lib/chime/clients', () => ({ chimeMessagingClient: () => ({ send: (...a: unknown[]) => mockChimeSend(...a) }) }));
jest.mock('../../lambda/src/lib/event-policy', () => {
  const actual = jest.requireActual('../../lambda/src/lib/event-policy');
  return { ...actual, readEventPolicy: async () => ({ ...actual.DEV_EVENT_POLICY, enabled: true, allowedEventTypes: [{ source: 'ae.service', detailType: 'visit.arrived' }, { source: 'ae.ops', detailType: 'Incident updated' }] }) };
});

import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import { ownEventBuses, ownBusesOf, ownBusNamesBeside, ownBusesInUse, resolveEventOpeners, watchedKindSources } from '../../lib/config/event-openers';
import { MessagingStack } from '../../lib/stacks/messaging-stack';
import { wireEventOpenedConversations } from '../../lib/constructs/event-opened-conversations';
import {
  OWN_BUS_TRIGGER_RULE_WRITES, STACK_PREFIX, routerRoleName, adminNoticeBusName, createOwnEventBus, eventTriggersRoleName, ownEventBusName, processEventBusName, parseEventBusPublishers,
} from '../../lib/stacks/agent-classification-common';
import { adminServicesOnLiteralsTemplate } from '../helpers/synth';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';
import { SERVICE_EVENT_SOURCE } from '../../../demo/field-service/deployment-config';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const ACCOUNT = '123456789012';
const env = { account: ACCOUNT, region: 'us-east-1' };
const BUS = ownEventBusName('service');
const SCHEDULER = `arn:aws:iam::${ACCOUNT}:role/scheduling-system`;
const list = (v: unknown): string[] => (Array.isArray(v) ? v : [v]) as string[];

function busPolicy(publishers: string[]): Array<Record<string, any>> {
  const stack = new cdk.Stack(new cdk.App(), 'Messaging', { env });
  createOwnEventBus(stack, 'service', publishers);
  const t = Template.fromStack(stack);
  expect(Object.values(t.findResources('AWS::Events::EventBus')).map((b: any) => b.Properties.Name)).toEqual([BUS]);
  return Object.values(t.findResources('AWS::Events::EventBusPolicy')).map((p: any) => p.Properties.Statement);
}

describe('the service bus\'s policy (synth)', () => {
  const statements = busPolicy([SCHEDULER]);
  const sid = (s: string) => statements.find((x) => x.Sid === `cdk-${s}` || x.Sid === s)!;

  it('is the instance\'s own bus, named by its prefix, and functions are told that name', () => {
    expect(BUS).toBe(`${STACK_PREFIX}-service`);
    expect(ownBusNamesBeside(processEventBusName())).toEqual({ service: BUS });
    expect(ownBusNamesBeside(undefined)).toEqual({});
    expect(ownBusNamesBeside('elsewhere')).toEqual({});
    expect(ownEventBuses().service.sources).toEqual([SERVICE_EVENT_SOURCE]);
  });

  it('admits each declared publisher\'s put of the bus\'s own source, by its exact ARN', () => {
    const allow = sid('DeclaredPublishersPutItsSources');
    expect(allow).toMatchObject({
      Effect: 'Allow', Action: 'events:PutEvents',
      Condition: { StringEquals: { 'events:source': [SERVICE_EVENT_SOURCE] }, ArnEquals: { 'aws:PrincipalArn': [SCHEDULER] } },
    });
  });

  it('names no publisher as a principal, so a publisher a later stack creates (a router\'s workflows role) never fails this deploy', () => {
    // EventBridge refuses a bus policy whose principal names a role that does not exist yet; the publisher's account is the principal.
    const allow = sid('DeclaredPublishersPutItsSources');
    expect(JSON.stringify(allow.Principal)).not.toContain(':role/');
    expect(JSON.stringify(allow.Principal)).toContain(SCHEDULER.split(':')[4]);
  });

  it('DENY: an undeclared principal\'s put is refused: every principal but the declared ones, by ARN', () => {
    const deny = sid('NoOtherPrincipalPuts');
    expect(deny).toMatchObject({ Effect: 'Deny', Action: 'events:PutEvents' });
    expect([{ AWS: '*' }, '*']).toContainEqual(deny.Principal);
    expect(deny.Condition).toEqual({ ArnNotEquals: { 'aws:PrincipalArn': [SCHEDULER] } });
  });

  it('DENY: every other source is denied to all, the declared publishers included', () => {
    expect(sid('NoOtherSource')).toMatchObject({ Effect: 'Deny', Action: 'events:PutEvents', Condition: { StringNotEquals: { 'events:source': [SERVICE_EVENT_SOURCE] } } });
  });

  it('DENY: with no publisher declared, every put is denied and none is allowed', () => {
    const none = busPolicy([]);
    expect(none.some((s) => s.Effect === 'Allow')).toBe(false);
    const deny = none.find((s) => /NoOtherPrincipalPuts/.test(s.Sid))!;
    expect(deny).toMatchObject({ Effect: 'Deny', Action: 'events:PutEvents' });
    expect(deny.Condition).toBeUndefined();
  });

  it('DENY: rule and target writes on every rule of the bus are denied to every principal but the trigger service\'s role and the deploy', () => {
    const s = sid('OnlyTheTriggerServiceWritesTriggerRules');
    expect(list(s.Action).sort()).toEqual([...OWN_BUS_TRIGGER_RULE_WRITES].sort());
    // NAMED BY THE BUS ALONE: EventBridge refuses a bus policy whose rule ARN carries a name prefix.
    expect(s.Resource).toBe(`arn:aws:events:us-east-1:${ACCOUNT}:rule/${BUS}/*`);
    const exempt = list(s.Condition.ArnNotEquals['aws:PrincipalArn']);
    expect(exempt).toHaveLength(2);
    expect(exempt[0]).toBe(`arn:aws:iam::${ACCOUNT}:role/${eventTriggersRoleName()}`);
    // THE DEPLOY'S OWN ROLE, RESOLVED BY CLOUDFORMATION: a policy compares the ARN literally, so a template placeholder left in
    // a plain string never matches and the deploy is denied its own rules.
    expect(exempt[1]).toEqual({ 'Fn::Sub': expect.stringContaining('cfn-exec-role') });
    expect(JSON.stringify(statements.map((st) => st.Condition)).replace(/{"Fn::Sub":"[^"]*"}/g, '')).not.toContain('${AWS::');
  });

  it('DENY: no condition reads a tag a person\'s credentials could carry', () => {
    expect(JSON.stringify(statements.map((s) => s.Condition))).not.toMatch(/aws:PrincipalTag|aws:ResourceTag|aws:RequestTag|ArnLike/);
  });

  it('DENY: publishers that name no own bus, a wildcard, or anything but a role or user ARN are refused at synth', () => {
    expect(parseEventBusPublishers('{"service":["' + SCHEDULER + '"]}')).toEqual({ service: [SCHEDULER] });
    expect(parseEventBusPublishers(undefined)).toEqual({});
    expect(parseEventBusPublishers({ service: [] })).toEqual({});
    expect(() => parseEventBusPublishers({ billing: [SCHEDULER] })).toThrow(/names no own bus/);
    expect(() => parseEventBusPublishers({ service: [`arn:aws:iam::${ACCOUNT}:role/*`] })).toThrow(/not an IAM role or user ARN/);
    expect(() => parseEventBusPublishers({ service: ['*'] })).toThrow(/not an IAM role or user ARN/);
    expect(() => parseEventBusPublishers({ service: [`arn:aws:sts::${ACCOUNT}:assumed-role/x/y`] })).toThrow(/not an IAM role or user ARN/);
    // A router puts from its workflows role alone: its turn or notices role listed would be admitted for a put it never makes.
    for (const fn of [undefined, 'notices'] as const) {
      expect(() => parseEventBusPublishers({ service: [`arn:aws:iam::${ACCOUNT}:role/${routerRoleName('shared', fn)}`] })).toThrow(/router-shared-workflows/);
    }
    expect(parseEventBusPublishers({ service: [`arn:aws:iam::${ACCOUNT}:role/${routerRoleName('shared', 'workflows')}`] })).toEqual({ service: [`arn:aws:iam::${ACCOUNT}:role/${routerRoleName('shared', 'workflows')}`] });
  });
});

describe('DENY: an ae.service event on the default bus opens nothing', () => {
  function synthAt(classification: string): Template {
    const stack = new cdk.Stack(new cdk.App(), `Assistants-${classification}`, { env });
    const role = new iam.Role(stack, 'CreatorRole', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    const creator = new lambda.Function(stack, 'TypedConversationFromEvent', { runtime: lambda.Runtime.NODEJS_20_X, handler: 'index.handler', code: lambda.Code.fromInline('exports.handler=async()=>({})'), role });
    wireEventOpenedConversations(stack, { classification, creator, creatorRole: role });
    return Template.fromStack(stack);
  }

  it('the visit\'s opener names the service bus, and an ae:service opener\'s rule listens on that bus, never the default', () => {
    expect(CONVERSATION_TYPES['service-visit'].openedBy!.map((o) => o.eventBus)).toEqual(['ae:service']);
    // A STAND-IN TYPE AT A SHIPPED CLASSIFICATION, so the construct synthesizes on a bare stack with the shipped registry.
    const types = CONVERSATION_TYPES as Record<string, unknown>;
    types['test-own-bus'] = { classifications: ['premium'], initiation: 'alert', standalone: true, openedBy: [{ eventBus: 'ae:service', source: SERVICE_EVENT_SOURCE, detailType: 'visit.test', values: { forPerson: 'x' } }] };
    try {
      const rules = Object.values(synthAt('premium').findResources('AWS::Events::Rule')) as Array<{ Properties: Record<string, any> }>;
      const service = rules.filter((r) => list(r.Properties.EventPattern?.source).includes(SERVICE_EVENT_SOURCE));
      expect(service).toHaveLength(1);
      expect(service[0].Properties.EventBusName).toBe(BUS);
    } finally {
      delete types['test-own-bus'];
    }
  });

  it('a kind of ae.service belongs to ae.service on the service bus', () => {
    expect(watchedKindSources(CONVERSATION_TYPES).get('service-visit')).toBe(`ae:service|${SERVICE_EVENT_SOURCE}`);
  });

  it.each([
    ['on the default bus', undefined],
    ['on a bus named outright', 'my-bus'],
  ])('an opener of ae.service %s never synthesizes', (_l, eventBus) => {
    const types = { t: { classifications: ['shared'], initiation: 'alert', standalone: true, openedBy: [{ ...(eventBus ? { eventBus } : {}), source: SERVICE_EVENT_SOURCE, detailType: 'visit.assigned', values: { forPerson: 'x' } }] } };
    expect(() => resolveEventOpeners({ ...CONVERSATION_TYPES, ...types })).toThrow(/carried by the own bus ae:service alone/);
  });

  it("an own bus is declared by the opener that names it; the process bus's name, and a source another bus carries, never synthesize", () => {
    const opener = (eventBus: string, source: string) => ({ t: { classifications: ['shared'], initiation: 'alert', standalone: true, openedBy: [{ eventBus, source, detailType: 'd', values: { forPerson: 'x' } }] } });
    expect(() => resolveEventOpeners({ ...CONVERSATION_TYPES, ...opener('ae:billing', 'ae.billing') })).not.toThrow();
    expect(ownBusesOf({ ...CONVERSATION_TYPES, ...opener('ae:billing', 'ae.billing') })).toEqual({ billing: { sources: ['ae.billing'] }, service: { sources: ['ae.service'] } });
    expect(() => resolveEventOpeners(opener('ae:process', 'ae.billing'))).toThrow(/is not an own bus's name/);
    // THE PLATFORM'S OPS SOURCE IS OPENED FROM THE DEFAULT BUS, so naming it on the service bus refuses the ops type's own opener.
    expect(() => resolveEventOpeners({ ...CONVERSATION_TYPES, ...opener('ae:service', 'ae.ops') })).toThrow(/carried by the own bus ae:service alone/);
  });
});

describe('the trigger service, on the service bus', () => {
  const ebSend = jest.spyOn(EventBridgeClient.prototype, 'send') as unknown as jest.Mock;
  let handler: (e: APIGatewayProxyEvent) => Promise<{ statusCode: number; body: string }>;
  let watchRuleBusOf: (source: string, buses?: Record<string, string>) => string | undefined | null;

  beforeAll(async () => {
    process.env.APP_INSTANCE_ARN = `arn:aws:chime:us-east-1:${ACCOUNT}:app-instance/i`;
    process.env.EVENT_TRIGGER_RULE_PREFIX = `${STACK_PREFIX}-`;
    process.env.AE_INSTANCE_NAME = 'dev';
    process.env.PROCESS_EVENT_BUS = processEventBusName();
    process.env.EVENT_TRIGGER_RELAY_NAME_PATTERN = `${STACK_PREFIX}Assistants-{classification}-EventTriggerRelay`;
    ({ handler, watchRuleBusOf } = await import('../../lambda/src/event-triggers-api'));
  });
  beforeEach(() => {
    ebSend.mockReset();
    mockRequireAdmin.mockResolvedValue({ claims: { actor: 'admin-1' } });
    mockChimeSend.mockResolvedValue({});
  });

  const call = (route: string, path: Record<string, string>, body?: unknown) => handler({
    httpMethod: 'POST', resource: route, headers: {}, pathParameters: path, requestContext: { accountId: ACCOUNT },
    body: body === undefined ? undefined : JSON.stringify(body),
  } as unknown as APIGatewayProxyEvent);

  it('chooses the bus by the source alone: the service bus for ae.service, the default for any other, none where it is not told', () => {
    expect(watchRuleBusOf(SERVICE_EVENT_SOURCE)).toBe(BUS);
    expect(watchRuleBusOf('ae.ops')).toBeUndefined();
    expect(watchRuleBusOf(SERVICE_EVENT_SOURCE, {})).toBeNull();
  });

  it('writes a visit\'s watch rule and its target on the service bus, tagged with its source', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    ebSend.mockImplementation(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      if (cmd.constructor.name === 'ListRulesCommand') return { Rules: [] };
      if (cmd.constructor.name === 'PutRuleCommand') return { RuleArn: `arn:aws:events:us-east-1:${ACCOUNT}:rule/${BUS}/${cmd.input.Name}` };
      return {};
    });
    const res = await call('/admin/event-triggers/{typeKey}/{classification}', { typeKey: 'service-visit', classification: 'shared' }, {
      workflow: 'visit-arrived', target: 'watched', kind: 'service-visit', keyPath: '$.detail.visitId', platformEvent: { source: SERVICE_EVENT_SOURCE, detailType: 'visit.arrived' },
    });
    expect(res.statusCode).toBe(200);
    const put = sent.find((s) => s.name === 'PutRuleCommand')!;
    const targets = sent.find((s) => s.name === 'PutTargetsCommand')!;
    expect(put.input.EventBusName).toBe(BUS);
    expect(targets.input.EventBusName).toBe(BUS);
    expect(JSON.parse(put.input.EventPattern)).toEqual({ source: [SERVICE_EVENT_SOURCE], 'detail-type': ['visit.arrived'], detail: { instance: ['dev'] } });
    expect(put.input.Tags).toContainEqual({ Key: 'source', Value: SERVICE_EVENT_SOURCE });
    expect(put.input.Name).toMatch(new RegExp(`^${STACK_PREFIX}-shared-watch-[a-f0-9]{12}$`));
  });

  it('removes a visit\'s watch rule from the service bus', async () => {
    const deleted: Array<string | undefined> = [];
    ebSend.mockImplementation(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
      switch (cmd.constructor.name) {
        case 'DescribeRuleCommand':
          return cmd.input.EventBusName === BUS ? { Arn: `arn:aws:events:us-east-1:${ACCOUNT}:rule/${BUS}/r`, EventPattern: '{}' } : Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
        case 'ListTagsForResourceCommand': return { Tags: [{ Key: 'conversation-type', Value: 'service-visit' }, { Key: 'classification', Value: 'shared' }, { Key: 'workflow', Value: 'visit-arrived' }, { Key: 'watch-kind', Value: 'service-visit' }] };
        case 'ListTargetsByRuleCommand': return { Targets: [] };
        case 'RemoveTargetsCommand': return cmd.input.EventBusName === BUS ? { FailedEntryCount: 0 } : Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
        case 'DeleteRuleCommand': deleted.push(cmd.input.EventBusName); return {};
        default: throw new Error(`unexpected ${cmd.constructor.name}`);
      }
    });
    const res = await call('/admin/event-triggers/{typeKey}/{classification}/{ruleId}/remove', { typeKey: 'service-visit', classification: 'shared', ruleId: 'abcdef012345' });
    expect(res.statusCode).toBe(200);
    expect(deleted).toContain(BUS);
  });

  it('DENY: an ae.service trigger for a team conversation is refused rather than written where the source never arrives', async () => {
    ebSend.mockResolvedValue({});
    const res = await call('/admin/event-triggers/{typeKey}/{classification}', { typeKey: 'ops-team', classification: 'premium' }, {
      workflow: 'w', platformEvent: { source: SERVICE_EVENT_SOURCE, detailType: 'visit.arrived' },
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('OWN_BUS_SOURCE');
    expect(ebSend).not.toHaveBeenCalled();
  });

  it('DENY: a kind of the service bus is refused for another source, so no other source reaches a visit', async () => {
    ebSend.mockResolvedValue({ Rules: [] });
    const res = await call('/admin/event-triggers/{typeKey}/{classification}', { typeKey: 'service-visit', classification: 'shared' }, {
      workflow: 'w', target: 'watched', kind: 'service-visit', keyPath: '$.detail.visitId', platformEvent: { source: 'ae.ops', detailType: 'Incident updated' },
    });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('KIND_OF_ANOTHER_SOURCE');
    expect(ebSend.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name)).not.toContain('PutRuleCommand');
  });
});

describe('an own bus stands only where a declared opener names it (`ownBusesInUse`)', () => {
  it('stands the service bus where a classification an ae:service opener is built at is declared, and none otherwise', () => {
    const atService = resolveEventOpeners(CONVERSATION_TYPES).filter((o) => o.opener.eventBus === 'ae:service').map((o) => o.classification);
    expect(atService.length).toBeGreaterThan(0);
    expect(ownBusesInUse(CONVERSATION_TYPES, atService)).toEqual(['service']);
    expect(ownBusesInUse(CONVERSATION_TYPES, ['basic', 'standard', 'premium'])).toEqual([]);
    expect(ownBusesInUse(CONVERSATION_TYPES, [])).toEqual([]);
  });

  it('builds no own bus, and no own-bus grant on the trigger service, where none is in use', () => {
    const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const messaging = new MessagingStack(app, 'Messaging', { env: { account: ACCOUNT, region: 'us-east-1' }, appInstanceName: 'test' });
    expect(Object.keys(Template.fromStack(messaging).findResources('AWS::Events::EventBus')).filter((id) => id.startsWith('OwnEventBus'))).toEqual([]);
  });
});

describe('the trigger service\'s grants on the service bus (synth)', () => {
  const tpl = adminServicesOnLiteralsTemplate();
  // A role's managed policies grant as its inline ones do (the notice switch is one), so both are read.
  const statements = [...Object.values(tpl.findResources('AWS::IAM::Policy')), ...Object.values(tpl.findResources('AWS::IAM::ManagedPolicy'))]
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement as Array<Record<string, any>>);
  const onBus = statements.filter((s) => list(s.Resource).some((r) => typeof r === 'string' && r.includes(`:rule/${BUS}/`)));

  it('writes, tags, targets, reads and removes only this instance\'s watch rules on that bus', () => {
    expect(onBus.length).toBeGreaterThan(0);
    for (const s of onBus) {
      for (const r of list(s.Resource).filter((x) => typeof x === 'string' && x.includes(`:rule/${BUS}/`))) {
        expect(r).toMatch(new RegExp(`:rule/${BUS}/${STACK_PREFIX}-\\*-watch-\\*$`));
      }
    }
  });

  it('writes or tags a rule there only when it is tagged with a source the bus carries', () => {
    const writes = onBus.filter((s) => list(s.Action).some((a) => a === 'events:PutRule' || a === 'events:TagResource'));
    expect(writes).toHaveLength(1);
    expect(writes[0].Condition).toEqual({ StringEquals: { 'aws:RequestTag/source': [SERVICE_EVENT_SOURCE] } });
  });

  it('DENY: no grant names another custom bus\'s rules, or every bus\'s', () => {
    // The one exception is the notice switch (DESIGN-EVENT-TARGETS 13.2): enable and disable alone, on the admin notice bus's
    // operational rules, which a deploy writes and the trigger service only switches.
    const isSwitch = (s: Record<string, any>): boolean => s.Sid === 'SwitchOperationalNotices';
    const switches = statements.filter(isSwitch);
    expect(switches).toHaveLength(1);
    expect(list(switches[0].Action).sort()).toEqual(['events:DisableRule', 'events:EnableRule']);
    for (const r of list(switches[0].Resource)) expect(r).toMatch(new RegExp(`:rule/${adminNoticeBusName()}/${STACK_PREFIX}-admin-notice-`));
    const ruleResources = statements.filter((s) => !isSwitch(s)).flatMap((s) => list(s.Resource)).filter((r) => typeof r === 'string' && /:rule\/[^*]+\//.test(r));
    for (const r of ruleResources) expect(r).toMatch(new RegExp(`:rule/(${BUS}|${STACK_PREFIX}-process)/`));
  });
});

describe('the router reads a service event\'s binding from the service bus alone', () => {
  const ebSend = jest.spyOn(EventBridgeClient.prototype, 'send') as unknown as jest.Mock;
  it('asks for the rule\'s tags under the service bus\'s ARN', async () => {
    process.env.WATCH_RULE_ARN_PREFIX = `arn:aws:events:us-east-1:${ACCOUNT}:rule/${STACK_PREFIX}-shared-watch-`;
    process.env.PROCESS_EVENT_BUS = processEventBusName();
    const asked: string[] = [];
    ebSend.mockImplementation(async (cmd: { input: { ResourceARN: string } }) => { asked.push(cmd.input.ResourceARN); return { Tags: [] }; });
    const { watchBindingOf } = await import('../../lambda/src/lib/router/watch-events');
    await watchBindingOf('abcdef012345', SERVICE_EVENT_SOURCE);
    await watchBindingOf('0123456789ab', 'ae.ops');
    expect(asked).toEqual([
      `arn:aws:events:us-east-1:${ACCOUNT}:rule/${BUS}/${STACK_PREFIX}-shared-watch-abcdef012345`,
      `arn:aws:events:us-east-1:${ACCOUNT}:rule/${STACK_PREFIX}-shared-watch-0123456789ab`,
    ]);
  });

  it('DENY: a service event whose bus the router is not told reads no rule at all', async () => {
    delete process.env.PROCESS_EVENT_BUS;
    ebSend.mockReset();
    const { watchBindingOf } = await import('../../lambda/src/lib/router/watch-events');
    expect(await watchBindingOf('fedcba987654', SERVICE_EVENT_SOURCE)).toBeNull();
    expect(ebSend).not.toHaveBeenCalled();
  });
});
