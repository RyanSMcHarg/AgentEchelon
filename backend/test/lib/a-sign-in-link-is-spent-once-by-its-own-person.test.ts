/**
 * A SIGN-IN LINK IS SPENT ONCE, BY ITS OWN PERSON, AFTER THEIR OWN SIGN-IN (DESIGN-CONNECTOR-PERSON-MESSAGES section 7).
 *
 * A relayed decision the router refuses gets a single-use sign-in link, sent where the message came in and only to the person's own
 * address on record: a text's in the same text as its code (`stepUpOnText`), an email reply's by the notification bridge
 * (`stepUpLinkOnDelivery`). The link names only its token. `POST /step-up/spend` (`spendStepUp`) spends it for the signed-in
 * person it was issued for, once, live, and answers the conversation and the decision; nothing is applied there, and the
 * decision is the person's own send in the app.
 */
process.env.RELAYED_TRANSPORTS = 'email:turn,sms:turn,call:record';
jest.mock('../../lambda/src/lib/auth', () => ({
  ...jest.requireActual('../../lambda/src/lib/auth'),
  callerHolderToken: () => 'standard',
  callerHolder: () => { const t = ('standard') as string | undefined; return { token: t, adminPlane: false, held: t ? [t] : [] }; },
}));

import * as fs from 'fs';
import * as path from 'path';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { spendStepUp } from '../../lambda/src/step-up-spend';
import { linkPk, memoryStepUpStore, mintStepUpLink, relayedDecisionAllowed, LINK_TTL_SECONDS } from '../../lambda/src/lib/relayed-step-up';
import { stepUpLinkOnDelivery, type StepUpLinkDeps } from '../../lambda/src/lib/step-up-link-delivery';
import { relayedMetadata } from '../../lambda/src/lib/relayed-message';
import { transcriberArnFor } from '../../lambda/src/lib/meeting-transcriber';
import { receiveSms, type SmsReceiverDeps, type SmsStepUpDeps } from '../../lambda/src/lib/telephony/twilio-receivers';
import { numberHash } from '../../lambda/src/lib/telephony/telephony-keys';
import { decisionCommandOf, decisionOfText } from '../../lambda/src/lib/relayed-step-up';
import { templateLine } from '../../lambda/src/lib/message-lines';
import { NOTICE_KINDS } from '../../lambda/src/lib/notice-preferences';
import { edgeContext } from '../helpers/edge-context';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const APP = process.env.APP_INSTANCE_ARN || 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const TECH = 'tech-1';
const TECH_ARN = `${APP}/user/${TECH}`;
const OTHER = 'someone-else';
const T0 = Date.UTC(2026, 10, 23, 12, 0, 0);
const APP_URL = 'https://app.example.test';
const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

const event = (personId: string | undefined, body: unknown): APIGatewayProxyEvent => ({
  httpMethod: 'POST', path: '/step-up/spend', headers: {}, body: JSON.stringify(body),
  requestContext: personId ? { authorizer: edgeContext({ claims: { sub: `subject-of-${personId}`, token_use: 'id' }, personId }) } : {},
}) as unknown as APIGatewayProxyEvent;

const messaging = (members: string[]) => ({
  send: async (cmd: any) => {
    if (cmd.constructor.name === 'DescribeChannelMembershipCommand') {
      if (!members.includes(cmd.input.MemberArn)) throw Object.assign(new Error('no'), { name: 'NotFoundException' });
      return { ChannelMembership: {} };
    }
    return { Tags: [{ Key: 'classification', Value: 'standard' }] };
  },
});

describe('POST /step-up/spend', () => {
  const setup = async (over: { via?: string; members?: string[] } = {}) => {
    const store = memoryStepUpStore();
    const token = await mintStepUpLink(store, { room: ROOM, person: TECH_ARN, decision: 'manual-stage', via: over.via ?? 'sms', pending: '/arrived' }, T0);
    const deps = { store, messaging: messaging(over.members ?? [TECH_ARN]), appInstanceArn: APP, now: () => T0 + 1000 };
    return { store, token, deps };
  };

  it('spends the link for its own signed-in person, once, answering the conversation and the decision as sent', async () => {
    const w = await setup();
    const res = await spendStepUp(event(TECH, { token: w.token }), w.deps);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ channelArn: ROOM, decision: 'manual-stage', pending: '/arrived' });
    // NOTHING ON THE TEXT ROUTE IS RELEASED: the decision is made in the app, as the person.
    expect(await relayedDecisionAllowed(w.store, { via: 'sms', room: ROOM, member: TECH_ARN, text: '/arrived' }, T0 + 2000)).toBe(false);
    expect(JSON.parse(res.body)).not.toHaveProperty('steppedUpUntil');
  });

  it('DENY: an unsigned caller spends nothing, and the link stays live', async () => {
    const w = await setup();
    expect((await spendStepUp(event(undefined, { token: w.token }), w.deps)).statusCode).toBe(401);
    expect(w.store.rows.get(linkPk(w.token))!.spent).toBeUndefined();
  });

  it('DENY: another person spends nothing, and the link stays live for its own person', async () => {
    const w = await setup({ members: [TECH_ARN, `${APP}/user/${OTHER}`] });
    const other = await spendStepUp(event(OTHER, { token: w.token }), w.deps);
    expect(other.statusCode).toBe(403);
    expect(JSON.parse(other.body).code).toBe('STEP_UP_REFUSED');
    expect(w.store.rows.get(linkPk(w.token))!.spent).toBeUndefined();
    expect((await spendStepUp(event(TECH, { token: w.token }), w.deps)).statusCode).toBe(200);
  });

  it('DENY: a reused link is refused', async () => {
    const w = await setup();
    expect((await spendStepUp(event(TECH, { token: w.token }), w.deps)).statusCode).toBe(200);
    const again = await spendStepUp(event(TECH, { token: w.token }), w.deps);
    expect(again.statusCode).toBe(403);
    expect(JSON.parse(again.body).code).toBe('STEP_UP_REFUSED');
  });

  it('DENY: an expired link, and a malformed token, are refused', async () => {
    const w = await setup();
    const late = { ...w.deps, now: () => T0 + (LINK_TTL_SECONDS + 1) * 1000 };
    expect((await spendStepUp(event(TECH, { token: w.token }), late)).statusCode).toBe(403);
    expect((await spendStepUp(event(TECH, { token: 'not-a-token' }), w.deps)).statusCode).toBe(403);
  });

  it('DENY: a person who no longer reaches the conversation is told so, and nothing is answered of it', async () => {
    const w = await setup({ members: [] });
    const res = await spendStepUp(event(TECH, { token: w.token }), w.deps);
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('/arrived');
    // L12: THE REACH IS CHECKED BEFORE THE SPEND, so the refused person's link is left unspent.
    expect(w.store.rows.get(linkPk(w.token))!.spent).toBeUndefined();
  });

  it('applies nothing itself: it holds no send, no invoke and no relayed read', () => {
    const src = read('lambda/src/step-up-spend.ts');
    expect(src).not.toMatch(/SendChannelMessage|InvokeCommand|AE\.relayed/);
    expect(read('lambda/src/proposals-api.ts')).toContain("if (route.endsWith(STEP_UP_SPEND_ROUTE) && method === 'POST') return spendStepUp(event);");
  });
});

describe('an email reply that tries a decision is mailed a sign-in link by the notification bridge', () => {
  const RELAY = transcriberArnFor(APP, 'standard');
  const record = (over: { sender?: string; via?: string; text?: string; id?: string } = {}) => ({
    EventType: 'CREATE_CHANNEL_MESSAGE',
    Payload: {
      MessageId: over.id ?? 'm-1', ChannelArn: ROOM, Sender: { Arn: over.sender ?? RELAY },
      Content: encodeURIComponent(over.text ?? '/person'), Metadata: relayedMetadata(TECH, over.via ?? 'email'),
    },
  });
  const harness = () => {
    const store = memoryStepUpStore();
    const taken = new Set<string>();
    const mails: Array<{ personArn: string; subject: string; body: string }> = [];
    const deps: StepUpLinkDeps = {
      store, appUrl: APP_URL,
      once: async (id) => { if (taken.has(id)) return false; taken.add(id); return true; },
      mail: async (a) => { mails.push(a); return true; },
    };
    return { store, mails, deps };
  };

  it('mints a link bound to the person, the conversation and the decision, and mails it to that person alone, naming no conversation', async () => {
    const h = harness();
    expect(await stepUpLinkOnDelivery(record() as never, h.deps, T0)).toBe('mailed');
    expect(h.mails).toHaveLength(1);
    expect(h.mails[0].personArn).toBe(TECH_ARN);
    const link = /(https:\/\/\S+)/.exec(h.mails[0].body)![1];
    expect(link).toMatch(new RegExp(`^${APP_URL}\\?stepUp=[A-Za-z0-9_-]{43}$`));
    expect(h.mails[0].body).not.toContain('visit-1');
    const rows = [...h.store.rows.values()];
    expect(rows).toEqual([expect.objectContaining({ room: ROOM, person: TECH_ARN, decision: 'person', via: 'email', pending: '/person' })]);
  });

  it('DENY: a member imitating the marker, a text, a phrase, and a redelivered record mail nothing', async () => {
    const h = harness();
    expect(await stepUpLinkOnDelivery(record({ sender: TECH_ARN }) as never, h.deps, T0)).toBe('not-relayed');
    expect(await stepUpLinkOnDelivery(record({ via: 'sms' }) as never, h.deps, T0)).toBe('not-email');
    expect(await stepUpLinkOnDelivery(record({ text: 'please get me a person' }) as never, h.deps, T0)).toBe('not-a-decision');
    expect(await stepUpLinkOnDelivery(record({ id: 'm-2' }) as never, h.deps, T0)).toBe('mailed');
    expect(await stepUpLinkOnDelivery(record({ id: 'm-2' }) as never, h.deps, T0)).toBe('taken');
    expect(h.mails).toHaveLength(1);
  });

  it('is a transactional notice, which no mute stops, and its words are templates', () => {
    expect(NOTICE_KINDS['step-up'].transactional).toBe(true);
    expect(templateLine('relayed-decision-step-up', {}, { section: 'email.subject' })).toBeTruthy();
    expect(read('lambda/src/lib/step-up-link-delivery.ts')).toContain("templateLine('relayed-decision-step-up', {}, { section: 'email.signIn', values: { link } })");
  });
});

describe('a text that tries a decision carries its sign-in link beside the code', () => {
  const POOL = ['+15550001111'];
  const ON_RECORD = '+15551234567';
  const SALT = 'salt-1';
  const HASH = numberHash(SALT, ON_RECORD);
  const sms = (body: string, n: number) => ({
    connectorId: 'twilio-1', kind: 'sms' as const,
    params: new Map(Object.entries({ To: POOL[0], From: ON_RECORD, MessageSid: 'SM' + String(n).padStart(32, '0'), Body: body }).map(([k, v]) => [k, [v]])),
  });
  const harness = (appUrl?: string) => {
    const store = memoryStepUpStore();
    const sent: Array<{ from: string; to: string; body: string }> = [];
    const stepUp: SmsStepUpDeps = {
      store, isDecision: (t) => decisionOfText(t) !== undefined, decisionLabel: decisionCommandOf, limit: async () => true, numberOnRecord: async () => ON_RECORD,
      send: async (a) => { sent.push(a); },
      codeText: (code, link, decision) => (link ? `${templateLine('step-up-code', {}, { form: 'link', values: { code, decision } })}\n${link}` : templateLine('step-up-code', {}, { values: { code, decision } })),
      ...(appUrl ? { appUrl } : {}),
    };
    const deps: SmsReceiverDeps = {
      classification: 'basic', pool: POOL, salt: async () => SALT,
      resolve: async (a) => (a.fromHash === HASH ? { room: ROOM, member: TECH_ARN } : null),
      closed: async () => undefined, isMember: async () => true, isCleared: async () => true, post: async () => undefined,
      notRecognized: async () => false, notRecognizedText: () => '', optOut: async () => undefined, stepUp,
    };
    return { store, sent, deps };
  };

  it('sends one text to the number on record with the code and a link naming only its token', async () => {
    const h = harness(APP_URL);
    await receiveSms(sms('/arrived', 1), h.deps);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].to).toBe(ON_RECORD);
    expect(h.sent[0].body).toMatch(/\d{6}/);
    expect(h.sent[0].body).toMatch(new RegExp(`${APP_URL}\\?stepUp=[A-Za-z0-9_-]{43}$`));
    expect(h.sent[0].body).not.toContain('visit-1');
    expect([...h.store.rows.values()].find((r) => r.decision)).toMatchObject({ room: ROOM, person: TECH_ARN, decision: 'manual-stage', via: 'sms' });
  });

  it('without an app origin, the text carries the code alone and no link row is written', async () => {
    const h = harness();
    await receiveSms(sms('/person', 2), h.deps);
    expect(h.sent[0].body).not.toContain('stepUp=');
    expect([...h.store.rows.keys()].some((k) => k.startsWith('step-up-link#'))).toBe(false);
  });
});
