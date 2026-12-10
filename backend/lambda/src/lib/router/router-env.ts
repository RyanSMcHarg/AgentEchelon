/**
 * The router's deployment settings and AWS clients, read once per container.
 *
 * Every router module (`router-agent-handler.ts` and `lib/router/*`) takes its classification, its
 * tables, its clients and its SSM reads from here, so a setting is read from the environment in one
 * place and every module speaks through the same bounded clients.
 */
import { LambdaClient } from '@aws-sdk/client-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { sessionClient } from '../assistant-session.js';
import { chimeMessagingClient } from '../chime/clients.js';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { ChimeSDKMessagingClient } from '@aws-sdk/client-chime-sdk-messaging';
import { BOUNDED_REQUEST_HANDLER } from '../bounded-request-handler.js';

export const AWS_REGION = process.env.AWS_REGION || 'us-east-1';

export const SSM_ROOT = process.env.SSM_ROOT || '/agent-echelon';

// Per-classification bot SSM key (= /agent-echelon/assistant/{classification}/bot-arn),
// always set by the deploying classification stack. There is no shared
// '/agent-echelon/bot-arn' fallback.
const BOT_ARN_PARAM = process.env.BOT_ARN_PARAM || '';

// Per-classification deployment (ADR-011 reversal / bot-layer isolation): when this
// handler is deployed per-classification, CLASSIFICATION is set statically and BOT_ARN_PARAM points
// at that classification's bot key. With CLASSIFICATION set the handler skips channel-classification
// discovery (it IS the classification) and acts as the per-classification bot — no shared
// router, no shared bot. Unset = legacy shared-router behavior (back-compat).
export const STATIC_CLASSIFICATION = process.env.CLASSIFICATION || '';

/** This classification's routing table (DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION, Phase 1b). Written before every dispatch; see `invokeAsync`. */
export const TURN_ROUTING_TABLE = process.env.TURN_ROUTING_TABLE || '';

/** The token store, read only through its sparse invitation index, to verify `invitation-sent` (ADR-061 decision 1). */
export const INVITATIONS_TABLE = process.env.TOKENS_TABLE || '';

/**
 * THE ROLE THIS HANDLER SERVES. An alt is the alternate assistant of one (classification, role), so
 * the identity guard needs both halves to tell this role's alt from another role's alt in the same
 * classification. Empty admits no alt at all - fail closed, never fall back to the whole roster.
 */
export const ASSISTANT_ROLE = process.env.ASSISTANT_ROLE || '';

export const lambdaClient = new LambdaClient({ region: AWS_REGION, requestHandler: BOUNDED_REQUEST_HANDLER });

/**
 * THE ROUTER'S ONE SYNCHRONOUS INVOKE, a call's transcript conversation (`askCallTranscript`): the creator creates a
 * conversation and writes its members, which takes longer than the 5 s bound on the asynchronous invokes, so it has its own
 * bound inside the router's 30 s. One attempt: a request past its bound throws, the ingress's asynchronous invoke of this
 * router is retried, and the creator's open is a create-or-get, so asking again finds what the first ask made.
 */
export const callTranscriptLambda = new LambdaClient({
  region: AWS_REGION,
  requestHandler: { connectionTimeout: 2_000, requestTimeout: 25_000, throwOnRequestTimeout: true },
  maxAttempts: 1,
});

/** Writes the routing record; see `invokeAsync`. */
export const routingDdb = new DynamoDBClient({ region: AWS_REGION, requestHandler: BOUNDED_REQUEST_HANDLER });

export const ssmClient = new SSMClient({ region: AWS_REGION, requestHandler: BOUNDED_REQUEST_HANDLER });

// THE ROUTER SPEAKS AS THE ASSISTANT IT ROUTED TO (DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION, Phase 1b). This client goes out on that assistant's
// session once the turn has resolved which bot answers (`speakAsRoutedAssistant` in `runTurn`), and on
// the router's own role before then, which can read but cannot post as any bot.
export const chimeClient = sessionClient(ChimeSDKMessagingClient, { region: AWS_REGION, requestHandler: BOUNDED_REQUEST_HANDLER });

// THE CLASSIFICATION BOUNDARY IS THE ROUTER'S OWN READ, on its own role whichever assistant the turn is speaking as: a run that
// goes on inside a turn is on that turn's speak session, which reads no tags. It can read and cannot post.
export const routerRoleChimeClient = chimeMessagingClient({ region: AWS_REGION, requestHandler: BOUNDED_REQUEST_HANDLER });

// ============================================================
// Caches (persist across warm invocations)
// ============================================================

let cachedBotArn: string | null = null;

export const channelClassificationCache = new Map<string, string>();

export async function getBotArn(): Promise<string> {
  if (cachedBotArn) return cachedBotArn;
  try {
    const resp = await ssmClient.send(new GetParameterCommand({ Name: BOT_ARN_PARAM }));
    cachedBotArn = resp.Parameter?.Value || '';
  } catch {
    cachedBotArn = '';
  }
  return cachedBotArn;
}

/**
 * SSM getter passed to loadIntakeConfig so a deployment can supply the
 * onboarding intake schema via `ONBOARDING_INTAKE_PARAM` (an inline
 * `ONBOARDING_INTAKE` env is read first and needs no SSM). Returns undefined on
 * any failure so onboarding stays disabled rather than erroring the turn.
 */
export async function getSsmParam(name: string): Promise<string | undefined> {
  return (await readSsmParam(name)).value;
}

/**
 * The same read, with the failure REASON preserved.
 *
 * `getSsmParam` collapses every outcome to `undefined`, which makes an absent parameter, a malformed
 * one and a REVOKED `ssm:GetParameter` grant indistinguishable to the caller. For the onboarding
 * schema that is fine (all three mean "stay disabled"), but for the welcome it is the difference
 * between a legitimate un-configured deployment and a silent misconfiguration serving degraded copy.
 * `ParameterNotFound` is reported separately from every other error for exactly that reason.
 */
export async function readSsmParam(
  name: string,
): Promise<{ value: string | undefined; notFound: boolean; error: string | null }> {
  try {
    const resp = await ssmClient.send(new GetParameterCommand({ Name: name }));
    return { value: resp.Parameter?.Value || undefined, notFound: false, error: null };
  } catch (err) {
    const e = err as { name?: string; message?: string };
    const notFound = e?.name === 'ParameterNotFound';
    return { value: undefined, notFound, error: e?.name || e?.message || 'unknown error' };
  }
}

export async function getSsmValue(paramName: string): Promise<string | null> {
  try {
    const resp = await ssmClient.send(new GetParameterCommand({ Name: paramName }));
    return resp.Parameter?.Value || null;
  } catch (err) {
    console.warn(`[Router] SSM lookup failed for ${paramName}:`, err);
    return null;
  }
}


let releaseDoc: Pick<DynamoDBDocumentClient, 'send'> | null = null;

export const releaseDocOf = () => (releaseDoc ??= DynamoDBDocumentClient.from(routingDdb));
