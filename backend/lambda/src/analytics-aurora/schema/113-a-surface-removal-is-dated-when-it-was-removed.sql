-- 113: A SURFACE REMOVAL IS DATED WHEN IT WAS REMOVED (migration 112's view, read by the time of the redaction).
--
-- A redaction's row keeps its message's original `created_at` (when the message was posted), and its own time in `last_updated_at`, the
-- event's LastUpdatedTimestamp (migration 084). `v_surface_removals.redacted_at` is the redaction's own time, so a time-windowed query
-- of removals finds a message deleted on Friday on Friday, whenever it was posted. A row with no `last_updated_at` falls back to its
-- `created_at`, as every other reader of a message's latest change does.
--
-- Runtime-applied migrations run inside ONE transaction, so everything here is idempotent and transaction-safe.

CREATE OR REPLACE VIEW v_surface_removals AS
SELECT
    m.base_message_id AS message_id,
    m.channel_arn,
    m.conversation_classification,
    m.person_id,
    m.connector_id,
    m.removed_on,
    m.removed_by,
    COALESCE(m.last_updated_at, m.created_at) AS redacted_at
FROM messages m
WHERE m.event_type = 'REDACT_CHANNEL_MESSAGE'
  AND m.removed_by IS NOT NULL;
