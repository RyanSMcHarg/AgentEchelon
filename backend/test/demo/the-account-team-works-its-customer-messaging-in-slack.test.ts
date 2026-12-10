/**
 * THE ACCOUNT TEAM WORKS ITS CUSTOMER MESSAGING IN SLACK (integrated edition PLAN, "Where a participant still leaves Slack", item 6).
 *
 * The edition's slack connector binds its customer messaging type (`integrated-customer-messaging`, the platform's `customer-messaging`
 * with this edition's account groups, PLAN.md section 5.2) beside its service team's two: each incident's
 * customer messaging gets its own private channel the platform's app creates (`cust-<short id>`), its members the conversation's
 * linked members alone (the membership mirror), and Maria Santos's notice approvals are cards that open a Slack modal.
 *
 * Checked here, against the shipped type and the edition's declarations:
 *  - the binding passes the connector rules, once per type, each created channel named from declared fields alone;
 *  - the type serves the connector's one classification, so its channel's watch is the connector's own key family at that
 *    classification (`watch#slack#premium#<connector>#<team>#<channel>`) and no other classification's vend reaches it;
 *  - the type's people and its lead come from membership groups that require that classification;
 *  - the type's assistants each have their own Slack app in the edition, so each speaks there as itself;
 *  - DENY: a connector of a classification the type does not serve is refused the binding at synth, a conversation binds only to a
 *    connector of its own classification, and a type is bound once.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { connectorErrors } from '../../lib/config/connectors';
import { connectorContextOf } from '../../lib/constructs/connectors';
import { installDeploymentConversationTypes } from '../../lib/config/conversation-types';
import { EVERY_EDITION_CONVERSATION_TYPES, INTEGRATED_SERVICE_TEAM as I } from '../../../demo/portable-assistants/service-team';
import { integratedDeployFragment } from '../../../demo/portable-assistants/integrated/deployment-config';
import { surfaceWatchKey } from '../../lambda/src/lib/connectors/slack-keys';
import { mirrorDeps } from '../../lambda/src/lib/client-surface/mirror-on-delivery';

const ROOT = join(__dirname, '..', '..', '..');
const example = JSON.parse(readFileSync(join(ROOT, 'demo', 'portable-assistants', 'integrated', 'connectors.example.json'), 'utf8')) as { connectors: Array<Record<string, any>> };
const slack = example.connectors.find((c) => c.vendor === 'slack')!;
// THE DEPLOYER'S IDS, filled in as a copy of the example is.
const filled = () => {
  const s = JSON.parse(JSON.stringify(slack));
  s.slack.teamIds = ['T0STRATUM'];
  s.slack.appIds = ['A0OPS', 'A0ADVISOR', 'A0PLATFORM'];
  s.slack.assistants = { 'ops-premium': 'A0OPS', advisor: 'A0ADVISOR' };
  s.slack.platformAppId = 'A0PLATFORM';
  s.slack.channels = s.slack.channels.map((b: Record<string, unknown>) => (b.channelId ? { ...b, channelId: 'G0CHECKOUT' } : b));
  s.slack.signIn = { redirectUri: 'https://chat.example.com/connectors/link' };
  return s;
};
beforeAll(() => installDeploymentConversationTypes(EVERY_EDITION_CONVERSATION_TYPES));
const ctx = connectorContextOf({ entries: [{ id: 'deployment', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] } as never }] });

describe('the account team\'s customer messaging is bound to Slack', () => {
  const binding = slack.slack.channels.find((b: { conversationType: string }) => b.conversationType === I.messagingType);
  const type = EVERY_EDITION_CONVERSATION_TYPES[I.messagingType];

  it('each customer messaging conversation gets its own private channel, named from declared fields alone', () => {
    expect(binding).toEqual({ conversationType: I.messagingType, create: { prefix: 'cust' } });
    expect(connectorErrors([filled()], ctx, ['connectors', 'notifications'])).toEqual([]);
  });

  it('the type serves the connector\'s one classification, so its channel\'s watch is the connector\'s own key at that classification', () => {
    expect(slack.slack.classification).toBe('premium');
    expect(type.classifications).toEqual(['premium']);
    expect(surfaceWatchKey('slack', slack.slack.classification, slack.id, 'T0STRATUM', 'G0CUST')).toBe('watch#slack#premium#slack#T0STRATUM#G0CUST');
  });

  it('its people and its lead come from membership groups that require that classification', () => {
    const groups = integratedDeployFragment().membershipGroups;
    expect(type.membershipSource).toEqual({ group: I.accountGroup });
    expect(groups[I.accountGroup]).toBe('premium');
    const lead = type.participants?.participantRoles?.['lead:accounts'];
    expect(lead?.from).toEqual([{ group: I.accountLeadGroup }]);
    expect(groups[I.accountLeadGroup]).toBe('premium');
    expect(type.admitsIssuers).toEqual(I.issuers);
  });

  it('each of its assistants has its own Slack app in the edition, so each speaks there as itself', () => {
    expect(type.defaultAgents).toEqual(['advisor', 'ops-premium']);
    expect(Object.keys(filled().slack.assistants).sort()).toEqual(['advisor', 'ops-premium']);
  });

  it('DENY: a connector of a classification the type does not serve is refused its binding, at synth and at the bind', async () => {
    const standard = filled();
    standard.slack.classification = 'standard';
    expect(connectorErrors([standard], ctx, ['connectors', 'notifications']).join('\n')).toMatch(new RegExp(`conversation type "${I.messagingType}" is not of classification "standard"`));
    // AT THE BIND, a conversation binds only to a connector of its own classification, read from its immutable tag.
    const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst/channel/cust-1';
    const declaredAt = async (classification: string) => mirrorDeps({
      channelContextParameter: '/cc', identitiesTable: 'Identities', grantsTablePrefix: 'g-',
      connectors: [{ connectorId: 'slack', vendor: 'slack', classification: 'standard', teamIds: ['T0STRATUM'], sender: 's', channels: [{ conversationType: I.messagingType, teamId: 'T0STRATUM', create: { prefix: 'cust' } }] }],
    }, {
      ssm: { send: async () => ({ Parameter: { Value: 'cc' } }) }, lambda: { send: async () => ({}) },
      doc: { send: async () => ({ Item: { channelArn: ROOM, conversationType: I.messagingType } }) },
      chime: { send: async () => ({ Tags: [{ Key: 'classification', Value: classification }] }) },
    }, () => ({})).declaredBindings!(ROOM);
    expect(await declaredAt('premium')).toEqual([]);
    expect(await declaredAt('standard')).toHaveLength(1);
  });

  it('DENY: a type is bound once', () => {
    const twice = filled();
    twice.slack.channels.push({ conversationType: I.messagingType, create: { prefix: 'cust2' } });
    expect(connectorErrors([twice], ctx, ['connectors', 'notifications']).join('\n')).toMatch(new RegExp(`conversation type "${I.messagingType}" is bound twice`));
  });
});
