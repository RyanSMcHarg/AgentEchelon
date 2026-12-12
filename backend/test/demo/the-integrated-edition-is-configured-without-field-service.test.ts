/**
 * THE INTEGRATED EDITION IS CONFIGURED WITHOUT FIELD-SERVICE (demo/portable-assistants/integrated/PLAN.md, "Deploying the editions").
 *
 * What this proves, with no AWS call:
 *  - the edition's deploy configuration lives in its own folder and imports nothing of another demo;
 *  - its fragment alone passes the issuer, connector, membership group and conversation type rules on a deployment's own pool and
 *    the client edition's profiles: `connectors`, the Okta entry with the edition's groups at `premium`, the PagerDuty connector at
 *    `premium`, and the edition's own service team types and customer messaging with the membership groups they take their
 *    people from; no profiles, no bus;
 *  - composing it with the field-service demo is additive: one Okta entry with both demos' groups, every other entry kept;
 *  - DENY: two fragments that declare one thing differently are refused, naming it, and an unknown key is refused;
 *  - composing onto a deployment's own file keeps every other key as it is;
 *  - the client edition declares its own service team's types and groups (demo/portable-assistants/service-team.ts), which pass the
 *    rules with no connector, and this edition composed onto the client edition's file adds its own types and groups beside them
 *    and leaves them as they are (PLAN.md section 5.2);
 *  - the operator's own slack and zoom entries compose with the PagerDuty one: once filled in, the three pass the connector rules,
 *    and a slack entry brings the `notifications` capability its mirror rides; DENY: another vendor, a vendor twice, or no PagerDuty;
 *  - the printer's command line takes only what it composes.
 */
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { integratedDeployFragment, integratedExampleConnector } from '../../../demo/portable-assistants/integrated/deployment-config';
import { INTEGRATED_SERVICE_TEAM as I, SERVICE_TEAM_CONVERSATION_TYPES, serviceTeamDeployFragment } from '../../../demo/portable-assistants/service-team';
import { resolveDeploymentProfiles } from '../../lib/config/profiles';
import { withDeclaredMembershipGroups } from '../../lib/config/deployment-membership-groups';
import { withDeclaredConversationTypes } from '../../lib/config/deployment-conversation-types';
import { ProfileRegistry } from '../../lib/profile-registry';
import { fieldServiceDeployFragment } from '../../../demo/field-service/deployment-config';
import { issuerErrors } from '../../lib/config/issuers';
import { connectorErrors } from '../../lib/config/connectors';
import { connectorContextOf } from '../../lib/constructs/connectors';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const compose = require('../../scripts/lib/deploy-config-compose.cjs');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ie = require('../../scripts/lib/integrated-edition.cjs');

const ROOT = join(__dirname, '..', '..', '..');
const EDITION = join(ROOT, 'demo', 'portable-assistants', 'integrated');
/** The deployment's account and region, and the PagerDuty service with the alarm that pages it, as an operator fills them in: example values. */
const EXAMPLE_DEPLOYMENT = { partition: 'aws', account: '111122223333', region: 'us-east-1' };
const EXAMPLE_SERVICES = [{ id: 'PEXAMPL', alarms: ['arn:aws:cloudwatch:us-east-1:111122223333:alarm:Customer-API-availability'] }];
const SELF = { id: 'deployment', kind: 'cognito-pool', pool: 'self', admin: true, clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] } };

describe('the edition declares its own entries alone', () => {
  it('imports nothing of another demo', () => {
    for (const f of readdirSync(EDITION).filter((n) => n.endsWith('.ts') && !n.endsWith('.d.ts'))) {
      expect(readFileSync(join(EDITION, f), 'utf8')).not.toMatch(/(?:from|import\(|require\()\s*['"][^'"]*field-service/);
    }
  });

  it('is connectors, the Okta entry, the PagerDuty connector and the service team\'s types and groups, and passes the rules on the client edition', () => {
    const f = integratedDeployFragment();
    expect(Object.keys(f).sort()).toEqual(['capabilities', 'connectors', 'conversationTypes', 'issuers', 'membershipGroups']);
    expect(f.capabilities).toEqual(['connectors']);
    expect(Object.keys(f.conversationTypes).sort()).toEqual([I.incidentType, I.messagingType, I.teamType].sort());
    expect(f.membershipGroups).toEqual({ [I.group]: 'premium', [I.onCallGroup]: 'premium', [I.accountGroup]: 'premium', [I.accountLeadGroup]: 'premium' });
    const set = withDeclaredMembershipGroups(resolveDeploymentProfiles(['basic', 'standard', 'premium', 'ops-premium']), f.membershipGroups);
    expect(() => withDeclaredConversationTypes(set, f.conversationTypes)).not.toThrow();
    expect(issuerErrors([SELF, ...f.issuers] as never, new ProfileRegistry(set), { capabilities: ['admin', 'connectors'] })).toEqual([]);
    const filled = { ...f.connectors[0], eventSource: 'aws.partner/pagerduty.com/example-incidents', link: { redirectUri: 'https://chat.example.com/connectors/link' }, services: EXAMPLE_SERVICES };
    expect(connectorErrors([filled] as never, connectorContextOf({ entries: [SELF] } as never, EXAMPLE_DEPLOYMENT), ['connectors'])).toEqual([]);
  });
});

describe('the operator\'s own slack and zoom entries', () => {
  // THE EXAMPLE'S ENTRIES WITH THE IDS AN OPERATOR FILLS IN: example ids of each vendor's shape, never a real account's.
  const filled = (): Array<Record<string, unknown>> => {
    const pd = { ...integratedExampleConnector('pagerduty'), eventSource: 'aws.partner/pagerduty.com/example-incidents', link: { redirectUri: 'https://chat.example.com/connectors/link' }, services: EXAMPLE_SERVICES };
    const sl = integratedExampleConnector('slack') as { slack: Record<string, unknown> };
    const slack = {
      ...sl,
      slack: {
        ...sl.slack, teamIds: ['T0EXAMPLE'], appIds: ['A0OPS', 'A0ADVISOR', 'A0PLATFORM'], assistants: { ops: 'A0OPS', advisor: 'A0ADVISOR' }, platformAppId: 'A0PLATFORM',
        channels: [{ conversationType: I.teamType, channelId: 'G0CHECKOUT' }, { conversationType: I.incidentType, create: { prefix: 'inc' } }],
        signIn: { redirectUri: 'https://chat.example.com/connectors/link' },
      },
    };
    const zm = integratedExampleConnector('zoom') as { zoom: Record<string, unknown> };
    const zoom = { ...zm, zoom: { ...zm.zoom, accountIds: ['AbCdEfGhIjKl'], hostUserId: 'KDcuGIm1QgePTO8WbOqwIQ' }, link: { redirectUri: 'https://chat.example.com/connectors/link' } };
    return [pd, slack, zoom];
  };

  it('the example declares each vendor once, slack and zoom with every field the README fills in', () => {
    const sl = integratedExampleConnector('slack') as { slack: Record<string, unknown> };
    expect(Object.keys(sl.slack).sort()).toEqual(['appIds', 'assistants', 'channels', 'classification', 'platformAppId', 'signIn', 'teamIds']);
    expect((integratedExampleConnector('zoom') as { sends: { events: string[] } }).sends.events).toEqual(['create_meeting', 'end_meeting']);
  });

  it('compose with the PagerDuty entry and pass the connector rules once filled in, the slack entry bringing notifications', () => {
    const f = integratedDeployFragment(filled());
    expect(f.connectors.map((c) => c.vendor)).toEqual(['pagerduty', 'slack', 'zoom']);
    expect(f.capabilities).toEqual(['connectors', 'notifications']);
    expect(connectorErrors(f.connectors as never, connectorContextOf({ entries: [SELF] } as never, EXAMPLE_DEPLOYMENT), f.capabilities)).toEqual([]);
    // WITHOUT THEM, the PagerDuty entry alone and no notifications, as before.
    expect(integratedDeployFragment().capabilities).toEqual(['connectors']);
  });

  it('DENY: the example\'s placeholders are refused by the connector rules until they are filled in', () => {
    const f = integratedDeployFragment([filled()[0], integratedExampleConnector('slack'), integratedExampleConnector('zoom')]);
    expect(connectorErrors(f.connectors as never, connectorContextOf({ entries: [SELF] } as never, EXAMPLE_DEPLOYMENT), f.capabilities).join(' ')).toMatch(/slack\.teamIds names/);
  });

  it.each([
    ['another vendor', () => [...filled(), { id: 'twilio', vendor: 'twilio' }], /not one of them/],
    ['a vendor twice', () => [...filled(), { ...filled()[2], id: 'zoom-2' }], /once/],
    ['no PagerDuty connector', () => filled().slice(1), /pagerduty connector/],
  ])('DENY: %s is refused', (_why, entries, re) => {
    expect(() => integratedDeployFragment(entries() as never)).toThrow(re);
  });
});

describe('composing with the field-service demo is additive', () => {
  const both = compose.composeDeployConfig(integratedDeployFragment(), fieldServiceDeployFragment());

  it('keeps every entry of each, with one Okta entry holding both demos\' groups', () => {
    const fs = fieldServiceDeployFragment();
    expect(both.capabilities).toEqual(['connectors']);
    expect(both.connectors.map((c: { id: string }) => c.id)).toEqual(['pagerduty']);
    expect(both.issuers.map((i: { id: string }) => i.id)).toEqual(['okta', 'customers']);
    expect(both.profiles).toEqual(JSON.parse(JSON.stringify(fs.profiles)));
    expect(Object.keys(both.conversationTypes).sort()).toEqual([...Object.keys(fs.conversationTypes), I.teamType, I.incidentType, I.messagingType].sort());
    expect(both.membershipGroups).toEqual(integratedDeployFragment().membershipGroups);
    expect(both.eventBusPublishers).toEqual(fs.eventBusPublishers);
  });

  it('composed in either order, the same entries', () => {
    const other = compose.composeDeployConfig(fieldServiceDeployFragment(), integratedDeployFragment());
    const okta = (c: { issuers: Array<{ id: string; clearance: { groups: { map: object } } }> }) => new Set(Object.keys(c.issuers.find((i) => i.id === 'okta')!.clearance.groups.map));
    expect(okta(other)).toEqual(okta(both));
  });

  it.each([
    ['a group mapped two ways', { issuers: [{ id: 'okta', kind: 'oidc', clearance: { groups: { map: { G: 'premium' } } } }] }, { issuers: [{ id: 'okta', kind: 'oidc', clearance: { groups: { map: { G: 'field' } } } }] }, /maps group "G"/],
    ['one issuer id with another setting', { issuers: [{ id: 'okta', kind: 'oidc', audience: 'a' }] }, { issuers: [{ id: 'okta', kind: 'oidc', audience: 'b' }] }, /issuer "okta" is declared twice/],
    ['one connector id, two entries', { connectors: [{ id: 'pagerduty', classification: 'premium' }] }, { connectors: [{ id: 'pagerduty', classification: 'standard' }] }, /connector "pagerduty"/],
    ['one conversation type, two declarations', { conversationTypes: { v: { a: 1 } } }, { conversationTypes: { v: { a: 2 } } }, /conversation type "v"/],
    ['one membership group, two requirements', { membershipGroups: { team: 'premium' } }, { membershipGroups: { team: 'standard' } }, /membership group "team"/],
    ['two profiles sets', { profiles: ['basic'] }, { profiles: ['premium'] }, /different profiles/],
    ['a key it does not compose', { languages: ['en'] }, {}, /"languages"/],
  ])('DENY: %s is refused, naming it', (_n, a, b, why) => {
    expect(() => compose.composeDeployConfig(a, b)).toThrow(why);
  });

  it('onto a deployment\'s own file, every key it does not compose is kept as it is', () => {
    const base = { analyticsMode: 'aurora', capabilities: ['chat', 'admin'], profiles: ['basic', 'standard', 'premium', 'ops-premium'] };
    const out = compose.composeOnto(base, integratedDeployFragment());
    expect(out).toMatchObject({ analyticsMode: 'aurora', capabilities: ['chat', 'admin', 'connectors'], profiles: base.profiles });
    expect(base.capabilities).toEqual(['chat', 'admin']);
  });
});

describe('the client edition declares its own service team, and this edition composes beside it', () => {
  it('the client edition\'s entries are the service team\'s types and groups alone, and pass the rules with no connector', () => {
    const client = serviceTeamDeployFragment();
    expect(Object.keys(client).sort()).toEqual(['conversationTypes', 'membershipGroups']);
    expect(client.conversationTypes).toEqual(SERVICE_TEAM_CONVERSATION_TYPES);
    const set = withDeclaredMembershipGroups(resolveDeploymentProfiles(['basic', 'standard', 'premium', 'ops-premium']), client.membershipGroups);
    expect(() => withDeclaredConversationTypes(set, client.conversationTypes)).not.toThrow();
  });

  it('composed onto the client edition\'s file, this edition adds its own types and groups beside the client edition\'s and changes none', () => {
    const clientFile = compose.composeOnto({ analyticsMode: 'athena', capabilities: ['chat', 'admin'], profiles: ['basic', 'standard', 'premium', 'ops-premium'] }, serviceTeamDeployFragment());
    const integrated = integratedDeployFragment();
    const out = compose.composeOnto(clientFile, integrated);
    expect(Object.keys(integrated.conversationTypes).filter((k) => k in clientFile.conversationTypes)).toEqual([]);
    expect(Object.keys(integrated.membershipGroups).filter((k) => k in clientFile.membershipGroups)).toEqual([]);
    expect(out.conversationTypes).toEqual({ ...clientFile.conversationTypes, ...integrated.conversationTypes });
    expect(out.membershipGroups).toEqual({ ...clientFile.membershipGroups, ...integrated.membershipGroups });
    expect(out.capabilities).toEqual(['chat', 'admin', 'connectors']);
  });

  it('the team-room script prints the client edition\'s entries from the same declaration, composed additively', () => {
    const src = readFileSync(join(ROOT, 'backend', 'scripts', 'demo-team-room.mjs'), 'utf8');
    expect(src).toContain("const { serviceTeamDeployFragment, serviceTeamOf } = await import('../../demo/portable-assistants/service-team.js');");
    expect(src).toContain('compose.composeOnto(JSON.parse(fs.readFileSync(onto, \'utf8\')), fragment)');
  });
});

describe('the printer\'s command line', () => {
  it('takes config with --with=field-service and --onto, and nothing else', () => {
    expect(ie.parseArgs(['config', '--with=field-service', '--onto=deploy.config.json'])).toMatchObject({ command: 'config', with: ['field-service'], onto: 'deploy.config.json' });
    expect(() => ie.parseArgs(['config', '--with=visit'])).toThrow(/--with names a demo/);
    expect(() => ie.parseArgs(['config', '--apply'])).toThrow(/unknown option/);
    expect(ie.parseArgs(['config', '--connectors=connectors.json'])).toMatchObject({ command: 'config', connectors: 'connectors.json' });
    // NO ATTACH COMMAND: the edition's cast signs in through Okta alone (PLAN.md section 5.2).
    expect(() => ie.parseArgs(['okta', '--apply'])).toThrow(/Usage: npm run demo:integrated -- config/);
  });
});
