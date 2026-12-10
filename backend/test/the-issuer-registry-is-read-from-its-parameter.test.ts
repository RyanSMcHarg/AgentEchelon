/**
 * THE TRUSTED-ISSUER REGISTRY IS READ FROM ITS PARAMETER, NOT CARRIED IN EVERY ENVIRONMENT.
 *
 * Carried by value, the registry grew every function that keys a person by its whole length, and four issuers put the
 * routers and the credential exchange past Lambda's 4 KB. So `Identity` publishes it once, beside the classification
 * rows, and every such function reads it with those rows (`loadProfileRegistry`), told so by a short marker in its
 * `TRUSTED_ISSUERS` that carries a hash of the registry.
 *
 * Synthesized, with a guest issuer and a customers' pool beside the deployment's own:
 *  - `Identity` publishes the parameter, holding every issuer;
 *  - every function that keys a person carries the same marker and no copy of the registry; the edge authorizers keep
 *    theirs, which carries each issuer's checks;
 *  - every role's registry read reaches the parameter, and every role is denied a write to it;
 *  - no function attached to a VPC is told to read it, since the analytics VPC has no route to SSM.
 * At runtime:
 *  - the registry is read with the rows, and `trustedIssuers` answers from that read;
 *  - DENY: before the read, it trusts nobody, never the registry a deployment that declares none would get;
 *  - DENY: a read that fails fails the load, so no handler runs on an issuer set it could not read.
 */
import * as path from 'path';
import { SYNTH_CAPABILITIES, SYNTH_GUEST_ISSUERS, SYNTH_GUEST_PROFILES, synthesizeApp, type SynthVariant } from '../lib/docs/api-contract';
import { ISSUER_REGISTRY_FROM_PARAMETER } from '../lib/config/issuers';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ISSUER_KEY = '/agent-echelon/registry/issuers';

type Resource = { Type: string; Properties?: Record<string, any> };
type Templates = Record<string, { Resources?: Record<string, Resource> }>;

const VARIANT: SynthVariant = {
  id: 'guest+customers',
  context: { analyticsMode: 'aurora', capabilities: [...SYNTH_CAPABILITIES], issuers: SYNTH_GUEST_ISSUERS, profiles: [...SYNTH_GUEST_PROFILES] },
};

const text = (v: unknown): string => JSON.stringify(v);

describe('synthesized', () => {
  let templates: Templates;
  const functions = (): Array<{ at: string; r: Resource }> => Object.entries(templates).flatMap(([stack, t]) =>
    Object.entries(t.Resources ?? {}).filter(([, r]) => r.Type === 'AWS::Lambda::Function').map(([id, r]) => ({ at: `${stack}/${id}`, r })));
  const policies = (): Resource[] => Object.values(templates).flatMap((t) =>
    Object.values(t.Resources ?? {}).filter((r) => r.Type === 'AWS::IAM::ManagedPolicy'));

  beforeAll(() => {
    templates = synthesizeApp(REPO_ROOT, VARIANT).templates as Templates;
  }, 600_000);

  it('Identity publishes the parameter, holding every issuer', () => {
    const params = Object.values(templates.AgentEchelonIdentity.Resources ?? {})
      .filter((r) => r.Type === 'AWS::SSM::Parameter' && r.Properties?.Name === ISSUER_KEY);
    expect(params).toHaveLength(1);
    for (const id of ['deployment', 'guest', 'customers']) expect(text(params[0].Properties?.Value)).toContain(`\\"id\\":\\"${id}\\"`);
    // Published nowhere else.
    const elsewhere = Object.entries(templates).filter(([stack, t]) => stack !== 'AgentEchelonIdentity'
      && Object.values(t.Resources ?? {}).some((r) => r.Type === 'AWS::SSM::Parameter' && r.Properties?.Name === ISSUER_KEY));
    expect(elsewhere).toEqual([]);
  });

  it('every function that keys a person carries one marker and no copy, but the edge authorizers', () => {
    const carriers = functions().filter(({ r }) => r.Properties?.Environment?.Variables?.TRUSTED_ISSUERS !== undefined);
    const edge = carriers.filter(({ at }) => /EdgeAuthorizerFn/.test(at));
    const rest = carriers.filter(({ at }) => !/EdgeAuthorizerFn/.test(at));
    expect(edge.length).toBeGreaterThanOrEqual(2);
    expect(rest.length).toBeGreaterThan(20);
    const values = new Set(rest.map(({ r }) => r.Properties!.Environment.Variables.TRUSTED_ISSUERS));
    expect(values.size).toBe(1);
    const [marker] = [...values];
    expect(marker).toMatch(new RegExp(`^${ISSUER_REGISTRY_FROM_PARAMETER}[0-9a-f]{16}$`));
    for (const { r } of edge) expect(text(r.Properties!.Environment.Variables.TRUSTED_ISSUERS)).toContain('verify');
  });

  it('every role\'s registry read reaches the parameter, and every role is denied a write to it', () => {
    const statements = policies().flatMap((p) => p.Properties?.PolicyDocument?.Statement ?? []);
    const reads = statements.filter((s: any) => s.Sid === 'ReadTheIssuerRegistry');
    const denials = statements.filter((s: any) => s.Sid === 'NeverWriteTheProfileRegistry');
    expect(reads.length).toBeGreaterThan(5);
    // A boundary carries the read too, so there are more reads than denials (one per stack).
    expect(denials.length).toBeGreaterThan(5);
    for (const s of reads) {
      expect(s.Action).toBe('ssm:GetParameter');
      expect(text(s.Resource)).toContain(`parameter${ISSUER_KEY}`);
    }
    for (const s of denials) {
      expect(s.Effect).toBe('Deny');
      expect(text(s.Resource)).toContain(`parameter${ISSUER_KEY}`);
    }
  });

  it('no function attached to a VPC is told to read it', () => {
    const inVpc = functions().filter(({ r }) => r.Properties?.VpcConfig
      && String(r.Properties?.Environment?.Variables?.TRUSTED_ISSUERS ?? '').startsWith(ISSUER_REGISTRY_FROM_PARAMETER));
    expect(inVpc.map(({ at }) => at)).toEqual([]);
  });
});

describe('at runtime', () => {
  const REGISTRY = JSON.stringify([{ id: 'deployment', kind: 'cognito-pool', pool: 'us-east-1_Self', clearance: { groups: true }, admin: true }]);
  const saved = { ...process.env };

  const load = () => {
    jest.resetModules();
    process.env.AE_PROFILE_REGISTRY_PATH = '/agent-echelon/registry/classification';
    process.env.TRUSTED_ISSUERS = `${ISSUER_REGISTRY_FROM_PARAMETER}0123456789abcdef`;
    delete process.env.USER_POOL_ID;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const registry = require('../lib/profile-registry');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const issuers = require('../lambda/src/lib/trusted-issuers');
    const { DEFAULT_PROFILES_CONFIG, registryRowsOf, registryRowValue } = require('../lib/config/profiles');
    const rows = registryRowsOf(DEFAULT_PROFILES_CONFIG).map(registryRowValue);
    registry.__setRegistryRowReaderForTest(async () => rows);
    return { registry, issuers };
  };

  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const registry = require('../lib/profile-registry');
    registry.__setRegistryRowReaderForTest(undefined);
    registry.__setIssuerRegistryReaderForTest(undefined);
    process.env = { ...saved };
  });

  it('reads the registry with the rows, and answers from that read', async () => {
    const { registry, issuers } = load();
    const names: string[] = [];
    registry.__setIssuerRegistryReaderForTest(async (name: string) => { names.push(name); return REGISTRY; });
    await registry.loadProfileRegistry();
    expect(names).toEqual([ISSUER_KEY]);
    expect(issuers.trustedIssuers().map((t: { id: string; pool?: string }) => [t.id, t.pool])).toEqual([['deployment', 'us-east-1_Self']]);
  });

  it('DENY: before the read, trusts nobody, never the registry of a deployment that declares none', () => {
    const { registry, issuers } = load();
    registry.__setIssuerRegistryReaderForTest(async () => REGISTRY);
    process.env.USER_POOL_ID = 'us-east-1_Self';
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(issuers.trustedIssuers()).toEqual([]);
    expect(issuers.issuerById('deployment')).toBeNull();
    expect(error.mock.calls.some((c) => String(c[0]).includes('[SecurityEvent]'))).toBe(true);
    error.mockRestore();
  });

  it('DENY: a read that fails fails the load', async () => {
    const { registry, issuers } = load();
    registry.__setIssuerRegistryReaderForTest(async () => { throw new Error('ParameterNotFound'); });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(registry.loadProfileRegistry()).rejects.toThrow('ParameterNotFound');
    expect(issuers.trustedIssuers()).toEqual([]);
    (console.error as jest.Mock).mockRestore();
  });

  it('reads nothing for a function that carries the registry by value', async () => {
    const { registry } = load();
    process.env.TRUSTED_ISSUERS = REGISTRY;
    const reader = jest.fn(async () => REGISTRY);
    registry.__setIssuerRegistryReaderForTest(reader);
    await registry.loadProfileRegistry();
    expect(reader).not.toHaveBeenCalled();
  });
});
