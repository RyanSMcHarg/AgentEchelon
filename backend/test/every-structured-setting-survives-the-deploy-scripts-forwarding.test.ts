/**
 * EVERY STRUCTURED SETTING IN deploy.config.json REACHES THE CDK APP AS DECLARED. The guarded deploy scripts forward an object or a
 * list of objects as `json64:<base64url JSON>` (`contextFlagsFromConfig`, scripts/lib/deploy-guards.cjs); a parser that read only
 * plain JSON passed every synth test, which hands it the object, and refused the first real deploy. Each parser here reads the
 * value exactly as the script forwards it.
 */
import { parseConversationTypesContext } from '../lib/config/deployment-conversation-types';
import { parseMembershipGroupsContext } from '../lib/config/deployment-membership-groups';
import { parseEventBusPublishers } from '../lib/stacks/agent-classification-common';
import { parseIssuersContext } from '../lib/config/issuers';
import { contextJson } from '../lib/config/context-json';
import { parseCapabilities } from '../lib/config/capabilities';
import { resolveDeploymentProfiles } from '../lib/config/profiles';
import { parseConnectorsContext } from '../lib/config/connectors';
import { parseMeetingRequests } from '../lib/config/meeting-requests';
import { parseContextFeeds } from '../lib/config/context-feeds';
import { parsePstnAudio } from '../lib/config/pstn-audio';
import { SYNTH_PSTN_AUDIO } from '../lib/docs/api-contract';
import { parseWorkflowFunctions } from '../lib/config/workflow-functions';
import { widgetConsentOf } from '../lib/stacks/conversations-stack';
import * as fs from 'fs';
import * as path from 'path';
import { serviceTeamDeployFragment } from '../../demo/portable-assistants/service-team';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextFlagsFromConfig } = require('../scripts/lib/deploy-guards.cjs') as { contextFlagsFromConfig: (c: unknown) => string[] };

/** The value `--context <key>=...` carries for one setting, as the deploy script writes it. */
const forwarded = (key: string, value: unknown): string => {
  const flags = contextFlagsFromConfig({ [key]: value });
  const flag = flags[flags.indexOf('--context') + 1];
  expect(flag.startsWith(`${key}=`)).toBe(true);
  return flag.slice(key.length + 1);
};

describe('a structured setting reaches the app as declared', () => {
  const { conversationTypes, membershipGroups } = serviceTeamDeployFragment();

  it('conversationTypes', () => {
    expect(forwarded('conversationTypes', conversationTypes)).toMatch(/^json64:/);
    expect(parseConversationTypesContext(forwarded('conversationTypes', conversationTypes))).toEqual(conversationTypes);
  });

  it('membershipGroups', () => {
    expect(parseMembershipGroupsContext(forwarded('membershipGroups', membershipGroups))).toEqual(membershipGroups);
  });

  it('eventBusPublishers', () => {
    // No own bus is declared here, so the map is empty; read as plain JSON, its forwarded form threw before any key was checked.
    expect(forwarded('eventBusPublishers', {})).toMatch(/^json64:/);
    expect(parseEventBusPublishers(forwarded('eventBusPublishers', {}))).toEqual({});
  });

  it('issuers', () => {
    const issuers = [{ id: 'deployment', kind: 'cognito-pool', pool: 'self' }];
    expect(parseIssuersContext(forwarded('issuers', issuers))).toEqual(issuers);
  });

  it('meetingRequests', () => {
    const declared = { owner: 'person-1', connector: 'google-calendar', timeZone: 'America/Los_Angeles', hours: { start: '09:00', end: '17:00' } };
    expect(forwarded('meetingRequests', declared)).toMatch(/^json64:/);
    expect(parseMeetingRequests(forwarded('meetingRequests', declared))).toEqual(declared);
  });

  it('pstnAudio', () => {
    expect(forwarded('pstnAudio', SYNTH_PSTN_AUDIO)).toMatch(/^json64:/);
    expect(parsePstnAudio(forwarded('pstnAudio', SYNTH_PSTN_AUDIO))).toEqual(SYNTH_PSTN_AUDIO);
  });

  it('contextFeeds', () => {
    const feeds = [{
      id: 'blog', label: 'Blog', table: 'Posts',
      streamArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/Posts/stream/2026-01-01T00:00:00.000',
      fields: { id: 'slug', title: 'title', body: 'content' },
      rules: [{ classification: 'guest', where: { status: ['published'] } }],
    }];
    expect(parseContextFeeds(forwarded('contextFeeds', feeds), ['guest'])).toEqual(feeds);
  });

  it('workflowFunctions', () => {
    const declared = { 'check-job-description': { arn: 'arn:aws:lambda:us-east-1:123456789012:function:check', classifications: ['standard'], answer: { valid: { type: 'boolean' } } } };
    expect(forwarded('workflowFunctions', declared)).toMatch(/^json64:/);
    expect(parseWorkflowFunctions(forwarded('workflowFunctions', declared))).toEqual(declared);
  });

  it('widgetPhoneConsent: the registration writer is told the version and routes the widget offers', () => {
    // The widget build reads the object from deploy.config.json itself, so a writer that dropped the forwarded form read "no consent"
    // while the widget offered one, and refused every registration that carried it.
    const consent = { version: 'v1', channels: [{ route: 'sms', text: { en: 'Text me.' } }, { route: 'call', text: { en: 'Call me.' } }] };
    expect(widgetConsentOf(forwarded('widgetPhoneConsent', consent))).toEqual({ routes: ['sms', 'call'], version: 'v1' });
  });

  it('capabilities, profiles and connectors', () => {
    expect(parseCapabilities(forwarded('capabilities', ['chat', 'admin']))).toEqual(expect.arrayContaining(['chat', 'admin']));
    expect(resolveDeploymentProfiles(forwarded('profiles', ['basic', 'standard'])).classifications.map((c: { value: string }) => c.value)).toEqual(expect.arrayContaining(['basic', 'standard']));
    const connectors = [{ id: 'twilio', kind: 'twilio' }];
    expect(parseConnectorsContext(forwarded('connectors', connectors))).toEqual(connectors);
  });

  it('the shared reader takes the object, its plain JSON and its forwarded form alike', () => {
    const value = { a: [1, { b: 'c' }] };
    expect(contextJson(value)).toEqual(value);
    expect(contextJson(JSON.stringify(value))).toEqual(value);
    expect(contextJson(forwarded('x', value))).toEqual(value);
  });
});

/**
 * A NEW STRUCTURED SETTING IS NOT MISSED. Each one the example declares as an object or a list (its value, or its `_<key>Example`)
 * names a case above, so its parser is run on the forwarded form before its first deploy. Three were missed before this list existed.
 */
describe('every structured setting the example declares has a case here', () => {
  const COVERED = ['capabilities', 'profiles', 'connectors', 'issuers', 'conversationTypes', 'membershipGroups', 'eventBusPublishers',
    'meetingRequests', 'contextFeeds', 'widgetPhoneConsent', 'workflowFunctions', 'pstnAudio'];
  // Read by the widget's build from deploy.config.json itself (scripts/lib/widget-declarations.cjs), never by the CDK app.
  const NOT_READ_BY_THE_APP = ['widgetConversationCategories', 'widgetGuestNotice'];

  it('names each one', () => {
    const example = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'deploy.config.example.json'), 'utf8')) as Record<string, unknown>;
    const structured = Object.keys(example).filter((k) => !k.startsWith('_')).filter((k) => {
      const v = example[k] !== '' && example[k] !== undefined ? example[k] : example[`_${k}Example`];
      return v !== null && typeof v === 'object';
    });
    expect(structured.length).toBeGreaterThan(5);
    expect(structured.filter((k) => !COVERED.includes(k) && !NOT_READ_BY_THE_APP.includes(k))).toEqual([]);
  });
});
