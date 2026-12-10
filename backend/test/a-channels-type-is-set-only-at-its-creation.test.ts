/**
 * A CHANNEL'S TYPE IS SET AT ITS CREATION AND NEVER AFTER (DESIGN-ASSISTANT-MEETINGS C.9.1; tenets D3, D4).
 *
 * The classification's transcriber holds `chime:SendChannelMessage` only on a channel tagged with its classification AND
 * `conversationType=meeting-transcript`. A creator's channel tag grant allows a tag call on an existing channel of its own
 * classification (`StringEqualsIfExists` on `aws:ResourceTag/classification`), so without a refusal it could make an
 * ordinary conversation a transcript conversation. This evaluates the synthesized policies of every role that may tag a
 * channel the way IAM does (an explicit Deny wins):
 *  - DENY: a tag or untag call naming `conversationType` on an existing channel (one that carries a `classification`);
 *  - the create-time stamp, on a channel that carries no tag yet, is still allowed, and so is an existing channel's own
 *    classification restamped without the key;
 *  - the refusal is one managed policy per stack (`channelTypeIsSetOnlyAtCreation`), so it costs no role's inline budget,
 *    and no tagging role holds more than IAM's 10 managed policies.
 * The assistants stack, the admin services stack and the conversations stack are each read, since each holds a creator.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { assistantsOf } from './helpers/assistants';
import { CLASSIFICATION_TEST_PROPS, adminServicesTemplate, conversationsTemplate } from './helpers/synth';

type Statement = { Sid?: string; Effect?: string; Action?: unknown; Resource?: unknown; Condition?: Record<string, Record<string, unknown>> };
type Resource = { Type: string; Properties?: Record<string, any> };
const list = (v: unknown): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const text = (v: unknown) => JSON.stringify(v ?? '');
const CLASSIFICATION = 'premium';
const CHANNEL = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai/channel/c-1';

const assistantsResources = (() => {
  const app = new cdk.App();
  const stack = assistantsOf(CLASSIFICATION)(app, `AgentEchelonAssistants-${CLASSIFICATION}`, CLASSIFICATION_TEST_PROPS as never);
  return (Template.fromStack(stack).toJSON() as { Resources: Record<string, Resource> }).Resources;
})();
const STACKS: Record<string, () => Record<string, Resource>> = {
  assistants: () => assistantsResources,
  adminServices: () => (adminServicesTemplate().toJSON() as { Resources: Record<string, Resource> }).Resources,
  // A host app's pool declaring its context classification, which stands up the context membership role, a creator.
  conversations: () => (conversationsTemplate({ issuers: [
    { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] }, admin: true },
    { id: 'host', kind: 'cognito-pool', pool: 'us-east-1_HostApp', clearance: { fixed: ['standard'], classifications: ['standard'] }, contextClassification: 'standard' },
  ] }).toJSON() as { Resources: Record<string, Resource> }).Resources,
};

/** Every role's statements, inline and attached, and how many managed policies each holds. */
function statementsByRole(resources: Record<string, Resource>): { statements: Map<string, Statement[]>; managed: Map<string, number> } {
  const out = new Map<string, Statement[]>();
  const managed = new Map<string, number>();
  const add = (role: string, st: Statement) => out.set(role, [...(out.get(role) ?? []), st]);
  for (const [id, r] of Object.entries(resources)) {
    if (r.Type === 'AWS::IAM::Role') {
      for (const pol of r.Properties?.Policies ?? []) for (const st of pol.PolicyDocument.Statement) add(id, st);
      managed.set(id, (managed.get(id) ?? 0) + list(r.Properties?.ManagedPolicyArns).length);
    }
    if (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') {
      for (const ref of list(r.Properties?.Roles)) {
        const role = text(ref).match(/"Ref":"([^"]+)"/)?.[1];
        if (!role) continue;
        for (const st of r.Properties?.PolicyDocument?.Statement ?? []) add(role, st);
        if (r.Type === 'AWS::IAM::ManagedPolicy') managed.set(role, (managed.get(role) ?? 0) + 1);
      }
    }
  }
  return { statements: out, managed };
}

interface TagCall { action: 'chime:TagResource' | 'chime:UntagResource'; keys: string[]; requestTags: Record<string, string>; resourceTags: Record<string, string> }

/** Whether one statement's conditions hold for a tag call on `CHANNEL`. Unknown operators fail closed for an Allow. */
function conditionsHold(st: Statement, call: TagCall): boolean {
  for (const [op, entries] of Object.entries(st.Condition ?? {})) {
    for (const [key, raw] of Object.entries(entries)) {
      const want = list(raw).map(String);
      const tagOf = (k: string): string | undefined => (k.startsWith('aws:RequestTag/') ? call.requestTags[k.slice(15)] : k.startsWith('aws:ResourceTag/') ? call.resourceTags[k.slice(16)] : undefined);
      if (key === 'aws:TagKeys') {
        if (op === 'ForAllValues:StringEquals' && !call.keys.every((k) => want.includes(k))) return false;
        if (op === 'ForAllValues:StringNotEquals' && call.keys.some((k) => want.includes(k))) return false;
        if (op === 'ForAllValues:StringLike' && !call.keys.every((k) => want.some((w) => new RegExp(`^${w.replace(/\*/g, '.*')}$`).test(k)))) return false;
        if (op === 'ForAnyValue:StringEquals' && !call.keys.some((k) => want.includes(k))) return false;
        continue;
      }
      const have = tagOf(key);
      if (op === 'StringEquals' && !(have !== undefined && want.includes(have))) return false;
      if (op === 'StringEqualsIfExists' && have !== undefined && !want.includes(have)) return false;
      if (op === 'Null' && (want[0] === 'true') !== (have === undefined)) return false;
      // An operator this does not read never matches: an Allow it cannot read allows nothing here.
      if (!['StringEquals', 'StringEqualsIfExists', 'Null'].includes(op)) return false;
    }
  }
  return true;
}

const reaches = (st: Statement, action: string): boolean =>
  list(st.Action).some((a) => a === action || a === 'chime:*') && list(st.Resource).some((r) => /channel\/\*"?$|"\*"$/.test(text(r)) || text(r).includes('channel/*'));

/** Whether a role's policies allow a tag call on an existing or a new channel. */
function allows(statements: Statement[], call: TagCall): boolean {
  const matching = statements.filter((st) => reaches(st, call.action) && conditionsHold(st, call));
  return matching.some((st) => st.Effect === 'Allow') && !matching.some((st) => st.Effect === 'Deny');
}

/** The classification and audience a role's channel tag grant stamps, so each call below is one its Allow would admit. */
function ownOf(statements: Statement[]): Record<string, string> {
  const grant = statements.find((st) => st.Effect === 'Allow' && reaches(st, 'chime:TagResource') && st.Condition?.StringEquals?.['aws:RequestTag/classification']);
  const first = (k: string) => String(list(grant?.Condition?.StringEquals?.[k])[0] ?? '');
  return { classification: first('aws:RequestTag/classification') || CLASSIFICATION, audience: first('aws:RequestTag/audience') || 'members' };
}
const retype = (own: Record<string, string>, resourceTags: Record<string, string>): TagCall => ({
  action: 'chime:TagResource', keys: ['classification', 'audience', 'conversationType'],
  requestTags: { ...own, conversationType: 'meeting-transcript' }, resourceTags,
});

describe.each(Object.keys(STACKS))("a channel's type is set at its creation and never after (%s)", (stackName) => {
  const { statements: byRole, managed } = statementsByRole(STACKS[stackName]());
  const taggers = [...byRole.entries()].filter(([, sts]) => sts.some((st) => st.Effect === 'Allow' && reaches(st, 'chime:TagResource')));

  it('a role tags channels here, so the check reaches something', () => {
    expect(taggers.length).toBeGreaterThan(0);
  });

  it.each(taggers.map(([r]) => r))('DENY: %s cannot make an existing conversation a transcript conversation, or retype or untype one', (role) => {
    const sts = byRole.get(role)!;
    const own = ownOf(sts);
    expect(allows(sts, retype(own, { ...own }))).toBe(false);
    expect(allows(sts, retype(own, { ...own, conversationType: 'meeting-transcript' }))).toBe(false);
    expect(allows(sts, { action: 'chime:UntagResource', keys: ['conversationType'], requestTags: {}, resourceTags: { ...own, conversationType: 'meeting-transcript' } })).toBe(false);
  });

  it.each(taggers.map(([r]) => r))('DENY: %s cannot bind an existing conversation to a surface direct conversation, or unbind one', (role) => {
    const sts = byRole.get(role)!;
    const own = ownOf(sts);
    const direct = { surfaceDirect: 'slack-premium/T0STRATUM/D0JORDAN/U0JORDAN', surfaceDirectPerson: `${CHANNEL.split('/channel/')[0]}/user/person-jordan` };
    for (const key of ['surfaceDirect', 'surfaceDirectPerson'] as const) {
      expect(allows(sts, { action: 'chime:TagResource', keys: ['classification', 'audience', key], requestTags: { ...own, [key]: direct[key] }, resourceTags: { ...own } })).toBe(false);
      expect(allows(sts, { action: 'chime:UntagResource', keys: [key], requestTags: {}, resourceTags: { ...own, ...direct } })).toBe(false);
    }
  });

  it("a creator still stamps a new channel with its type at creation, and holds the refusal as a managed policy within IAM's count", () => {
    const creators = taggers.filter(([, sts]) => allows(sts, retype(ownOf(sts), {})));
    expect(creators.length).toBeGreaterThan(0);
    for (const [role, sts] of creators) {
      expect(sts.some((st) => st.Effect === 'Deny' && text(st.Condition).includes('conversationType'))).toBe(true);
      expect(managed.get(role) ?? 0).toBeLessThanOrEqual(10);
    }
  });
});
