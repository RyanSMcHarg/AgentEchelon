/**
 * AN ASSISTANT MAY DECLARE IT TAKES NO WORK FROM A REQUEST (`intentPack.workManagement: false`).
 *
 * A pack that replaces the platform taxonomy is refused without a work-management intent (`workIntentErrors`), which catches
 * the absence when it is an accident. A site's greeter, a customer's assistant and a role that only posts notices take no
 * work from a request by design, and were refused with no way to say so. The declaration says it, and contradicting it is
 * refused.
 */
import { workIntentErrors } from '../../lambda/src/lib/profile-lifecycle';
import { validateIntentPackBody, WORK_MANAGEMENT_INTENT_KEYS } from '../../lambda/src/lib/intent-pack';

const intent = (key: string) => ({ key, summary: key, description: `about ${key}`, keywords: [key], delivery: 'PLACEHOLDER_UPDATE' });
const WORK = WORK_MANAGEMENT_INTENT_KEYS[0];

describe('an assistant may declare it takes no work', () => {
  it('a replacing pack with no work intent is still refused when it says nothing, and the refusal names the declaration', () => {
    const errs = workIntentErrors({ intentPack: { intents: [intent('site_info')] } } as never);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(/workManagement: false/);
  });

  it('the same pack declaring workManagement: false is accepted', () => {
    const pack = { intents: [intent('site_info')], workManagement: false };
    expect(workIntentErrors({ intentPack: pack } as never)).toEqual([]);
    expect(validateIntentPackBody(pack)).toEqual([]);
  });

  it('DENY: any value but false is refused', () => {
    expect(validateIntentPackBody({ intents: [intent('site_info')], workManagement: true }).join(' ')).toMatch(/must be false or omitted/);
  });

  it('DENY: the declaration beside extends: default is refused, since that inherits the work intents', () => {
    expect(validateIntentPackBody({ extends: 'default', intents: [], workManagement: false }).join(' ')).toMatch(/contradicts extends/);
  });

  it('DENY: the declaration beside its own work-management intent is refused', () => {
    expect(validateIntentPackBody({ intents: [intent(WORK)], workManagement: false }).join(' ')).toMatch(/contradicts its own work-management intent/);
  });
});
