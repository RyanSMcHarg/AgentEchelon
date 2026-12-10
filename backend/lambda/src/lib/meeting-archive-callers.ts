/**
 * WHO MAY ASK CONVERSATION MANAGEMENT TO ARCHIVE AN ENDED MEETING'S CONVERSATION (`aeMeetingArchive`), BY THE ALIAS IT IS GRANTED.
 *
 * Conversation management serves the person and admin routes behind API Gateway, which names the caller in `requestContext`, and one
 * direct operation: an ended meeting's conversation archived on its router's word. The function carries one alias per classification
 * (`meeting-archive-<classification>`), and only that classification's router is granted the invoke on it, so IAM binds the caller to
 * its classification. Lambda names the alias an invoke came through in `context.invokedFunctionArn`, so the handler knows which
 * classification asked without reading anything the caller wrote:
 *
 *  - through a meeting-archive alias it serves the meeting archive alone, never reads `requestContext`, and archives only a
 *    conversation whose own `classification` tag is the alias's;
 *  - through the unqualified function it serves only an API Gateway request, never the meeting archive;
 *  - through any other qualifier it serves nothing.
 *
 * The same mechanism as `creator-callers.ts` and `profile-direct-callers.ts`. Shared by the stack, which creates and grants each alias,
 * by the router, which invokes its own, and by the handler, which reads it.
 */
import { invokedAliasOf } from './profile-direct-callers.js';

const PREFIX = 'meeting-archive-';

/** The alias a classification's router asks a meeting archive through. */
export function meetingArchiveAlias(classification: string): string {
  return `${PREFIX}${classification}`;
}

/**
 * How conversation management may serve an invoke, from the alias it came through: `{ archiveFor }` names the classification whose
 * meeting archive alone it serves, `gateway` is the unqualified function, which serves API Gateway requests alone, and `refused` is
 * any other qualifier.
 */
export function conversationManagementCaller(invokedFunctionArn: string | undefined): { archiveFor: string } | 'gateway' | 'refused' {
  const alias = invokedAliasOf(invokedFunctionArn);
  if (!alias) return 'gateway';
  if (alias.startsWith(PREFIX) && alias.length > PREFIX.length) return { archiveFor: alias.slice(PREFIX.length) };
  return 'refused';
}
