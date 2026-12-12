/**
 * The assistant-ownership function lists a deployment's teams through the directory, which asks every issuer
 * (`membership-source.ts` `listGroups`), so its group listing reaches each trusted Cognito pool, and no other.
 *
 * Found on dev, 2026-12-11: with a second pool in the registry, `GET /admin/ownership` failed on `cognito-idp:ListGroups`
 * against that pool, because the grant named the deployment's own pool alone.
 */
import { assistantAdministrationTemplate } from './helpers/synth';

const OTHER_POOL = 'us-east-1_SitePool';
const issuers = [
  { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] }, admin: true },
  { id: 'site', kind: 'cognito-pool', pool: OTHER_POOL, audience: ['site-app-client'], clearance: { fixed: ['standard'], classifications: ['standard'] } },
];

type Statement = { Effect: string; Action: string | string[]; Resource: unknown };
const asList = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

it('the ownership role lists groups in the deployment pool and every other trusted pool', () => {
  const resources = assistantAdministrationTemplate({ issuers }).toJSON().Resources as Record<string, { Type: string; Properties: any }>;
  const [, role] = Object.entries(resources).find(([id, r]) => r.Type === 'AWS::IAM::Role' && /^AssistantOwnershipRole/.test(id))!;
  const statements = (role.Properties.Policies as Array<{ PolicyDocument: { Statement: Statement[] } }>).flatMap((p) => p.PolicyDocument.Statement);
  const listing = statements.filter((s) => s.Effect === 'Allow' && asList(s.Action).includes('cognito-idp:ListGroups'));
  expect(listing).toHaveLength(1);
  const targets = asList(listing[0].Resource).map((r) => JSON.stringify(r));
  expect(targets).toHaveLength(2);
  expect(targets.some((t) => t.includes(`userpool/${OTHER_POOL}`))).toBe(true);
  expect(targets.every((t) => t.includes('userpool/'))).toBe(true);
});
