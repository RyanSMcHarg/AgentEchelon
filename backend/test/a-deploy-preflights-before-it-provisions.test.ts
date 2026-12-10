/**
 * What `npm run deploy` settles before CloudFormation starts, so a first deploy that cannot finish
 * refuses up front instead of failing partway with stacks provisioned (scripts/lib/deploy-guards.cjs,
 * scripts/lib/deploy-region.mjs).
 *
 *  - A CONFIGURED VALUE NEVER REACHES A SHELL. The Windows deploy ran the CDK CLI through `cmd.exe`, which
 *    split `sleepCheckRate=rate(15 minutes)` and would read a metacharacter as syntax.
 *  - THE FRONTEND IS INSTALLED BEFORE THE BACKEND DEPLOYS. The Quick Start installed only the backend, so
 *    the publish step after the backend pass failed with no app published.
 *  - THE REGION CAN HOLD WHAT THE DEPLOYMENT RESERVES. A new account's Lambda concurrency quota is often
 *    far below the default, and a reservation it cannot grant fails the stack partway.
 *  - ONE REGION. The CDK CLI picked the profile's region while the scripts read `AWS_REGION` alone, so the
 *    stacks and their output lookups could land in different regions.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

const {
  spawnPlan,
  frontendInstallGap,
  reservedConcurrencyOf,
  reservationsToGrant,
  concurrencyVerdict,
  LAMBDA_MIN_UNRESERVED,
  DEPLOY_STEPS,
} = require('../scripts/lib/deploy-guards.cjs');

const BACKEND_DIR = path.resolve(__dirname, '..');

describe('a configured value never reaches a shell', () => {
  it('runs the CDK CLI as its own entry point under this Node, with no shell, on every platform', () => {
    for (const platform of ['win32', 'linux', 'darwin']) {
      const plan = spawnPlan('npx', ['cdk', 'deploy', '--context', 'sleepCheckRate=rate(15 minutes)'], { backendDir: BACKEND_DIR, platform });
      expect(plan.shell).toBe(false);
      expect(plan.file).toBe(process.execPath);
      expect(plan.args[0]).toBe(path.join(BACKEND_DIR, 'node_modules', 'aws-cdk', 'bin', 'cdk'));
      expect(plan.args.slice(1)).toEqual(['deploy', '--context', 'sleepCheckRate=rate(15 minutes)']);
    }
    expect(fs.existsSync(spawnPlan('npx', ['cdk'], { backendDir: BACKEND_DIR }).args[0])).toBe(true);
  });

  it('delivers a value with spaces and shell metacharacters as one intact argument', () => {
    const value = 'k=rate(15 minutes) & echo pwned | x > y "q" %PATH%';
    const plan = spawnPlan('node', ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', value], { backendDir: BACKEND_DIR });
    const res = spawnSync(plan.file, plan.args, { encoding: 'utf8', shell: plan.shell });
    expect(JSON.parse(res.stdout)).toEqual([value]);
  });

  it('runs npm as its JavaScript entry point under this Node, with no shell, and refuses any other command', () => {
    const plan = spawnPlan('npm', ['run', 'x&calc'], { backendDir: BACKEND_DIR, npmCli: '/n/npm-cli.js' });
    expect(plan).toEqual({ file: process.execPath, args: ['/n/npm-cli.js', 'run', 'x&calc'], shell: false });
    expect(fs.existsSync(spawnPlan('npm', ['--version'], { backendDir: BACKEND_DIR }).args[0])).toBe(true);
    const res = spawnSync(...((p) => [p.file, p.args, { encoding: 'utf8' as const, shell: p.shell }] as const)(spawnPlan('npm', ['--version'], { backendDir: BACKEND_DIR })));
    expect(res.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    expect(() => spawnPlan('cmd', ['/c', 'dir'], { backendDir: BACKEND_DIR })).toThrow(/only npx cdk, node and npm/);
  });

  it('is how every deploy script starts the CDK CLI', () => {
    for (const script of ['deploy.mjs', 'deploy-stack.mjs', 'deploy-ready.mjs']) {
      const src = fs.readFileSync(path.join(BACKEND_DIR, 'scripts', script), 'utf8');
      expect(src).not.toMatch(/spawnSync\('npx'/);
      expect(src).not.toMatch(/shell: process\.platform === 'win32'/);
      expect(src).toMatch(/spawnPlan\(/);
    }
  });
});

describe('the frontend is installed before the backend deploys', () => {
  it('names the install when the frontend has no dependencies, and passes once it does', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-fe-'));
    expect(frontendInstallGap({ frontendDir: dir })).toMatch(/cd frontend && npm ci/);
    fs.mkdirSync(path.join(dir, 'node_modules', 'vite'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'vite', 'package.json'), '{}');
    expect(frontendInstallGap({ frontendDir: dir })).toBeNull();
  });

  it('is checked before the first stack is touched', () => {
    expect(DEPLOY_STEPS.indexOf('assertFrontendInstalled')).toBeGreaterThan(DEPLOY_STEPS.indexOf('resolveContext'));
    expect(DEPLOY_STEPS.indexOf('assertFrontendInstalled')).toBeLessThan(DEPLOY_STEPS.indexOf('deployBackend'));
  });

  it('is in the Quick Start before the deploy, as the lockfile install', () => {
    const readme = fs.readFileSync(path.join(BACKEND_DIR, '..', 'README.md'), 'utf8');
    const quick = readme.slice(readme.indexOf('### Deploy Backend'));
    const install = quick.search(/cd frontend\s+npm ci/);
    expect(install).toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(quick.indexOf('npm run deploy'));
    const doctor = fs.readFileSync(path.join(BACKEND_DIR, 'scripts', 'deployment-doctor.mjs'), 'utf8');
    expect(doctor).not.toMatch(/Run "npm install"/);
  });
});

describe('the region can hold what the deployment reserves', () => {
  /** A cloud assembly: one stack in the deploy region with a nested stack, one bound to another region. */
  function assembly() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ae-asm-'));
    const fn = (n?: number) => ({ Type: 'AWS::Lambda::Function', Properties: n === undefined ? {} : { ReservedConcurrentExecutions: n } });
    const write = (f: string, o: unknown) => fs.writeFileSync(path.join(dir, f), JSON.stringify(o));
    write('manifest.json', {
      artifacts: {
        'AcmeAssistants.assets': { type: 'cdk:asset-manifest', properties: { file: 'AcmeAssistants.assets.json' } },
        AcmeAssistants: { type: 'aws:cloudformation:stack', environment: 'aws://123/us-east-1', properties: { templateFile: 'AcmeAssistants.template.json' }, dependencies: ['AcmeAssistants.assets'] },
        AcmeFlow: { type: 'aws:cloudformation:stack', environment: 'aws://unknown-account/unknown-region', properties: { templateFile: 'AcmeFlow.template.json' } },
        'AcmeGuardrail-us-west-2': { type: 'aws:cloudformation:stack', environment: 'aws://123/us-west-2', properties: { templateFile: 'g.template.json' } },
        OtherAppStack: { type: 'aws:cloudformation:stack', environment: 'aws://123/us-east-1', properties: { templateFile: 'o.template.json' } },
      },
    });
    write('AcmeAssistants.template.json', { Resources: { Handler: fn(100), Relay: fn(2), Plain: fn() } });
    write('AcmeAssistants.assets.json', { files: { h: { source: { path: 'AcmeAssistantsInner.nested.template.json', packaging: 'file' } }, z: { source: { path: 'asset.zip' } } } });
    write('AcmeAssistantsInner.nested.template.json', { Resources: { Inner: fn(20) } });
    write('AcmeFlow.template.json', { Resources: { Processor: fn(50), Role: { Type: 'AWS::IAM::Role', Properties: { ReservedConcurrentExecutions: 999 } } } });
    write('g.template.json', { Resources: { Far: fn(7) } });
    write('o.template.json', { Resources: { NotOurs: fn(500) } });
    return dir;
  }

  it('sums the reservations of the stacks being deployed, nested stacks included, in the deploy region only', () => {
    const { total, functions } = reservedConcurrencyOf({
      assemblyDir: assembly(),
      stacks: ['AcmeAssistants', 'AcmeFlow', 'AcmeGuardrail-us-west-2'],
      region: 'us-east-1',
    });
    expect(total).toBe(172);
    expect(functions.map((f: { stack: string; reserved: number }) => `${f.stack}:${f.reserved}`).sort()).toEqual(
      ['AcmeAssistants:100', 'AcmeAssistants:2', 'AcmeAssistants:20', 'AcmeFlow:50'].sort(),
    );
  });

  it('refuses a deployment the region can never hold', () => {
    const r = concurrencyVerdict({ reserved: 227, newReserved: 227, accountLimit: 10, unreserved: 10, region: 'us-east-1' });
    expect(r).toMatch(/at least 327/);
    expect(r).toMatch(/Service Quotas/);
  });

  it('refuses new stacks that need more than the region has left, and only those', () => {
    expect(concurrencyVerdict({ reserved: 227, newReserved: 227, accountLimit: 1000, unreserved: 300, region: 'r' })).toMatch(/200 left to reserve/);
    // A redeploy: the stacks exist and hold their reservations already.
    expect(concurrencyVerdict({ reserved: 227, newReserved: 0, accountLimit: 1000, unreserved: 300, region: 'r' })).toBeNull();
    expect(concurrencyVerdict({ reserved: 227, newReserved: 227, accountLimit: 1000, unreserved: 1000, region: 'r' })).toBeNull();
    expect(concurrencyVerdict({ reserved: 900, newReserved: 0, accountLimit: 1000, unreserved: 100, region: 'r' })).toBeNull();
    expect(concurrencyVerdict({ reserved: 901, newReserved: 0, accountLimit: 1000, unreserved: 99, region: 'r' })).toMatch(/at least 1001/);
    expect(LAMBDA_MIN_UNRESERVED).toBe(100);
  });

  it('counts what this deploy adds to an existing stack: a new function\'s reservation and a raise, never what a deployed function holds', () => {
    const functions = [
      { stack: 'AEMessaging', logicalId: 'Held', reserved: 50 },
      { stack: 'AEMessaging', logicalId: 'Raised', reserved: 80 },
      { stack: 'AEMessaging', logicalId: 'Added', reserved: 120 },
      { stack: 'AEMessaging', logicalId: 'Lowered', reserved: 5 },
      { stack: 'AENew', logicalId: 'Fresh', reserved: 30 },
    ];
    const deployed = new Map([['AEMessaging/Held', 50], ['AEMessaging/Raised', 20], ['AEMessaging/Lowered', 10]]);
    // 60 raised, 120 for a function the existing stack gains, 30 for the new stack; nothing for what is held or lowered.
    expect(reservationsToGrant(functions, deployed)).toBe(210);
    // A deployed function with no reservation holds none of it.
    expect(reservationsToGrant([{ stack: 'S', logicalId: 'F', reserved: 40 }], new Map([['S/F', 0]]))).toBe(40);
    // AN EXISTING STACK'S NEW FUNCTION IS REFUSED where the region has too little left, though its stack exists.
    const newReserved = reservationsToGrant(functions, deployed);
    expect(concurrencyVerdict({ reserved: 285, newReserved, accountLimit: 1000, unreserved: 250, region: 'r' })).toMatch(/adds 210 reserved.*150 left to reserve/);
  });

  it('is checked after the safety gate synthesizes the app and before the first stack is touched', () => {
    expect(DEPLOY_STEPS.indexOf('assertConcurrencyFits')).toBeGreaterThan(DEPLOY_STEPS.indexOf('assertOnlyOurStacks'));
    expect(DEPLOY_STEPS.indexOf('assertConcurrencyFits')).toBeLessThan(DEPLOY_STEPS.indexOf('deployBackend'));
  });
});

describe('one region for the stacks and every step after them', () => {
  /** Runs the resolver in a child Node, since it is an ES module. */
  function resolve(env: Record<string, string>, profileRegion: string | null): string {
    const url = 'file://' + path.join(BACKEND_DIR, 'scripts', 'lib', 'deploy-region.mjs').replace(/\\/g, '/');
    const src = `import { pinDeployRegion } from ${JSON.stringify(url)};
      const env = ${JSON.stringify(env)};
      const r = await pinDeployRegion(env, async () => ${profileRegion === null ? "{ throw new Error('Region is missing'); }" : JSON.stringify(profileRegion)});
      process.stdout.write(JSON.stringify([r, env.AWS_REGION]));`;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', src], { encoding: 'utf8' });
    const [region, pinned] = JSON.parse(res.stdout);
    expect(pinned).toBe(region);
    return region;
  }

  it('resolves in the order the CDK CLI does, and pins the answer to AWS_REGION', () => {
    expect(resolve({ AWS_REGION: 'eu-central-1', AWS_DEFAULT_REGION: 'us-west-2' }, 'ap-south-1')).toBe('eu-central-1');
    expect(resolve({ AWS_DEFAULT_REGION: 'us-west-2' }, 'ap-south-1')).toBe('us-west-2');
    expect(resolve({}, 'eu-central-1')).toBe('eu-central-1');
    expect(resolve({}, null)).toBe('us-east-1');
  });

  it('is how every deploy-path script names its region', () => {
    for (const script of ['deploy.mjs', 'deploy-stack.mjs', 'deploy-ready.mjs', 'deploy-frontend.mjs', 'gen-frontend-env.mjs']) {
      const src = fs.readFileSync(path.join(BACKEND_DIR, 'scripts', script), 'utf8');
      expect(src).toMatch(/const REGION = await pinDeployRegion\(\);/);
      expect(src).not.toMatch(/const REGION = process\.env\.AWS_REGION/);
    }
  });
});
