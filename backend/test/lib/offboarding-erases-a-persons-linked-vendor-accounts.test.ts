/**
 * OFFBOARDING ERASES A PERSON'S LINKED VENDOR ACCOUNTS (integrated edition PLAN, C16; SPEC-CREDENTIAL-EXCHANGE §5b).
 *
 * A person's linked PagerDuty, Zoom and Slack accounts are `Identities` rows under each connector's own id (`<connector id>|<vendor user
 * id>`), each naming the person. Offboarding erases every one of them with the person's sign-in rows, each replaced by a `revoked` marker
 * that holds a hash of the vendor id alone, so the account names nobody afterwards and is never linked again; a bystander's linked
 * account is untouched. With its row gone, nothing attributes a Zoom participant or posts a Slack message to the person, and the Slack
 * sender refuses the top level of their direct conversation at once (it reads the link live); the mirror then marks that binding ended
 * at its next event (`a-surface-binding-holds-only-while-its-account-and-member-do`).
 */
import { ISS, TABLES, offboardingWorld } from '../setup/offboarding-world';
import { offboardPerson } from '../../lambda/src/lib/offboarding';
import { revokedMarkerKey } from '../../lambda/src/lib/person-identity';
import { __resetTrustedIssuersForTests } from '../../lambda/src/lib/trusted-issuers';

jest.mock('../../lambda/src/lib/event-archive', () => ({
  ...jest.requireActual('../../lambda/src/lib/event-archive'),
  appendServerEvent: jest.fn(async () => undefined),
}));

const VENDOR_ROWS = [
  { issuer: 'pagerduty', subject: 'PJANE01' },
  { issuer: 'zoom', subject: 'KDcuGIm1QgePTO8WbOqwIQ' },
  { issuer: 'slack-premium', subject: 'T0STRATUM:U0JORDAN' },
];

describe('offboarding erases a person\'s linked vendor accounts', () => {
  beforeEach(() => __resetTrustedIssuersForTests());

  it('each linked account\'s row is erased and replaced by a marker; a bystander\'s linked account is untouched', async () => {
    const w = offboardingWorld();
    const arn = w.seedPerson('person-jordan', [{ issuer: ISS, subject: 'sub-jordan' }, ...VENDOR_ROWS]);
    w.seedPerson('person-riley', [{ issuer: ISS, subject: 'sub-riley' }, { issuer: 'zoom', subject: 'RileyZoomUserId000001' }]);
    const res = await offboardPerson(arn, { arn: 'sweep' }, w.deps);
    expect(res.found).toBe(true);
    for (const { issuer, subject } of VENDOR_ROWS) {
      expect([issuer, w.identities.has(`${issuer}|${subject}`)]).toEqual([issuer, false]);
      expect([issuer, w.identities.has(revokedMarkerKey(issuer, subject))]).toEqual([issuer, true]);
      // THE MARKER HOLDS A HASH, never the vendor's id.
      expect(revokedMarkerKey(issuer, subject)).not.toContain(subject);
    }
    expect(w.identities.has('zoom|RileyZoomUserId000001')).toBe(true);
    expect(res.removed.identities).toBe(1 + VENDOR_ROWS.length);
  });

  it('their Slack account id leaves the surface index: each private thread\'s index row is deleted, each watch naming it loses it and is ended', async () => {
    const w = offboardingWorld();
    const arn = w.seedPerson('person-jordan', [{ issuer: ISS, subject: 'sub-jordan' }, ...VENDOR_ROWS]);
    w.seedPerson('person-riley', [{ issuer: ISS, subject: 'sub-riley' }, { issuer: 'slack-premium', subject: 'T0STRATUM:U0JORDAN2' }]);
    const rows: Array<Record<string, unknown>> = [
      { channelArn: 'surface-dm#slack-premium#inc-1#U0JORDAN#A0OPS', channel: 'D0JORDAN', messageRef: '1800000000.000001' },
      { channelArn: 'surface-dm#slack-premium#inc-2#U0JORDAN', channel: 'D0JORDAN', messageRef: '1800000000.000002' },
      { channelArn: 'watch#slack#premium#slack-premium#T0STRATUM#D0JORDAN:1800000000.000001', room: 'inc-1', classification: 'premium', user: 'U0JORDAN', target: 'bot-ops' },
      { channelArn: 'watch#slack#premium#slack-premium#T0STRATUM#D0JORDAN', room: 'dm-1', classification: 'premium', user: 'U0JORDAN' },
      // A BYSTANDER whose id begins with Jordan's, and a watch of another connector naming the same id: untouched.
      { channelArn: 'surface-dm#slack-premium#inc-1#U0JORDAN2', channel: 'D0RILEY', messageRef: '1800000000.000003' },
      { channelArn: 'watch#slack#premium#slack-other#T0STRATUM#D0X:1800000000.000004', room: 'inc-9', classification: 'premium', user: 'U0JORDAN' },
    ];
    // A MESSAGE'S INDEX ROWS, kept until their ttl (SPEC-CREDENTIAL-EXCHANGE §5b): they name no account (who a private thread's
    // message is for is its watch's user, stripped above), and they let a later delete reach the copy in Slack.
    const copy = { messageRef: '1800000000.000100', channel: 'D0JORDAN', thread: '1800000000.000001' };
    const kept: Array<Record<string, unknown>> = [
      { channelArn: 'surface-ref#slack-premium#m-1', ...copy, copies: [copy, { ...copy, channel: 'D0RILEY', messageRef: '1800000000.000200' }], ttl: 1_900_000_000 },
      { channelArn: 'surface-group#slack-premium#inc-1#grp-1', ...copy, parts: [{ id: 'g-1', part: 1 }], by: 'bot-ops', ttl: 1_900_000_000 },
    ];
    rows.push(...kept);
    for (const r of rows) w.channelContexts.set(String(r.channelArn), structuredClone(r));
    const base = w.deps.stores;
    w.deps.stores = async () => ({ ...(await base()), channelContext: TABLES.channelContext });
    await offboardPerson(arn, { arn: 'sweep' }, w.deps);
    expect(w.channelContexts.has('surface-dm#slack-premium#inc-1#U0JORDAN#A0OPS')).toBe(false);
    expect(w.channelContexts.has('surface-dm#slack-premium#inc-2#U0JORDAN')).toBe(false);
    for (const key of ['watch#slack#premium#slack-premium#T0STRATUM#D0JORDAN:1800000000.000001', 'watch#slack#premium#slack-premium#T0STRATUM#D0JORDAN']) {
      // THE WATCH STAYS, so a delete still reaches what was said there; it names no account and is ended, so nothing else is said.
      expect(w.channelContexts.get(key)).toEqual(expect.objectContaining({ ended: expect.any(String) }));
      expect(w.channelContexts.get(key)).not.toHaveProperty('user');
    }
    expect(w.channelContexts.get('surface-dm#slack-premium#inc-1#U0JORDAN2')).toBeDefined();
    expect(w.channelContexts.get('watch#slack#premium#slack-other#T0STRATUM#D0X:1800000000.000004')).toEqual(expect.objectContaining({ user: 'U0JORDAN' }));
    for (const r of kept) expect(w.channelContexts.get(String(r.channelArn))).toEqual(r);
    // ...AND NOTHING LEFT IN THE INDEX NAMES THE ACCOUNT, and it is linked to no one.
    expect(JSON.stringify([...w.channelContexts.entries()].filter(([k]) => k.includes('slack-premium#') && !k.includes('slack-other')))).not.toContain('U0JORDAN"');
    expect(w.identities.has('slack-premium|T0STRATUM:U0JORDAN')).toBe(false);
  });
});

