/**
 * EVERY SCRIPT PARSES BEFORE IT RUNS: each JavaScript file under `scripts/` is syntactically valid, so an
 * `npm run` command that names one reaches its first line instead of dying at load. Most scripts drive a deployment
 * and run only by hand, so this is the one place a syntax error in one is caught before a person runs it.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const root = path.join(__dirname, '..', 'scripts');

function scriptsUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : scriptsUnder(p);
    return /\.(mjs|cjs|js)$/.test(e.name) ? [p] : [];
  });
}

describe('every script under scripts/ parses', () => {
  const scripts = scriptsUnder(root);

  it('finds the scripts it checks', () => {
    expect(scripts.length).toBeGreaterThan(50);
    expect(scripts.some((s) => s.endsWith('demo-network-outage.mjs'))).toBe(true);
  });

  it('no script is a syntax error', () => {
    const broken = scripts.flatMap((s) => {
      const r = spawnSync(process.execPath, ['--check', s], { encoding: 'utf8' });
      if (r.status === 0) return [];
      const line = (r.stderr || '').split('\n').find((l) => /Error/.test(l)) ?? r.stderr;
      return [`${path.relative(root, s)}: ${line}`];
    });
    expect(broken).toEqual([]);
  }, 120_000);
});
