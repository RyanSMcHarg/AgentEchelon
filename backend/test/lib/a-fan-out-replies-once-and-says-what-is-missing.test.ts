/**
 * A FAN-OUT REPLIES ONCE, AND SAYS WHAT IS MISSING (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 6.2 and 9): fail-soft
 * collation, every leaf's terminal result read, the partial and nothing-finished lines said from the assistant's own
 * message templates (ADR-062), never fixed English.
 */
const mockOutputGuard = jest.fn(async (t: string) => t);
jest.mock('../../lambda/src/lib/turn-guardrails', () => ({
  ...jest.requireActual('../../lambda/src/lib/turn-guardrails'),
  applyOutputGuardrail: (t: string) => mockOutputGuard(t),
}));

import { collationPlan, composeReply } from '../../lambda/src/lib/fan-out-collate';
import { DEFAULT_NOTICE_COPY, noticeLine } from '../../lambda/src/lib/assistant-notice';
import type { LeafResult } from '../../lambda/src/lib/fan-out-delegation';

const KEYS = ['metrics', 'changes', 'runbook'];
const done = (key: string, status: LeafResult['status'] = 'completed'): LeafResult => ({ key, status, summary: `${key} read`, draft: { text: `${key} says ok` } });

beforeEach(() => mockOutputGuard.mockClear());

describe('the collation plan', () => {
  it('every leaf completed: the assistant writes the reply from every draft', () => {
    const plan = collationPlan('first look', KEYS, new Map(KEYS.map((k) => [k, done(k)])));
    expect(plan).toMatchObject({ kind: 'complete', total: 3, finished: 3 });
    for (const k of KEYS) expect(plan.prompt).toContain(`${k} says ok`);
  });

  it('some leaves did not finish: the plan is partial and names which did not, so the model invents nothing for them', () => {
    const plan = collationPlan('first look', KEYS, new Map<string, LeafResult | undefined>([['metrics', done('metrics')], ['changes', undefined], ['runbook', done('runbook', 'partial')]]));
    expect(plan).toMatchObject({ kind: 'partial', total: 3, finished: 2 });
    expect(plan.prompt).toContain('- changes: did not finish');
    expect(plan.prompt).toMatch(/Do not invent results/);
  });

  it('no leaf finished: no model call is planned', () => {
    const plan = collationPlan('first look', KEYS, new Map());
    expect(plan).toEqual({ kind: 'nothing-finished', total: 3, finished: 0 });
  });
});

describe('the reply', () => {
  it('a complete reply is the assistant\'s text, through the output guardrail', async () => {
    const plan = collationPlan('p', KEYS, new Map(KEYS.map((k) => [k, done(k)])));
    expect(await composeReply({ plan, modelText: 'All clear.' })).toBe('All clear.');
    expect(mockOutputGuard).toHaveBeenCalledWith('All clear.');
  });

  it('a partial reply says so in the shipped template\'s words, with the counts as values', async () => {
    const plan = collationPlan('p', KEYS, new Map<string, LeafResult | undefined>([['metrics', done('metrics')]]));
    const reply = await composeReply({ plan, modelText: 'Metrics are normal. <!--corr:x-->' });
    expect(reply).toBe(`Metrics are normal.\n\n${noticeLine(undefined, 'fanOutPartial', { failed: 2, total: 3 })}`);
    expect(reply).toContain('2 of 3 parts did not finish');
  });

  it('the partial line is the assistant\'s own where its templates word it', async () => {
    const plan = collationPlan('p', KEYS, new Map<string, LeafResult | undefined>([['metrics', done('metrics')]]));
    const words = { fanOutPartial: 'Teilweise: {failed} von {total} fehlen.' };
    const own = noticeLine(words, 'fanOutPartial', { failed: 2, total: 3 });
    const reply = await composeReply({ plan, modelText: 'X', copy: words });
    expect(reply.endsWith(own)).toBe(true);
  });

  it('nothing finished: the nothing-finished template, no model text, nothing claimed', async () => {
    const reply = await composeReply({ plan: collationPlan('p', KEYS, new Map()) });
    expect(reply).toBe(noticeLine(undefined, 'fanOutNothingFinished'));
    expect(DEFAULT_NOTICE_COPY.fanOutNothingFinished).toMatch(/nothing was changed/);
  });
});
