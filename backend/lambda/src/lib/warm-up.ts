/**
 * A VISITOR'S PATH, WARMED BEFORE THEY USE IT. The widget frame asks for a warm-up as it loads in guest mode
 * (`POST /guest/warm`), so the functions a guest start runs through have a running instance, and a module that has
 * read its configuration, by the time the visitor clicks Start.
 *
 * The exchange function answers the route itself and passes the warm-up to the guest classification's conversation
 * creator, which loads the profile registry and passes it to its assistant's handler. Each step is an asynchronous
 * invoke of `{ warmUp: true }`, which no other request carries, and each function answers it before it reads anything
 * a request would.
 */
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';

export interface WarmUp { warmUp: true }

/** The one payload a warm-up carries. */
export const WARM_UP: WarmUp = { warmUp: true };

/** Whether an invocation is a warm-up: `{ warmUp: true }` and nothing else. */
export function isWarmUp(event: unknown): event is WarmUp {
  return !!event && typeof event === 'object' && (event as Record<string, unknown>).warmUp === true && Object.keys(event).length === 1;
}

let defaultLambda: LambdaClient | undefined;

/**
 * Pass the warm-up on to the next function, without waiting for it. A warm-up that cannot be passed on is logged and
 * dropped: the visitor's start runs either way, only colder.
 */
export async function warmNext(functionName: string | undefined, lambda: Pick<LambdaClient, 'send'> = (defaultLambda ??= new LambdaClient({}))): Promise<boolean> {
  if (!functionName) return false;
  try {
    await lambda.send(new InvokeCommand({
      FunctionName: functionName,
      InvocationType: 'Event',
      Payload: new TextEncoder().encode(JSON.stringify(WARM_UP)),
    }));
    return true;
  } catch (err) {
    console.warn('[WarmUp] the next function could not be warmed; the visitor\'s start runs colder', { err: (err as Error)?.name || 'error' });
    return false;
  }
}
