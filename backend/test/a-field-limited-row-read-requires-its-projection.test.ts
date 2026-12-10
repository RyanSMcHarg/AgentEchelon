/**
 * EVERY GRANT THAT LIMITS A READ TO NAMED FIELDS ALSO REQUIRES THE READ TO NAME THEM. A `GetItem` sent without a
 * `ProjectionExpression` carries no `dynamodb:Attributes`, and `ForAllValues:StringEquals` over an absent key is true, so
 * a grant written as "these attributes alone" with that condition alone admits the whole row. Two such grants shipped
 * (a call leg's room list and a conversation's surfaces), each a read of any conversation's row. The repo's own
 * `projectedRowReadConditions` adds `Null: { dynamodb:Attributes: false }`, which refuses a read that names nothing.
 *
 * And NO LAMBDA PERMISSION ADMITS AMAZON LEX FOR AN ACCOUNT: each provisioned bot's alias is admitted to its fulfillment
 * function by a permission the provisioner writes (`allowLexToFulfill`), and only the provisioner's session may write one,
 * for Amazon Lex alone, on a function of its own classification.
 *
 * Asserted on the synthesized app of the configurations that declare every connector and the telephony, so a grant in any
 * stack is seen.
 */
import { synthesize, SYNTH_TIMEOUT_MS, type Synthesized } from './deploy-matrix/matrix';
import { configuration } from './deploy-matrix/configurations';

type Statement = { Sid?: string; Effect?: string; Action?: string | string[]; Condition?: Record<string, Record<string, unknown>> };

const ROW_READS = new Set(['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:Query', 'dynamodb:Scan']);
const actionsOf = (s: Statement): string[] => (Array.isArray(s.Action) ? s.Action : s.Action ? [s.Action] : []);

function statementsOf(app: Synthesized): Array<{ where: string; s: Statement }> {
  const out: Array<{ where: string; s: Statement }> = [];
  for (const [stack, t] of Object.entries(app.templates)) {
    for (const [id, r] of Object.entries((t as { Resources?: Record<string, { Type: string; Properties?: Record<string, unknown> }> }).Resources ?? {})) {
      const docs: unknown[] = [];
      const p = r.Properties ?? {};
      if (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') docs.push(p.PolicyDocument);
      if (r.Type === 'AWS::IAM::Role') for (const pol of (p.Policies as Array<{ PolicyDocument?: unknown }> | undefined) ?? []) docs.push(pol.PolicyDocument);
      for (const d of docs) for (const s of ((d as { Statement?: Statement[] })?.Statement ?? [])) out.push({ where: `${stack}/${id}${s.Sid ? `/${s.Sid}` : ''}`, s });
    }
  }
  return out;
}

describe.each(['C-integrated', 'C-integrated+field'] as const)('%s', (name) => {
  let app: Synthesized;
  beforeAll(() => { app = synthesize(configuration(name), 'athena'); }, SYNTH_TIMEOUT_MS);

  it('a row read limited to named fields is refused when it names none', () => {
    const limitedWithoutProjection = statementsOf(app)
      .filter(({ s }) => s.Effect !== 'Deny' && actionsOf(s).some((a) => ROW_READS.has(a)))
      .filter(({ s }) => Object.entries(s.Condition ?? {}).some(([op, kv]) => op.startsWith('ForAllValues:') && 'dynamodb:Attributes' in kv))
      // `Null: false` refuses a read that names nothing; so does a `Select` REQUIRED to be `SPECIFIC_ATTRIBUTES` (a plain
      // `StringEquals`, not `IfExists`), since that select needs a projection.
      .filter(({ s }) => (s.Condition?.Null as Record<string, unknown> | undefined)?.['dynamodb:Attributes'] !== 'false'
        && (s.Condition?.StringEquals as Record<string, unknown> | undefined)?.['dynamodb:Select'] !== 'SPECIFIC_ATTRIBUTES')
      .map(({ where }) => where);
    expect(limitedWithoutProjection).toEqual([]);
  });

  it('the guard is not vacuous: field-limited row reads exist to check', () => {
    const limited = statementsOf(app).filter(({ s }) => actionsOf(s).some((a) => ROW_READS.has(a))
      && (s.Condition?.Null as Record<string, unknown> | undefined)?.['dynamodb:Attributes'] === 'false');
    expect(limited.length).toBeGreaterThan(1);
  });

  it('no Lambda permission admits Amazon Lex for an account', () => {
    const lexWide = Object.entries(app.templates).flatMap(([stack, t]) =>
      Object.entries((t as { Resources?: Record<string, { Type: string; Properties?: Record<string, unknown> }> }).Resources ?? {})
        .filter(([, r]) => r.Type === 'AWS::Lambda::Permission' && String(r.Properties?.Principal ?? '').startsWith('lexv2.'))
        .map(([id]) => `${stack}/${id}`));
    expect(lexWide).toEqual([]);
  });

  it('only the provisioner session may add a permission, for Amazon Lex alone, on a function of its own classification', () => {
    const adders = statementsOf(app).filter(({ s }) => s.Effect !== 'Deny' && actionsOf(s).some((a) => a === 'lambda:AddPermission' || a === 'lambda:*'));
    expect(adders.length).toBeGreaterThan(0);
    for (const { where, s } of adders) {
      expect(where).toMatch(/RuntimeAssistantProvisioner/);
      expect(s.Condition?.StringEquals?.['lambda:Principal']).toBe('lexv2.amazonaws.com');
      expect(s.Condition?.StringEquals?.['aws:ResourceTag/classification']).toEqual(['${aws:PrincipalTag/classification}']);
    }
  });
});
