/**
 * The turn's identity: the session vended for the assistant the router routed the turn to, adopted for the
 * invocation and released after it, the credentials and role it acts under, the company context that role may read,
 * and the session-bound clients every send of the turn goes through (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 1).
 */
import { ChimeSDKMessagingClient } from '@aws-sdk/client-chime-sdk-messaging';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { defaultProfileRegistry } from '../../../lib/profile-registry';
import type { AwsCredentialIdentity } from '@aws-sdk/types';
import { sessionClient, vendAssistantSession, adoptAssistantSession, releaseAssistantSession, currentAssistantSession, releaseAfterHeldWork, type AssistantSession } from './assistant-session.js';


export const AWS_REGION = process.env.AWS_REGION || 'us-east-1';


// Shared SDK clients — instantiated once per Lambda cold start
export const bedrockClient = sessionClient(BedrockRuntimeClient, { region: AWS_REGION });


/**
 * THE CLIENT A TURN SENDS THROUGH, WHICH IS THE ASSISTANT IT IS ANSWERING AS (DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION, Phase 1b).
 *
 * The turn's identity is a session vended for the assistant the router routed it to
 * (`assistant-session.ts`). This client sends on that session; before one is held it sends on the
 * Lambda's own role, which is bootstrap-only and holds no conversation grant, so a send made before
 * the turn has an identity is refused by IAM rather than made as some wider identity.
 *
 * A DELEGATING WRAPPER RATHER THAN A REWRITE OF EVERY CALL SITE: 57 sends across 21 modules use this
 * client and every one uses `.send`, so swapping what `.send` reaches covers all of them.
 */
export const messagingClient = sessionClient(ChimeSDKMessagingClient, { region: AWS_REGION });



/**
 * THE CREDENTIALS THIS TURN IS ACTING UNDER, or null when no session is held.
 *
 * For a reader that builds its own client per call (a tool reaching something only one assistant role
 * may reach). Null says this turn holds no identity, and such a tool declines rather than surfacing an
 * AccessDenied as a product fault.
 */
export function actingCredentials(): AwsCredentialIdentity | null {
  return currentAssistantSession()?.credentials ?? null;
}


/** The assistant ROLE this turn acts in (`primary`, `ops`), or '' when no session is held. */
export function actingRole(): string {
  return currentAssistantSession()?.role ?? '';
}


/** The company context this turn may read: its assistant role's prefixes and the session to read them
 *  with. Empty and null when no session is held, so every reader of `context/` declines. */
export function companyContextScope(classification: string): { prefixes: string[]; credentials: AwsCredentialIdentity | null } {
  const credentials = actingCredentials();
  if (!credentials || !actingRole()) return { prefixes: [], credentials: null };
  return {
    prefixes: defaultProfileRegistry.contextPrefixesForRole(classification, actingRole(), { reversed: true }),
    credentials,
  };
}


/**
 * Act as the assistant this turn was routed to, for the rest of the invocation.
 *
 * FAILS THE TURN RATHER THAN FALLING BACK. The vend refuses a turn with no routing record, a bot this
 * classification does not assign, or an unsafe assistant id; there is no other identity to answer with.
 */
export async function actAsAssistant(correlationId: string): Promise<AssistantSession> {
  const session = await vendAssistantSession(correlationId);
  adoptAssistantSession(session);
  return session;
}


/** Which assistant this invocation is acting as, for logs. Empty when no session is held. */
export function actingAs(): string {
  const s = currentAssistantSession();
  return s ? `${s.assistant} (${s.role})` : '';
}


/** Drop the session between turns, so one turn's identity never serves the next. */
export function releaseAssistantIdentity(): void {
  releaseAssistantSession();
}


/**
 * End the turn's identity: wait for the work the turn held past a deadline (`holdSessionFor`), then release the
 * session. That late work finishes on the session that started it, so its output guardrail and any fallback model
 * call are sent as the assistant, never on the Lambda's own role or on the next turn's session.
 */
export async function endAssistantTurn(): Promise<void> {
  await releaseAfterHeldWork();
}
