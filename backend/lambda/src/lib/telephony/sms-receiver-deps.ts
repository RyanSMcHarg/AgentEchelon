/**
 * THE `sms` RECEIVER'S DEPLOYED DEPENDENCIES, from `TWILIO_ROUTES` and `TWILIO_INGRESS`: the connector's classification and pool,
 * the salt, the route lookup, the conversation's liveness and membership, and the one send as the classification's transcriber.
 * Absent configuration builds nothing, and the `sms` kind is refused after verification.
 *
 * An unrouted text is dropped; its one reply is rate-limited by taking the sender's number hash once for
 * `notRecognizedWindowSeconds` in the abuse-controls table the ingress already writes (`takeOnce`), so the only thing kept is
 * that hash, under its TTL.
 *
 * A text's decision is stepped up (`stepUpDepsFromConfig`): a code and a sign-in link sent to the member's number on record.
 */
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { chimeMessagingClient } from '../chime/clients.js';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DeliveryTaken, laterStackParameter, readSecret, takeOnce } from '../guest-abuse.js';
import { templateLine } from '../message-lines.js';
import { postRelayed, relayMembership } from '../relayed-message.js';
import { withdrawSmsConsent } from '../notice-preferences.js';
import { resolveSmsRoute } from './sms-routes.js';
import { closedToTelephony } from './route-liveness.js';
import type { SmsReceiverDeps, SmsStepUpDeps } from './twilio-receivers.js';
import { abuseTableStepUpStore, decisionCommandOf, decisionOfText, type StepUpStore } from '../relayed-step-up.js';
import { defaultDirectory, type Directory } from '../membership-source.js';
import { sendSms } from './twilio-rest.js';
import { personReaches } from '../email-clearance.js';

interface RoutesConfig {
  classification: string; numbers: string[]; appInstanceArn: string; saltSecret: string; preferencesTable: string;
  /** The SSM parameter naming the abuse-controls table, and how long one unrouted number is answered once. */
  abuseTableParameter?: string; notRecognizedWindowSeconds?: number;
  /** The connector's account, whose auth token sends a step-up code (`sendSms`). */
  accountSid?: string; authTokenSecret?: string;
  /** The chat app's origin a sign-in link opens. */
  appUrl?: string;
}

/** How long one member is sent one code: a decision texted again inside it sends no second code. */
export const STEP_UP_SEND_WINDOW_SECONDS = 60;

/**
 * THE ONE-TIME CODE STEP-UP AS DEPLOYED (`relayed-step-up.ts`), from `TWILIO_ROUTES`: the step-up rows of the abuse-controls table
 * the SSM parameter names, the member's number on record read from their issuer now (`Directory.contactFor`, never kept), one send
 * per member in the window taken as an `ingress-once#` row, and the text sent from the pool through the connector's own account.
 * Undefined where any of them is not configured, and a text's decision is then refused by the router alone.
 */
export function stepUpDepsFromConfig(
  c: Partial<Pick<RoutesConfig, 'abuseTableParameter' | 'accountSid' | 'authTokenSecret' | 'saltSecret' | 'appUrl'>>,
  io: { secrets: SecretsManagerClient; ssm: SSMClient; doc: DynamoDBDocumentClient; directory?: Directory },
): SmsStepUpDeps | undefined {
  const { abuseTableParameter, accountSid, authTokenSecret, saltSecret } = c;
  if (!abuseTableParameter || !accountSid || !authTokenSecret || !saltSecret) return undefined;
  const table = () => laterStackParameter(io.ssm, abuseTableParameter);
  const secret = (secretId: string) => readSecret({ secretId }, { secrets: io.secrets, now: Date.now() });
  // THE STORE, its table's name read from SSM at first use and kept for the container.
  let inner: StepUpStore | undefined;
  const store = async (): Promise<StepUpStore> => (inner ??= abuseTableStepUpStore(await table(), io.doc as never));
  return {
    store: {
      get: async (pk) => (await store()).get(pk),
      put: async (item) => (await store()).put(item),
      spend: async (pk, nowSeconds, match) => (await store()).spend(pk, nowSeconds, match),
      miss: async (pk, nowSeconds) => (await store()).miss(pk, nowSeconds),
      count: async (pk, ttl) => (await store()).count(pk, ttl),
    },
    isDecision: (text) => decisionOfText(text) !== undefined,
    decisionLabel: (text) => decisionCommandOf(text),
    limit: async (memberArn) => {
      const [t, salt] = await Promise.all([table(), secret(saltSecret)]);
      try {
        await takeOnce(io.doc, { table: t, salt, once: `step-up-code:${memberArn}`, ttlSeconds: STEP_UP_SEND_WINDOW_SECONDS, now: Date.now() });
        return true;
      } catch (err) {
        if (err instanceof DeliveryTaken) return false;
        throw err;
      }
    },
    numberOnRecord: async (memberArn) => (await (io.directory ?? defaultDirectory()).contactFor(memberArn, 'sms'))?.address,
    send: async (a) => { await sendSms({ accountSid, authToken: await secret(authTokenSecret) }, a); },
    // THE LINK RIDES ON ITS OWN LINE after the template's words, which name it (`chat.link`): a chat section never renders a link.
    // THE DECISION IS NAMED by its declared command alone (`decisionCommandOf`), never by the inbound text, so a member sent a code
    // for a choice they did not make can tell and ignore it, and a spoofed text puts none of its own words in front of them.
    codeText: (code, link, decision) => (link
      ? `${templateLine('step-up-code', {}, { form: 'link', values: { code, decision } })}
${link}`
      : templateLine('step-up-code', {}, { values: { code, decision } })),
    ...(c.appUrl ? { appUrl: c.appUrl } : {}),
  };
}

/** One day: a number that texts again inside it is not answered again. */
export const NOT_RECOGNIZED_WINDOW_SECONDS = 86_400;

export function smsReceiverDepsFromEnv(env: NodeJS.ProcessEnv = process.env): SmsReceiverDeps | null {
  let c: RoutesConfig;
  try { c = JSON.parse(env.TWILIO_ROUTES || ''); } catch { return null; }
  if (!c?.classification || !Array.isArray(c.numbers) || !c.appInstanceArn || !c.saltSecret || !c.preferencesTable) return null;
  const secrets = new SecretsManagerClient({});
  const messaging = chimeMessagingClient({}) as unknown as { send(command: unknown): Promise<any> };
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const ssm = new SSMClient({});
  const stepUp = stepUpDepsFromConfig(c, { secrets, ssm, doc });
  return {
    classification: c.classification,
    pool: c.numbers,
    salt: () => readSecret({ secretId: c.saltSecret }, { secrets, now: Date.now() }),
    resolve: (a) => resolveSmsRoute(a),
    closed: (room) => closedToTelephony(room, c.classification),
    isMember: async (room, memberArn) => (await relayMembership(messaging, { channelArn: room, classification: c.classification, memberArn })) === 'member',
    isCleared: async (memberArn) => (await personReaches(defaultDirectory(), memberArn, c.classification)) === 'cleared',
    post: async (a) => {
      await postRelayed(messaging, { channelArn: a.room, classification: c.classification, memberArn: a.memberArn, via: 'sms', text: a.text, requestToken: a.requestToken, ...(a.assurance ? { assurance: a.assurance, method: a.method } : {}) });
    },
    notRecognized: async (fromHash) => {
      if (!c.abuseTableParameter) return false;
      const now = Date.now();
      const [table, salt] = await Promise.all([
        laterStackParameter(ssm, c.abuseTableParameter),
        readSecret({ secretId: c.saltSecret }, { secrets, now }),
      ]);
      try {
        await takeOnce(doc, { table, salt, once: `sms-not-recognized:${fromHash}`, ttlSeconds: c.notRecognizedWindowSeconds ?? NOT_RECOGNIZED_WINDOW_SECONDS, now });
        return true;
      } catch (err) {
        if (err instanceof DeliveryTaken) return false;
        throw err;
      }
    },
    notRecognizedText: () => templateLine('sms-not-recognized'),
    optOut: (a) => withdrawSmsConsent(doc, c.preferencesTable, { personArn: a.memberArn, numberHash: a.numberHash }),
    ...(stepUp ? { stepUp } : {}),
  };
}
