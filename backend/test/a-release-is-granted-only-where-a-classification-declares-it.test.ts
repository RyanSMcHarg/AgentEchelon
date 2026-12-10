/**
 * A PERSON-APPROVED RELEASE IS GRANTED ONLY WHERE A CLASSIFICATION DECLARES IT (DESIGN-PROCESSES section 13; tenets P4, D3, D12,
 * D15). The platform allows a release, a classification selects it (`releases`), a version's workflow uses it.
 *
 * Synthesized from the field-service demo's classifications:
 *  - `field` declares `releases: ['shared']`: its task service holds `PutItem` only where the key leads `release#shared#field#`,
 *    and no read of the token table;
 *  - `support` grants `shared` and declares no release: it holds nothing for releases;
 *  - the `shared` router holds `GetItem` only where the key leads `release#shared#`, and no write;
 *  - no router holds a write of release items, and no router holds a read of the attachments bucket for a release.
 *
 * And at synth, a declaration naming anything but a shared classification the releasing one grants is refused.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DEFAULT_PROFILES_CONFIG, resolveDeploymentProfiles, validateProfilesConfig, type ProfilesConfig } from '../lib/config/profiles';
import { useDeploymentProfiles } from '../lib/profile-registry';
import { assistantsOf, assistantsStackId } from './helpers/assistants';
import { CLASSIFICATION_TEST_PROPS } from './helpers/synth';
import { FIELD_SERVICE_PROFILES } from '../../demo/field-service/deployment-config';

type Statement = { Sid?: string; Effect?: string; Action: unknown; Resource: unknown; Condition?: Record<string, Record<string, unknown>> };
type Resource = { Type: string; Properties?: Record<string, any> };
const list = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).map((x) => (typeof x === 'string' ? x : JSON.stringify(x)));
const text = (v: unknown) => JSON.stringify(v);

const config = resolveDeploymentProfiles(FIELD_SERVICE_PROFILES);

/** Every statement attached to a role whose logical id matches, inline or by policy. */
function statementsOf(r: Record<string, Resource>, roleId: RegExp): Statement[] {
  const roles = Object.keys(r).filter((id) => r[id].Type === 'AWS::IAM::Role' && roleId.test(id));
  const out: Statement[] = [];
  for (const role of roles) {
    for (const pol of r[role].Properties?.Policies ?? []) out.push(...pol.PolicyDocument.Statement);
    for (const x of Object.values(r)) {
      if ((x.Type === 'AWS::IAM::Policy' || x.Type === 'AWS::IAM::ManagedPolicy') && (text(x.Properties?.Roles) ?? "").includes(role)) out.push(...(x.Properties?.PolicyDocument?.Statement ?? []));
    }
  }
  return out;
}

/** The statements that reach a release item: any whose leading-key condition names a key beginning `release#`. */
const releaseStatements = (s: Statement[]) => s.filter((x) => /"release#/.test(text(x.Condition) ?? ''));
const leadingKeys = (x: Statement) => list(x.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys']);

describe('a release is granted only where a classification declares it', () => {
  const stacks: Record<string, Record<string, Resource>> = {};
  beforeAll(() => {
    useDeploymentProfiles(config);
    for (const c of ['field', 'support', 'shared']) {
      const app = new cdk.App();
      stacks[c] = (Template.fromStack(assistantsOf(c)(app, assistantsStackId(c), CLASSIFICATION_TEST_PROPS as never)).toJSON() as { Resources: Record<string, Resource> }).Resources;
    }
  });
  afterAll(() => useDeploymentProfiles(DEFAULT_PROFILES_CONFIG));

  it('field declares the release; support, which also grants shared, declares none', () => {
    expect(config.classifications.find((c) => c.value === 'field')?.releases).toEqual(['shared']);
    expect(config.classifications.find((c) => c.value === 'support')?.grants).toContain('shared');
    expect(config.classifications.find((c) => c.value === 'support')?.releases).toBeUndefined();
  });

  it('field\'s task service holds PutItem only under release#shared#field#, and no read of release items', () => {
    const s = releaseStatements(statementsOf(stacks.field, /^TaskServiceRole[0-9A-F]{8}$/));
    expect(s).toHaveLength(1);
    expect(list(s[0].Action)).toEqual(['dynamodb:PutItem']);
    expect(leadingKeys(s[0])).toEqual(['release#shared#field#*']);
    expect(s[0].Effect ?? 'Allow').toBe('Allow');
  });

  it('DENY: support holds nothing for releases, on its task service or its router', () => {
    expect(releaseStatements(statementsOf(stacks.support, /./))).toEqual([]);
    expect(text(stacks.support)).not.toContain('RELEASES_TO');
  });

  it('the shared router holds GetItem only under release#shared#, and no write', () => {
    const s = releaseStatements(statementsOf(stacks.shared, /^RouterWorkflowsRole/));
    expect(s).toHaveLength(1);
    expect(list(s[0].Action)).toEqual(['dynamodb:GetItem']);
    expect(leadingKeys(s[0])).toEqual(['release#shared#*']);
    expect(releaseStatements(statementsOf(stacks.shared, /^TaskServiceRole[0-9A-F]{8}$/))).toEqual([]);
  });

  it('DENY: no router holds a write of release items, or a read of the attachments bucket', () => {
    for (const c of ['field', 'support', 'shared']) {
      const router = statementsOf(stacks[c], /^(AgentHandlerRole|RouterWorkflowsRole|RouterNoticesRole)/);
      expect(releaseStatements(router).flatMap((x) => list(x.Action))).not.toContain('dynamodb:PutItem');
      const reads = router.filter((x) => list(x.Action).some((a) => a === 's3:GetObject' || a === 's3:*'));
      expect(reads.filter((x) => text(x.Resource).includes('attachments') || text(x.Resource).includes('generated-docs'))).toEqual([]);
      expect(router.some((x) => x.Sid === 'ReadTheDocumentReleased' || x.Sid === 'WriteOwnReleasesOnly')).toBe(false);
    }
  });

  it('DENY: a declaration naming anything but a shared classification the releasing one grants is refused at synth', () => {
    const withRelease = (value: string, releases: string[]): ProfilesConfig => ({
      ...config, classifications: config.classifications.map((c) => (c.value === value ? { ...c, releases } : c)),
    });
    expect(() => validateProfilesConfig(withRelease('field', ['shared']))).not.toThrow();
    expect(() => validateProfilesConfig(withRelease('field', ['field']))).toThrow(/not a shared classification it grants/);
    expect(() => validateProfilesConfig(withRelease('field', ['premium']))).toThrow(/not a shared classification it grants/);
    expect(() => validateProfilesConfig(withRelease('premium', ['shared']))).toThrow(/not a shared classification it grants/);
    expect(() => validateProfilesConfig(withRelease('shared', ['shared']))).toThrow(/only a member classification/);
    expect(() => validateProfilesConfig(withRelease('field', []))).toThrow(/non-empty list/);
  });
});
