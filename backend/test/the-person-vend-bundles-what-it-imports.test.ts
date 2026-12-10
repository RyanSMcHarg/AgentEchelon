/**
 * THE PERSON VEND'S BUNDLE LOADS ON THE RUNTIME IT IS DEPLOYED TO.
 *
 * The app enables `@aws-cdk/aws-lambda-nodejs:sdkV3ExcludeSmithyPackages`, so a function bundled with the default externals
 * leaves every `@aws-sdk/*` and `@smithy/*` package to the Lambda runtime. The runtime does not ship `@smithy/signature-v4`,
 * which the vend imports itself to sign its Chime SDK requests: on dev the vend failed to load on every invoke, so the Slack
 * ingress refused every URL check as `handshake-unverified`, while synthesis (bundling off) and every unit test passed.
 *
 * So this bundles the vend's entry the way CDK does for its settings, and requires that nothing but a Node.js built-in is left for
 * the runtime to provide.
 */
import * as path from 'path';
import { builtinModules } from 'module';
import { buildSync } from 'esbuild';
import { PERSON_VEND_BUNDLING } from '../lib/stacks/connectors-stack';

const ENTRY = path.join(__dirname, '../lambda/src/connector-person-vend.ts');
/** The externals CDK passes with the app's flag on: none when the SDK is bundled, else the SDK and Smithy. */
const cdkExternals = (b: { bundleAwsSDK?: boolean }): string[] => (b.bundleAwsSDK ? [] : ['@aws-sdk/*', '@smithy/*']);
const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
/** The SDK's optional signers, required inside a `try` and used only for SigV4a or the CRT, which this deployment never asks for. */
const NEVER_LOADED = new Set(['@aws-sdk/signature-v4-crt', '@aws-sdk/signature-v4a']);

const bundle = (external: string[]): string => buildSync({
  entryPoints: [ENTRY], bundle: true, platform: 'node', target: 'node20', format: 'cjs',
  mainFields: ['module', 'main'], minify: false, write: false, logLevel: 'silent', external,
}).outputFiles[0].text;

describe('the person vend bundle', () => {
  it('bundles its own AWS SDK and Smithy packages', () => {
    expect(PERSON_VEND_BUNDLING.bundleAwsSDK).toBe(true);
  });

  it('leaves nothing but a Node.js built-in for the runtime to provide', () => {
    const code = bundle(cdkExternals(PERSON_VEND_BUNDLING));
    const left = [...code.matchAll(/require\(\s*["']([^"'./][^"']*)["']\s*\)/g)].map((m) => m[1]).filter((m) => !BUILTINS.has(m) && !NEVER_LOADED.has(m));
    expect([...new Set(left)].sort()).toEqual([]);
  }, 120_000);

  it('the check is not vacuous: with the default externals the signer is left to the runtime', () => {
    expect(bundle(cdkExternals({}))).toMatch(/require\(\s*["']@smithy\/signature-v4["']\s*\)/);
  }, 120_000);
});
