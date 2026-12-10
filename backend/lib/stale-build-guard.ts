/**
 * A SYNTH THAT BUNDLES FUNCTIONS BUNDLES THE SOURCE THAT IS CHECKED OUT.
 *
 * Function code imports its neighbors by their compiled name (`./url-shape.js`). The bundler resolves such an import to the
 * compiled `.js` when one is on disk and to the `.ts` source only when none is, so a source edited after the last `npm run
 * build` would ship as its previous compiled copy while the synth and the deploy both report success. Both deploy scripts
 * build first; this guard holds the same line for any other synth, by naming each compiled file that is older than its source
 * and refusing until a build brings them level.
 *
 * A synth that bundles nothing (the API contract extraction sets `aws:cdk:bundling-stacks` to an empty list) reads no function
 * code, so the guard stands aside for it. The CDK app itself runs from source either way: `ts-node` resolves a `.js` import
 * to its `.ts` (`experimentalResolver` in `tsconfig.json`).
 */
import * as fs from 'fs';
import * as path from 'path';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import type { App } from 'aws-cdk-lib';

/** The trees whose compiled files a function bundle can read. */
export const BUNDLED_SOURCE_DIRS = ['lambda/src', 'lib'];

/** Each compiled `.js` under `dirs` (relative to `backendDir`) older than the `.ts` beside it, as backend-relative paths. */
export function staleCompiledFiles(backendDir: string, dirs: string[] = BUNDLED_SOURCE_DIRS): string[] {
  const stale: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') walk(full);
        continue;
      }
      if (!e.name.endsWith('.js')) continue;
      const source = full.slice(0, -3) + '.ts';
      if (!fs.existsSync(source)) continue; // hand-written JavaScript, not build output
      if (fs.statSync(source).mtimeMs > fs.statSync(full).mtimeMs) stale.push(path.relative(backendDir, full).split(path.sep).join('/'));
    }
  };
  for (const d of dirs) walk(path.join(backendDir, d));
  return stale.sort();
}

/** Whether this synth bundles any function: an empty `aws:cdk:bundling-stacks` list bundles none. */
export function bundlesFunctions(app: App): boolean {
  const stacks = app.node.tryGetContext(BUNDLING_STACKS);
  return !(Array.isArray(stacks) && stacks.length === 0);
}

/** Refuse a bundling synth while any compiled file is older than its source, naming them and the command that fixes it. */
export function refuseStaleBuild(app: App, backendDir: string): void {
  if (!bundlesFunctions(app)) return;
  const stale = staleCompiledFiles(backendDir);
  if (stale.length === 0) return;
  const shown = stale.slice(0, 10).map((f) => `  ${f}`).join('\n');
  const more = stale.length > 10 ? `\n  ...and ${stale.length - 10} more` : '';
  throw new Error(
    `${stale.length} compiled file(s) are older than their source, so a function bundle would ship the previous build:\n` +
      `${shown}${more}\nRun \`npm run build\` in backend/ and synthesize again. ` +
      '(`npm run deploy` and `npm run deploy:stack` build first.)',
  );
}
