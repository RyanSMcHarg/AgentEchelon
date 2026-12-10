/**
 * A SPEND LIMIT REFUSED A CALL (`call-limits.ts`; SPEC-TELEPHONY FR20): who is told, and how.
 *  - THE PERSON WHO ASKED is told privately, in the conversation, by its primary assistant through the router's notice path
 *    (`callLimitReached`, `sayThroughRouter`): a template in the assistant's copy, never fixed English, and never a person's voice.
 *  - THE OPERATORS are told by the admin notice path (`telephony-call-limit`), once an hour per connector and limit: the
 *    abuse-controls table's `notify-once#` row of that hour, taken once, so a burst of refused calls is one notice.
 * Neither is a condition of the refusal: the call is refused whether or not either is said.
 */
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { chimeMessagingClient } from '../chime/clients.js';
import { primaryAssistantOf } from '../conversation-primary.js';
import { sayThroughRouter } from '../say-through-router.js';
import { adminNotice, postAdminNotice } from '../admin-notice.js';
import { DeliveryTaken, laterStackParameter, readSecret, takeOnce } from '../guest-abuse.js';
import { smsFanOutConfigFromEnv } from './sms-fan-out.js';
import { hourBucket } from './call-limits.js';

let ssm: SSMClient | undefined;
let doc: DynamoDBDocumentClient | undefined;

/** The deployed teller: the person through the router's notice, the operators once an hour per limit. */
export async function tellCallLimit(a: { classification: string; room: string; personArn: string; limit: string }, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const messaging = chimeMessagingClient({}) as never;
  const primary = await primaryAssistantOf(a.room, messaging, '[call-limit]').catch(() => null);
  if (primary?.botArn) await sayThroughRouter(a.classification, { kind: 'callLimitReached', channelArn: a.room, botArn: primary.botArn, to: [a.personArn] });
  const sms = smsFanOutConfigFromEnv(env.TWILIO_SMS);
  let calls: { limits?: { abuseTableParameter?: string } } = {};
  try { calls = JSON.parse(env.TWILIO_CALLS || '{}'); } catch { calls = {}; }
  const tableParameter = calls.limits?.abuseTableParameter;
  if (!sms || !tableParameter) return;
  const now = Date.now();
  try {
    const [table, salt] = await Promise.all([
      laterStackParameter((ssm ??= new SSMClient({})), tableParameter),
      readSecret({ secretId: sms.saltSecret }, { secrets: new SecretsManagerClient({}), now }),
    ]);
    await takeOnce((doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}))) as never, {
      table, salt, once: `call-limit:${sms.connectorId}:${a.limit}:${hourBucket(now)}`, ttlSeconds: 2 * 3600, now, prefix: 'notify-once',
    });
  } catch (err) {
    if (err instanceof DeliveryTaken) return;
    console.warn('[call-limit] whether the operators were told this hour could not be read; they are told', { err: (err as Error)?.name });
  }
  await postAdminNotice(adminNotice({ name: 'telephony-call-limit', values: { connector: sms.connectorId, limit: a.limit } }, 'telephony-call-limit'));
}
