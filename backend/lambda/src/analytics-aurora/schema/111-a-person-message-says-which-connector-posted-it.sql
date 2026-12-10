-- 111: A PERSON MESSAGE SAYS WHICH CONNECTOR POSTED IT (DESIGN-CONNECTOR-PERSON-MESSAGES 4.1; integrated edition PLAN, Phase 4a).
--
-- A message typed in Slack is posted into its conversation as its person by the classification's person vend, on a session minted for
-- that one message, and the vend records the post in its grant record. Archival reads that grant record for a person message whose
-- metadata names one (`connector-grant-read.ts`) and writes these columns only where the grant agrees on the message, its sender and
-- its conversation. The metadata alone is member-writable and decides nothing.
--
--   connector_id        the connector the post came through. NULL for a message typed in the conversation and for a row written
--                       before the column existed.
--   assurance           'vendor-signed' where connector_id is set: the vend verified the vendor's signature before it posted.
--   connector_instants  the inbound leg's instants, epoch milliseconds: vendor_sent (the vendor's clock), ingress_received,
--                       vend_started and evidence_verified (the server's). The post itself is the row's created_at.
--
-- v_connector_inbound derives each leg from them. Vendor-clock legs are approximate and are never clamped; a missing instant stays NULL.
--
-- Runtime-applied migrations run inside ONE transaction, so everything here is idempotent and transaction-safe.

ALTER TABLE messages ADD COLUMN IF NOT EXISTS connector_id TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS assurance TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS connector_instants JSONB;

COMMENT ON COLUMN messages.connector_id IS
    'The connector a person vend posted this person message through, from its grant record. NULL for a typed message.';
COMMENT ON COLUMN messages.assurance IS
    '''vendor-signed'' where connector_id is set: the vendor''s signature was verified before the post. NULL otherwise.';
COMMENT ON COLUMN messages.connector_instants IS
    'The inbound leg''s instants (epoch ms): vendor_sent, ingress_received, vend_started, evidence_verified. NULL otherwise.';

CREATE INDEX IF NOT EXISTS idx_messages_connector_id
    ON messages (connector_id, created_at DESC)
    WHERE connector_id IS NOT NULL;

CREATE OR REPLACE VIEW v_connector_inbound AS
SELECT
    m.message_id,
    m.channel_arn,
    m.conversation_classification,
    m.person_id,
    m.connector_id,
    m.assurance,
    m.created_at AS posted_at,
    (m.connector_instants ->> 'ingress_received')::bigint - (m.connector_instants ->> 'vendor_sent')::bigint AS vendor_to_ingress_ms,
    (m.connector_instants ->> 'vend_started')::bigint - (m.connector_instants ->> 'ingress_received')::bigint AS ingress_to_vend_ms,
    (m.connector_instants ->> 'evidence_verified')::bigint - (m.connector_instants ->> 'vend_started')::bigint AS verify_ms,
    (EXTRACT(EPOCH FROM m.created_at) * 1000)::bigint - (m.connector_instants ->> 'evidence_verified')::bigint AS verified_to_posted_ms
FROM messages m
WHERE m.connector_id IS NOT NULL
  AND m.event_type = 'CREATE_CHANNEL_MESSAGE';
