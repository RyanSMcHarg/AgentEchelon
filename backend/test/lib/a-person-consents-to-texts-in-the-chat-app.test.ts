/**
 * A PERSON CONSENTS TO TEXTS, AND WITHDRAWS IT, IN THE CHAT APP (SPEC-TELEPHONY FR17, SPEC-NOTIFICATION-BRIDGE FR19; DESIGN-TELEPHONY section 3).
 *
 *  - Where the deployment texts, `GET /email/preferences/mine` answers whether the person's issuer holds a number for them and
 *    whether they consented at it; it never answers the number.
 *  - `POST { sms: true }` records the consent (time, surface, the key of the wording shown) under the salted hash of the number
 *    the issuer holds now, and the fan-out's own check (`mayNotify`) then lets a text go; `POST { sms: false }` withdraws it.
 *  - DENY: a deployment that does not text refuses the change; a person with no number has nothing to consent at; a person named
 *    in the body is ignored; a consent at one number is not a consent at another.
 *  - At synth, with a twilio connector: the notification bridge carries the fan-out's wiring (`wireSmsFanOut`), and the preference
 *    route holds the connector's salt and no other secret, and writes `smsConsent` on `*#notices` items alone.
 */
import * as cdk from 'aws-cdk-lib';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handlePreferencesMine, SMS_CONSENT_SURFACE, SMS_CONSENT_WORDING, type SmsConsentDeps } from '../../lambda/src/notice-preferences-api';
import { mayNotify, noticePreferencesKey, readNoticePreferences } from '../../lambda/src/lib/notice-preferences';
import { numberHash } from '../../lambda/src/lib/telephony/telephony-keys';
import { NotificationStack } from '../../lib/stacks/notification-stack';
import { assistantClassifications } from '../../lib/config/profiles';
import { edgeContext } from '../helpers/edge-context';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
process.env.APP_INSTANCE_ARN = APP;
const RILEY_ID = '0192f0e0-0000-7000-8000-000000000001';
const SAM_ID = '0192f0e0-0000-7000-8000-000000000002';
const RILEY = `${APP}/user/${RILEY_ID}`;
const SAM = `${APP}/user/${SAM_ID}`;
const SALT = 'salt-for-tests';
const NUMBERS: Record<string, string> = { [RILEY]: '+15550100111', [SAM]: '+15550100222' };
const named = (name: string) => Object.assign(new Error(name), { name });
const now = () => new Date(Date.UTC(2026, 10, 22));

/** The preferences store, interpreting the updates `recordSmsConsent` and `withdrawSmsConsent` write. */
function memoryDoc() {
  const items = new Map<string, Record<string, any>>();
  return {
    items,
    async send(cmd: any) {
      const kind = cmd.constructor.name;
      const i = cmd.input;
      if (kind === 'GetCommand') return { Item: items.get(i.Key.personId) };
      if (kind !== 'UpdateCommand') throw new Error(`unexpected ${kind}`);
      const k = i.Key.personId;
      const row = items.get(k);
      const v = i.ExpressionAttributeValues;
      if (i.ConditionExpression.startsWith('attribute_not_exists(personArn)')) {
        if (row && row.personArn !== v[':p']) throw named('ConditionalCheckFailedException');
        items.set(k, { ...(row ?? { personId: k }), muted: row?.muted ?? {}, smsConsent: row?.smsConsent ?? {}, personArn: v[':p'], updatedAt: v[':at'] });
        return {};
      }
      if (!row || row.personArn !== v[':p']) throw named('ConditionalCheckFailedException');
      const h = i.ExpressionAttributeNames['#h'];
      if (i.UpdateExpression.startsWith('SET smsConsent.#h')) row.smsConsent[h] = v[':c'];
      else if (i.UpdateExpression.startsWith('REMOVE smsConsent.#h')) {
        if (!row.smsConsent) throw named('ConditionalCheckFailedException');
        delete row.smsConsent[h];
      } else if (i.UpdateExpression.startsWith('SET muted.#k')) row.muted[i.ExpressionAttributeNames['#k']] = v[':at'];
      else throw new Error(`unexpected update ${i.UpdateExpression}`);
      return {};
    },
  };
}

/** The deployment texts: each person's number is the one their issuer holds now. */
const texts = (numbers: Record<string, string | undefined> = NUMBERS): SmsConsentDeps => ({
  numberHashOf: async (arn) => (numbers[arn] ? numberHash(SALT, numbers[arn]!) : null),
});

const asCaller = (sub: string, method: string, body?: unknown): APIGatewayProxyEvent => ({
  httpMethod: method,
  headers: {},
  requestContext: { authorizer: edgeContext({ claims: { sub } }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}) as unknown as APIGatewayProxyEvent;

const smsAllowed = async (doc: ReturnType<typeof memoryDoc>, arn: string, number: string) =>
  mayNotify(await readNoticePreferences(doc, 'UserProfile', arn), 'sms', 'conversation', { numberHash: numberHash(SALT, number) });

describe('the consent to texts on the signed-in preferences route', () => {
  it('answers whether a number is held and whether it is consented, and never the number', async () => {
    const doc = memoryDoc();
    const res = await handlePreferencesMine(asCaller(RILEY_ID, 'GET'), { doc, table: 'UserProfile', now, sms: texts() });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).sms).toEqual({ available: true, consented: false });
    expect(res.body).not.toContain(NUMBERS[RILEY]);
    expect(res.body).not.toContain(NUMBERS[RILEY].slice(-4));
  });

  it('records the consent with its time, surface and wording, after which a text may go; withdrawn, none may', async () => {
    const doc = memoryDoc();
    const deps = { doc, table: 'UserProfile', now, sms: texts() };
    expect(await smsAllowed(doc, RILEY, NUMBERS[RILEY])).toEqual({ ok: false, reason: 'no-consent' });
    const given = await handlePreferencesMine(asCaller(RILEY_ID, 'POST', { sms: true }), deps);
    expect(JSON.parse(given.body).sms).toEqual({ available: true, consented: true });
    const stored = doc.items.get(noticePreferencesKey(RILEY_ID))!.smsConsent[numberHash(SALT, NUMBERS[RILEY])];
    expect(stored).toEqual({ at: now().toISOString(), surface: SMS_CONSENT_SURFACE, wording: SMS_CONSENT_WORDING });
    expect(await smsAllowed(doc, RILEY, NUMBERS[RILEY])).toEqual({ ok: true });
    const withdrawn = await handlePreferencesMine(asCaller(RILEY_ID, 'POST', { sms: false }), deps);
    expect(JSON.parse(withdrawn.body).sms).toEqual({ available: true, consented: false });
    expect(await smsAllowed(doc, RILEY, NUMBERS[RILEY])).toEqual({ ok: false, reason: 'no-consent' });
  });

  it('stores the hash of the number and never the number', async () => {
    const doc = memoryDoc();
    await handlePreferencesMine(asCaller(RILEY_ID, 'POST', { sms: true }), { doc, table: 'UserProfile', now, sms: texts() });
    expect(JSON.stringify([...doc.items.values()])).not.toContain(NUMBERS[RILEY].slice(1));
  });

  it('DENY: a consent at one number is not a consent at the number the issuer holds later', async () => {
    const doc = memoryDoc();
    await handlePreferencesMine(asCaller(RILEY_ID, 'POST', { sms: true }), { doc, table: 'UserProfile', now, sms: texts() });
    const changed = { ...NUMBERS, [RILEY]: '+15550100999' };
    const res = await handlePreferencesMine(asCaller(RILEY_ID, 'GET'), { doc, table: 'UserProfile', now, sms: texts(changed) });
    expect(JSON.parse(res.body).sms).toEqual({ available: true, consented: false });
    expect(await smsAllowed(doc, RILEY, changed[RILEY]!)).toEqual({ ok: false, reason: 'no-consent' });
  });

  it('DENY: a deployment that does not text answers no SMS view and refuses the change', async () => {
    const doc = memoryDoc();
    expect(JSON.parse((await handlePreferencesMine(asCaller(RILEY_ID, 'GET'), { doc, table: 'UserProfile', now })).body).sms).toBeUndefined();
    const res = await handlePreferencesMine(asCaller(RILEY_ID, 'POST', { sms: true }), { doc, table: 'UserProfile', now });
    expect(res.statusCode).toBe(404);
    expect(doc.items.size).toBe(0);
  });

  it('a number on record that cannot be read leaves the email preferences answered and changed, and refuses only a phone change', async () => {
    const doc = memoryDoc();
    const down: SmsConsentDeps = { numberHashOf: async () => { throw Object.assign(new Error('down'), { name: 'ServiceUnavailable' }); } };
    const deps = { doc, table: 'UserProfile', now, sms: down };
    const got = await handlePreferencesMine(asCaller(RILEY_ID, 'GET'), deps);
    expect(got.statusCode).toBe(200);
    expect(JSON.parse(got.body).sms).toBeUndefined();
    const muted = await handlePreferencesMine(asCaller(RILEY_ID, 'POST', { kind: '*', muted: true }), deps);
    expect(muted.statusCode).toBe(200);
    expect(JSON.parse(muted.body).allMuted).toBe(true);
    const phone = await handlePreferencesMine(asCaller(RILEY_ID, 'POST', { sms: true }), deps);
    expect(phone.statusCode).toBe(503);
    expect(JSON.parse(phone.body).code).toBe('NUMBER_UNREADABLE');
  });

  it('DENY: a person whose issuer holds no number has nothing to consent at', async () => {
    const doc = memoryDoc();
    const deps = { doc, table: 'UserProfile', now, sms: texts({}) };
    expect(JSON.parse((await handlePreferencesMine(asCaller(RILEY_ID, 'GET'), deps)).body).sms).toEqual({ available: false, consented: false });
    expect((await handlePreferencesMine(asCaller(RILEY_ID, 'POST', { sms: true }), deps)).statusCode).toBe(409);
    expect(doc.items.size).toBe(0);
  });

  it('DENY: a malformed choice is refused, and a person named in the body is ignored', async () => {
    const doc = memoryDoc();
    const deps = { doc, table: 'UserProfile', now, sms: texts() };
    expect((await handlePreferencesMine(asCaller(RILEY_ID, 'POST', { sms: 'yes' }), deps)).statusCode).toBe(400);
    await handlePreferencesMine(asCaller(RILEY_ID, 'POST', { sms: true, personArn: SAM, personId: SAM_ID }), deps);
    expect([...doc.items.keys()]).toEqual([noticePreferencesKey(RILEY_ID)]);
    expect(await smsAllowed(doc, SAM, NUMBERS[SAM])).toEqual({ ok: false, reason: 'no-consent' });
  });
});

describe('the consent and the fan-out at synth, with a twilio connector', () => {
  const TELEPHONY = { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001', '+15550100002'], classification: 'standard' };
  const app = new cdk.App({ context: {
    [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [{ id: 'fs-twilio', vendor: 'twilio', telephony: TELEPHONY }],
  } });
  const env = { account: '111122223333', region: 'us-east-1' };
  const host = new cdk.Stack(app, 'Host', { env });
  const stack = new NotificationStack(app, 'N', {
    env, appInstanceArn: APP, userPoolId: 'us-east-1_PRIMARY', classifications: assistantClassifications(),
    senderEmail: 'assistant@example.com', appUrl: 'https://app.example.com', notifyBridge: true,
    messageStream: kinesis.Stream.fromStreamArn(host, 'S', 'arn:aws:kinesis:us-east-1:111122223333:stream/s'),
    tokens: dynamodb.Table.fromTableArn(host, 'T', 'arn:aws:dynamodb:us-east-1:111122223333:table/tokens'),
  });
  const t = Template.fromStack(stack);
  const json = t.toJSON().Resources as Record<string, { Type: string; Properties: any }>;
  const fnOf = (prefix: string) => Object.entries(json).find(([id, r]) => r.Type === 'AWS::Lambda::Function' && id.startsWith(prefix))!;
  const statementsOf = (roleFragment: string) => Object.values(json)
    .filter((r) => r.Type === 'AWS::IAM::Policy' && JSON.stringify(r.Properties.Roles).includes(roleFragment))
    .flatMap((r) => r.Properties.PolicyDocument.Statement as Array<{ Sid?: string; Action: string | string[]; Resource: unknown; Condition?: any }>);
  const text = (v: unknown) => JSON.stringify(v);

  it('wires the fan-out on the bridge: its config, its token and salt, the route keys, and the relay alone', () => {
    const [, bridge] = Object.entries(json).find(([, r]) => r.Type === 'AWS::Lambda::Function' && r.Properties.Environment?.Variables?.TWILIO_SMS)!;
    const config = JSON.parse(bridge.Properties.Environment.Variables.TWILIO_SMS);
    expect(config).toMatchObject({ connectorId: 'fs-twilio', classification: 'standard', numbers: TELEPHONY.numbers });
    const role = text(bridge.Properties.Role);
    const roleId = /"Fn::GetAtt":\["([^"]+)"/.exec(role)![1];
    const st = statementsOf(roleId);
    const secrets = st.find((s) => s.Sid === 'TheTwilioConnectorsSaltAlone')!;
    expect(text(secrets.Resource)).toContain('connector/fs-twilio/ingress-salt');
    // DENY: the bridge holds no token; it texts and calls through the connector's sender.
    expect(text(st)).not.toContain('twilio-auth-token');
    expect(text(st.find((s) => s.Sid === 'TheTwilioConnectorsSenderAlone')!.Resource)).toContain('twilio-sender-fs-twilio');
    expect(config).not.toHaveProperty('authTokenSecret');
    expect(st.find((s) => s.Sid === 'ARoutesItemByItsKey')).toBeDefined();
    expect(st.find((s) => s.Sid === 'ARoomsOwnKeyList')!.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['channelArn', 'watchedRefs', 'updatedAt']);
    expect(st.find((s) => s.Sid === 'IntoTheConnectorsClassification')!.Condition).toEqual({ StringEquals: { 'aws:ResourceTag/classification': 'standard' } });
    expect(text(st.find((s) => s.Sid === 'AsTheConnectorsRelay')!.Resource)).toContain('/user/');
  });

  it('gives the preference route the salt alone, the number read, and a write of `smsConsent` on `*#notices` items alone', () => {
    const [, fn] = fnOf('EmailPreferencesMineFunction');
    expect(JSON.parse(fn.Properties.Environment.Variables.SMS_CONSENT)).toEqual({ saltSecret: expect.stringContaining('connector/fs-twilio/ingress-salt') });
    const st = statementsOf('EmailPreferencesMineFunction');
    const secrets = st.filter((s) => [].concat(s.Action as never).some((a: string) => a.startsWith('secretsmanager:')));
    expect(secrets.map((s) => s.Sid)).toEqual(['TheTwilioConnectorsSaltAlone']);
    expect(text(secrets[0].Resource)).toContain('ingress-salt');
    expect(text(secrets[0].Resource)).not.toContain('auth-token');
    const consent = st.find((s) => s.Sid === 'WriteOwnSmsConsent')!;
    expect(consent.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['*#notices']);
    expect(consent.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['personId', 'muted', 'smsConsent', 'callConsent', 'personArn', 'updatedAt']);
    // No Amazon Chime SDK action and no send: the route reads and writes the person's own preferences alone.
    expect(st.some((s) => [].concat(s.Action as never).some((a: string) => a === 'chime:SendChannelMessage'))).toBe(false);
  });
});
