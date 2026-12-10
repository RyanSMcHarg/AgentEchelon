/**
 * A STEP-UP ROUTE IS GIVEN BOUNDED GUESSES (`relayed-step-up.ts`). A one-time code is six digits, so what keeps it from being
 * guessed is how many entries a route is given: `MAX_CODE_ATTEMPTS` per code, and `MAX_CODES_PER_WINDOW` codes per window.
 *
 * - DENY: asking for a fresh code (a new call, a new text) past the window's codes issues none, so a caller cannot reset the
 *   guesses by calling again.
 * - DENY: every entry is counted before it is compared, so entries made at once cannot exceed the code's attempts between them,
 *   and a correct entry past them is refused.
 */
import {
  codePk, issueStepUpCode, memoryStepUpStore, spendDecisionRelease, verifyStepUpCode, MAX_CODE_ATTEMPTS, MAX_CODES_PER_WINDOW, CODE_WINDOW_SECONDS, type StepUpRoute,
} from '../../lambda/src/lib/relayed-step-up';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const ROUTE: StepUpRoute = { via: 'call', room: `${APP}/channel/visit`, member: `${APP}/user/caller` };
const NOW = 1_800_000_000_000;

describe('the codes a route is issued', () => {
  it('DENY: past the window\'s codes, no fresh code is issued, and the next window issues again', async () => {
    const store = memoryStepUpStore();
    for (let i = 0; i < MAX_CODES_PER_WINDOW; i++) expect(await issueStepUpCode(store, ROUTE, NOW + i * 1000)).toMatch(/^\d{6}$/);
    expect(await issueStepUpCode(store, ROUTE, NOW + 10_000)).toBeUndefined();
    const next = (Math.floor(NOW / 1000 / CODE_WINDOW_SECONDS) + 1) * CODE_WINDOW_SECONDS * 1000;
    expect(await issueStepUpCode(store, ROUTE, next)).toMatch(/^\d{6}$/);
  });

  it('another member\'s route is counted on its own', async () => {
    const store = memoryStepUpStore();
    for (let i = 0; i < MAX_CODES_PER_WINDOW; i++) await issueStepUpCode(store, ROUTE, NOW);
    expect(await issueStepUpCode(store, { ...ROUTE, member: `${APP}/user/other` }, NOW)).toMatch(/^\d{6}$/);
  });
});

describe('the entries a code is given', () => {
  it('DENY: a correct entry made after the code\'s attempts were spent at once is refused', async () => {
    const store = memoryStepUpStore();
    const code = (await issueStepUpCode(store, ROUTE, NOW, { digits: () => 123456 }))!;
    const wrong = Array.from({ length: MAX_CODE_ATTEMPTS }, () => verifyStepUpCode(store, ROUTE, '000000', NOW));
    const outcomes = await Promise.all([...wrong, verifyStepUpCode(store, ROUTE, code, NOW)]);
    expect(outcomes.filter((o) => o.outcome === 'stepped-up')).toEqual([]);
  });

  it('a correct entry within the attempts steps up', async () => {
    const store = memoryStepUpStore();
    const code = (await issueStepUpCode(store, ROUTE, NOW, { digits: () => 654321, pending: 'CA1' }))!;
    expect((await verifyStepUpCode(store, ROUTE, '111111', NOW)).outcome).toBe('wrong');
    expect(await verifyStepUpCode(store, ROUTE, code, NOW)).toEqual({ outcome: 'stepped-up', pending: 'CA1' });
  });

  it('DENY: a code issued between an entry\'s read and its spend is never spent by the old code, and the old code releases nothing', async () => {
    const store = memoryStepUpStore();
    const SMS: StepUpRoute = { ...ROUTE, via: 'sms' };
    const old = (await issueStepUpCode(store, SMS, NOW, { digits: () => 111111, pending: '/person' }))!;
    // THE NEW CODE IS ISSUED right after the entry read the old row, before it counts and spends.
    let issued = false;
    const racing = {
      ...store,
      get: async (pk: string) => {
        const row = await store.get(pk);
        if (!issued && pk === codePk(SMS)) { issued = true; await issueStepUpCode(store, SMS, NOW, { digits: () => 222222, pending: '/resolve' }); }
        return row;
      },
    };
    expect((await verifyStepUpCode(racing, SMS, old, NOW)).outcome).toBe('none');
    expect(await spendDecisionRelease(store, SMS, '/person', NOW)).toBe(false);
    expect(await verifyStepUpCode(store, SMS, '222222', NOW)).toEqual({ outcome: 'stepped-up', pending: '/resolve' });
  });
});
