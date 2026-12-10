#!/usr/bin/env node
/**
 * THE OPERATOR'S CATCH-UP FOR ACCOUNTS AN IDENTITY PROVIDER PROVISIONS (SPEC-CONNECTORS, "Linking from the identity provider's
 * assignment"): on demand, never on a schedule (tenet D6).
 *
 * Invokes the deployed linker with the operator's own AWS credentials (`lambda:InvokeFunction` on `<instance>-idp-account-linker`),
 * which reads each declared app's current assignments at the identity provider and reconciles each user, then reconciles every person
 * a provisioned connector's rows name. `--prefer-idp <connector id>:<account id>` is the admin action that lets the identity provider's
 * assignment win over an existing link to another person, for that one account (after an `idp-link-conflict` notice). Its operator is
 * proven, not stated: the call carries a SigV4-signed `sts:GetCallerIdentity` request, signed with the same credentials, whose signed
 * header `x-ae-override-digest` is the hash of this exact override. The linker sends it to STS and records the ARN STS answers; an
 * override whose proof STS does not accept is refused whole. The signer must be a principal of the deployment's own AWS account, and
 * each proof is accepted once.
 *
 * `unlink --person <person id>` is the admin action an `idp-answer-unclear` notice names for a person the identity provider no longer
 * shows: it removes every link that person holds at the issuer's provisioned connectors, proven and recorded as an override is.
 *
 * USAGE
 *   AWS_PROFILE=<profile> AE_INSTANCE_NAME=<instance> npm run idp-links -- reconcile --issuer <issuer id> [--prefer-idp <connector>:<account>]...
 *   AWS_PROFILE=<profile> AE_INSTANCE_NAME=<instance> npm run idp-links -- unlink --issuer <issuer id> --person <person id>
 *
 * Exit 0 = reconciled (each outcome printed by result); 1 = the linker failed, or did not finish a part (run it again); 2 = a usage or
 * setup error.
 */
import { createRequire } from 'node:module';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { SignatureV4 } from '@smithy/signature-v4';
import { Sha256 } from '@aws-crypto/sha256-js';

const require = createRequire(import.meta.url);
const { resolveInstanceName } = require('./lib/stack-lookup.cjs');
// THE LINKER'S OWN DIGESTS, HEADER, BODY, LIMIT AND NAME (built by `tsc`, which `npm run idp-links` runs first): one definition each.
const { MAX_OVERRIDES, OVERRIDE_DIGEST_HEADER, STS_PROOF_BODY, overrideDigest, unlinkDigest } = require('../lambda/src/lib/idp-account-linker.js');
const { idpAccountLinkerFunctionName } = require('../lib/config/idp-provisioning.js');

const REGION = process.env.AWS_REGION || 'us-east-1';
const args = process.argv.slice(2);
const flag = (name) => args.flatMap((a, i) => (a === `--${name}` && args[i + 1] ? [args[i + 1]] : []));

/**
 * AN OPERATOR ACTION'S PROOF OF ITS CALLER: a GetCallerIdentity request to this region's STS endpoint, signed with the operator's own
 * credentials, with the digest of this exact action (`overrideDigest`, `unlinkDigest`, `lib/idp-account-linker.ts`) in a signed header.
 */
async function callerProof(digest) {
  const host = `sts.${REGION}.amazonaws.com`;
  const signer = new SignatureV4({ service: 'sts', region: REGION, credentials: fromNodeProviderChain(), sha256: Sha256 });
  const signed = await signer.sign({
    method: 'POST', protocol: 'https:', hostname: host, path: '/', body: STS_PROOF_BODY,
    headers: { host, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', [OVERRIDE_DIGEST_HEADER]: digest },
  });
  return { headers: signed.headers, body: STS_PROOF_BODY };
}

async function main() {
  if (args[0] !== 'reconcile' && args[0] !== 'unlink') {
    console.error('usage: npm run idp-links -- reconcile --issuer <issuer id> [--prefer-idp <connector id>:<account id>]...');
    console.error('       npm run idp-links -- unlink --issuer <issuer id> --person <person id>');
    process.exit(2);
  }
  const issuer = flag('issuer')[0];
  if (!issuer || !/^[a-z][a-z0-9-]{0,63}$/.test(issuer)) { console.error('--issuer names a registry issuer id'); process.exit(2); }
  let payload;
  if (args[0] === 'unlink') {
    const person = flag('person')[0];
    if (!person || !/^[A-Za-z0-9_-]{1,64}$/.test(person)) { console.error('--person names a person by their id, as the notice names them'); process.exit(2); }
    payload = { op: 'unlink', issuer, person, callerProof: await callerProof(unlinkDigest(issuer, person)) };
  } else {
    const preferIdp = flag('prefer-idp');
    if (preferIdp.length > MAX_OVERRIDES) { console.error(`--prefer-idp names at most ${MAX_OVERRIDES} accounts in one run`); process.exit(2); }
    payload = { op: 'reconcile', issuer, ...(preferIdp.length ? { preferIdp, callerProof: await callerProof(overrideDigest(issuer, preferIdp)) } : {}) };
  }
  const functionName = idpAccountLinkerFunctionName(resolveInstanceName(process.env));
  const out = await new LambdaClient({ region: REGION }).send(new InvokeCommand({ FunctionName: functionName, Payload: Buffer.from(JSON.stringify(payload)) }));
  const body = JSON.parse(Buffer.from(out.Payload ?? []).toString('utf8') || 'null');
  if (out.FunctionError) { console.error(`the linker failed: ${body?.errorType || out.FunctionError}: ${body?.errorMessage || ''}`); process.exit(1); }
  const counts = {};
  for (const o of body?.outcomes ?? []) {
    const k = `${o.connectorId ?? '-'} ${o.result}${o.reason ? ` (${o.reason})` : ''}`;
    counts[k] = (counts[k] ?? 0) + 1;
  }
  console.log(`${args[0] === 'unlink' ? 'unlinked a person at' : 'reconciled'} issuer ${issuer} through ${functionName}`);
  for (const [k, n] of Object.entries(counts).sort()) console.log(`  ${n}\t${k}`);
  if (!Object.keys(counts).length) console.log('  nothing to reconcile: no declared app, or the issuer declares no provisioning');
  // A RUN THAT COULD NOT FINISH A PART (the provider or a table did not answer, or the run reached its deadline) is not a reconciled
  // one: every step converges, so it is run again.
  const failed = (body?.outcomes ?? []).filter((o) => o.failed).length;
  if (failed) { console.error(`the catch-up did not finish ${failed} part(s); run it again`); process.exit(1); }
}

main().catch((err) => { console.error(err?.name || 'error', err?.message || ''); process.exit(2); });
