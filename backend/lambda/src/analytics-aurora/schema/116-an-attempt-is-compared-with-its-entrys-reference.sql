-- An attempt is compared with its entry's reference (SPEC-EVALUATION FR31, ADR-065 decision 10).
--
-- A golden entry may carry a reference: an answer a person judged good, or the answer of the assistant this one replaces.
-- The first attempt of each side of a run, on an entry with a reference, is judged against it in both orders
-- (`lib/reference-judge.ts`): better or worse only when both orders agree, same otherwise. NULL is not judged: no
-- reference, a later attempt, a blocked or unanswered attempt, or a judge that gave no preference. It informs the run's
-- result and never refuses Activate.

ALTER TABLE golden_run_attempts ADD COLUMN IF NOT EXISTS reference_verdict VARCHAR(8)
    CHECK (reference_verdict IS NULL OR reference_verdict IN ('better', 'same', 'worse'));

COMMENT ON COLUMN golden_run_attempts.reference_verdict IS
    'Against the entry''s reference, judged in both orders on the first attempt of each side (FR31); NULL is not judged.';
