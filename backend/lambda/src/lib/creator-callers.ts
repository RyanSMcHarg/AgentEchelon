/**
 * WHO MAY ASK A CLASSIFICATION'S TYPED CREATOR TO ADD A ROLE'S HOLDERS (`aeRoleAdd`, WT127 and WT28), BY THE ALIAS IT IS GRANTED.
 *
 * Several principals hold the invoke on the creator itself: its own router, the trigger service, the proposal apply endpoint
 * and the meetings function, the last three on every classification's creator by a name pattern. A role add names who joins a
 * conversation, and for a fact-sourced role it names the person, so it is served only to the classification's own router. So is
 * its counterpart, a call's holdings revoked (`aeRoleRevoke`, `call-holdings.ts`), which removes people from a conversation.
 *
 * The creator carries one alias for it (`ROLE_ADD_ALIAS`). Only the own router's role is granted the invoke on that alias, so
 * IAM binds the caller to it, and Lambda names the alias an invoke came through in `context.invokedFunctionArn`. The handler
 * serves a role add or a revocation only through the alias, and the alias serves nothing else. The name patterns the other principals hold end
 * in the function's own name, so none of them reaches a qualified ARN. The same mechanism as `profile-direct-callers.ts`.
 *
 * Shared by the stack, which creates the alias and grants it, and by both handlers, which invoke and read it.
 */
import { invokedAliasOf } from './profile-direct-callers.js';

/** The creator's alias the own router asks a role add through, and the only one that serves it. */
export const ROLE_ADD_ALIAS = 'role-add';

/**
 * Why the creator refuses this invoke on account of the alias it came through, or undefined when it may serve it:
 * a role add or a revocation (`isRoleAdd`) through anything but the role-add alias is `NOT_THE_ROUTER`, and anything else
 * through that alias is `ROLE_ADD_ONLY`.
 */
export function creatorAliasRefusal(isRoleAdd: boolean, invokedFunctionArn: string | undefined): 'NOT_THE_ROUTER' | 'ROLE_ADD_ONLY' | undefined {
  const viaRoleAdd = invokedAliasOf(invokedFunctionArn) === ROLE_ADD_ALIAS;
  if (isRoleAdd && !viaRoleAdd) return 'NOT_THE_ROUTER';
  if (!isRoleAdd && viaRoleAdd) return 'ROLE_ADD_ONLY';
  return undefined;
}

/**
 * THE CONVERSATION CREATOR'S ALIAS A CONNECTOR'S PERSON VEND OPENS A 1:1 THROUGH (`kind: 'direct'`), and the only one that serves it.
 *
 * The vend processes verified surface input and asks a classification's conversation creator for one thing: a person's 1:1 with an
 * assistant. Its role is granted the invoke on this alias alone, so IAM binds it to that operation, and the creator serves a direct
 * open only through the alias and nothing else through it (`creatorDirectAliasRefusal`). The name patterns other callers of the
 * creator hold end in the function's own name, so none of them reaches this qualified ARN.
 */
export const DIRECT_OPEN_ALIAS = 'direct-open';

/**
 * Why the conversation creator refuses this invoke on account of the alias it came through, or undefined when it may serve it: a
 * direct open through anything but the direct-open alias is `NOT_THE_VEND`, and anything else through that alias is `DIRECT_ONLY`.
 */
export function creatorDirectAliasRefusal(isDirect: boolean, invokedFunctionArn: string | undefined): 'NOT_THE_VEND' | 'DIRECT_ONLY' | undefined {
  const viaDirect = invokedAliasOf(invokedFunctionArn) === DIRECT_OPEN_ALIAS;
  if (isDirect && !viaDirect) return 'NOT_THE_VEND';
  if (!isDirect && viaDirect) return 'DIRECT_ONLY';
  return undefined;
}

/**
 * THE CONVERSATION SPLIT'S ALIAS A CLASSIFICATION'S ROUTER MOVES A SUBJECT THROUGH (`aeMove`), and the only one that serves it.
 *
 * A move opens a conversation from a parent one: the subject a person's message changed, or a workflow's move step. The router
 * that decides it is the Lex-facing per-turn handler, so it holds no channel creation and writes none of the facts a creation
 * records; it asks its classification's split function, whose role does both. Only the own router's roles are granted the
 * invoke on this alias, and the split serves a move only through it and nothing else through it (`splitMoveAliasRefusal`).
 */
export const SPLIT_MOVE_ALIAS = 'router-move';

/**
 * Why the conversation split refuses this invoke on account of the alias it came through, or undefined when it may serve it: a
 * move through anything but the router-move alias is `NOT_THE_ROUTER`, and anything else through that alias is `MOVE_ONLY`.
 */
export function splitMoveAliasRefusal(isMove: boolean, invokedFunctionArn: string | undefined): 'NOT_THE_ROUTER' | 'MOVE_ONLY' | undefined {
  const viaMove = invokedAliasOf(invokedFunctionArn) === SPLIT_MOVE_ALIAS;
  if (isMove && !viaMove) return 'NOT_THE_ROUTER';
  if (!isMove && viaMove) return 'MOVE_ONLY';
  return undefined;
}
