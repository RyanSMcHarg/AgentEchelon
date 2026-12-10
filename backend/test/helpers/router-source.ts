/**
 * The router's source text: its three entry modules (`lambda/src/router-agent-handler.ts`, the turns function's, then the
 * workflows and notices functions' `router-workflows.ts` and `router-notices-entry.ts`) followed by the
 * modules it is built from: every module under `lambda/src/lib/router/`, and every other module that
 * reads the router's environment (`lib/router/router-env.ts`), such as the router's contact-center
 * tasks in `lib/telephony/`.
 *
 * A source-text check of the router reads this, so the check holds wherever in the router's own
 * modules the code it names lives. A check about one file in particular (an allow-list keyed by path)
 * names that file instead.
 *
 * NOT A JEST TEST FILE (no `.test.`), so jest ignores it.
 */
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '..', '..', 'lambda', 'src');
const ENTRY = 'router-agent-handler.ts';
/** The router's other two functions' entries (DESIGN-ROUTER-DECOMPOSITION section 4): its source is all three. */
const OTHER_ENTRIES = ['router-workflows.ts', 'router-notices-entry.ts'];
/** An import of the router's environment module, from anywhere under `lambda/src`. */
const READS_ROUTER_ENV = /from\s+['"][^'"]*\/router\/router-env(\.js)?['"]|from\s+['"]\.\/router-env(\.js)?['"]/;

function sourcesUnder(rel: string): string[] {
  return fs.readdirSync(path.join(SRC, rel), { withFileTypes: true }).flatMap((e) => {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourcesUnder(child);
    return e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') ? [child] : [];
  });
}

let files: string[] | undefined;

/** The router's source files, relative to `lambda/src`: the entry first, then the rest in name order. */
export function routerSourceFiles(): string[] {
  if (files) return files;
  const modules = sourcesUnder('').filter((f) => f !== ENTRY && !OTHER_ENTRIES.includes(f) && (
    f.startsWith('lib/router/') || READS_ROUTER_ENV.test(fs.readFileSync(path.join(SRC, f), 'utf8'))
  ));
  files = [ENTRY, ...OTHER_ENTRIES, ...modules.sort()];
  return files;
}

/** The router's source, every file of it, the entry first. */
export function routerSource(): string {
  return routerSourceFiles().map((f) => fs.readFileSync(path.join(SRC, f), 'utf8')).join('\n');
}
