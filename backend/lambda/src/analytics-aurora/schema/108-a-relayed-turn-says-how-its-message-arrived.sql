-- 108: A RELAYED TURN SAYS HOW ITS MESSAGE ARRIVED (DESIGN-TELEPHONY section 7, SPEC-TELEPHONY FR5).
--
-- A person's text, email reply or call line reaches a conversation as a message the classification's relay posts with the
-- person attributed (`relayed-message.ts`). A relayed text or email reply is a full turn of that person. Its transport is a
-- dimension of the turn, as its entry is (migration 054): the router reads it from the flow's strict read of the relay's
-- message, the processor stamps it beside the entry, and archival writes it here.
--
--   relayed_via  'sms', 'email' or 'call'. NULL for a turn a message typed in the conversation started, and for a row written
--                before the column existed. Archival writes only one of those three values; any other is dropped.
--
-- On `messages`, beside `turn_entry`, for the reason migration 054 gives: the readers that group by a turn's path already sit
-- on this table. No view is replaced. The person key on every row stays the AppInstanceUser id.
--
-- Runtime-applied migrations run inside ONE transaction, so everything here is idempotent and transaction-safe.

ALTER TABLE messages ADD COLUMN IF NOT EXISTS relayed_via VARCHAR(8);

COMMENT ON COLUMN messages.relayed_via IS
    'How a relayed turn''s message arrived: ''sms'', ''email'' or ''call''. Declared by the router from the channel flow''s '
    'strict read of the relay''s message and carried on the analytics record beside the entry. NULL for a typed message''s '
    'turn and for a row that predates the column.';

CREATE INDEX IF NOT EXISTS idx_messages_relayed_via
    ON messages (relayed_via, created_at DESC)
    WHERE relayed_via IS NOT NULL;
