#!/usr/bin/env node
/**
 * THE INTEGRATED EDITION'S DEPLOY CONFIGURATION (demo/portable-assistants/integrated/PLAN.md, "Deploying the editions").
 *
 * Usage, from backend/:
 *   npm run demo:integrated -- config                         the edition's deploy.config.json entries alone
 *   npm run demo:integrated -- config --with=field-service    composed with the field-service demo's, refusing a conflict
 *   npm run demo:integrated -- config --onto=deploy.config.json   composed onto a deployment's own file, every other key kept
 *   npm run demo:integrated -- config --connectors=<file>     with the operator's own connector entries (pagerduty, and slack and
 *                                                             zoom where declared), a copy of connectors.example.json filled in
 *
 * `config` reads the demo's compiled configuration, so the script compiles first (`tsc`).
 *
 * The edition's cast signs in through Okta alone, into this edition's own conversations: Okta's groups are translated to the
 * edition's own membership groups (PLAN.md section 5.2). A person whose Okta groups reach both this edition's classification and
 * the field-service demo's is vended nothing (Phase 0 step 3): keep the cast out of the FS- groups.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const ie = require('./lib/integrated-edition.cjs');

let opts;
try { opts = ie.parseArgs(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(2); }

/**
 * THE EDITION'S deploy.config.json ENTRIES (PLAN.md, "Deploying the editions"): its fragment alone, composed with another demo's
 * where `--with` names one, and onto a deployment's own file where `--onto` names it. Composition is additive and refuses two
 * declarations of one thing that differ, naming it. Nothing is written: the result is printed for the deployer to put in place.
 */
async function config() {
  const own = await import('../../demo/portable-assistants/integrated/deployment-config.js');
  const declared = opts.connectors ? JSON.parse(fs.readFileSync(opts.connectors, 'utf8'))?.connectors : undefined;
  if (opts.connectors && !Array.isArray(declared)) throw new Error(`${opts.connectors} holds no "connectors" list`);
  const fragments = [own.integratedDeployFragment(declared)];
  if (opts.with.includes('field-service')) fragments.push((await import('../../demo/field-service/deployment-config.js')).fieldServiceDeployFragment());
  const compose = require('./lib/deploy-config-compose.cjs');
  const out = opts.onto ? compose.composeOnto(JSON.parse(fs.readFileSync(opts.onto, 'utf8')), ...fragments) : compose.composeDeployConfig(...fragments);
  console.log(JSON.stringify(out, null, 2));
}

config().catch((err) => { console.error(err?.message ?? err); process.exit(2); });
