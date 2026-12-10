-- 114: A FANNED-OUT TURN RECORDS EVERY LEAF (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 8).
--
-- A fan-out is one turn whose step ran several leaves. A leaf posts no message and is not an assistant, so it is a third
-- kind of row: one `fan_out_leaves` row per leaf, keyed to its fan-out, never an `exchanges` row with a borrowed assistant.
-- The turn's exchange carries the fan-out's id in an indexed column, as `battle_id` does for a duel (migration 057), so the
-- turn's leaves are one indexed join and never a JSONB extraction.
--
-- WHERE THE ROWS COME FROM. Each leaf's facts ride the consolidated reply's out-of-band analytics record (`fanOutId`,
-- `leaves`), which archival merges as it merges every turn's analytics, and archival writes these rows from it
-- (`writeFanOutLeaves`). The reply's message events each read the same record, so the rows are unique on
-- (fan_out_id, leaf_key) and a repeated or redelivered event writes nothing twice.
--
-- TOTALS ARE DERIVED. Nothing here holds a sum: a turn's or a stage's leaf tokens and compute are read by summing these
-- rows, so the total and its parts cannot disagree.
--
-- PROVENANCE. `channel_arn` and `source_message_id` (the reply's raw Amazon Chime SDK message id) say which reply recorded
-- the leaf, so a reader joins a fan-out's leaves only through the reply that carried them, never through the id alone.
--
-- Nothing is backfilled: no fan-out has been recorded before this file. Idempotent and transaction-safe: applied at runtime
-- on a cold start inside one transaction, so no statement uses CONCURRENTLY.

CREATE TABLE IF NOT EXISTS fan_out_leaves (
    id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    fan_out_id        VARCHAR(64)  NOT NULL,
    leaf_key          VARCHAR(128) NOT NULL,
    status            VARCHAR(16)  NOT NULL CHECK (status IN ('completed', 'partial', 'failed')),
    model_id          VARCHAR(256),
    input_tokens      INTEGER,
    output_tokens     INTEGER,
    cache_read_tokens INTEGER,
    model_ms          INTEGER,
    tool_ms           INTEGER,
    summary           TEXT,
    error             TEXT,
    channel_arn       VARCHAR(256) NOT NULL,
    source_message_id VARCHAR(128) NOT NULL,
    created_at        TIMESTAMPTZ  NOT NULL,
    archived_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS fan_out_leaves_fan_out_leaf_uniq
    ON fan_out_leaves (fan_out_id, leaf_key);
CREATE INDEX IF NOT EXISTS idx_fan_out_leaves_reply
    ON fan_out_leaves (channel_arn, source_message_id);

COMMENT ON TABLE fan_out_leaves IS
    'One row per leaf of a fan-out: its status, model, tokens, model and tool time, and one line of what it did. A leaf is '
    'not an assistant and is in no per-assistant rollup. Written by archival from the consolidated reply''s out-of-band '
    'analytics record; a fan-out''s totals are the sum of its rows.';
COMMENT ON COLUMN fan_out_leaves.status IS
    'completed, partial or failed. A leaf that timed out or ended without reporting is failed, recorded rather than omitted.';
COMMENT ON COLUMN fan_out_leaves.source_message_id IS
    'The consolidated reply''s raw Amazon Chime SDK message id, the message whose analytics record carried this leaf.';

ALTER TABLE exchanges ADD COLUMN IF NOT EXISTS fan_out_id VARCHAR(64);

COMMENT ON COLUMN exchanges.fan_out_id IS
    'Which fan-out this turn ran: the turn''s correlation id. NULL on a turn that ran no fan-out. Its leaves are the '
    'fan_out_leaves rows of the same id recorded by this exchange''s reply.';

-- A fan-out's turn is read with its leaves, and a review window is a time range, so the index is (fan-out, time) like
-- battle_id's. Partial: the column is NULL on almost every row.
CREATE INDEX IF NOT EXISTS idx_exchanges_fan_out_id_created
    ON exchanges (fan_out_id, created_at DESC) WHERE fan_out_id IS NOT NULL;
