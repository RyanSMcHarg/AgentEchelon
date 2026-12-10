/**
 * A DECLARED CONVERSATION TYPE NAMES EACH CHANGE IT MAKES TO A STACK (`DECLARED_TYPE_ATTACHES`, DESIGN-CONVERSATION-TYPES section 8).
 *
 * The own buses, their watch rules and a manual stage's put exist because a type the deployment declares asks for them, so they
 * are the declared types' attach points, listed with the declaration (`deployment-conversation-types.ts`) and built by the stack
 * each names. No capability lists them: declaring `connectors` adds a connector runtime, and nothing a conversation type asks for.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { CAPABILITIES } from '../lib/config/capabilities';
import { DECLARED_TYPE_ATTACHES } from '../lib/config/deployment-conversation-types';

const source = (file: string) => readFileSync(join(__dirname, '..', 'lib', 'stacks', file), 'utf8');
const STACK_FILES: Record<string, string> = {
  Messaging: 'messaging-stack.ts',
  'Assistants-*': 'assistant-profile-stack.ts',
  AdminServices: 'admin-services-stack.ts',
};

describe('the declared types\' attach list', () => {
  it.each(DECLARED_TYPE_ATTACHES.map((a) => [a.stack, a.change] as const))('names on %s what that stack builds: %s', (stack, change) => {
    const file = STACK_FILES[stack];
    expect(file).toBeDefined();
    const named = [...change.matchAll(/`([A-Za-z]+)`/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(0);
    for (const symbol of named) expect(source(file)).toContain(symbol);
  });

  it('names the manual stage\'s put, and no capability does', () => {
    expect(DECLARED_TYPE_ATTACHES.some((a) => a.stack === 'Assistants-*' && a.change.includes('putManualStageStatements'))).toBe(true);
    for (const c of CAPABILITIES) {
      expect(c.attaches.filter((a) => /putManualStageStatements|manual stage/.test(a.change)).map((a) => `${c.name}: ${a.change}`)).toEqual([]);
    }
  });
});
