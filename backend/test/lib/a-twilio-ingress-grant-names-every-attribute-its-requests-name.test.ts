/**
 * THE TWILIO INGRESS'S GRANTS NAME EVERY ATTRIBUTE ITS REQUESTS NAME. A grant conditioned on `dynamodb:Attributes` admits a
 * request only when every attribute the request names (its key, its update, its condition and its projection) is listed,
 * so each request the ingress makes is run here against a capturing store and held to the attribute list its grant uses.
 *
 * - A leg's consent and voicemail mark (`consentToRefWatch`) name the room and member their condition reads.
 * - A carrier opt-out (`withdrawSmsConsent`) names the person its condition reads, so a STOP withdraws the consent.
 * - A call into support reads its conversation's type by a projection of that field (`typeRelaysCall`), which is the one
 *   conversation-row read the ingress's grant admits.
 */
import { __setChannelContextStore, consentToRefWatch } from '../../lambda/src/lib/channel-context-client';
import { withdrawSmsConsent } from '../../lambda/src/lib/notice-preferences';
import { typeRelaysCall } from '../../lambda/src/lib/telephony/call-leg-deps';
import { CALL_ROUTE_ROW_ATTRIBUTES, LEG_CONSENT_ATTRIBUTES, SMS_OPT_OUT_ATTRIBUTES } from '../../lib/config/connectors';

const KEYWORDS = new Set(['SET', 'REMOVE', 'ADD', 'DELETE', 'AND', 'OR', 'NOT', 'IN', 'BETWEEN', 'attribute_exists', 'attribute_not_exists', 'attribute_type', 'begins_with', 'contains', 'size', 'if_not_exists', 'list_append']);

/** Every top-level attribute a DynamoDB request names: its key, its expression names, and the bare names in its expressions. */
function attributesOf(input: Record<string, any>): string[] {
  const names = new Set<string>(Object.keys(input.Key ?? {}));
  const aliases = (input.ExpressionAttributeNames ?? {}) as Record<string, string>;
  for (const expr of [input.UpdateExpression, input.ConditionExpression, input.ProjectionExpression, input.KeyConditionExpression]) {
    if (typeof expr !== 'string') continue;
    for (const token of expr.match(/[#:]?[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
      if (token.startsWith(':') || KEYWORDS.has(token)) continue;
      names.add(token.startsWith('#') ? aliases[token] : token);
    }
  }
  // A path's first segment is the attribute a grant names: `smsConsent.#h` is `smsConsent`.
  const nested = Object.keys(aliases).filter((a) => Object.values(input).some((v) => typeof v === 'string' && new RegExp(`\\.${a}\\b`).test(v)));
  for (const a of nested) names.delete(aliases[a]);
  return [...names].sort();
}

function capturing(): { inputs: Array<Record<string, any>>; send: (cmd: { input: Record<string, any> }) => Promise<Record<string, unknown>> } {
  const inputs: Array<Record<string, any>> = [];
  return { inputs, send: async (cmd) => { inputs.push(cmd.input); return {}; } };
}

beforeAll(() => { process.env.CHANNEL_CONTEXT_TABLE = 'ChannelContext'; });
afterEach(() => __setChannelContextStore(null));

describe('each request the ingress makes names only what its grant lists', () => {
  it('a leg\'s consent and its voicemail mark', async () => {
    for (const attribute of ['consentedAt', 'voicemailAt'] as const) {
      const store = capturing();
      __setChannelContextStore(store);
      await consentToRefWatch('watch#ref#standard#call-leg#CA1', 'arn:room', 'arn:member', attribute);
      const named = attributesOf(store.inputs[0]);
      expect(named).toEqual(expect.arrayContaining(['room', 'member']));
      for (const a of named) expect(LEG_CONSENT_ATTRIBUTES).toContain(a);
    }
  });

  it('a carrier opt-out', async () => {
    const store = capturing();
    await withdrawSmsConsent(store, 'Preferences', { personArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/p1', numberHash: 'a'.repeat(32) });
    const named = attributesOf(store.inputs[0]);
    expect(named).toContain('personArn');
    for (const a of named) expect(SMS_OPT_OUT_ATTRIBUTES).toContain(a);
  });

  it('a call into support reads its conversation\'s type by a projection of that field alone', async () => {
    const store = capturing();
    __setChannelContextStore(store);
    await typeRelaysCall('arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/visit');
    expect(store.inputs[0].ProjectionExpression).toBeDefined();
    expect(attributesOf(store.inputs[0])).toEqual(['channelArn', ...CALL_ROUTE_ROW_ATTRIBUTES].sort());
  });
});
