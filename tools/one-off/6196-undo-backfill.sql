-- =====================================================================
-- Undo tools/one-off/6196-backfill-user-registration.sql (#6196) from one 6196-backfill-applied-<UTC time>.csv it
-- wrote.
--
-- Puts back exactly the rows that file lists: a registration it filled goes back to NULL. A row whose registration
-- has changed since no longer holds what the file says it wrote, so it is left alone and counted as skipped.
--
-- Run it ONCE, like the backfill (-m -c "seattle" through run-query-in-every-city.sh), from the directory that holds
-- the file, in a copy with `\set applied_csv '<file name>'` below the header. Undo the latest apply first when there
-- were several. DRY RUN BY DEFAULT: everything runs and is rolled back, so the counts are real, which means the dry
-- run briefly locks the listed rows too (a sign-up that touches one waits for it). To write, send the runner a copy
-- with `\set apply 1` in place of `\set apply 0`.
-- =====================================================================
\set ON_ERROR_STOP on
SET default_transaction_read_only = off;
\set QUIET on
\if :{?apply}
\else
  \set apply 0
\endif
\if :{?applied_csv}
\else
  \set applied_csv ''
\endif
-- Only a name the backfill writes, so a typo fails here with this message and not as a bare file error later.
SELECT :'applied_csv' ~ '^6196-backfill-applied-[0-9]{8}T[0-9]{6}\.[0-9]{6}Z\.csv$' AS applied_csv_ok \gset
\if :applied_csv_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'Set applied_csv to the 6196-backfill-applied-<UTC time>.csv to restore from.'; END $$;
\endif

BEGIN;
CREATE TEMP TABLE undo_rows (user_id TEXT, registered_at TIMESTAMPTZ, registered_city_id TEXT);
-- \copy takes no variables, so the line is built here and run as :copy_cmd.
SELECT format('\copy undo_rows FROM %s CSV HEADER', quote_literal(:'applied_csv')) AS copy_cmd \gset
:copy_cmd

CREATE TEMP TABLE restored (user_id TEXT);

WITH unregistered AS (
  UPDATE sidewalk_login.sidewalk_user
  SET registered_at = NULL, registered_city_id = NULL
  FROM undo_rows
  WHERE sidewalk_user.user_id = undo_rows.user_id
    AND sidewalk_user.registered_at = undo_rows.registered_at
    AND sidewalk_user.registered_city_id IS NOT DISTINCT FROM undo_rows.registered_city_id
  RETURNING sidewalk_user.user_id
)
INSERT INTO restored SELECT user_id FROM unregistered;

\set QUIET off
SELECT COUNT(restored.user_id) AS restored, COUNT(*) - COUNT(restored.user_id) AS skipped_changed_since
FROM undo_rows
LEFT JOIN restored ON restored.user_id = undo_rows.user_id;

\if :apply
  COMMIT;
  \echo 'Restored.'
\else
  ROLLBACK;
  \echo 'Dry run: rolled back. Re-run with \set apply 1 to write.'
\endif
