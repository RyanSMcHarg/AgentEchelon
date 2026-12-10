#!/usr/bin/env node
/**
 * IS THIS DEPLOYMENT READY TO DEPLOY? (`npm run ready`, from backend/, with the deployment's AWS profile)
 *
 * Synthesizes the app with deploy.config.json, the same context `npm run deploy` forwards, and reads from the templates what
 * must already exist (scripts/lib/deploy-readiness.cjs): every secret a stack is granted by its fixed name, and every partner
 * event source a stack puts a rule on. Then it asks AWS whether each exists, without reading any secret's value
 * (`DescribeSecret`), and whether each partner source is associated (`DescribeEventSource`). It also reports every value in
 * deploy.config.json that still carries an example's placeholder, and every connector's `link.surfaceRedirectUri` that is not
 * under the deployed person pages' URL.
 *
 * Writes nothing and deploys nothing. Exits 1 when anything required is missing, 0 when the deploy can go.
 *
 *   npm run ready
 *   npm run ready -- --skip-synth     read the last synthesis in cdk.out.ready instead of synthesizing again
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SecretsManagerClient, DescribeSecretCommand } from '@aws-sdk/client-secrets-manager';
import { EventBridgeClient, DescribeEventSourceCommand, DescribeEventBusCommand } from '@aws-sdk/client-eventbridge';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';

const require = createRequire(import.meta.url);
const { contextFlagsFromConfig, readDeployConfig, resolveFrontendTargets, spawnPlan } = require('./lib/deploy-guards.cjs');
const { pinDeployRegion } = await import('./lib/deploy-region.mjs');
const { requiredFromTemplates, secretWeight, placeholdersIn, surfaceRedirectFindings } = require('./lib/deploy-readiness.cjs');

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(BACKEND_DIR, 'cdk.out.ready');
// The region the CDK CLI would pick, pinned to AWS_REGION for every child (scripts/lib/deploy-region.mjs).
const REGION = await pinDeployRegion();
const skipSynth = process.argv.includes('--skip-synth');

const config = readDeployConfig(path.join(BACKEND_DIR, 'deploy.config.json'));
if (!Object.keys(config).length) {
  console.error('✗ backend/deploy.config.json is missing or empty. Compose it first (each demo README, "Deploying it").');
  process.exit(1);
}

let missing = 0;
const line = (ok, label, detail) => {
  console.log(`${ok === true ? '[ok]  ' : ok === 'warn' ? '[warn]' : '[MISS]'} ${label}`);
  if (detail) console.log(`       ${detail}`);
  if (ok === false) missing += 1;
};

// ── 1. PLACEHOLDERS LEFT IN deploy.config.json ─────────────────────────────────────────────────────────
console.log('\ndeploy.config.json');
const placeholders = placeholdersIn(config);
if (!placeholders.length) line(true, 'no example placeholder is left');
for (const p of placeholders) line(false, `${p.path} is still a placeholder`, p.value);

// ── 2. SYNTHESIZE WITH THE DEPLOY'S OWN CONTEXT ──────────────────────────────────────────────────────
if (!skipSynth) {
  console.log('\nSynthesizing with deploy.config.json (a few minutes)...');
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  const targets = resolveFrontendTargets(process.env);
  const plan = spawnPlan('npx', ['cdk', 'synth', '--quiet', '-o', OUT_DIR, ...contextFlagsFromConfig(config)], { backendDir: BACKEND_DIR });
  const res = spawnSync(plan.file, plan.args, {
    cwd: BACKEND_DIR, stdio: ['ignore', 'ignore', 'inherit'], shell: plan.shell,
    env: { ...process.env, STACK_PREFIX: targets.prefix, FRONTEND_STACK_NAME: targets.chat, ADMIN_FRONTEND_STACK_NAME: targets.admin },
  });
  if (res.status !== 0) {
    console.error(`✗ Synthesis failed (exit ${res.status}): the deploy would fail the same way. Fix what it names above.`);
    process.exit(1);
  }
}
if (!fs.existsSync(OUT_DIR)) {
  console.error(`✗ No synthesis at ${OUT_DIR}. Run without --skip-synth.`);
  process.exit(1);
}
const templates = Object.fromEntries(fs.readdirSync(OUT_DIR).filter((f) => f.endsWith('.template.json'))
  .map((f) => [f, JSON.parse(fs.readFileSync(path.join(OUT_DIR, f), 'utf8'))]));
const { secrets, partnerSources } = requiredFromTemplates(templates);

// ── 3. EVERY SECRET A STACK READS BY NAME ─────────────────────────────────────────────────────────────
console.log('\nSecrets (existence only; no value is read)');
const sm = new SecretsManagerClient({ region: REGION });
for (const name of secrets) {
  try {
    await sm.send(new DescribeSecretCommand({ SecretId: name }));
    line(true, name);
  } catch (err) {
    if (err?.name !== 'ResourceNotFoundException') line(false, name, `could not be checked: ${err?.name ?? err}`);
    else if (secretWeight(name) === 'required') line(false, name, 'not stored: the connector README names its shape');
    else line('warn', name, 'not stored: the feature that reads it is off until it is');
  }
}
if (!secrets.length) line(true, 'no stack reads a secret by name');

// ── 4. EVERY PARTNER EVENT SOURCE A STACK PUTS A RULE ON ──────────────────────────────────────────────
console.log('\nPartner event sources');
const eb = new EventBridgeClient({ region: REGION });
for (const name of partnerSources) {
  let state;
  try {
    state = (await eb.send(new DescribeEventSourceCommand({ Name: name }))).State;
  } catch (err) {
    line(false, name, err?.name === 'ResourceNotFoundException' ? 'no such source in this account and region: create it at the vendor (its README step)' : `could not be checked: ${err?.name ?? err}`);
    continue;
  }
  let bus = false;
  try { await eb.send(new DescribeEventBusCommand({ Name: name })); bus = true; } catch { /* not associated */ }
  if (state === 'ACTIVE' && bus) line(true, name);
  else line(false, name, `source is ${state ?? 'unknown'}${bus ? '' : ' and has no event bus'}: associate it with an event bus in the EventBridge console, Partner event sources`);
}
if (!partnerSources.length) line(true, 'no stack reads a partner event source');

// ── 5. THE SURFACE RETURN PAGES, AGAINST THE DEPLOYED PERSON PAGES ────────────────────────────────────
const declared = (Array.isArray(config.connectors) ? config.connectors : []).filter((c) => c?.link?.surfaceRedirectUri);
if (declared.length) {
  console.log('\nVendor link return pages');
  let pagesUrl;
  try {
    const stack = `${resolveFrontendTargets(process.env).prefix}PersonApi`;
    const out = await new CloudFormationClient({ region: REGION }).send(new DescribeStacksCommand({ StackName: stack }));
    pagesUrl = out.Stacks?.[0]?.Outputs?.find((o) => o.OutputKey === 'PersonPagesUrl')?.OutputValue;
  } catch { /* not deployed */ }
  const findings = surfaceRedirectFindings(config, pagesUrl);
  if (!findings.length) line(true, `each connector returns to ${pagesUrl}`);
  for (const f of findings) {
    if (!f.expected) line('warn', `${f.connector}: the person pages are not deployed yet`, 'the first deploy prints PersonPagesUrl; set link.surfaceRedirectUri and the vendor redirect URLs from it, then deploy again');
    else line(false, `${f.connector}: link.surfaceRedirectUri is not the deployed page`, `declared ${f.declared}\n       expected ${f.expected}`);
  }
}

console.log(missing ? `\n✗ ${missing} missing. The deploy can run, but what is missing refuses its work until it is in place.` : '\n✓ Ready to deploy: npm run deploy');
process.exit(missing ? 1 : 0);
