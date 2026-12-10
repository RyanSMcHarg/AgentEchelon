/**
 * THE FAN-OUT COORDINATOR'S BUNDLE LOADS ON THE RUNTIME IT IS DEPLOYED TO (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 9).
 *
 * The app enables `@aws-cdk/aws-lambda-nodejs:sdkV3ExcludeSmithyPackages`, so a function bundled with the default externals
 * leaves every `@aws-sdk/*` and `@smithy/*` package to the Lambda runtime. The runtime ships the packages its own SDK uses and
 * not `@smithy/fetch-http-handler`, which the Strands SDK imports itself: the coordinator failed to load on every invoke on dev,
 * and every fan-out ended in recovery's fail-soft reply, while synthesis (bundling off) and every unit test passed.
 *
 * So this bundles the coordinator's entry the way CDK does for these settings, and requires that nothing but a Node.js
 * built-in is left for the runtime to provide.
 */
import * as path from 'path';
import { builtinModules } from 'module';
import { buildSync } from 'esbuild';
import { FAN_OUT_BUNDLING } from '../lib/constructs/fan-out-coordinator';

const ENTRY = path.join(__dirname, '../lambda/src/fan-out-coordinator.ts');
/** The externals CDK passes for these settings with the app's flag on: none when the SDK is bundled, else the SDK and Smithy. */
const cdkExternals = (b: { bundleAwsSDK?: boolean }): string[] => (b.bundleAwsSDK ? [] : ['@aws-sdk/*', '@smithy/*']);
const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
/**
 * Names that are never loaded: the SDK's optional signers, required inside a `try` and used only for SigV4a or the CRT, which this
 * deployment never asks for; and the paths `ajv` writes into the source of a compiled validator, text rather than a load.
 */
const NEVER_LOADED = new Set(['@aws-sdk/signature-v4-crt', '@aws-sdk/signature-v4a']);
const isAjvGeneratedPath = (m: string): boolean => /^ajv(-formats)?\/dist\//.test(m);

describe('the fan-out coordinator bundle', () => {
  it('bundles its own AWS SDK and Smithy packages', () => {
    expect(FAN_OUT_BUNDLING.bundleAwsSDK).toBe(true);
  });

  it('leaves nothing but a Node.js built-in for the runtime to provide', () => {
    const out = buildSync({
      entryPoints: [ENTRY], bundle: true, platform: 'node', target: FAN_OUT_BUNDLING.target, format: 'cjs',
      mainFields: ['module', 'main'], minify: false, write: false, logLevel: 'silent', external: cdkExternals(FAN_OUT_BUNDLING),
    });
    const code = out.outputFiles[0].text;
    const left = [...code.matchAll(/require\(\s*["']([^"'./][^"']*)["']\s*\)/g)].map((m) => m[1]).filter((m) => !BUILTINS.has(m) && !NEVER_LOADED.has(m) && !isAjvGeneratedPath(m));
    expect([...new Set(left)].sort()).toEqual([]);
  }, 120_000);

  it('the check is not vacuous: with the default externals the Strands import is left to the runtime', () => {
    const out = buildSync({
      entryPoints: [ENTRY], bundle: true, platform: 'node', target: FAN_OUT_BUNDLING.target, format: 'cjs',
      mainFields: ['module', 'main'], minify: false, write: false, logLevel: 'silent', external: cdkExternals({}),
    });
    expect(out.outputFiles[0].text).toMatch(/require\(\s*["']@smithy\/fetch-http-handler["']\s*\)/);
  }, 120_000);
});
