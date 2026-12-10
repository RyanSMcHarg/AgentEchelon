/**
 * A DEPLOY CONFIG TOO LARGE FOR A COMMAND LINE TRAVELS AS A FILE (`spillLargeContext`, `lib/config/context-file.ts`).
 *
 * Windows refuses a command line over 32,767 characters, and a deploy config's registries passed that. So a CDK command whose
 * arguments exceed the budget carries its largest structured values in a file instead, and the app sets them as context before
 * anything reads one: the stacks see the same context either way, and a value the command line also carries wins.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { CONTEXT_FILE_KEY, loadContextFile } from '../lib/config/context-file';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const guards = require('../scripts/lib/deploy-guards.cjs');

const json64 = (v: unknown) => `json64:${Buffer.from(JSON.stringify(v), 'utf8').toString('base64url')}`;
const big = (n: number) => json64({ blob: 'x'.repeat(n) });

describe('the deploy scripts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-ctx-'));

  it('change nothing under the budget', () => {
    const args = ['list', '--context', 'appUrl=https://app.example', '--context', `issuers=${big(100)}`];
    expect(guards.spillLargeContext(args, { dir })).toEqual(args);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('move the largest structured values to one file over it, and keep every other flag', () => {
    const args = ['diff', 'Stack', '--context', 'appUrl=https://app.example', '--context', `profiles=${big(30000)}`, '--context', `issuers=${big(2000)}`, '--context', 'capabilities=chat,admin'];
    const out: string[] = guards.spillLargeContext(args, { dir });
    expect(out.join(' ').length).toBeLessThan(guards.CONTEXT_ARGS_BUDGET);
    expect(out.slice(0, 2)).toEqual(['diff', 'Stack']);
    expect(out).toContain('appUrl=https://app.example');
    expect(out).toContain('capabilities=chat,admin');
    expect(out).toContain(`issuers=${big(2000)}`);
    expect(out.some((a) => a.startsWith('profiles='))).toBe(false);
    const named = out[out.length - 1];
    expect(named.startsWith(`${guards.CONTEXT_FILE_KEY}=`)).toBe(true);
    expect(JSON.parse(fs.readFileSync(named.slice(guards.CONTEXT_FILE_KEY.length + 1), 'utf8'))).toEqual({ profiles: big(30000) });
  });

  it('start the CDK CLI with the spilled arguments, and every other command as given', () => {
    const args = ['cdk', 'list', '--context', `profiles=${big(30000)}`];
    const plan = guards.spawnPlan('npx', args, { backendDir: '/b', execPath: '/node', contextDir: dir });
    expect(plan.args.join(' ').length).toBeLessThan(guards.CONTEXT_ARGS_BUDGET + 200);
    expect(plan.args[plan.args.length - 1]).toMatch(new RegExp(`^${guards.CONTEXT_FILE_KEY}=`));
    expect(guards.spawnPlan('node', ['x.mjs', `profiles=${big(30000)}`], { backendDir: '/b', execPath: '/node' }).args).toEqual(['x.mjs', `profiles=${big(30000)}`]);
  });
});

describe('the app', () => {
  it('sets each value of the named file as context, and the command line wins where it carries the same key', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ae-ctx-')), 'c.json');
    fs.writeFileSync(file, JSON.stringify({ profiles: big(10), issuers: 'json64:from-file' }));
    const app = new cdk.App({ context: { [CONTEXT_FILE_KEY]: file, issuers: 'json64:from-command-line' } });
    expect(loadContextFile(app)).toEqual(['profiles']);
    expect(app.node.tryGetContext('profiles')).toBe(big(10));
    expect(app.node.tryGetContext('issuers')).toBe('json64:from-command-line');
  });

  it('refuses a named file it cannot read, so no synth runs on half a config', () => {
    const app = new cdk.App({ context: { [CONTEXT_FILE_KEY]: path.join(os.tmpdir(), 'ae-ctx-missing', 'none.json') } });
    expect(() => loadContextFile(app)).toThrow();
  });

  it('does nothing where no file is named', () => {
    expect(loadContextFile(new cdk.App())).toEqual([]);
  });
});
