-- 107: A GOLDEN ENTRY MAY CARRY AN IMAGE (ADR-065 decision 7, SPEC-EVALUATION FR29).
--
-- An uploaded entry may name one image staged for its assistant, so a photo reading is measured as a text answer is:
--
--   image_key  the staged image's key in the profile bucket, `golden-images/<classification>/<assistant>/<file>`, written by
--              the import from the entry's file name and the assistant it is uploaded for, never taken whole from the file.
--              NULL for an entry with no image. A run reads it with its own classification's grant on that prefix alone.
--
-- The image is a reference, not content: the set still holds no personal data, and the image itself is staged by the
-- deployment's operator under the assistant's prefix.
--
-- Runtime-applied migrations run inside ONE transaction, so everything here is idempotent and transaction-safe.

ALTER TABLE golden_set_entries ADD COLUMN IF NOT EXISTS image_key TEXT;
