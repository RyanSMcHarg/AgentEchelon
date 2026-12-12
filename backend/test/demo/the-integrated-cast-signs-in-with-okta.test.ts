/**
 * THE INTEGRATED EDITION'S CAST SIGNS IN WITH OKTA (demo/portable-assistants/integrated/PLAN.md Phase 0).
 *
 * What this proves, with no AWS call:
 *  - the shared Okta org: the edition's own entry maps its groups to `premium`, never `admin`, Okta's service team and account
 *    team groups into this edition's own membership groups beside it (PLAN.md section 5.2), the field-service demo's maps only its
 *    own, and the two composed are one entry with both maps;
 *  - DENY: where both are deployed, a person in an FS- group and a Stratum- group together is vended nothing: the union is
 *    refused, not widened;
 *  - the credential exchange vends each mapped group `premium`, and an unmapped one nothing.
 * The cast is Okta's own people, signed in through Okta alone: nobody is attached to a person of the deployment's pool, since a
 * company's people sign in one way (PLAN.md section 5.2).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { OKTA_ISSUER } from '../../../demo/field-service/deployment-config';
import { INTEGRATED_OKTA_ISSUER } from '../../../demo/portable-assistants/integrated/deployment-config';
import { holderOfClaims, type TrustedIssuer } from '../../lib/config/issuers';
import { defaultProfileRegistry } from '../../lib/profile-registry';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const compose = require('../../scripts/lib/deploy-config-compose.cjs');

const ROOT = join(__dirname, '..', '..', '..');
/** Okta's groups for this edition, each translated to `premium` and this edition's own membership groups. */
const INTEGRATED_MAP = {
  'Stratum-Checkout': ['premium', 'okta-checkout'],
  'Stratum-Checkout-OnCall': ['premium', 'okta-checkout', 'okta-checkout-on-call'],
  'Stratum-AccountTeam': ['premium', 'okta-account-management'],
  'Stratum-AccountTeam-Lead': ['premium', 'okta-account-management', 'okta-account-team-lead'],
};

describe('the shared Okta org', () => {
  it('the edition maps its own groups to premium alone, never admin, Okta\'s groups into this edition\'s own, and the field-service demo maps only its own', () => {
    const map = INTEGRATED_OKTA_ISSUER.clearance.groups.map as Record<string, string | string[]>;
    expect(map).toEqual(INTEGRATED_MAP);
    // Everything premium grants, which binds what its groups may clear; the map itself names premium alone (below).
    expect([...INTEGRATED_OKTA_ISSUER.clearance.classifications].sort()).toEqual(['basic', 'premium', 'standard']);
    expect(JSON.stringify(INTEGRATED_OKTA_ISSUER)).not.toContain('admin');
    const field = OKTA_ISSUER.clearance.groups.map as Record<string, string | string[]>;
    expect(Object.keys(field).some((g) => g.startsWith('Stratum-'))).toBe(false);
    expect(OKTA_ISSUER.clearance.classifications).toEqual(['shared', 'field']);
  });

  it('both demos deployed together sign in through one entry, the union of each demo\'s own groups', () => {
    const both = compose.composeDeployConfig({ issuers: [INTEGRATED_OKTA_ISSUER] }, { issuers: [OKTA_ISSUER] });
    expect(both.issuers).toHaveLength(1);
    expect(both.issuers[0].clearance.groups.map).toEqual({ ...INTEGRATED_MAP, 'FS-Technicians': 'field', 'FS-HelpCenter': ['field', 'fs-help-center-on-duty'] });
    expect([...both.issuers[0].clearance.classifications].sort()).toEqual(['basic', 'field', 'premium', 'shared', 'standard']);
  });

  it('DENY: a person in both demos\' groups is vended nothing, and the README says so rather than widening anything', () => {
    // The vend's own refusal of the premium and field union is proven by `the-field-service-config-is-valid.test.ts`.
    const readme = readFileSync(join(ROOT, 'demo', 'portable-assistants', 'integrated', 'README.md'), 'utf8');
    expect(readme).toMatch(/reaches `premium` and `field` together, which no classification declares, so that person is vended nothing/);
    expect(readme).toMatch(/it is not widened for the demo/);
  });
});

/**
 * THE EXCHANGE'S OWN DECISION ON EACH OKTA GROUP, against the shipped catalog: every mapped group is vended `premium`. The issuer's
 * classifications bind what a group may clear (`heldWithinIssuer`): a classification is kept only when everything it grants sits
 * inside them, so the entry lists everything `premium` grants. Declaring `premium` alone refused every cast member on dev
 * (2026-12-01: "no credential is configured for this combination of groups").
 */
describe('the credential exchange vends each Okta group of the cast', () => {
  const issuer = { ...INTEGRATED_OKTA_ISSUER, groupsClaim: 'groups', admin: false } as unknown as TrustedIssuer;
  for (const group of Object.keys(INTEGRATED_OKTA_ISSUER.clearance.groups.map)) {
    it(`${group} is vended premium`, () => {
      expect(holderOfClaims(issuer, { groups: [group] }, defaultProfileRegistry)).toEqual({ token: 'premium', adminPlane: false, held: ['premium'] });
    });
  }

  it('DENY: a group the entry does not map is vended nothing', () => {
    expect(holderOfClaims(issuer, { groups: ['Somebody-Else'] }, defaultProfileRegistry).token).toBeUndefined();
  });

  it('the entry lists everything premium grants, and nothing beyond it', () => {
    expect([...INTEGRATED_OKTA_ISSUER.clearance.classifications].sort()).toEqual([...defaultProfileRegistry.grantsFor('premium')].sort());
  });
});
