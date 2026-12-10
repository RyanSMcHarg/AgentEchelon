/**
 * The Amazon Chime SDK clients a function builds under its own role, and the app-instance admin bearer
 * it reads from SSM.
 *
 * Two factories build Amazon Chime SDK clients, and each answers a different question:
 *
 * - `chimeMessaging` and `chimeIdentity` (here) build a client that sends as the function's own role.
 * - `sessionClient` (`lib/assistant-session.ts`) builds one that sends as the assistant session a
 *   turn adopted, which is what every conversation read and edit inside a turn uses.
 *
 * The config is passed through as given, so a caller keeps the region and request handler it chose.
 *
 * ── THE APP-INSTANCE ADMIN BEARER ───────────────────────────────────────────────────────────────
 *
 * The app-instance admin moderates every channel, so it is the `ChimeBearer` for a cleanup or an
 * audit that acts on channels the function's caller is not in. Its ARN is published to SSM at
 * `ADMIN_ARN_PARAM`. Callers differ in what a failed read means, and each states it:
 *
 * - `retry`: return '' and read again next time. The caller skips the work.
 * - `cache`: return '' and keep returning it for the container's life.
 * - `throw`: rethrow (or raise `errors.read`); an empty value returns '' or raises `errors.empty`.
 *
 * A read value is cached for the container's life: it changes only on a deploy of the Chime stack.
 * Creating a conversation bears a different identity, `resolveServiceAdminBearer`
 * (`lib/service-admin-bearer.ts`).
 */
import { ChimeSDKMessagingClient, type ChimeSDKMessagingClientConfig } from '@aws-sdk/client-chime-sdk-messaging';
import { ChimeSDKIdentityClient, type ChimeSDKIdentityClientConfig } from '@aws-sdk/client-chime-sdk-identity';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { userArnFor } from '../person-arn.js';
import { sendARefusedConversationCallOnceMore } from './refused-once.js';

/** A messaging client that sends as the function's own role. A conversation call refused once is sent once more (`./refused-once.ts`). */
export function chimeMessagingClient(config: ChimeSDKMessagingClientConfig = {}): ChimeSDKMessagingClient {
  return sendARefusedConversationCallOnceMore(new ChimeSDKMessagingClient(config));
}

/** An identity client that sends as the function's own role. */
export function chimeIdentityClient(config: ChimeSDKIdentityClientConfig = {}): ChimeSDKIdentityClient {
  return new ChimeSDKIdentityClient(config);
}

type ParameterReader = { send: (cmd: GetParameterCommand) => Promise<{ Parameter?: { Value?: string } }> };

export interface AdminBearerOptions {
  ssm: ParameterReader;
  /** The parameter name: the function's `ADMIN_ARN_PARAM`. */
  param: string;
  /** What a failed read means for this caller. See the module comment. */
  onFailure: 'retry' | 'cache' | 'throw';
  /** For `throw`: the errors a failed read and an empty value raise. */
  errors?: { read: (err: Error) => Error; empty: () => Error };
  /** Called with a read error before `retry` or `cache` returns ''. */
  log?: (err: unknown) => void;
}

/**
 * THE SERVICE ADMIN, BY ITS EXACT ARN (`SERVICE_ADMIN_ARN`, set by the stack from `serviceAdminArnOf`): the identity a
 * service reads a conversation's members and moderators, and a person's memberships, bearing, so no role bears the person
 * it serves (tenet D1). An app-instance admin reads every channel's members and moderators and any user's memberships, so
 * a read bearing it returns what the same read bearing the person returned. Where the function carries no `SERVICE_ADMIN_ARN`
 * it is derived from names already present, exactly as the stack derives it (`serviceAdminArnOf`): the app instance
 * (`APP_INSTANCE_ARN`) and the instance name the SSM root is (`SSM_ROOT` is `/<instance>`, the admin is `<instance>-admin`).
 * '' when neither is set, and a caller then refuses.
 */
export function serviceAdminArn(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SERVICE_ADMIN_ARN) return env.SERVICE_ADMIN_ARN;
  const instance = (env.SSM_ROOT || '').replace(/^\//, '');
  return env.APP_INSTANCE_ARN && /^[A-Za-z0-9_.-]+$/.test(instance) ? userArnFor(env.APP_INSTANCE_ARN, `${instance}-admin`) : '';
}

/** A reader of the app-instance admin's ARN, cached per container. */
export function appInstanceAdminBearer(opts: AdminBearerOptions): () => Promise<string> {
  let cached: string | null = null;
  return async () => {
    if (cached) return cached;
    if (cached === '' && opts.onFailure === 'cache') return cached;
    let value: string;
    try {
      const res = await opts.ssm.send(new GetParameterCommand({ Name: opts.param }));
      value = res.Parameter?.Value || '';
    } catch (err) {
      if (opts.onFailure === 'throw') throw opts.errors ? opts.errors.read(err as Error) : err;
      opts.log?.(err);
      if (opts.onFailure === 'cache') cached = '';
      return '';
    }
    if (!value) {
      if (opts.onFailure === 'throw' && opts.errors) throw opts.errors.empty();
      if (opts.onFailure === 'cache') cached = '';
      return '';
    }
    cached = value;
    return cached;
  };
}
