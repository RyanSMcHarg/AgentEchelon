/**
 * THE ADMIN ASSISTANT'S TURN FUNCTION (`lib/admin-assistant-turn.ts`): invoked by the admin assistant's Lex hook, without waiting,
 * for a message an admin addressed to it privately in the admin conversation. Its reads are the console's own: the waiting
 * registrations, read from the registrations index with the attributes its role is limited to (never where a claim link would
 * go), and the alarms in alarm. It answers the asking admin
 * alone, as the admin assistant.
 */
import { randomUUID } from 'crypto';
import { loadProfileRegistry } from '../../lib/profile-registry';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { chimeMessagingClient } from './lib/chime/clients.js';
import { runAdminTurn, type AdminTurnDeps, type AdminTurnInput, type WaitingRegistration } from './lib/admin-assistant-turn.js';
import { defaultDirectory } from './lib/membership-source.js';
import { recordAccess } from './lib/access-log.js';
import { sendInParts } from './lib/chime/send.js';
import { SSMClient } from '@aws-sdk/client-ssm';
import { readActiveVersion } from './lib/profile-lifecycle.js';
import { ADMIN_NOTICE_ASSISTANT } from './lib/admin-notice-templates.js';
import {
  ADMIN_ASSISTANT_REGISTRATION_ATTRIBUTES, APPROVAL_QUEUE_ATTRIBUTE, AWAITING_APPROVAL_QUEUE, REGISTRATIONS_AWAITING_APPROVAL, isRegistrationWaiting,
} from './lib/upgrade.js';

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const cloudwatch = new CloudWatchClient({});
const bedrock = new BedrockRuntimeClient({});
const messaging = chimeMessagingClient();
const ssm = new SSMClient({});

/** THE ADMIN ASSISTANT'S PERSONA: its active version's, as an admin edits it in the console; absent, the platform's default. */
async function persona(): Promise<string | undefined> {
  try {
    return (await readActiveVersion(ssm, process.env.SSM_ROOT || '', ADMIN_NOTICE_ASSISTANT))?.body.persona;
  } catch (err) {
    console.warn('[AdminAssistant] its active version could not be read; the default persona answers', { err: (err as Error)?.name });
    return undefined;
  }
}

async function waitingRegistrations(): Promise<WaitingRegistration[]> {
  // WHO AND WHAT, NEVER WHERE THEIR LINK GOES: the read names only these attributes, and the role may read no others.
  const names = Object.fromEntries(ADMIN_ASSISTANT_REGISTRATION_ATTRIBUTES.map((a, i) => [`#a${i}`, a]));
  const rows: Array<Record<string, any>> = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: process.env.REGISTRATIONS_TABLE,
      IndexName: REGISTRATIONS_AWAITING_APPROVAL,
      KeyConditionExpression: '#q = :awaiting',
      Select: 'SPECIFIC_ATTRIBUTES',
      ProjectionExpression: Object.keys(names).join(', '),
      ExpressionAttributeNames: { ...names, '#q': APPROVAL_QUEUE_ATTRIBUTE },
      ExpressionAttributeValues: { ':awaiting': AWAITING_APPROVAL_QUEUE },
      ExclusiveStartKey,
    }));
    rows.push(...((page.Items ?? []) as Array<Record<string, any>>));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey && rows.length < 200);
  const now = Math.floor(Date.now() / 1000);
  return rows.filter((r) => isRegistrationWaiting(r, now)).map((r) => ({
    registrationId: String(r.registrationId),
    ...(typeof r.fields?.name === 'string' ? { name: r.fields.name } : {}),
    ...(typeof r.fields?.kind === 'string' ? { kind: r.fields.kind } : {}),
    ...(typeof r.fields?.company === 'string' ? { company: r.fields.company } : {}),
    ...(r.createdAt !== undefined ? { createdAt: typeof r.createdAt === 'number' ? new Date(r.createdAt * (r.createdAt < 1e12 ? 1000 : 1)).toISOString() : String(r.createdAt) } : {}),
  }));
}

async function alarms() {
  const out = await cloudwatch.send(new DescribeAlarmsCommand({ StateValue: 'ALARM', MaxRecords: 50 }));
  return [...(out.MetricAlarms ?? []), ...(out.CompositeAlarms ?? [])].map((a) => ({
    name: a.AlarmName ?? '',
    ...(a.StateUpdatedTimestamp ? { since: a.StateUpdatedTimestamp.toISOString() } : {}),
    ...(a.StateReason ? { reason: a.StateReason.slice(0, 300) } : {}),
  }));
}

export async function handler(event: Partial<AdminTurnInput>): Promise<void> {
  // The admin check reads the issuer registry (the admin group), so it is loaded before anything reads it.
  await loadProfileRegistry();
  const input: AdminTurnInput = { channelArn: String(event?.channelArn ?? ''), senderArn: String(event?.senderArn ?? ''), text: String(event?.text ?? '') };
  const adminGroup = process.env.ADMIN_GROUP_NAME;
  const deps: AdminTurnDeps = {
    adminChannelArn: process.env.ADMIN_ALERT_CHANNEL_ARN || '',
    adminBotArn: process.env.ADMIN_ALERT_BEARER_ARN || '',
    admins: async () => new Set((await defaultDirectory().admins(adminGroup ? [adminGroup] : undefined)).persons),
    record: async (line) => { await recordAccess({ _auditEvent: 'admin_assistant_read', timestamp: new Date().toISOString(), ...line, reason: 'admin assistant turn' }); },
    ...(process.env.REGISTRATIONS_TABLE ? { waitingRegistrations } : {}),
    alarms,
    converse: async ({ system, messages, tools }) => {
      const out = await bedrock.send(new ConverseCommand({
        modelId: process.env.ADMIN_ASSISTANT_MODEL,
        system: [{ text: system }],
        messages: messages as never,
        ...(tools.length ? { toolConfig: { tools: tools as never } } : {}),
        inferenceConfig: { maxTokens: 700 },
      }));
      const message = out.output?.message;
      const content = message?.content ?? [];
      return {
        text: content.map((c) => ('text' in c ? c.text : '')).join(''),
        toolUses: content.flatMap((c) => ('toolUse' in c && c.toolUse ? [{ id: c.toolUse.toolUseId ?? '', name: c.toolUse.name ?? '', input: (c.toolUse.input ?? {}) as Record<string, unknown> }] : [])),
        assistantMessage: message,
      };
    },
    // TO THE ASKING ADMIN ALONE, as their question was: a private reply in the admin conversation, in as many parts as it
    // needs, every part to the same admin, so a long answer is never cut.
    reply: async (text) => {
      await sendInParts(messaging, {
        ChannelArn: input.channelArn,
        ChimeBearer: deps.adminBotArn,
        text,
        Target: [{ MemberArn: input.senderArn }],
        ClientRequestToken: randomUUID(),
        Metadata: { messageType: 'admin-assistant-reply', analytics: { classification: 'admin' } },
      });
    },
    persona: await persona(),
    consoleOrigin: process.env.ADMIN_CONSOLE_ORIGIN,
  };
  const result = await runAdminTurn(input, deps);
  console.log('[AdminAssistant] turn', JSON.stringify(result));
}
