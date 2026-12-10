/**
 * AN INCIDENT ID NOT FROM THE WATCHED KEY IS REFUSED (ADR-069 decisions 4 and 6). The record a send changes is the conversation's
 * watched key of the connector's kind, which only the platform writes from a confirmed fact. The router reads it from there; the
 * sender checks again that a conversation of its classification watches that id under this connector's kind, and that it is the
 * conversation asking. An id nobody watches, one another conversation watches, or one watched at another classification or under
 * another kind is refused before the secret is read. An invoke that does not come through the router's alias is refused first.
 */
import { handler, viaRouterAlias } from '../../lambda/src/connector-sender';
import { notifyStepErrors } from '../../lambda/src/lib/notify-step';
import { sendConnectorEvent } from '../../lambda/src/lib/router/workflow-runs';
import { INCIDENT, OTHER_ROOM, ROOM, harness, resolveRequest } from './connector-sender-fixture';

describe('an incident id not from the watched key is refused', () => {
  it.each([
    ['an id no conversation watches', (h: ReturnType<typeof harness>) => h.watched.clear()],
    ['an id another conversation watches', (h: ReturnType<typeof harness>) => h.watched.set(`watch#ref#premium#pagerduty#${INCIDENT}`, OTHER_ROOM)],
    ['an id watched at another classification', (h: ReturnType<typeof harness>) => { h.watched.clear(); h.watched.set(`watch#ref#standard#pagerduty#${INCIDENT}`, ROOM); }],
    ['an id watched under another kind', (h: ReturnType<typeof harness>) => { h.watched.clear(); h.watched.set(`watch#ref#premium#alarm#${INCIDENT}`, ROOM); }],
    ['a watch that cannot be read', (h: ReturnType<typeof harness>) => { h.deps.watcher = async () => { throw new Error('unavailable'); }; }],
  ])('refuses %s, reading no secret', async (_why, arrange) => {
    const h = harness();
    arrange(h);
    expect(await h.send(resolveRequest())).toMatchObject({ ok: false, refused: 'the record is not the asking conversation\'s watched key' });
    expect(h.secretReads).toBe(0);
    expect(h.calls).toHaveLength(0);
  });

  it('sends for the id the asking conversation watches', async () => {
    const h = harness();
    expect(await h.send(resolveRequest())).toMatchObject({ ok: true });
  });

  describe('the router reads the record from the watched key alone', () => {
    const note = { connector: 'pagerduty', event: 'pagerduty.add_note', values: { incident: 'key', milestone: { is: 'review-complete' } } } as const;
    const send = async (refs: string[], def: Record<string, unknown> = note, senders?: Record<string, unknown>) => {
      const asked: Array<{ payload: { values: Record<string, unknown> } }> = [];
      const out = await sendConnectorEvent(def as never, ROOM, 'run#1', 'pd-note', [], {
        senders: () => (senders ?? { pagerduty: { vendor: 'pagerduty', events: ['add_note'], function: 'f:router' } }) as never,
        row: async () => ({ watchedRefs: refs }),
        invoke: async (_fn, payload) => { asked.push({ payload } as never); return { ok: true }; },
      });
      return { out, asked };
    };

    it('sends for the one key of the connector\'s kind the conversation watches', async () => {
      const { out, asked } = await send(['alarm#a-1', `pagerduty#${INCIDENT}`]);
      expect(out).toBe('sent');
      expect(asked[0].payload.values.incident).toBe(INCIDENT);
    });

    it.each([
      ['no key of the connector\'s kind', ['alarm#a-1']],
      ['several keys of the connector\'s kind', [`pagerduty#${INCIDENT}`, 'pagerduty#Q2ZZZZ9ZZZ']],
    ])('refuses a conversation that watches %s', async (_why, refs) => {
      const { out, asked } = await send(refs);
      expect(out).toBe('refused');
      expect(asked).toEqual([]);
    });

    it('refuses a connector its router names for another vendor, or not sending the event', async () => {
      expect((await send([`pagerduty#${INCIDENT}`], note, { pagerduty: { vendor: 'salesforce', events: ['add_note'], function: 'f:router' } })).out).toBe('refused');
      expect((await send([`pagerduty#${INCIDENT}`], note, { pagerduty: { vendor: 'pagerduty', events: ['resolve'], function: 'f:router' } })).out).toBe('refused');
      expect((await send([`pagerduty#${INCIDENT}`], note, {})).out).toBe('refused');
    });

    it.each([
      ['an id written in the version', { is: INCIDENT }],
      ['the conversation\'s id', 'conversation'],
      ['nothing', undefined],
    ])('refuses at storing a step whose record is %s', (_why, src) => {
      const values: Record<string, unknown> = { milestone: { is: 'review-complete' } };
      if (src !== undefined) values.incident = src;
      expect(notifyStepErrors({ ...note, values }, 'x', {}, 'n', 'start').join('\n')).toMatch(/incident/);
    });

    it('refuses at storing a step that reads any other field from the key', () => {
      expect(notifyStepErrors({ ...note, values: { incident: 'key', milestone: 'key' } }, 'x', {}, 'n', 'start').join()).toMatch(/only the record field/);
    });
  });

  it('serves an invoke through the router alias alone', async () => {
    const fn = 'arn:aws:lambda:us-east-1:111122223333:function:ae-connector-sender-pagerduty';
    expect(viaRouterAlias(`${fn}:router`)).toBe(true);
    expect(viaRouterAlias(fn)).toBe(false);
    expect(viaRouterAlias(`${fn}:$LATEST`)).toBe(false);
    expect(viaRouterAlias(`${fn}:other`)).toBe(false);
    expect(viaRouterAlias(undefined)).toBe(false);
    expect(await handler(resolveRequest(), { invokedFunctionArn: fn })).toMatchObject({ ok: false, refused: 'not the router' });
  });
});
