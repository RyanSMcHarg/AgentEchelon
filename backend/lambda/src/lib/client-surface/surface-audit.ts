/** The audit event of a delete or redaction the surface mirror could not queue, which the notification bridge's alarm counts. */
export const SURFACE_DELETE_NOT_QUEUED = 'surface_delete_not_queued';

/**
 * The audit event of a call that may have made a surface copy whose answer was lost (a timeout, a dropped connection, a sender that
 * stopped): the copy may stand with no index row naming it, so the same alarm as a delete not queued counts it.
 */
export const SURFACE_COPY_UNKNOWN = 'surface_copy_unknown';

/** The audit event of a message the surface rate-limited that the mirror could not queue for its retry, which the bridge alarms on. */
export const SURFACE_RETRY_NOT_QUEUED = 'surface_retry_not_queued';

/**
 * The audit event of a retry the mirror cannot complete (a targeted message's retry that carries no words, which the service admin cannot
 * read again): the copy it was for is missing, and the same alarm as a retry not queued counts it.
 */
export const SURFACE_RETRY_LOST = 'surface_retry_lost';

/** The audit event of a conversation whose declared channel the surface refused to create: it is not bound, and the same alarm counts it. */
export const SURFACE_BIND_REFUSED = 'surface_bind_refused';

/** The audit events that say a surface copy may stand that no index row names: one alarm, "a Slack copy may remain". */
export const SURFACE_COPY_MAY_REMAIN = [SURFACE_DELETE_NOT_QUEUED, SURFACE_COPY_UNKNOWN] as const;
/** The audit events that say a message is missing or stale on its surface: one alarm, "a message was not mirrored". */
export const SURFACE_NOT_MIRRORED = [SURFACE_RETRY_NOT_QUEUED, SURFACE_RETRY_LOST, SURFACE_BIND_REFUSED] as const;

/**
 * The audit event of a call a surface refused because its app was not granted a scope it needs (Slack's `missing_scope`, a channel
 * bookmark without `bookmarks:write`): logged by the mirror once per connector and op for each recheck window, said nowhere on the
 * surface, and found in the bridge's log by its event name.
 */
export const SURFACE_SCOPE_MISSING = 'surface_scope_missing';
