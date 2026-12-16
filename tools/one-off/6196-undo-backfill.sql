-- =====================================================================
-- Undo tools/one-off/6196-backfill-user-registration.sql (#6196) from the 6196-backfill-applied.csv it wrote.
--
-- Puts back exactly the rows that file lists: a registration it filled goes back to NULL, and a sign-in date it set
-- or moved goes back to what it was. A row the app has changed since (someone registered or signed in again) still
-- holds a newer, real value, so it is left alone and counted as skipped.
--
-- Run it ONCE, like the backfill (-m -c "seattle" through run-query-in-every-city.sh), from the directory that holds
-- 6196-backfill-applied.csv. DRY RUN BY DEFAULT: everything runs and is rolled back, so the counts are real. To
-- write, send the runner a copy with `\set apply 1` in place of `\set apply 0`.
-- =====================================================================
\set ON_ERROR_STOP on
SET default_transaction_read_only = off;
\set QUIET on
\if :{?apply}
\else
  \set apply 0
\endif

BEGIN;
CREATE TEMP TABLE undo_rows (user_id TEXT, field TEXT, old_at TIMESTAMPTZ, new_at TIMESTAMPTZ, new_city_id TEXT);
\copy undo_rows FROM '6196-backfill-applied.csv' CSV HEADER

CREATE TEMP TABLE restored (user_id TEXT, field TEXT);

WITH unregistered AS (
  UPDATE sidewalk_login.sidewalk_user
  SET registered_at = NULL, registered_city_id = NULL
  FROM undo_rows
  WHERE undo_rows.field = 'registered' AND sidewalk_user.user_id = undo_rows.user_id
    AND sidewalk_user.registered_at = undo_rows.new_at
    AND sidewalk_user.registered_city_id IS NOT DISTINCT FROM undo_rows.new_city_id
  RETURNING sidewalk_user.user_id
)
INSERT INTO restored SELECT user_id, 'registered' FROM unregistered;

WITH signed_in AS (
  UPDATE sidewalk_login.sidewalk_user
  SET last_sign_in_at = undo_rows.old_at
  FROM undo_rows
  WHERE undo_rows.field = 'last_sign_in' AND sidewalk_user.user_id = undo_rows.user_id
    AND sidewalk_user.last_sign_in_at = undo_rows.new_at
  RETURNING sidewalk_user.user_id
)
INSERT INTO restored SELECT user_id, 'last_sign_in' FROM signed_in;

\set QUIET off
SELECT undo_rows.field, COUNT(restored.user_id) AS restored, COUNT(*) - COUNT(restored.user_id) AS skipped_changed_since
FROM undo_rows
LEFT JOIN restored ON restored.user_id = undo_rows.user_id AND restored.field = undo_rows.field
GROUP BY undo_rows.field
ORDER BY undo_rows.field;

\if :apply
  COMMIT;
  \echo 'Restored.'
\else
  ROLLBACK;
  \echo 'Dry run: rolled back. Re-run with \set apply 1 to write.'
\endif
