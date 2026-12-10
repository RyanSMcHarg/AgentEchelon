-- 109: A RELAYED TURN'S TRANSPORT IS ANY ONE THE DEPLOYMENT DECLARES (DESIGN-TELEPHONY section 7).
--
-- `messages.relayed_via` (migration 108) is the one channel dimension of a turn: how a relayed message arrived. The core relays an
-- email reply; every other transport is a connector vendor's own (`transports` in `lib/config/connectors.ts`), and archival writes
-- the core's and the ones the deployment carries (`relayVias`, `RELAYED_TRANSPORTS`), dropping anything else. A new vendor's
-- transport therefore lands in this column with no migration of its own, so the column takes any name rather than eight characters.
--
-- Runtime-applied migrations run inside ONE transaction, so everything here is idempotent and transaction-safe: altering a column
-- that is already TEXT to TEXT changes nothing.

ALTER TABLE messages ALTER COLUMN relayed_via TYPE TEXT;

COMMENT ON COLUMN messages.relayed_via IS
    'How a relayed turn''s message arrived: ''email'', or a transport a declared connector carries (''sms'', ''call''). Declared '
    'by the router from the channel flow''s strict read of the relay''s message and carried on the analytics record beside the '
    'entry. NULL for a typed message''s turn and for a row that predates the column.';
