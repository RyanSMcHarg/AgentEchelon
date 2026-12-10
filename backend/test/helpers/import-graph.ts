/**
 * WHAT A LAMBDA ENTRY REACHES: the source modules its static and dynamic relative imports pull in, followed from the entry
 * through every module it imports, and the environment names those modules read.
 *
 * A function deployed with fewer grants and settings than its code can reach is safe only where a test proves the code cannot
 * reach the rest (DESIGN-ROUTER-DECOMPOSITION section 6). This is that measure: a module the graph does not reach is code the
 * function cannot run, and an environment name no reached module reads is a setting it never needs.
 *
 * Package imports (`@aws-sdk/...`) are not followed: they hold no platform code, grant or setting.
 *
 * NOT A JEST TEST FILE (no `.test.`), so jest ignores it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { stripComments } from './strip-comments';

/** The backend directory, which every path this module returns is relative to. */
export const BACKEND = path.resolve(__dirname, '..', '..');

const IMPORT_RE = /(?:^|[\s;])(?:import|export)\s[^'"`]*?from\s*['"]([^'"]+)['"]|(?:^|[\s;(])import\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:^|[\s;])import\s*['"]([^'"]+)['"]/g;
const ENV_RE = /process\.env\.([A-Z][A-Z0-9_]*)|process\.env\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g;

/** The `.ts` source a relative specifier names, or null for a package or a file that does not exist. */
function resolveSpecifier(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.cjs$/, '.cts'),
    `${base}.ts`,
    path.join(base, 'index.ts'),
    base,
  ];
  for (const c of candidates) {
    if (/\.(ts|js|cjs|mjs)$/.test(c) && !c.endsWith('.d.ts') && fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

const importsCache = new Map<string, string[]>();

/** The modules one source file imports, as absolute paths. Type-only imports are followed too: they cost nothing at runtime, so
 *  they are dropped here. */
function importsOf(file: string): string[] {
  const cached = importsCache.get(file);
  if (cached) return cached;
  const src = stripComments(fs.readFileSync(file, 'utf8'));
  const out: string[] = [];
  for (const m of src.matchAll(IMPORT_RE)) {
    const whole = m[0];
    // `import type { X } from` and `export type { X } from` load nothing at runtime.
    if (/\b(?:import|export)\s+type\s/.test(whole)) continue;
    const spec = m[1] ?? m[2] ?? m[3];
    const resolved = spec ? resolveSpecifier(file, spec) : null;
    if (resolved) out.push(resolved);
  }
  importsCache.set(file, out);
  return out;
}

/** Every source module an entry reaches, relative to `backend/`, the entry included. */
export function reachableModules(entry: string): Set<string> {
  const start = path.resolve(BACKEND, entry);
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const next of importsOf(file)) if (!seen.has(next)) stack.push(next);
  }
  return new Set([...seen].map((f) => path.relative(BACKEND, f).split(path.sep).join('/')));
}

/** The environment names a set of modules read, by name. */
export function environmentNamesRead(modules: Iterable<string>): Set<string> {
  const names = new Set<string>();
  for (const rel of modules) {
    const src = stripComments(fs.readFileSync(path.join(BACKEND, rel), 'utf8'));
    for (const m of src.matchAll(ENV_RE)) names.add(m[1] ?? m[2]);
  }
  return names;
}
