/**
 * A synth that bundles functions refuses while a compiled file is older than its source, and stands aside for a synth that
 * bundles nothing. The CDK app itself loads its sources through `ts-node`'s resolver, so the entry wires the guard and
 * `tsconfig.json` turns the resolver on.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { App } from 'aws-cdk-lib';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { refuseStaleBuild, staleCompiledFiles, bundlesFunctions } from '../../lib/stale-build-guard';

const BACKEND = path.join(__dirname, '..', '..');

function tree(files: Record<string, number>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-stale-build-'));
  for (const [rel, ageSeconds] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '');
    const at = Date.now() / 1000 - ageSeconds;
    fs.utimesSync(full, at, at);
  }
  return root;
}

describe('a compiled file older than its source is named', () => {
  it('finds only compiled files the source has moved past', () => {
    const root = tree({
      'lambda/src/lib/fresh.ts': 100, 'lambda/src/lib/fresh.js': 10,
      'lambda/src/lib/edited.ts': 10, 'lambda/src/lib/edited.js': 100,
      'lib/config/edited.ts': 5, 'lib/config/edited.js': 50,
      'lambda/src/lib/new-module.ts': 10, // never built: the bundler reads the source
      'lambda/create-conversation/index.js': 1, // outside the scanned trees
      'lambda/src/hand-written.js': 1, // no source beside it
      'lambda/src/node_modules/pkg/x.ts': 1, 'lambda/src/node_modules/pkg/x.js': 100,
    });

    expect(staleCompiledFiles(root)).toEqual(['lambda/src/lib/edited.js', 'lib/config/edited.js']);
  });

  it('refuses a bundling synth, naming the files and the build that fixes them', () => {
    const root = tree({ 'lambda/src/a.ts': 10, 'lambda/src/a.js': 100 });

    expect(() => refuseStaleBuild(new App(), root)).toThrow(/lambda\/src\/a\.js[\s\S]*npm run build/);
  });

  it('lets a bundling synth through when the build is level with the source', () => {
    const root = tree({ 'lambda/src/a.ts': 100, 'lambda/src/a.js': 10 });

    expect(() => refuseStaleBuild(new App(), root)).not.toThrow();
  });

  it('stands aside for a synth that bundles nothing', () => {
    const root = tree({ 'lambda/src/a.ts': 10, 'lambda/src/a.js': 100 });
    const app = new App({ context: { [BUNDLING_STACKS]: [] } });

    expect(bundlesFunctions(app)).toBe(false);
    expect(() => refuseStaleBuild(app, root)).not.toThrow();
  });
});

describe('the app is wired to it', () => {
  it('runs the guard in the entry, right after the app is created', () => {
    const entry = fs.readFileSync(path.join(BACKEND, 'bin', 'backend.ts'), 'utf8');
    expect(entry).toMatch(/const app = new cdk\.App\(\);\s*\n(?:\/\/[^\n]*\n)*refuseStaleBuild\(app, /);
  });

  it('loads a `.js` import from its TypeScript source under ts-node', () => {
    const tsconfig = JSON.parse(fs.readFileSync(path.join(BACKEND, 'tsconfig.json'), 'utf8'));
    expect(tsconfig['ts-node']).toEqual(expect.objectContaining({ experimentalResolver: true }));
  });
});
