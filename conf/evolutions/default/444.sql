# --- !Ups
-- True for a label the AI server couldn't assess this time but may later. The nightly AI job sends those after the
-- labels it hasn't tried yet. False, as on every existing row, shuts the label out for good.
ALTER TABLE label_ai_failure ADD COLUMN retryable BOOLEAN NOT NULL DEFAULT FALSE;

# --- !Downs
-- Without the column every row means "never again", so the retryable ones have to go first.
DELETE FROM label_ai_failure WHERE retryable;
ALTER TABLE label_ai_failure DROP COLUMN retryable;
