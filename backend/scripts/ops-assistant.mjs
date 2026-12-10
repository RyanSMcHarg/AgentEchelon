/**
 * IMPORT THE OPS ASSISTANT'S SHIPPED MANIFEST AGAIN: `npm run ops-assistant -- import [--dry-run] [--replace]`.
 *
 * `npm run add-assistant-role -- ops-premium` deploys the ops role and, as its last step, imports the ops assistant's
 * first version from its shipped manifest. This runs that same import on its own (`scripts/lib/ops-assistant-import.mjs`,
 * the one implementation): after a role deploy whose import was refused, or to bring a deployment's ops assistant to an
 * edited manifest. A run where the active version already says what the manifest says writes nothing.
 *
 *   --dry-run      print what would happen, and write nothing
 *   --replace      import even though the active version differs from the manifest (a team edited it), or a draft is open
 *   --if-deployed  succeed with nothing written when the ops role is not deployed (the seed phase runs it on every deployment)
 *
 * SWITCHING THE INCIDENT EDITION: `npm run ops-assistant -- import --edition client|integrated [--dry-run]`
 * (demo/portable-assistants/integrated/PLAN.md section 5.1). The plan (`opsEditionPlan`, `scripts/lib/integrated-edition.cjs`)
 * is printed first, and nothing is written until it is confirmed:
 *
 *   client       the PagerDuty trigger and watches detached, then the client edition's version imported and activated over the
 *                active one
 *   integrated   the edition's templates put on the ops assistant, its version imported and activated over the active one, then
 *                the PagerDuty trigger attached on the service team's conversation and the PagerDuty watches on the team's
 *                incident type (`INTEGRATED_SERVICE_TEAM`, demo/portable-assistants/service-team.ts)
 *
 * Each step is the same call the console or its own script makes; a version is undone with `npm run assistant -- rollback`.
 */
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import readline from 'node:readline/promises';
import { importOpsAssistant } from './lib/ops-assistant-import.mjs';
import { profileApiClient, must } from './lib/profile-api-client.mjs';

const require = createRequire(import.meta.url);
const edition = require('./lib/integrated-edition.cjs');

const args = process.argv.slice(2);
if (args[0] !== 'import') {
  console.error('usage: npm run ops-assistant -- import [--dry-run] [--replace] [--if-deployed] [--edition client|integrated]');
  process.exit(2);
}
const editionArg = args.find((a) => a.startsWith('--edition'));
const chosen = editionArg ? (editionArg.split('=')[1] ?? args[args.indexOf(editionArg) + 1]) : null;

if (chosen) {
  let plan;
  try {
    const sources = await import('../../demo/portable-assistants/integrated/integrated-workflows.js');
    const team = await import('../../demo/portable-assistants/service-team.js');
    plan = edition.opsEditionPlan(chosen, {
      templates: sources.INTEGRATED_TEMPLATES, triggers: sources.PAGERDUTY_TRIGGERS, watches: sources.PAGERDUTY_WATCHES,
      teamType: team.INTEGRATED_SERVICE_TEAM.teamType, classification: team.INTEGRATED_SERVICE_TEAM.classification,
    });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  console.log(`The ${chosen} incident edition, in order:`);
  plan.forEach((step, n) => console.log(`  ${n + 1}. ${edition.describeStep(step)}`));
  if (args.includes('--dry-run')) process.exit(0);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question('This imports over the active Ops version. Proceed? [y/N] ')).trim().toLowerCase();
  rl.close();
  if (answer !== 'y' && answer !== 'yes') { console.log('Nothing written.'); process.exit(0); }

  const { call } = await profileApiClient({ prefix: '' });
  for (const step of plan) {
    console.log(`- ${edition.describeStep(step)}`);
    if (step.kind === 'template') {
      const r = spawnSync(step.command[0], step.command.slice(1), { stdio: 'inherit', shell: process.platform === 'win32' });
      if (r.status !== 0) { console.error(`Stopped: the template ${step.template} was not put.`); process.exit(1); }
    } else if (step.kind === 'import') {
      const result = await importOpsAssistant({ edition: step.edition, replace: true });
      if (result.outcome === 'refused') { console.error('Stopped: the import was refused.'); process.exit(1); }
    } else if (step.kind === 'attach') {
      must(await call(step.route, step.body), `attaching ${step.body.platformEvent.detailType}`);
    } else {
      const ids = edition.rulesToDetach(step, must(await call(step.route), `listing ${step.route}`));
      for (const id of ids) must(await call(`${step.route}/${encodeURIComponent(id)}/remove`, {}), `detaching ${id}`);
      if (!ids.length) console.log('  none attached');
    }
  }
  console.log(`The ${chosen} edition is active.`);
  process.exit(0);
}

const result = await importOpsAssistant({ dryRun: args.includes('--dry-run'), replace: args.includes('--replace') });
if (result.outcome === 'refused' && result.notDeployed && args.includes('--if-deployed')) {
  console.log('  no ops role on this deployment: nothing to import.');
  process.exit(0);
}
if (result.outcome === 'refused') process.exit(1);
if (result.outcome === 'imported') console.log('  Next: npm run ops-workflows -- add');
