/**
 * THE ABUSE-CONTROLS TABLE IS GRANTED BY KEY FAMILY, NEVER WHOLE (tenet P4, D3).
 *
 * The table holds every function's rows in one `pk` space (`ABUSE_KEY_FAMILIES`): a delivery's claim, a turn's placeholder,
 * the spend and rate counters, an operator notice claimed once, and a step-up's code, link and release. Each function wired to
 * it (`abuseControlsWiring`) is granted the families it writes and reads by a `dynamodb:LeadingKeys` condition, so the router
 * cannot claim an operator notice, the processor cannot spend a relayed decision's release, and neither reaches a step-up code or
 * link. Read from the synthesized app: every statement that grants an item write or read on the table carries the condition, and
 * each role's families are exactly the ones its function uses.
 */
import { ABUSE_KEY_FAMILIES } from '../lambda/src/lib/abuse-control-keys';
import { ABUSE_FAMILIES_OF } from '../lib/stacks/agent-classification-common';
import { CONFIGURATIONS } from './deploy-matrix/configurations';
import { synthesize, SYNTH_TIMEOUT_MS } from './deploy-matrix/matrix';

type Statement = { Effect?: string; Action?: unknown; Resource?: unknown; Condition?: Record<string, Record<string, unknown>> };
type Templates = Record<string, { Resources?: Record<string, { Type: string; Properties?: Record<string, any> }> }>;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);

/** Every statement on the abuse-controls table, keyed `<stack>/<role logical id>`. */
function abuseStatements(templates: Templates): Map<string, Statement[]> {
  const out = new Map<string, Statement[]>();
  for (const [stack, t] of Object.entries(templates)) {
    const resources = t.Resources ?? {};
    // The table's ARN reaches a classification stack and the channel flow as its SSM parameter.
    const abuseParams = Object.entries(resources).filter(([id, r]) => r.Type === 'AWS::SSM::Parameter::Value<String>' || /abusecontrols/i.test(id)).map(([id]) => id);
    const onAbuse = (s: Statement) => list(s.Resource).some((r) => /abuse-?controls/i.test(JSON.stringify(r)) || abuseParams.some((p) => JSON.stringify(r).includes(`"${p}"`) && /abuse/i.test(p)));
    for (const [, r] of Object.entries(resources)) {
      if (r.Type !== 'AWS::IAM::Policy') continue;
      for (const s of list(r.Properties?.PolicyDocument?.Statement) as Statement[]) {
        if (!list(s.Action).some((a) => /^dynamodb:(PutItem|UpdateItem|GetItem)$/.test(String(a))) || !onAbuse(s)) continue;
        for (const role of list(r.Properties?.Roles) as Array<{ Ref?: string }>) {
          const key = `${stack}/${role?.Ref ?? JSON.stringify(role)}`;
          out.set(key, [...(out.get(key) ?? []), s]);
        }
      }
    }
  }
  return out;
}

const familiesOf = (s: Statement): string[] => list(s.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys']).map(String).sort();
const prefixes = (families: readonly (keyof typeof ABUSE_KEY_FAMILIES)[]) => families.map((f) => `${ABUSE_KEY_FAMILIES[f]}*`).sort();

describe('the abuse-controls table is granted by key family', () => {
  let held: Map<string, Statement[]>;
  beforeAll(() => {
    const c7 = CONFIGURATIONS.find((c) => c.id === 'C7')!;
    held = abuseStatements(synthesize(c7, 'aurora').templates as unknown as Templates);
  }, SYNTH_TIMEOUT_MS);

  it('the router, the processor and the channel flow each hold a statement on it (not vacuous)', () => {
    const keys = [...held.keys()];
    expect(keys.some((k) => /Assistants-[^/]+\/AgentHandlerRole/.test(k))).toBe(true);
    expect(keys.some((k) => /Assistants-[^/]+\/AsyncProcessorRole|Assistants-[^/]+\/ProcessorRole/.test(k))).toBe(true);
    expect(keys.some((k) => /ChannelFlow/.test(k))).toBe(true);
  });

  it('DENY: every grant on it to a function of the turn names its key families by dynamodb:LeadingKeys, never the whole table', () => {
    for (const [role, statements] of held) {
      // THE TURN'S FUNCTIONS: the router, the processor and the channel flow. Offboarding's erasure reads and deletes a person's
      // budget rows by key under a grant of its own (`conversations-stack.ts`), and the credential exchange counts `guest-ip#` rows.
      if (!/Assistants-|ChannelFlow/.test(role)) continue;
      for (const s of statements) {
        const fam = familiesOf(s);
        expect([role, fam.length > 0]).toEqual([role, true]);
        expect([role, fam.every((p) => p.endsWith('*') && p.length > 2)]).toEqual([role, true]);
      }
    }
  });

  it('each role holds exactly the families its function writes and reads', () => {
    for (const [role, statements] of held) {
      const fam = [...new Set(statements.flatMap(familiesOf))].sort();
      if (/Assistants-[^/]+\/(AgentHandlerRole|RouterWorkflowsRole)/.test(role)) expect([role, fam]).toEqual([role, prefixes(ABUSE_FAMILIES_OF.router)]);
      else if (/ChannelFlow/.test(role)) expect([role, fam]).toEqual([role, prefixes(ABUSE_FAMILIES_OF.channelFlow)]);
      else if (/Assistants-/.test(role)) expect([role, fam]).toEqual([role, prefixes(ABUSE_FAMILIES_OF.processor)]);
    }
  });

  it('DENY: no turn role holds a step-up code, link or issue row, and only the processor claims an operator notice', () => {
    for (const [role, statements] of held) {
      if (!/Assistants-|ChannelFlow/.test(role)) continue;
      const fam = statements.flatMap(familiesOf);
      for (const p of ['step-up-code#*', 'step-up-link#*', 'step-up-issued#*']) expect([role, fam.includes(p)]).toEqual([role, false]);
      if (/AgentHandlerRole|RouterWorkflowsRole|ChannelFlow/.test(role)) expect([role, fam.includes('notice-once#*')]).toEqual([role, false]);
    }
  });
});
