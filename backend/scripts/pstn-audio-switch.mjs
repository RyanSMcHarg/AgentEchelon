#!/usr/bin/env node
/**
 * THE SWITCH: points an EXISTING Amazon Chime SDK SIP media application at this deployment's dispatcher, or back
 * (DESIGN-ASSISTANT-MEETINGS C.2.1, "Making the adapter's function the SIP media application's endpoint").
 *
 * An operator step, under the operator's own credentials: no function in the deployment holds chime:UpdateSipMediaApplication.
 * Note: AWS no longer offers PSTN Audio to new customers (maintenance mode since 2026-09-29), so this never creates anything:
 * it changes the one application's endpoint, and records the previous one so `--to=previous` restores it.
 *
 *   node scripts/pstn-audio-switch.mjs --profile <p> --check
 *   node scripts/pstn-audio-switch.mjs --profile <p> --to=deployment [--creating-stack <name>]
 *   node scripts/pstn-audio-switch.mjs --profile <p> --to=previous
 *
 * The application comes from `pstnAudio.sipMediaApplicationId` in deploy.config.json (or `--sma <id>`). `--creating-stack` names
 * the stack that created the application: before the switch, termination protection is turned on for it and a stack policy
 * refuses replacing or deleting its PSTN resources, because a deletion could not be undone without an AWS exception.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const { resolveStackPrefix, resolveInstanceName } = createRequire(import.meta.url)('./lib/stack-lookup.cjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return undefined;
  return args[i].includes('=') ? args[i].split('=').slice(1).join('=') : args[i + 1];
};
const has = (name) => args.some((a) => a === `--${name}`);

const profile = flag('profile');
const region = flag('region') ?? 'us-east-1';
const to = flag('to');
const configPath = path.join(here, '..', 'deploy.config.json');
const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
const smaId = flag('sma') ?? config.pstnAudio?.sipMediaApplicationId;
const instance = config.instanceName ?? resolveInstanceName(process.env);
const prefix = flag('stack-prefix') ?? resolveStackPrefix(process.env);
const previousParam = `/${instance}/pstn-audio/previous-endpoint`;

if (!profile || !smaId || (!has('check') && !has('protect') && !['deployment', 'previous'].includes(to ?? ''))) {
  console.error('usage: pstn-audio-switch.mjs --profile <p> (--check | --to=deployment [--creating-stack <name>] | --to=previous) [--sma <id>]');
  process.exit(2);
}

const aws = (...a) => JSON.parse(execFileSync('aws', [...a, '--profile', profile, '--region', region, '--output', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) || '{}');
const tryAws = (...a) => { try { return aws(...a); } catch { return undefined; } };
const mask = (s) => String(s).replace(/\d{12}/g, '<account>');

const app = aws('chime-sdk-voice', 'get-sip-media-application', '--sip-media-application-id', smaId).SipMediaApplication;
const current = app.Endpoints?.[0]?.LambdaArn;
const dispatcher = tryAws('cloudformation', 'describe-stacks', '--stack-name', `${prefix}PstnAudio`)?.Stacks?.[0]?.Outputs?.find((o) => o.OutputKey === 'DispatcherArn')?.OutputValue;
const previous = tryAws('ssm', 'get-parameter', '--name', previousParam)?.Parameter?.Value;
const rules = (tryAws('chime-sdk-voice', 'list-sip-rules', '--sip-media-application-id', smaId)?.SipRules ?? []).map((r) => `${r.Name} (${r.TriggerType}${r.Disabled ? ', disabled' : ''})`);

function report() {
  console.log(`SIP media application  ${app.Name} (${smaId})`);
  console.log(`  endpoint now          ${mask(current)}`);
  console.log(`  this deployment's     ${dispatcher ? mask(dispatcher) : 'NOT DEPLOYED (no PstnAudio stack output)'}`);
  console.log(`  recorded previous     ${previous ? mask(previous) : 'none'}`);
  console.log(`  SIP rules             ${rules.join('; ') || 'none'}`);
  console.log(`  points at deployment  ${current && current === dispatcher ? 'YES' : 'no'}`);
}

function protect(stackName) {
  // TERMINATION PROTECTION and a STACK POLICY on the stack that created the PSTN resources, before anything changes.
  aws('cloudformation', 'update-termination-protection', '--enable-termination-protection', '--stack-name', stackName);
  const resources = aws('cloudformation', 'list-stack-resources', '--stack-name', stackName).StackResourceSummaries ?? [];
  const pstn = resources.filter((r) => /SipMediaApp|SipRule|VoiceConnector|PhoneNumber|ChimeSDKVoice|PSTNResources/i.test(`${r.ResourceType} ${r.LogicalResourceId}`)).map((r) => r.LogicalResourceId);
  const policy = {
    Statement: [
      { Effect: 'Allow', Principal: '*', Action: 'Update:*', Resource: '*' },
      ...(pstn.length ? [{ Effect: 'Deny', Principal: '*', Action: ['Update:Replace', 'Update:Delete'], Resource: pstn.map((id) => `LogicalResourceId/${id}`) }] : []),
    ],
  };
  aws('cloudformation', 'set-stack-policy', '--stack-name', stackName, '--stack-policy-body', JSON.stringify(policy));
  console.log(`protected ${stackName}: termination protection on; replace and delete refused for ${pstn.join(', ') || 'no PSTN resources found'}`);
}

report();
if (has('check')) process.exit(0);
// PROTECT ALONE: the creating stack's termination protection and stack policy, without switching.
if (has('protect')) { const c = flag('creating-stack'); if (!c) { console.error('✗ --protect needs --creating-stack'); process.exit(2); } protect(c); process.exit(0); }

if (to === 'deployment') {
  if (!dispatcher) { console.error('✗ deploy the PstnAudio stack first'); process.exit(1); }
  if (current === dispatcher) { console.log('already points at this deployment'); process.exit(0); }
  const creating = flag('creating-stack');
  if (!creating) { console.error('✗ name the stack that created the application (--creating-stack), so it is protected before the switch'); process.exit(1); }
  protect(creating);
  // RECORD THE PREVIOUS ENDPOINT FIRST, so a rollback is one call.
  if (current) aws('ssm', 'put-parameter', '--name', previousParam, '--type', 'String', '--overwrite', '--value', current);
  aws('chime-sdk-voice', 'update-sip-media-application', '--sip-media-application-id', smaId, '--endpoints', JSON.stringify([{ LambdaArn: dispatcher }]));
  const after = aws('chime-sdk-voice', 'get-sip-media-application', '--sip-media-application-id', smaId).SipMediaApplication.Endpoints?.[0]?.LambdaArn;
  console.log(after === dispatcher ? '✓ switched to this deployment' : `✗ the endpoint reads ${mask(after)}`);
  process.exit(after === dispatcher ? 0 : 1);
}

if (to === 'previous') {
  if (!previous) { console.error('✗ no previous endpoint is recorded'); process.exit(1); }
  aws('lambda', 'get-function', '--function-name', previous); // throws if the previous handler is gone
  aws('chime-sdk-voice', 'update-sip-media-application', '--sip-media-application-id', smaId, '--endpoints', JSON.stringify([{ LambdaArn: previous }]));
  console.log('✓ restored the previous endpoint');
  console.log('  note: the previous handler\'s resource policy may admit any SIP media application (no aws:SourceArn); its owner should add one.');
}
