/**
 * A ROUTER READS ITS INTEGRATIONS FROM THE STACK THAT OWNS THEM (integrated edition PLAN, section 6.5).
 *
 * The router's own stack names no connector: the Connectors stack writes one parameter per classification and the router lays its
 * settings into its environment, where each reader already looks.
 *  - its own classification's parameter alone is read, at most once a minute;
 *  - the four settings alone are taken, each a string; anything else in the parameter is ignored;
 *  - an absent parameter clears them (an integration no longer declared stops at once);
 *  - DENY: one that cannot be read, asked again, keeps what was read last, and with nothing read yet leaves them unset, never a guess,
 *    and a run that could reach one is refused before anything is claimed so it is delivered again; a failed read is not asked
 *    again on every invocation;
 *  - a router with no classification reads nothing.
 */
import {
  ROUTER_INTEGRATIONS_RETRY_MS, ROUTER_INTEGRATIONS_TTL_MS, _resetRouterIntegrations, integrationsUnreadRefusal, loadRouterIntegrations, routerIntegrationsOf, routerIntegrationsParameter,
} from '../../lambda/src/lib/router/router-integrations';

const SENDERS = JSON.stringify({ pagerduty: { vendor: 'pagerduty', events: ['resolve'], function: 'ae-connector-sender-pagerduty:router' } });
const ssmAnswering = (answers: Array<string | Error>) => {
  const names: string[] = [];
  return {
    names,
    ssm: { send: async (cmd: { input: { Name?: string } }) => {
      names.push(String(cmd.input.Name));
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return { Parameter: { Value: a } };
    } } as never,
  };
};
const notFound = () => Object.assign(new Error('not found'), { name: 'ParameterNotFound' });

beforeEach(() => _resetRouterIntegrations());

it('reads its own classification\'s one parameter and lays the four settings into its environment', async () => {
  const s = ssmAnswering([JSON.stringify({ CONNECTOR_SENDERS: SENDERS, CONTACT_CENTER: '{"instanceArn":"x"}', OTHER: 'ignored', TWILIO_SMS: 7 })]);
  const env: Record<string, string | undefined> = { OTHER: 'kept', TWILIO_SMS: 'stale' };
  await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000);
  expect(s.names).toEqual(['/ae/router/premium/integrations']);
  expect(routerIntegrationsParameter('/ae', 'premium')).toBe('/ae/router/premium/integrations');
  expect(env).toEqual({ OTHER: 'kept', CONNECTOR_SENDERS: SENDERS, CONTACT_CENTER: '{"instanceArn":"x"}' });
});

it('reads again only after a minute', async () => {
  const s = ssmAnswering([JSON.stringify({ CONNECTOR_SENDERS: SENDERS }), JSON.stringify({})]);
  const env: Record<string, string | undefined> = {};
  await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000);
  await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000 + ROUTER_INTEGRATIONS_TTL_MS - 1);
  expect(s.names).toHaveLength(1);
  await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000 + ROUTER_INTEGRATIONS_TTL_MS);
  expect(s.names).toHaveLength(2);
  expect(env.CONNECTOR_SENDERS).toBeUndefined();
});

it('an absent parameter is no integration: every setting is cleared', async () => {
  const s = ssmAnswering([notFound()]);
  const env: Record<string, string | undefined> = { CONNECTOR_SENDERS: SENDERS, TWILIO_CALLS: '{}' };
  await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000);
  expect(env).toEqual({});
});

const throttled = () => Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
const noPause = async () => undefined;

it('DENY: a parameter that cannot be read keeps what was read last, and with nothing read leaves every setting unset', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const first = ssmAnswering([throttled(), throttled(), throttled()]);
  const env: Record<string, string | undefined> = { CONNECTOR_SENDERS: 'from a deploy that set it by hand' };
  expect(await loadRouterIntegrations(first.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000, noPause)).toBe('unread');
  expect(first.names).toHaveLength(3);
  expect(env).toEqual({});
  _resetRouterIntegrations();
  const s = ssmAnswering([JSON.stringify({ CONNECTOR_SENDERS: SENDERS }), throttled(), throttled(), throttled()]);
  expect(await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000, noPause)).toBe('read');
  expect(await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000 + ROUTER_INTEGRATIONS_TTL_MS, noPause)).toBe('kept');
  expect(env.CONNECTOR_SENDERS).toBe(SENDERS);
  jest.restoreAllMocks();
});

it('a read that failed but answers on its next ask within the invocation is a read', async () => {
  const s = ssmAnswering([throttled(), JSON.stringify({ CONNECTOR_SENDERS: SENDERS })]);
  const env: Record<string, string | undefined> = {};
  expect(await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000, noPause)).toBe('read');
  expect(env.CONNECTOR_SENDERS).toBe(SENDERS);
});

it('a failed read is not asked again on every invocation: it waits ROUTER_INTEGRATIONS_RETRY_MS', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const s = ssmAnswering([throttled(), throttled(), throttled(), JSON.stringify({ CONNECTOR_SENDERS: SENDERS })]);
  const env: Record<string, string | undefined> = {};
  await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000, noPause);
  expect(await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000 + ROUTER_INTEGRATIONS_RETRY_MS - 1, noPause)).toBe('unread');
  expect(s.names).toHaveLength(3);
  expect(await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: 'premium' }, env, 1_000 + ROUTER_INTEGRATIONS_RETRY_MS, noPause)).toBe('read');
  expect(s.names).toHaveLength(4);
  jest.restoreAllMocks();
});

it('DENY: with nothing read, an invocation that may run a workflow is refused before anything is claimed; the turn of a person goes on', () => {
  for (const kind of ['aeEvent', 'aeWatchEvent', 'aeRuleEvent', 'aeDeadline', 'aeTask', 'aeEventContinue', 'aeMeeting', 'aeAlarm']) {
    expect(integrationsUnreadRefusal('unread', { [kind]: {} })).toBe('integrations-unread');
    expect(integrationsUnreadRefusal('kept', { [kind]: {} })).toBeNull();
    expect(integrationsUnreadRefusal('read', { [kind]: {} })).toBeNull();
  }
  expect(integrationsUnreadRefusal('unread', { sessionState: {}, inputTranscript: 'hello' })).toBeNull();
  expect(integrationsUnreadRefusal('unread', { aeNotice: {} })).toBeNull();
});

it('a malformed parameter gives nothing, and a router with no classification reads nothing', async () => {
  expect(routerIntegrationsOf('not json')).toEqual({});
  expect(routerIntegrationsOf('["CONNECTOR_SENDERS"]')).toEqual({});
  const s = ssmAnswering([]);
  await loadRouterIntegrations(s.ssm, { ssmRoot: '/ae', classification: '' }, {}, 1_000);
  expect(s.names).toEqual([]);
});
