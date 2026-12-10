/**
 * The admin assistant's Lex fulfillment: the entry of its turn, and it never posts anything itself.
 *
 * The admin assistant OWNS the admin notification channel and is the sender identity for admin alerts
 * (DESIGN-ADMIN-AGENT-NOTIFICATIONS). Its one conversational role is answering an admin who addresses it privately in the
 * admin conversation (section 5.1): Amazon Chime SDK invokes this for a message targeted at it (`TargetedMessages: ALL`,
 * `StandardMessages: NONE`, as every assistant), and this hands the message to the turn function without waiting
 * (`ADMIN_TURN_FUNCTION`, `admin-assistant-turn.ts`), which decides whether to answer and answers the admin alone.
 *
 * IT STILL NEEDS TO EXIST for its first reason: `CreateAppInstanceBot` takes a `Configuration.Lex` block and there is no form
 * of the call without one, so an AppInstanceBot cannot be created without a Lex bot behind it. Pointing the admin assistant
 * at some classification's Lex would tie the admin-plane identity to a classification and make a user-plane router reachable
 * from an admin channel, which is the boundary section 5 of the design draws (rule 1).
 *
 * SILENT, NOT BROKEN. Returning a message here would post it into the admin channel as the admin assistant, to everyone in
 * it. `Close` with no message is how an assistant's own Lex bot handles the same situation. The bot's `WelcomeIntent` is
 * omitted at creation, so being added to a channel does not invoke it.
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

/** The Lex V2 event shape, narrowed to what a close and a hand-off need. */
interface LexEvent {
  sessionState?: { intent?: { name?: string } };
  inputTranscript?: string;
  requestAttributes?: Record<string, string | undefined>;
}

type Sender = { send(command: InvokeCommand): Promise<unknown> };
let client: Sender | undefined;

/** Hands the message to the turn function, which checks everything again; a failure here costs the answer, never the close. */
export async function handOff(event: LexEvent, deps: { lambda?: Sender; functionName?: string } = {}): Promise<boolean> {
  const functionName = deps.functionName ?? process.env.ADMIN_TURN_FUNCTION ?? '';
  const channelArn = event?.requestAttributes?.['CHIME.channel.arn'] ?? '';
  const senderArn = event?.requestAttributes?.['CHIME.sender.arn'] ?? '';
  const text = event?.inputTranscript ?? '';
  if (!functionName || !channelArn || !senderArn || !text.trim()) return false;
  try {
    await (deps.lambda ?? (client ??= new LambdaClient({}))).send(new InvokeCommand({
      FunctionName: functionName,
      InvocationType: 'Event',
      Payload: new TextEncoder().encode(JSON.stringify({ channelArn, senderArn, text })),
    }));
    return true;
  } catch (err) {
    console.error('[admin-agent] the turn could not be handed off', { err: (err as Error)?.name });
    return false;
  }
}

export const handler = async (event: LexEvent) => {
  const handedOff = await handOff(event);
  console.log('[admin-agent] Lex fulfillment reached', {
    intent: event?.sessionState?.intent?.name,
    hasTranscript: Boolean(event?.inputTranscript),
    handedOff,
  });

  return {
    sessionState: {
      dialogAction: { type: 'Close' },
      intent: {
        name: event?.sessionState?.intent?.name || 'FallbackIntent',
        state: 'Fulfilled',
      },
    },
    // NO `messages`. An empty array is what Amazon Chime SDK reads as "this bot has nothing to say": the answer, if there is
    // one, is the turn function's, to the asking admin alone.
    messages: [],
  };
};
