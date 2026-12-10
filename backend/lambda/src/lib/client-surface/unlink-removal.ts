/**
 * AN UNLINKED ACCOUNT LEAVES AT ONCE (integrated edition PLAN, Phase 4b step 5): when a person unlinks a client surface
 * account, it is removed from the bound channel of every conversation the person is a member of, through the connector's sender's
 * `unlink` alias, which may only remove. It does not wait for the next message in each conversation. A direct channel, which no one
 * can be removed from, has its binding ended here at once. A removal that fails is left to the mirror, which removes anyone who is
 * not a linked member, and ends a direct binding whose account is no longer linked, before it says anything there.
 */

export interface UnlinkRemovalDeps {
  /** The conversations (channel ARNs) the person is a member of now, read as the service admin. */
  conversationsOf(personArn: string): Promise<string[]>;
  /** A conversation's surface channels (`surfaces`: `<connector id>#<team id>#<channel id>`). */
  surfacesOf(channelArn: string): Promise<string[]>;
  /** One removal through the connector's sender. */
  remove(connectorId: string, teamId: string, channelId: string, userId: string): Promise<boolean>;
  /** End a direct channel's binding to the conversation: its watch, while it names this conversation and this user, and its entry. */
  unbindDirect?(connectorId: string, teamId: string, channelId: string, userId: string, channelArn: string): Promise<boolean>;
}

/** Remove one unlinked account (`<team>:<user>`) from the bound channels of the person's conversations. Answers how many. */
export async function removeUnlinkedAccount(personArn: string, connectorId: string, subject: string, deps: UnlinkRemovalDeps): Promise<number> {
  const [team, user] = subject.split(':');
  if (!team || !user) return 0;
  let removed = 0;
  // AN END OR A REMOVAL THAT FAILED is said, never passed over in silence: the mirror ends or removes it before it says anything more
  // there, and the record names what it waits on.
  const deferred = (reason: string) => (err: unknown): false => {
    console.warn(JSON.stringify({ _auditEvent: 'surface_unlink_removal_deferred', connectorId, reason, err: (err as Error)?.name || 'error' }));
    return false;
  };
  for (const channelArn of await deps.conversationsOf(personArn)) {
    // A CONVERSATION WHOSE SURFACES COULD NOT BE READ is said, never passed over in silence: the mirror removes the account there before
    // it says anything more, and the record names the conversation it waits on.
    const surfaces = await deps.surfacesOf(channelArn).catch((err: unknown) => {
      console.warn(JSON.stringify({ _auditEvent: 'surface_unlink_removal_deferred', connectorId, reason: 'surfaces-unreadable', err: (err as Error)?.name }));
      return [] as string[];
    });
    for (const entry of surfaces) {
      const [connector, entryTeam, channel] = entry.split('#');
      if (connector !== connectorId || !channel) continue;
      if (/^D[A-Z0-9]{2,31}$/.test(channel)) {
        if (await deps.unbindDirect?.(connectorId, entryTeam, channel, user, channelArn).catch(deferred('unbind-failed'))) removed++;
        continue;
      }
      // A SHARED CHANNEL SEEN FROM ITS HOST WORKSPACE: the account is removed through the workspace that bound it.
      if (await deps.remove(connectorId, entryTeam, channel, user).catch(deferred('remove-failed'))) removed++;
    }
  }
  return removed;
}
