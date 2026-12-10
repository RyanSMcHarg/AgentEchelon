/**
 * THE CONTEXT A DEPLOY SCRIPT MOVED TO A FILE (`spillLargeContext`, `scripts/lib/deploy-guards.cjs`): a deploy config too large for
 * a command line names a file of its largest values under `aeContextFile`, and each is set here as the context the command line
 * would have carried, before any construct reads one. A value the command line also carries is left as the command line gave it.
 */
import * as fs from 'fs';
import type * as cdk from 'aws-cdk-lib';

export const CONTEXT_FILE_KEY = 'aeContextFile';

/** Set each value of the named file as the app's context. Throws on a named file that cannot be read, so a synth never runs on half a config. */
export function loadContextFile(app: cdk.App): string[] {
  const file = app.node.tryGetContext(CONTEXT_FILE_KEY);
  if (typeof file !== 'string' || !file) return [];
  const values = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error(`${CONTEXT_FILE_KEY}: ${file} holds no context`);
  const set: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== 'string' || app.node.tryGetContext(key) !== undefined) continue;
    app.node.setContext(key, value);
    set.push(key);
  }
  return set;
}
