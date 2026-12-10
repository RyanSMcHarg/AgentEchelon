#!/usr/bin/env node
/**
 * THE ADMIN NOTICE BUS REFUSES WHAT ITS POLICY SAYS, ON THE DEPLOYED BUS (DESIGN-EVENT-TARGETS 13.2).
 *
 * `only-a-raiser-puts-an-admin-notice.test.ts` proves the policy at synthesis. This asks the live bus. The caller is
 * an account administrator, whom IAM allows everything, so each refusal below can only be the bus policy's:
 *
 *  - OnlyARaiserPuts: an `ae.alert` put by a principal that is not a raiser is refused.
 *  - NoOtherSource: a put of any other source is refused.
 *  - OnlyADeploySubscribes: creating a rule on the bus, and adding a target to one of its rules, are refused.
 *  - OnlyADeployOrTheSwitchToggles: switching one of its rules off is refused.
 *
 * And, as the positive control, every rule on the bus targets the admin notice run and nothing else
 * (OnlyTheRunIsATarget), and the policy carries each statement by its Sid.
 *
 * Nothing is created: every write here is one the bus refuses. A write the bus does NOT refuse is a failure, and
 * the script undoes it (deletes the probe rule, re-enables the rule, removes the probe target) before exiting.
 *
 * Usage: AWS_PROFILE=... node scripts/deny-test-admin-notice-bus.mjs
 */
import { execFileSync } from 'child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveInstanceName, resolveStackPrefix } = require('./lib/stack-lookup.cjs');
const { pinDeployRegion } = await import('./lib/deploy-region.mjs');

const REGION = await pinDeployRegion();
const BUS = `${resolveInstanceName(process.env)}-admin-notices`;
const PREFIX = resolveStackPrefix(process.env);

const run = (args) => {
  try {
    const out = execFileSync('aws', [...args, '--region', REGION, '--output', 'json'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MSYS_NO_PATHCONV: '1', AWS_PAGER: '' },
    });
    return { ok: true, out: out ? JSON.parse(out) : {} };
  } catch (err) {
    return { ok: false, err: String(err.stderr || err.message) };
  }
};
const refused = (r) => !r.ok && /AccessDenied|not authorized|explicit deny/i.test(r.err);

let failures = 0;
const check = (label, pass, detail = '') => {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${detail ? ` (${detail})` : ''}`);
  if (!pass) failures += 1;
};

const bus = run(['events', 'describe-event-bus', '--name', BUS]);
if (!bus.ok) {
  console.error(`✗ The admin notice bus ${BUS} is not in ${REGION}: ${bus.err.trim()}`);
  process.exit(2);
}
console.log(`Admin notice bus ${BUS} (${REGION}), caller ${run(['sts', 'get-caller-identity']).out.Arn}\n`);

// The policy, by statement.
const sids = JSON.parse(bus.out.Policy || '{"Statement":[]}').Statement.map((s) => String(s.Sid).replace(/^cdk-/, ''));
for (const sid of ['NoOtherSource', 'OnlyARaiserPuts', 'OnlyADeploySubscribes', 'OnlyADeployOrTheSwitchToggles', 'OnlyTheRunIsATarget']) {
  check(`the policy carries ${sid}`, sids.includes(sid));
}

// Puts. PutEvents answers a refusal per entry, with the call itself succeeding.
const put = (source) => {
  const r = run(['events', 'put-events', '--entries', JSON.stringify([{ Source: source, DetailType: 'deny-test', Detail: '{}', EventBusName: BUS }])]);
  if (!r.ok) return r;
  const entry = r.out.Entries?.[0] || {};
  return entry.ErrorCode ? { ok: false, err: `${entry.ErrorCode}: ${entry.ErrorMessage}` } : r;
};
const notRaiser = put('ae.alert');
check('DENY: an administrator, not a raiser, puts ae.alert', refused(notRaiser), notRaiser.ok ? 'it was accepted' : '');
const otherSource = put('deny-test.other');
check('DENY: a put of another source', refused(otherSource), otherSource.ok ? 'it was accepted' : '');

// Rules: the positive control first, then the refused writes against one of them.
const rules = run(['events', 'list-rules', '--event-bus-name', BUS]).out.Rules || [];
check('the bus has its notice rules', rules.length > 0, `${rules.length}`);
const offTarget = [];
for (const rule of rules) {
  const targets = run(['events', 'list-targets-by-rule', '--rule', rule.Name, '--event-bus-name', BUS]).out.Targets || [];
  for (const t of targets) if (!/:function:.*AdminNoticeRun/.test(t.Arn)) offTarget.push(`${rule.Name} -> ${t.Arn}`);
  if (!targets.length) offTarget.push(`${rule.Name} has no target`);
}
check('every rule targets the admin notice run alone', offTarget.length === 0, offTarget.join('; '));

const probeRule = `${PREFIX}-deny-test-probe`;
const createRule = run(['events', 'put-rule', '--name', probeRule, '--event-bus-name', BUS, '--event-pattern', '{"source":["ae.alert"]}', '--state', 'DISABLED']);
check('DENY: an administrator creates a rule on the bus', refused(createRule), createRule.ok ? 'it was created' : '');
if (createRule.ok) run(['events', 'delete-rule', '--name', probeRule, '--event-bus-name', BUS]);

const someRule = rules.find((r) => r.State === 'ENABLED') || rules[0];
if (someRule) {
  const myArn = run(['sts', 'get-caller-identity']).out.Account;
  const target = run(['events', 'put-targets', '--rule', someRule.Name, '--event-bus-name', BUS, '--targets',
    `Id=deny-test,Arn=arn:aws:sqs:${REGION}:${myArn}:deny-test-not-a-queue`]);
  check('DENY: an administrator adds a target to a notice rule', refused(target), target.ok ? 'it was added' : '');
  if (target.ok) run(['events', 'remove-targets', '--rule', someRule.Name, '--event-bus-name', BUS, '--ids', 'deny-test']);

  if (someRule.State === 'ENABLED') {
    const off = run(['events', 'disable-rule', '--name', someRule.Name, '--event-bus-name', BUS]);
    check('DENY: an administrator switches a notice rule off', refused(off), off.ok ? 'it was switched off' : '');
    if (off.ok) run(['events', 'enable-rule', '--name', someRule.Name, '--event-bus-name', BUS]);
  }
}

console.log(`\n${failures ? `✗ ${failures} check(s) failed` : '✓ every check passed'}`);
process.exit(failures ? 1 : 0);
