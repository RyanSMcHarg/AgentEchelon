/**
 * The turn processor's source text: the shared core (`lambda/src/lib/async-processor-core.ts`) followed by the
 * modules its responsibilities have moved into (DESIGN-TURN-PROCESSOR-DECOMPOSITION section 6), each under
 * `lambda/src/lib/`.
 *
 * A source-text check of the processor reads this, so the check holds wherever in the processor's own modules the
 * code it names lives. A check about one file in particular (an allow-list keyed by path) names that file instead.
 *
 * NOT A JEST TEST FILE (no `.test.`), so jest ignores it.
 */
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '..', '..', 'lambda', 'src');
const CORE = 'lib/async-processor-core.ts';
/** The modules the core's responsibilities live in, in the order the design extracts them. */
const MODULES: readonly string[] = ['lib/turn-contract.ts', 'lib/turn-identity.ts', 'lib/turn-history.ts', 'lib/turn-tools.ts', 'lib/turn-delivery.ts', 'lib/turn-task-transitions.ts', 'lib/turn-record.ts', 'lib/turn-documents.ts', 'lib/turn-guardrails.ts', 'lib/turn-prompt.ts', 'lib/turn-duel.ts'];

/** The processor's source files, relative to `lambda/src`: the core first, then its modules in extraction order. */
export function processorSourceFiles(): string[] {
  return [CORE, ...MODULES];
}

/** The processor's source, every file of it, the core first. */
export function processorSource(): string {
  return processorSourceFiles().map((f) => fs.readFileSync(path.join(SRC, f), 'utf8')).join('\n');
}
