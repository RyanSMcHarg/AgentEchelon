/**
 * The profile BODY store must be wired on BOTH sides, in the SYNTHESIZED template.
 *
 * SPEC-PORTABLE-PROFILES keeps a version's persona in S3 under `profiles/*` and stores a pointer in the
 * SSM definition. That splits one artifact across two services, so it has two ways to ship inert, and
 * both are silent:
 *
 *   - the WRITER (manage-profiles) without `PROFILE_BODY_BUCKET` keeps every persona INLINE. The IAM
 *     grant is present and unused, nothing errors, and the 4096-character definition cap is quietly back
 *     - which is the entire defect this indirection removes.
 *   - the READER (an async processor) without `s3:GetObject` on the prefix fails to follow the pointer.
 *     Resolution fails closed to the compiled seed, so the assistant still answers - as the GENERIC
 *     default, not as the configured persona, with no failing test anywhere.
 *
 * Unit tests cannot see either: both cross a Lambda boundary that only exists after synth. This is the
 * same class of failure as the alt-bot roster read, which shipped inert because every test exercised the
 * code and none exercised the deployment.
 */
import { adminServicesTemplate, assistantAdministrationTemplate, basicClassificationTemplate } from './helpers/synth';

/** Assistant administration (manage-profiles), the admin backend's, with or without experiments declared. */
function profilesTemplate(): Record<string, never> {
  return assistantAdministrationTemplate({ noExperiments: true }).toJSON() as Record<string, never>;
}

/** The manage-profiles function, found by its entry rather than a logical id. */
function manageProfilesEnv(json: Record<string, never>): Record<string, string> {
  const resources: Record<string, { Type: string; Properties?: Record<string, unknown> }> = json.Resources;
  const fns = Object.entries(resources).filter(([id, r]) => r.Type === 'AWS::Lambda::Function' && id.startsWith('ManageProfilesFunction'));
  if (fns.length !== 1) throw new Error(`expected exactly one ManageProfilesFunction, found ${fns.length}`);
  const envBlock = (fns[0][1].Properties?.Environment ?? {}) as { Variables?: Record<string, string> };
  return envBlock.Variables ?? {};
}

describe('the profile body store is wired end to end', () => {
  it('manage-profiles is granted BOTH s3 verbs on the profiles prefix', () => {
    const raw = JSON.stringify(profilesTemplate());
    // Read as well as write: editing a draft, cloning the active version and exporting all read the
    // persona back. A write-only grant would land the body and then fail every subsequent edit.
    expect(raw).toContain('s3:PutObject');
    expect(raw).toContain('s3:GetObject');
    expect(raw).toContain('/profiles/*');
  });

  it('manage-profiles carries PROFILE_BODY_BUCKET, or it silently keeps personas inline', () => {
    const vars = manageProfilesEnv(profilesTemplate());
    expect(Object.keys(vars)).toContain('PROFILE_BODY_BUCKET');
  });

  it('FAILS the way it is meant to: a template without manage-profiles carries neither', () => {
    // Proving the two assertions above can fail. Without this, a template that contained both strings
    // everywhere would pass them by accident and the guard would be decorative. The admin backend's own
    // template holds no profile writer: that is its nested assistant administration. Its admin notice run (DESIGN-EVENT-TARGETS
    // 13.4) and the admin assistant's turn each read the admin assistant's own bodies, so each carries the bucket, read-only and on
    // that assistant's prefix alone.
    const json = adminServicesTemplate({ noExperiments: true }).toJSON() as Record<string, never>;
    expect(() => manageProfilesEnv(json)).toThrow(/exactly one ManageProfilesFunction/);
    const bodyGrants = Object.values((json as any).Resources).filter((r: any) => r.Type === 'AWS::IAM::Policy')
      .flatMap((r: any) => r.Properties.PolicyDocument.Statement).filter((st: any) => JSON.stringify(st.Resource ?? '').includes('/profiles/'));
    expect(bodyGrants.length).toBeGreaterThan(0);
    expect([...new Set(bodyGrants.flatMap((st: any) => [].concat(st.Action)))]).toEqual(['s3:GetObject']);
    // THE ADMIN ASSISTANT'S OWN BODIES, and the trigger service's read of each active version's processes body alone (its declared
    // hand-offs, DESIGN-PROCESSES section 4.2): no other body, and no write.
    for (const st of bodyGrants) expect(JSON.stringify(st.Resource)).toMatch(/\/profiles\/admin-agent\/\*|\/profiles\/\*\/\*\/processes"/);
    expect(bodyGrants.filter((st: any) => JSON.stringify(st.Resource).includes('/processes')).map((st: any) => st.Sid)).toEqual(['ReadProcessBodies']);
  });

  it('the async processor can READ the prefix its definition points into', () => {
    const json = basicClassificationTemplate().toJSON() as Record<string, never>;
    const resources: Record<string, { Type: string; Properties?: Record<string, unknown> }> = json.Resources;

    // The grant must sit on a statement that actually carries s3:GetObject — asserting the ARN alone
    // would pass on a ListBucket-only statement, which cannot fetch a persona.
    const readsProfiles = Object.values(resources).some((r) => {
      if (r.Type !== 'AWS::IAM::Policy' && r.Type !== 'AWS::IAM::Role') return false;
      const statements = JSON.stringify(r.Properties ?? {});
      return statements.includes('s3:GetObject') && statements.includes('arn:aws:s3:::test-profile-bucket/profiles/*');
    });
    expect(readsProfiles).toBe(true);

    // And it must know the bucket. `bodyBucket()` reads PROFILE_BODY_BUCKET, the profile bucket; CONTEXT_BUCKET names
    // the company bucket, which the processor reads its company context from.
    const processors = Object.values(resources).filter(
      (r) => r.Type === 'AWS::Lambda::Function'
        && JSON.stringify((r.Properties?.Environment ?? {}) as object).includes('PROFILE_NAME'),
    );
    expect(processors.length).toBeGreaterThan(0);
    for (const p of processors) {
      const vars = ((p.Properties?.Environment ?? {}) as { Variables?: Record<string, string> }).Variables ?? {};
      expect(Object.keys(vars)).toEqual(expect.arrayContaining(['CONTEXT_BUCKET', 'PROFILE_BODY_BUCKET']));
    }
  });

  it('the ROUTER can read the prefix too — its classifier model is per-profile', () => {
    // The router resolves the active version as well (SPEC-ASSISTANT-CONFIG §4 U2b: the classifier
    // model comes from the profile), and `resolveActiveProfile` fails CLOSED to the compiled seed when
    // the persona pointer cannot be followed. So a router without this env + grant does not error: it
    // classifies with the deployment default forever while the processor runs the activated version.
    // That is the third silent way this store ships inert, and it shipped exactly that way.
    const json = basicClassificationTemplate().toJSON() as Record<string, never>;
    const resources: Record<string, { Type: string; Properties?: Record<string, unknown> }> = json.Resources;

    // The router function, found by its router-only env key. It must know the bucket.
    const routers = Object.values(resources).filter(
      (r) => r.Type === 'AWS::Lambda::Function'
        && JSON.stringify((r.Properties?.Environment ?? {}) as object).includes('ONBOARDING_INTAKE_PARAM'),
    );
    expect(routers.length).toBeGreaterThan(0);
    for (const r of routers) {
      const vars = ((r.Properties?.Environment ?? {}) as { Variables?: Record<string, string> }).Variables ?? {};
      expect(Object.keys(vars)).toContain('PROFILE_BODY_BUCKET');
    }

    // And the grant must sit on the HANDLER role, not be satisfied by the processor's own grant.
    const handlerPolicies = Object.values(resources).filter((r) => {
      if (r.Type !== 'AWS::IAM::Policy') return false;
      const roles = JSON.stringify((r.Properties ?? {}).Roles ?? []);
      return roles.includes('AgentHandlerRole');
    });
    const handlerReadsProfiles = handlerPolicies.some((r) => {
      const statements = JSON.stringify(r.Properties ?? {});
      return statements.includes('s3:GetObject') && statements.includes('arn:aws:s3:::test-profile-bucket/profiles/*');
    });
    expect(handlerReadsProfiles).toBe(true);
  });
});
