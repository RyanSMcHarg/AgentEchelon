/**
 * THE REGISTERED NUMBER'S VERIFICATION IS GRANTED WHERE IT RUNS, AND NOWHERE ELSE, proven on a synthesized deployment: configuration
 * C6b with its twilio connector carrying `customer`, the classification a claim opens its conversation in, and the guest issuer
 * declaring `guest.registration.phoneVerification` on it.
 *
 *  - The sender's `verify` alias is invoked by the phone verification function (`PhoneVerificationFunction`) alone, and the
 *    registration writer, which anonymous visitors reach, holds no phone grant at all.
 *  - The sender reads a claimed registration from `Tokens` by its key, the `registration` kind alone and no write, and counts a number's
 *    verification calls in its own rows.
 *  - The registration writer writes the code's own rows (`step-up-code#`, `step-up-issued#`) and no other step-up row, and writes a
 *    verified number to the deployment's own cognito pools alone, never to every pool.
 *  - `POST /upgrade/phone/call` and `/upgrade/phone/confirm` are routes, on the person API.
 */
import { synthesize, SYNTH_TIMEOUT_MS, type Synthesized } from '../deploy-matrix/matrix';
import { configuration, TWILIO_CONNECTOR, type Configuration } from '../deploy-matrix/configurations';

type Statement = { Sid?: string; Effect?: string; Action?: string | string[]; Resource?: unknown; Condition?: Record<string, Record<string, unknown>> };
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const text = (v: unknown): string => (typeof v === 'string' ? v : String(JSON.stringify(v)));
const bare = (id: string): string => id.replace(/[0-9A-F]{8}$/, '');

const base = configuration('C6b');
const VERIFYING: Configuration = {
  ...base,
  id: 'C6b-phone-verification',
  issuers: base.issuers.map((i) => (i.kind === 'guest'
    ? { ...i, entry: { ...(i.entry as object), guest: { registration: { phoneVerification: { connector: 'twilio', destinations: ['+1'] } } } } }
    : i)),
  connectors: [{ ...TWILIO_CONNECTOR, telephony: { ...(TWILIO_CONNECTOR.telephony as object), classification: 'customer', verificationNumber: '+15005550009' } }],
};
/** The same deployment saying its codes from an AWS End User Messaging voice number instead. */
const EUM_FROM = `phone-${'c3'.repeat(16)}`;
const SPEAKING: Configuration = {
  ...base,
  id: 'C6b-phone-verification-eum',
  issuers: base.issuers.map((i) => (i.kind === 'guest'
    ? { ...i, entry: { ...(i.entry as object), guest: { registration: { phoneVerification: { endUserMessaging: { from: EUM_FROM }, destinations: ['+1'] } } } } }
    : i)),
};
/** The same number texting the code too (`text: true`). */
const TEXTING: Configuration = {
  ...base,
  id: 'C6b-phone-verification-eum-text',
  issuers: base.issuers.map((i) => (i.kind === 'guest'
    ? { ...i, entry: { ...(i.entry as object), guest: { registration: { phoneVerification: { endUserMessaging: { from: EUM_FROM, text: true }, destinations: ['+1'] } } } } }
    : i)),
};

/** The environment of each function in the Conversations stack, by its logical id. */
function functionEnvs(app: Synthesized): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [stack, t] of Object.entries(app.templates)) {
    if (!/Conversations$/.test(stack)) continue;
    for (const [id, r] of Object.entries(t.Resources ?? {})) {
      if (r.Type === 'AWS::Lambda::Function') out[bare(id)] = ((r.Properties as any)?.Environment?.Variables ?? {}) as Record<string, unknown>;
    }
  }
  return out;
}

const routeKeys = (app: Synthesized): string[] => Object.values(app.templates).flatMap((t) => Object.values(t.Resources ?? {}))
  .filter((r) => r.Type === 'AWS::ApiGatewayV2::Route')
  .map((r) => text((r.Properties as any).RouteKey));

function statementsByRole(app: Synthesized): Array<{ role: string; st: Statement }> {
  const out: Array<{ role: string; st: Statement }> = [];
  for (const [stack, t] of Object.entries(app.templates)) {
    for (const [id, r] of Object.entries(t.Resources ?? {})) {
      const p = (r.Properties ?? {}) as Record<string, any>;
      if (r.Type === 'AWS::IAM::Role') for (const pol of list(p.Policies)) for (const st of list(pol.PolicyDocument?.Statement)) out.push({ role: `${stack}/${bare(id)}`, st });
      if (r.Type === 'AWS::IAM::Policy' || (r.Type === 'AWS::IAM::ManagedPolicy' && p.Roles)) {
        const roles = list(p.Roles).map((x: any) => `${stack}/${x?.Ref ? bare(x.Ref) : JSON.stringify(x)}`);
        for (const st of list(p.PolicyDocument?.Statement)) for (const role of roles) out.push({ role, st: st as Statement });
      }
    }
  }
  return out;
}

describe('a registered number is rung only through the verify alias', () => {
  let app: Synthesized;
  beforeAll(() => { app = synthesize(VERIFYING, 'athena'); }, SYNTH_TIMEOUT_MS);

  it('the verify alias is invoked by the registration writer alone', () => {
    const onVerify = statementsByRole(app)
      .filter(({ st }) => list(st.Action).includes('lambda:InvokeFunction') && list(st.Resource).map(text).some((r) => /twilio-sender[^"]*:verify"?$/.test(r)))
      .map(({ role }) => role);
    expect(onVerify.length).toBeGreaterThan(0);
    expect([...new Set(onVerify)].every((r) => /^Conversations\/PhoneVerificationFunctionServiceRole/.test(r))).toBe(true);
    // AND THE WRITER INVOKES NO OTHER ALIAS.
    const otherAliases = statementsByRole(app)
      .filter(({ role, st }) => /PhoneVerificationFunctionServiceRole/.test(role) && list(st.Action).includes('lambda:InvokeFunction'))
      .flatMap(({ st }) => list(st.Resource).map(text))
      .filter((r) => /twilio-sender/.test(r) && !/:verify"?$/.test(r));
    expect(otherAliases).toEqual([]);
  });

  it('the sender reads a claimed registration by its key, the registration kind alone, and counts its own verification calls', () => {
    const sender = statementsByRole(app).filter(({ role }) => /TwilioSenderRole/.test(role)).map(({ st }) => st);
    const read = sender.find((s) => s.Sid === 'ReadAClaimedRegistrationAlone')!;
    expect(list(read.Action)).toEqual(['dynamodb:GetItem']);
    expect(read.Condition!['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['registration#*']);
    const counted = sender.find((s) => s.Sid === 'ItsVerificationCallsCountedAlone')!;
    expect(list(counted.Action)).toEqual(['dynamodb:UpdateItem']);
    expect(counted.Condition!['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['verify-calls#twilio#*']);
    // NO WRITE OF A REGISTRATION: nothing in the sender's grants writes the Tokens rows.
    expect(sender.filter((s) => text(s.Condition).includes('registration#') && list(s.Action).some((a) => a !== 'dynamodb:GetItem'))).toEqual([]);
  });

  it('the writer writes its code rows alone, and a verified number to the deployment\'s own pools alone', () => {
    const writer = statementsByRole(app).filter(({ role }) => /^Conversations\/PhoneVerificationFunctionServiceRole/.test(role)).map(({ st }) => st);
    const codes = writer.find((s) => s.Sid === 'ThePhoneVerificationCodeRowsAlone')!;
    expect(codes.Condition!['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['step-up-code#*', 'step-up-issued#*', 'verify-calls#phone-verify#*']);
    const pool = writer.find((s) => s.Sid === 'WritesAVerifiedNumberToTheAccountsOwnPool')!;
    expect(list(pool.Action).sort()).toEqual(['cognito-idp:AdminUpdateUserAttributes', 'cognito-idp:ListUsers']);
    const pools = list(pool.Resource).map(text);
    expect(pools.length).toBeGreaterThan(0);
    expect(pools.every((r) => !/userpool\/\*/.test(r))).toBe(true);
  });

  it('a registered consent is recorded with the twilio connector\'s salt alone, on the notices items alone', () => {
    const writer = statementsByRole(app).filter(({ role }) => /^Conversations\/PhoneVerificationFunctionServiceRole/.test(role)).map(({ st }) => st);
    const salt = writer.find((s) => s.Sid === 'TheTwilioConnectorsSaltAlone')!;
    expect(list(salt.Action)).toEqual(['secretsmanager:GetSecretValue']);
    expect(list(salt.Resource).map(text)).toEqual([expect.stringMatching(/connector\/twilio\/ingress-salt-\?{6}/)]);
    const notices = writer.find((s) => s.Sid === 'RecordsARegisteredConsentOnTheNoticesItemAlone')!;
    expect(list(notices.Action)).toEqual(['dynamodb:UpdateItem']);
    expect(notices.Condition!['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['*#notices']);
  });

  it('the sender\'s config names its verification number, apart from its conversation numbers', () => {
    const fn = Object.values(app.templates.Connectors.Resources ?? {}).find((r) => r.Type === 'AWS::Lambda::Function' && text((r.Properties as any).Environment).includes('verificationNumber'));
    expect(text((fn!.Properties as any).Environment)).toContain('+15005550009');
  });

  it('DENY: the registration writer, which anonymous visitors reach, writes no pool record, places no call and spends no code', () => {
    const writer = statementsByRole(app).filter(({ role }) => /^Conversations\/GuestUpgradeRole/.test(role)).map(({ st }) => st);
    expect(writer.length).toBeGreaterThan(0);
    const actions = writer.flatMap((st) => list(st.Action));
    // NO COGNITO WRITE OF ANY KIND: reads of a person's clearance alone.
    expect(actions.filter((a) => a.startsWith('cognito-idp:') && !/^cognito-idp:(Admin)?(Get|List|Describe)/.test(a))).toEqual([]);
    expect(actions.some((a) => a === 'cognito-idp:*' || a === '*')).toBe(false);
    expect(actions.filter((a) => a.startsWith('sms-voice:'))).toEqual([]);
    expect(writer.filter((st) => list(st.Action).includes('lambda:InvokeFunction') && list(st.Resource).map(text).some((r) => /twilio-sender/.test(r)))).toEqual([]);
    expect(writer.filter((st) => text(st.Condition).includes('step-up-'))).toEqual([]);
  });

  it('the two routes are on the person API', () => {
    const paths = Object.values(app.templates).flatMap((t) => Object.values(t.Resources ?? {}))
      .filter((r) => r.Type === 'AWS::ApiGatewayV2::Route')
      .map((r) => text((r.Properties as any).RouteKey));
    expect(paths).toEqual(expect.arrayContaining(['POST /upgrade/phone/call', 'POST /upgrade/phone/confirm']));
  });
});

describe('an End User Messaging number says the code, and the writer may send from that number alone', () => {
  let app: Synthesized;
  beforeAll(() => { app = synthesize(SPEAKING, 'athena'); }, SYNTH_TIMEOUT_MS);

  it('SendVoiceMessage on its one number, no sender alias, and its daily count beside the code rows', () => {
    const writer = statementsByRole(app).filter(({ role }) => /^Conversations\/PhoneVerificationFunctionServiceRole/.test(role)).map(({ st }) => st);
    const speak = writer.find((s) => s.Sid === 'SaysTheCodeFromItsOwnVoiceNumberAlone')!;
    expect(list(speak.Action)).toEqual(['sms-voice:SendVoiceMessage']);
    expect(list(speak.Resource).map(text)).toEqual([expect.stringMatching(new RegExp(`:phone-number/${EUM_FROM}`))]);
    expect(writer.filter((s) => list(s.Action).includes('lambda:InvokeFunction') && list(s.Resource).map(text).some((r) => /twilio-sender/.test(r)))).toEqual([]);
    const codes = writer.find((s) => s.Sid === 'ThePhoneVerificationCodeRowsAlone')!;
    expect(codes.Condition!['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['step-up-code#*', 'step-up-issued#*', 'verify-calls#phone-verify#*']);
  });

  it('the two routes are on the person API', () => {
    const paths = Object.values(app.templates).flatMap((t) => Object.values(t.Resources ?? {}))
      .filter((r) => r.Type === 'AWS::ApiGatewayV2::Route')
      .map((r) => text((r.Properties as any).RouteKey));
    expect(paths).toEqual(expect.arrayContaining(['POST /upgrade/phone/call', 'POST /upgrade/phone/confirm']));
  });
});

describe('an End User Messaging number that texts: the code by text or by call, from that number alone', () => {
  let app: Synthesized;
  let speaking: Synthesized;
  beforeAll(() => { app = synthesize(TEXTING, 'athena'); speaking = synthesize(SPEAKING, 'athena'); }, SYNTH_TIMEOUT_MS * 2);

  it('SendTextMessage and SendVoiceMessage on its one number, and nothing texts where text is not declared', () => {
    const send = statementsByRole(app).filter(({ role }) => /^Conversations\/PhoneVerificationFunctionServiceRole/.test(role)).map(({ st }) => st)
      .find((s) => s.Sid === 'SaysTheCodeFromItsOwnVoiceNumberAlone')!;
    expect(list(send.Action).sort()).toEqual(['sms-voice:SendTextMessage', 'sms-voice:SendVoiceMessage']);
    expect(list(send.Resource).map(text)).toEqual([expect.stringMatching(new RegExp(`:phone-number/${EUM_FROM}`))]);
    expect(statementsByRole(speaking).filter(({ st }) => list(st.Action).includes('sms-voice:SendTextMessage'))).toEqual([]);
  });

  it('the text route is on the person API only where the number texts', () => {
    expect(routeKeys(app)).toEqual(expect.arrayContaining(['POST /upgrade/phone/text', 'POST /upgrade/phone/call', 'POST /upgrade/phone/confirm']));
    expect(routeKeys(speaking)).not.toContain('POST /upgrade/phone/text');
  });

  it('the claim function is told the ways a code comes, and only the phone verification function may send one', () => {
    const offers = (a: Synthesized) => Object.values(functionEnvs(a)).map((e) => e.PHONE_VERIFICATION_OFFER).filter((v) => v !== undefined);
    expect(offers(app)).toEqual([JSON.stringify(['text', 'call'])]);
    expect(offers(speaking)).toEqual([JSON.stringify(['call'])]);
    const claimer = Object.entries(functionEnvs(app)).find(([, e]) => e.PHONE_VERIFICATION_OFFER !== undefined)![0];
    expect(claimer).not.toMatch(/PhoneVerification/);
    expect(statementsByRole(app).filter(({ role, st }) => !/PhoneVerificationFunction/.test(role) && list(st.Action).some((a) => /^sms-voice:/.test(String(a))))).toEqual([]);
  });
});
