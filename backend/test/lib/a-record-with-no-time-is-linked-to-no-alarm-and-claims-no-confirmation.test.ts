/**
 * A RECORD WITH NO TIME IS LINKED TO NO ALARM, AND CLAIMS NO CONFIRMATION (ADR-069 decision 13). An alarm links only where it entered
 * ALARM by the record's own time; a record whose time does not parse places no alarm before it. It is unlinked as `no-time`, CloudWatch
 * is not asked, and no `confirmedAt` says it was.
 */
import { ALARM_UNLINKED_REASONS, linkAlarm, type AlarmReading } from '../../lambda/src/lib/connectors/alarm-link';

const ALARM = 'arn:aws:cloudwatch:us-east-1:111122223333:alarm:Customer-API-availability';
const SERVICES = [{ id: 'PEXAMPL', alarms: [ALARM] }];
const NOW = Date.parse('2026-12-03T21:18:14Z');

describe('a record with no time is linked to no alarm, and claims no confirmation', () => {
  it.each([['not a time'], [''], ['2026-13-45T99:99:99Z']])('DENY: a record whose time is %j is unlinked as no-time, and CloudWatch is not read', async (occurredAt) => {
    const read = jest.fn(async (): Promise<AlarmReading[]> => [{ arn: ALARM, state: 'ALARM', changedAt: NOW - 60_000 }]);
    expect(await linkAlarm({ services: SERVICES, service: 'PEXAMPL', occurredAt }, read, NOW)).toEqual({ service: 'PEXAMPL', unlinked: 'no-time' });
    expect(read).not.toHaveBeenCalled();
    expect(ALARM_UNLINKED_REASONS).toContain('no-time');
  });

  it('a record with its time still links the alarm in ALARM by then', async () => {
    const read = async (): Promise<AlarmReading[]> => [{ arn: ALARM, state: 'ALARM', changedAt: NOW - 60_000 }];
    expect(await linkAlarm({ services: SERVICES, service: 'PEXAMPL', occurredAt: new Date(NOW).toISOString() }, read, NOW))
      .toMatchObject({ alarm: ALARM, linkedBy: 'declared', confirmedAt: Math.floor(NOW / 1000) });
  });
});
