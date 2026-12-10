/** A conversation id or channel ARN as the bare conversation id: the last segment of the ARN. */
export function conversationIdOf(conversation: string): string {
  return conversation.split('/').pop() || conversation;
}
