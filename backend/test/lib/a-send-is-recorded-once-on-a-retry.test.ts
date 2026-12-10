/**
 * A SEND IS RECORDED ONCE ON A RETRY (SPEC-CONNECTORS FR8; ADR-069 decisions 6 and 7). The sender writes the send record before it
 * calls the vendor, under a send id derived from the connector, the run, the step and the event, never from the caller; so a retried
 * step finds the record, calls nothing, and answers what the first call got. Each send counts its expected echo, and a send the
 * vendor refused gives that count back, so a later change made in the vendor is never taken for the platform's own.
 */
import { SEND_RATE, echoIndexKey, sendIdOf, sendRecordKey } from '../../lambda/src/lib/connectors/send-record';
import { INCIDENT, ROOM, harness, resolveRequest } from './connector-sender-fixture';

describe('a send is recorded once on a retry', () => {
  it('calls the vendor once for the same step of the same run, and answers the retry from the record', async () => {
    const h = harness();
    const first = await h.send(resolveRequest());
    const again = await h.send(resolveRequest({ sendId: 'chosen-by-the-caller' }));
    expect(first).toMatchObject({ ok: true, status: 200 });
    expect(again).toMatchObject({ ok: true, status: 200, repeated: true, sendId: first.sendId });
    expect(h.calls).toHaveLength(1);
    expect(h.secretReads).toBe(1);
    const sendId = sendIdOf('pagerduty', 'run#ops-room#1', 'pd-resolve', 'resolve');
    expect(first.sendId).toBe(sendId);
    expect(h.items.get(sendRecordKey('pagerduty', sendId))).toMatchObject({
      kind: 'send', event: 'resolve', recordId: INCIDENT, echo: 'incident.resolve', runKey: 'run#ops-room#1', step: 'pd-resolve', decidedBy: 'person-1', state: 'sent', status: 200,
    });
    expect(h.items.get(echoIndexKey('pagerduty', INCIDENT, 'incident.resolve'))).toMatchObject({ pending: 1, lastSendId: sendId });
  });

  it('records a refused call as failed, gives the echo count back, and does not call again on the retry', async () => {
    const h = harness();
    h.vendorStatus = 403;
    expect(await h.send(resolveRequest())).toMatchObject({ ok: false, status: 403 });
    expect(await h.send(resolveRequest())).toMatchObject({ ok: false, status: 403, repeated: true });
    expect(h.calls).toHaveLength(1);
    expect(h.items.get(echoIndexKey('pagerduty', INCIDENT, 'incident.resolve'))).toMatchObject({ pending: 0 });
  });

  it('records a note\'s own id from the vendor\'s answer', async () => {
    const h = harness();
    const out = await h.send(resolveRequest({ event: 'add_note', step: 'pd-note-review', decidedBy: undefined, values: { incident: INCIDENT, milestone: 'review-complete' } }));
    expect(h.items.get(sendRecordKey('pagerduty', String(out.sendId)))).toMatchObject({ state: 'sent', changeId: 'PNOTE01', echo: 'incident.annotate' });
  });

  it('a retried step spends no send of the connector\'s rate', async () => {
    const h = harness();
    await h.send(resolveRequest());
    expect(h.rateUsed).toBe(1);
    await h.send(resolveRequest());
    await h.send(resolveRequest());
    expect(h.rateUsed).toBe(1);
    // A RETRY IS ANSWERED EVEN WHERE THE WINDOW IS FULL: nothing is sent for it.
    h.rateUsed = SEND_RATE.max;
    expect(await h.send(resolveRequest())).toMatchObject({ ok: true, repeated: true });
    expect(h.calls).toHaveLength(1);
  });

  it('an event sent for each watched record calls the vendor once for each record, and once on a retry of each', async () => {
    const MEETINGS = ['85012345678', '85087654321'];
    const h = harness({ connectorId: 'zoom', vendor: 'zoom', events: ['end_meeting'], from: undefined, hostUserId: 'KDcuGIm1QgePTO8WbOqwIQ', secretName: 'ae/connector/zoom/service-secret' });
    for (const m of MEETINGS) h.watched.set(`watch#ref#premium#zoom#${m}`, ROOM);
    h.deps.secret = async () => JSON.stringify({ accountId: 'AbCdEfGhIjKl', clientId: 'zoomClientId01', clientSecret: 'zoomClientSecret01' });
    h.deps.fetch = (async (url: string, init: RequestInit) => {
      h.calls.push({ url, init });
      if (url === 'https://zoom.us/oauth/token') return new Response(JSON.stringify({ access_token: 'eyJhbGciOi.zoomAccessToken.sig' }), { status: 200 });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    // THE ROUTER ASKS ONCE PER WATCHED MEETING, under one run step (`sendConnectorEvent`).
    const end = (meeting: string) => h.send({ event: 'end_meeting', values: { meeting }, channelArn: ROOM, runKey: 'run#ops-room#1', step: 'end-call', decidedBy: 'person-1' });
    const answers = [await end(MEETINGS[0]), await end(MEETINGS[1])];
    expect(answers.map((a) => [a.ok, a.repeated])).toEqual([[true, undefined], [true, undefined]]);
    expect(answers[0].sendId).not.toBe(answers[1].sendId);
    const ended = () => h.calls.filter((c) => c.url.startsWith('https://api.zoom.us/')).map((c) => c.url);
    expect(ended()).toEqual(MEETINGS.map((m) => `https://api.zoom.us/v2/meetings/${m}/status`));
    expect((await end(MEETINGS[1]))).toMatchObject({ ok: true, repeated: true, sendId: answers[1].sendId });
    expect(ended()).toHaveLength(2);
    // A SEND OF ANY OTHER EVENT KEEPS ITS ID, so the records already written still match.
    expect(sendIdOf('zoom', 'run#ops-room#1', 'end-call', 'end_meeting', MEETINGS[0])).toBe(answers[0].sendId);
    expect(sendIdOf('pagerduty', 'run#ops-room#1', 'pd-resolve', 'resolve')).toBe('148a87cddabec7949bcb8669597aa63a');
  });

  it('makes two sends for two steps of one run', async () => {
    const h = harness();
    await h.send(resolveRequest({ event: 'add_note', step: 'pd-note-impact', decidedBy: undefined, values: { incident: INCIDENT, milestone: 'customers-impacted' } }));
    await h.send(resolveRequest({ event: 'add_note', step: 'pd-note-review', decidedBy: undefined, values: { incident: INCIDENT, milestone: 'review-complete' } }));
    expect(h.calls).toHaveLength(2);
    expect(h.items.get(echoIndexKey('pagerduty', INCIDENT, 'incident.annotate'))).toMatchObject({ pending: 2 });
  });
});
