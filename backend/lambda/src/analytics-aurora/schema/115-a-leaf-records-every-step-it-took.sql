-- 115: A LEAF RECORDS EVERY STEP IT TOOK (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 8).
--
-- A leaf's row (migration 114) says what it cost and how it ended. These columns say how it got there, so the process
-- view drills from a stage to its fan-out and from the fan-out to each leaf's steps: how many model calls it made, each
-- tool call with its outcome and time, the guardrail findings on its briefing and its result, and the models its calls
-- ran on when a fallback changed the model mid-leaf.
--
-- WHERE THE VALUES COME FROM. The same entry of the consolidated reply's out-of-band analytics record that carries the
-- leaf's tokens (`writeFanOutReplyAnalytics`), validated and capped by `fanOutLeafOf`, and written by archival in the same
-- insert (`writeFanOutLeaves`). A leaf recorded before this file has NULL here, which reads as "not recorded", never as
-- zero calls.
--
-- Idempotent and transaction-safe: applied at runtime on a cold start inside one transaction, so no statement uses
-- CONCURRENTLY.

ALTER TABLE fan_out_leaves ADD COLUMN IF NOT EXISTS iterations INTEGER;
ALTER TABLE fan_out_leaves ADD COLUMN IF NOT EXISTS tool_calls JSONB;
ALTER TABLE fan_out_leaves ADD COLUMN IF NOT EXISTS guardrail_findings JSONB;
ALTER TABLE fan_out_leaves ADD COLUMN IF NOT EXISTS models_used JSONB;

COMMENT ON COLUMN fan_out_leaves.iterations IS
    'How many model calls the leaf made. NULL on a leaf recorded before migration 115.';
COMMENT ON COLUMN fan_out_leaves.tool_calls IS
    'Each tool call in order, as [{tool, outcome, ms}], outcome ok, refused (by the leaf allowlist, before it ran) or '
    'error. At most 20 entries.';
COMMENT ON COLUMN fan_out_leaves.guardrail_findings IS
    'The guardrail findings on the leaf''s briefing and its result, as {input: [...], output: [...]}, the strings a turn '
    'records as its guardrail findings. NULL when neither side found anything.';
COMMENT ON COLUMN fan_out_leaves.models_used IS
    'The distinct models the leaf''s calls ran on, first to last, when a fallback changed the model. NULL when one model '
    'served every call (model_id).';
