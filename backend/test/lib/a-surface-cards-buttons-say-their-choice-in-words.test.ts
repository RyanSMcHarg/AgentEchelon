/**
 * A SURFACE CARD'S BUTTONS SAY THEIR CHOICE IN WORDS, AS THE CHAT APP'S DO (integrated edition PLAN, Phase 4b; tenets P5 and D11).
 *
 * A task's choices are state keys (`acknowledged`, `open`, `start`). The chat app labels each from its locale (`taskCard.choice`); a
 * surface card labels each from the shipped `surface-mirror` template's `label.choice.<choice>` section, which a classification rewords like
 * any other message. What this proves:
 *  - every choice the chat app labels has the same label in the template, so a Slack card and a chat card offer the same words;
 *  - a choice the template names no label for is '' from the template, and the card says the choice's own words;
 *  - DENY: a choice outside the state-key alphabet is never looked up as a section.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { templateLine } from '../../lambda/src/lib/message-lines';

const SRC = join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'client-surface');
const locale = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'frontend', 'packages', 'shared', 'src', 'locales', 'en.json'), 'utf8'));
const label = (choice: string) => templateLine('surface-mirror', {}, { section: `label.choice.${choice}` });

describe("a surface card's buttons", () => {
  it('are labelled as the chat app labels each choice', () => {
    const chat: Record<string, string> = locale.taskCard.choice;
    const worded = Object.entries(chat).filter(([choice]) => !/^rated_\d$/.test(choice));
    expect(worded.length).toBeGreaterThan(10);
    for (const [choice, words] of worded) expect([choice, label(choice)]).toEqual([choice, words]);
  });

  it('a choice the template names no label for has none, so the card says its own words', () => {
    expect(label('rated_3')).toBe('');
    const surface = readFileSync(join(SRC, 'surface.ts'), 'utf8');
    expect(surface).toContain("label: (deps?.choiceLabelOf?.(choice) || choice.replace(/_/g, ' ')).slice(0, 75)");
  });

  it('DENY: only a state key is looked up as a section', () => {
    const mirror = readFileSync(join(SRC, 'mirror-on-delivery.ts'), 'utf8');
    expect(mirror).toContain("choiceLabelOf: (choice) => (/^[a-z0-9_]{1,64}$/.test(choice) ? templateLine('surface-mirror', {}, { section: `label.choice.${choice}` }) : ''),");
  });
});
