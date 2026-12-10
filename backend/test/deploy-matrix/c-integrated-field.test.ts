/**
 * The deploy matrix, configuration C-integrated+field: the field-service demo composed on top of the integrated incident edition
 * (demo/portable-assistants/integrated/PLAN.md section 5.1, step c). The shared checks are in `matrix.ts`. Below: composing the
 * field-service demo on only adds, so the integrated edition's PagerDuty connector is the same resources it was in C-integrated.
 */
import { describeConfiguration, synthesize, SYNTH_TIMEOUT_MS, type Synthesized } from './matrix';
import { configuration } from './configurations';

describeConfiguration('C-integrated+field');

describe('composing the field-service demo on the integrated edition changes none of its PagerDuty resources', () => {
  let before: Synthesized;
  let after: Synthesized;
  beforeAll(() => {
    before = synthesize(configuration('C-integrated'), 'athena');
    after = synthesize(configuration('C-integrated+field'), 'athena');
  }, SYNTH_TIMEOUT_MS * 2);

  /** The Connectors stack's resources the PagerDuty connector owns, by logical id. */
  const pagerDuty = (app: Synthesized) => Object.fromEntries(Object.entries(app.templates.Connectors?.Resources ?? {})
    .filter(([id, r]) => /pagerduty/i.test(id) || /pagerduty/i.test(JSON.stringify(r.Properties ?? {}))));

  it('keeps every PagerDuty resource, unchanged; a policy the connectors share keeps every statement and only gains others', () => {
    const was = pagerDuty(before);
    expect(Object.keys(was).length).toBeGreaterThan(0);
    const now = pagerDuty(after);
    for (const [id, r] of Object.entries(was)) {
      const statements = (x: unknown) => ((x as { Properties?: { PolicyDocument?: { Statement?: unknown[] } } })?.Properties?.PolicyDocument?.Statement);
      if (r.Type.endsWith('::QueuePolicy') || r.Type.endsWith('::TopicPolicy')) {
        const kept = statements(now[id]) ?? [];
        for (const s of statements(r) ?? []) expect({ id, kept: kept.some((k) => JSON.stringify(k) === JSON.stringify(s)) }).toEqual({ id, kept: true });
        continue;
      }
      // A FUNCTION'S ENVIRONMENT CARRIES THE DEPLOYMENT-WIDE DECLARATIONS every function is told (the connectors, the issuers, the
      // transports relayed), the attach point `env-only` names in `configurations.ts`; its PagerDuty entry is the same.
      // A FUNCTION'S PUBLISHED VERSION IS NAMED BY A HASH OF THAT FUNCTION, environment included, so it follows the same attach
      // point: the version of the same function is kept, and the alias on it keeps its name and its function.
      if (r.Type === 'AWS::Lambda::Version') {
        const fnOf = (x: unknown) => JSON.stringify((x as { Properties?: { FunctionName?: unknown } }).Properties?.FunctionName);
        expect({ id, kept: Object.values(now).some((n) => n.Type === r.Type && fnOf(n) === fnOf(r)) }).toEqual({ id, kept: true });
        continue;
      }
      if (r.Type === 'AWS::Lambda::Alias') {
        const named = (x: unknown) => { const p = (x as { Properties?: Record<string, unknown> })?.Properties ?? {}; return { Name: p.Name, FunctionName: p.FunctionName }; };
        expect({ id, alias: named(now[id]) }).toEqual({ id, alias: named(r) });
        continue;
      }
      // A REFERENCE TO THAT VERSION follows the same attach point: CDK names it `<function>CurrentVersion<path hash><content hash>`, so
      // the reference is compared by the function and path it names, and the content hash (environment included) is not compared.
      const strip = (x: unknown) => {
        const c = JSON.parse(JSON.stringify(x ?? null).replace(/(CurrentVersion[0-9A-F]{8})[0-9a-f]{32}/g, '$1'));
        if (c?.Type === 'AWS::Lambda::Function') delete c.Properties.Environment;
        return c;
      };
      expect({ id, r: strip(now[id]) }).toEqual({ id, r: strip(r) });
      if (r.Type === 'AWS::Lambda::Function') {
        const entry = (x: unknown) => (JSON.parse(String((x as { Properties: { Environment?: { Variables?: Record<string, unknown> } } }).Properties.Environment?.Variables?.CONNECTORS ?? '[]')) as Array<{ id: string }>).find((c) => c.id === 'pagerduty');
        expect(entry(now[id])).toEqual(entry(r));
      }
    }
  });

  it('only adds stacks', () => {
    for (const stack of Object.keys(before.templates)) expect(Object.keys(after.templates)).toContain(stack);
  });
});
