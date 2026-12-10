-- 112: A REDACTION SAYS WHICH SURFACE REMOVED ITS MESSAGE (DESIGN-CONNECTOR-PERSON-MESSAGES section 8; integrated edition PLAN, Phase 4a).
--
-- A person's own message deleted on a client surface (Slack today) is redacted in its conversation by the classification's person vend,
-- as that person, on a session narrowed to the redaction. Before it redacts, the vend writes one removal record per part in its grant
-- table, keyed by the part's message id (`removal#<message id>`): the connector and the surface it was deleted on, and how. Archival
-- reads that record for the redaction's row (`surfaceRemovalOf`, `connector-grant-read.ts`) and writes these columns only where it names
-- this conversation and this sender. No surface's delete says who made it, so nothing here names an actor.
--
--   connector_id   (migration 111) on a redaction's row: the connector the message was deleted through.
--   removed_on     the surface it was deleted on, the adapter's registry kind ('slack'). NULL on every other row, an admin's redaction
--                  in the console among them.
--   removed_by     how: 'surface-delete'. NULL otherwise.
--
-- Runtime-applied migrations run inside ONE transaction, so everything here is idempotent and transaction-safe.

ALTER TABLE messages ADD COLUMN IF NOT EXISTS removed_on TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS removed_by TEXT;

COMMENT ON COLUMN messages.removed_on IS
    'On a redaction''s row: the client surface (its registry kind) the message was deleted on, from the person vend''s removal record. NULL otherwise.';
COMMENT ON COLUMN messages.removed_by IS
    'On a redaction''s row: ''surface-delete'' where the message was deleted on a client surface. Names no actor. NULL otherwise.';

CREATE OR REPLACE VIEW v_surface_removals AS
SELECT
    m.base_message_id AS message_id,
    m.channel_arn,
    m.conversation_classification,
    m.person_id,
    m.connector_id,
    m.removed_on,
    m.removed_by,
    m.created_at AS redacted_at
FROM messages m
WHERE m.event_type = 'REDACT_CHANNEL_MESSAGE'
  AND m.removed_by IS NOT NULL;
