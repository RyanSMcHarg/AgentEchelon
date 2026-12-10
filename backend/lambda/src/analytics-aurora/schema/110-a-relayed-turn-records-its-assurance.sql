-- 110: A RELAYED TURN RECORDS ITS ASSURANCE (DESIGN-CONNECTOR-PERSON-MESSAGES section 7).
--
-- A text, a call line or an email reply reaches its conversation through the classification's relay, attributed to its person
-- (`relayed-message.ts`). A decision on it applies only where its route is stepped up (`relayed-step-up.ts`): by a one-time code
-- sent to the number on record, or by a sign-in link the person spends after their own sign-in. The relay reads the step-up's own
-- record when it posts and writes the assurance into its message's metadata; the channel flow reads it strictly from the relay's
-- message, the router and the processor carry it beside `relayed_via`, and archival writes it here.
--
--   relayed_assurance  'relayed' or 'stepped-up'. Set exactly where `relayed_via` is; NULL for a typed message's turn and for a
--                      row written before the column existed.
--   relayed_step_up    'code' or 'link' where the turn was stepped up; NULL otherwise. Archival writes only those two values.
--
-- On `messages`, beside `relayed_via` (migration 108), for the reason migration 054 gives: the readers that group a turn by how it
-- arrived already sit on this table. No view is replaced.
--
-- Runtime-applied migrations run inside ONE transaction, so everything here is idempotent and transaction-safe.

ALTER TABLE messages ADD COLUMN IF NOT EXISTS relayed_assurance TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS relayed_step_up TEXT;

COMMENT ON COLUMN messages.relayed_assurance IS
    'A relayed turn''s assurance: ''stepped-up'' where its route was stepped up when the relay posted it, else ''relayed''. '
    'NULL for a typed message''s turn and for a row that predates the column.';

COMMENT ON COLUMN messages.relayed_step_up IS
    'How a stepped-up relayed turn''s route was stepped up: ''code'' (a one-time code to the number on record) or ''link'' '
    '(a sign-in link spent by the person). NULL otherwise.';
