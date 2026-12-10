/**
 * THE KEYS A SLACK ACCOUNT AND A SLACK CHANNEL ARE BOUND UNDER (integrated edition PLAN, Phase 4a), one definition read by the
 * person vend, the link token, the client-surface layer and the surface sender.
 */

/** The key family a Slack channel's binding to a conversation lives in: its own, so no other watch writer's grant reaches it. */
export const SLACK_WATCH_FAMILY = 'watch#slack#';

/**
 * The watched key a client surface channel's conversation is bound under: a key family of the surface's own (`watch#<vendor>#`),
 * at a classification, a connector and the channel's workspace.
 */
export const surfaceWatchKey = (vendor: string, classification: string, connectorId: string, teamId: string, channelId: string): string =>
  `watch#${vendor}#${classification}#${connectorId}#${teamId}#${channelId}`;

/** The watched key a Slack channel's conversation is bound under, at a classification and the channel's workspace. */
export const slackChannelWatchKey = (classification: string, connectorId: string, teamId: string, slackChannelId: string): string =>
  surfaceWatchKey('slack', classification, connectorId, teamId, slackChannelId);

/**
 * THE STATUS MESSAGE INDEX (integrated edition PLAN, Phase 4b step 7): a conversation's status message id, keyed by the classification
 * its router writes it at and the conversation, holding that id alone. The conversation's own row stays the record (`statusMessage`,
 * with its stage and its links); this row exists so a surface sender confirms a pin through a key family IAM holds to its own
 * classification (`dynamodb:LeadingKeys`), reaching no other classification's conversation and none of the links.
 */
export const STATUS_MESSAGE_FAMILY = 'status-message#';
/**
 * The row lives from its latest write exactly as a message's surface index row does (`surfaceIndexExpiry`, `SURFACE_INDEX_DAYS`): a day
 * past the live message window. Each rewrite of the status message writes it again (tenet D7: a derived copy declares its expiry).
 */
export const statusMessageIndexKey = (classification: string, conversationId: string): string => `${STATUS_MESSAGE_FAMILY}${classification}#${conversationId}`;

/**
 * THE KEY FAMILIES OF A MESSAGE'S SURFACE INDEX ROWS (`client-surface/surface.ts`): which copy of a message a surface holds, a response
 * group's copies, and a held-back wait. Written by the surface's own functions alone; no router writes one.
 */
export const SURFACE_INDEX_FAMILIES = ['surface-ref#', 'surface-group#', 'surface-wait#'] as const;

/**
 * THE KEY FAMILIES THE SURFACE MIRROR KEEPS (`client-surface/mirror-on-delivery.ts`): a message's index rows, a member's direct thread,
 * a conversation's channel claim (`surface-bind#`), a copy that remains, and a message's mark (`surface-mark#`). The notification bridge
 * writes them alone.
 */
export const SURFACE_MIRROR_FAMILIES = [...SURFACE_INDEX_FAMILIES, 'surface-dm#', 'surface-bind#', 'surface-remains#', 'surface-mark#'] as const;

/**
 * EVERY SURFACE ROW'S KEY BEGINS WITH THIS: the mirror's families above and an account link's (`surface-link#`). Each is written by a
 * surface's own functions (the notification bridge, the person vend, the vendor-link routes), and no router, split or event creator
 * writes or reads one (`surfaceRowDenies`, `assistant-profile-stack.ts`).
 */
export const SURFACE_ROW_PREFIX = 'surface-';

/** The subject a Slack user is linked under in `Identities` (`<connector id>|<subject>`): their own workspace and their id. */
export const slackSubjectOf = (teamId: string, slackUserId: string): string => `${teamId}:${slackUserId}`;
