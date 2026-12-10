/**
 * A PERSON'S MEETING REQUESTS LEAVE WITH THEM (SPEC-CREDENTIAL-EXCHANGE 5b, DESIGN-MEETING-REQUESTS): where the deployment takes
 * requests, offboarding erases every request the person made, found by the table's person index, and their open marker; another
 * person's are untouched; an export reads what they asked and how it was answered, never the owner's id; a deployment without the
 * table reads and erases nothing there. The Identity stack grants the erasure the table and that index alone.
 */
jest.mock('../../lambda/src/lib/event-archive', () => ({ appendServerEvent: async () => undefined }));

import { APP, ISS, TABLES, offboardingWorld } from '../setup/offboarding-world';
import { offboardPerson } from '../../lambda/src/lib/offboarding';
import { exportPerson } from '../../lambda/src/lib/person-export';
import { __resetTrustedIssuersForTests } from '../../lambda/src/lib/trusted-issuers';

const CHANNEL = `${APP}/channel/chan-1`;
const request = (id: string, personId: string, extra: Record<string, unknown> = {}) => ({
  pk: `request#${id}`, requestId: id, personId, owner: 'owner-1', channelArn: CHANNEL, start: '2026-12-07T21:00:00.000Z', length: 30,
  purpose: 'a role on the platform team', status: 'accepted', createdAt: '2026-12-05T00:00:00Z', answeredAt: '2026-12-05T01:00:00Z', ...extra,
});

describe('a person\'s meeting requests', () => {
  beforeEach(() => __resetTrustedIssuersForTests());

  it('are erased with them, with their open marker, and nobody else\'s', async () => {
    const w = offboardingWorld();
    const arn = w.seedPerson('person-jordan', [{ issuer: ISS, subject: 'sub-jordan' }]);
    w.seedPerson('person-riley', [{ issuer: ISS, subject: 'sub-riley' }]);
    w.meetingRequests.set('request#a', request('a', 'person-jordan'));
    w.meetingRequests.set('request#b', request('b', 'person-jordan', { status: 'waiting' }));
    w.meetingRequests.set('open#person-jordan', { pk: 'open#person-jordan', requestId: 'b' });
    w.meetingRequests.set('request#c', request('c', 'person-riley'));
    const res = await offboardPerson(arn, { arn: 'sweep' }, { ...w.deps, meetingRequestsTable: TABLES.meetingRequests });
    expect(res.removed.meetingRequests).toBe(3);
    expect([...w.meetingRequests.keys()]).toEqual(['request#c']);
  });

  it('are exported as what the person asked and how it was answered, without the owner', async () => {
    const w = offboardingWorld();
    const arn = w.seedPerson('person-jordan', [{ issuer: ISS, subject: 'sub-jordan' }]);
    w.meetingRequests.set('request#a', request('a', 'person-jordan'));
    w.meetingRequests.set('request#c', request('c', 'person-riley'));
    const { archive } = await exportPerson(arn, { arn: 'console' }, { ...w.deps, meetingRequestsTable: TABLES.meetingRequests });
    const section = archive.sections.find((s) => s.store === 'meetingRequests')!;
    expect(section).toMatchObject({ deployed: true, held: true, atErasure: 'erased' });
    expect(section.rows).toEqual([{
      requestId: 'a', channelArn: CHANNEL, start: '2026-12-07T21:00:00.000Z', length: 30, purpose: 'a role on the platform team',
      status: 'accepted', createdAt: '2026-12-05T00:00:00Z', answeredAt: '2026-12-05T01:00:00Z',
    }]);
    expect(JSON.stringify(section.rows)).not.toContain('owner-1');
  });

  it('a deployment that takes no requests reads and erases nothing there', async () => {
    const w = offboardingWorld();
    const arn = w.seedPerson('person-jordan', [{ issuer: ISS, subject: 'sub-jordan' }]);
    const res = await offboardPerson(arn, { arn: 'sweep' }, w.deps);
    expect(res.removed.meetingRequests).toBe(0);
    expect(w.tablesTouched.has(TABLES.meetingRequests)).toBe(false);
    const { archive } = await exportPerson(arn, { arn: 'console' }, w.deps);
    expect(archive.sections.find((s) => s.store === 'meetingRequests')).toMatchObject({ deployed: false, held: false });
  });
});
