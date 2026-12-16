-- =====================================================================
-- Fill in sidewalk_user.registered_at, registered_city_id and last_sign_in_at for accounts that registered or signed
-- in before those columns existed (#6196). Written against evolution 440.
--
-- Each account's registration is its EARLIEST SignUp row in any city (accounts were merged when cities stopped having
-- their own logins, so some have several), and its city is that row's city. Its last sign-in is its LATEST SignUp or
-- successful credentials sign-in in any city (signing up signs you in, as the app records it now), matched as
-- WebpageActivityTable.isRealSignIn does (SignIn, SignInSuccess...), so failed, attempted and throttled sign-ins don't
-- count. A registration date the app already wrote is kept, and a sign-in date only ever moves later, which is what
-- makes a re-run safe. Accounts with no SignUp row stay NULL, and the summary counts them. Anonymous accounts get
-- nothing, as the app gives them nothing.
--
-- Looks across every city schema by itself, so run it ONCE: -m -c "seattle" through
-- sidewalk-server-tools/run-query-in-every-city.sh, whose read-only connections are why the SET below is here. Run it
-- only after the release with evolution 440 has reached every city: an account that registers on a city still on the
-- old release gets a log row but no column value, and this is what fills it in. Re-run it after any rollback or late
-- restart. Run tools/one-off/6196-backfill-check.sh against the local database first.
--
-- DRY RUN BY DEFAULT: prints a summary and writes nothing. To write, send the runner a copy with `\set apply 1` in
-- place of `\set apply 0`. The write is one transaction. Before it commits, the rows it changed (with the sign-in
-- dates they had) go to 6196-backfill-applied-<UTC time, to the microsecond>.csv in the directory psql runs in, a new
-- file per run, so a re-run never replaces an earlier run's file. If that file can't be written nothing is committed,
-- and a run that changes nothing writes no file. KEEP EVERY SUCH FILE: tools/one-off/6196-undo-backfill.sql restores
-- from one.
--
-- A re-run's "expect 0" has one known exception: on sign-up the app stamps last_sign_in_at a few milliseconds before
-- it logs the SignUp and SignIn rows, so this sees those rows as a later sign-in and nudges the date forward by that
-- much for accounts that signed up since the last run. Harmless, and listed in the CSV like any other change.
--
-- A refusal (evolution 440 missing, or an unmapped schema) raises an error, so psql exits non-zero.
--
-- `\set username_prefix <text>` limits the run to accounts whose username starts with it. Only the check script
-- uses it, so that it touches nothing but its own fixtures.
--
-- Cost: one sequential scan of each city's webpage_activity (it has no index on activity), each its own statement, so
-- no snapshot is held across the whole pass. 0.2 s on the largest local table (1.7M rows).
-- =====================================================================
\set ON_ERROR_STOP on
SET default_transaction_read_only = off;
\set QUIET on
\if :{?apply}
\else
  \set apply 0
\endif
\if :{?username_prefix}
\else
  \set username_prefix ''
\endif

SELECT EXISTS (
  SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'sidewalk_login' AND table_name = 'sidewalk_user' AND column_name = 'registered_at'
) AS has_columns \gset
\if :has_columns
\else
  DO $$ BEGIN RAISE EXCEPTION 'Evolution 440 has not been applied yet, so there are no columns to fill. Nothing done.'; END $$;
\endif

-- Copied from city-params.db-schema in conf/cityparams.conf, the only place the mapping lives. staging is left out:
-- it is an alias of zurich's schema, so its rows say zurich.
CREATE TEMP TABLE city_ids (city_schema TEXT PRIMARY KEY, city_id TEXT NOT NULL);
INSERT INTO city_ids VALUES
  ('sidewalk_dc', 'washington-dc'), ('sidewalk_seattle', 'seattle-wa'), ('sidewalk_columbus', 'columbus-oh'),
  ('sidewalk_cdmx', 'cdmx'), ('sidewalk_spgg', 'spgg'), ('sidewalk_pittsburgh', 'pittsburgh-pa'),
  ('sidewalk_newberg', 'newberg-or'), ('sidewalk_chicago', 'chicago-il'), ('sidewalk_amsterdam', 'amsterdam'),
  ('sidewalk_la_piedad', 'la-piedad'), ('sidewalk_la_piedad_old', 'la-piedad-old'), ('sidewalk_oradell', 'oradell-nj'),
  ('sidewalk_validation', 'validation-study'), ('sidewalk_zurich', 'zurich'),
  ('sidewalk_zurich_infra3d', 'zurich-infra3d'), ('sidewalk_taipei', 'taipei'), ('sidewalk_new_taipei', 'new-taipei-tw'),
  ('sidewalk_keelung', 'keelung-tw'), ('sidewalk_auckland', 'auckland'), ('sidewalk_cuenca', 'cuenca'),
  ('sidewalk_crowdstudy', 'crowdstudy'), ('sidewalk_burnaby', 'burnaby'), ('sidewalk_teaneck', 'teaneck-nj'),
  ('sidewalk_walla_walla', 'walla-walla-wa'), ('sidewalk_st_louis', 'st-louis-mo'), ('sidewalk_la', 'la-ca'),
  ('sidewalk_mendota', 'mendota-il'), ('sidewalk_knox', 'knox-oh'), ('sidewalk_kaohsiung', 'kaohsiung-tw'),
  ('sidewalk_taichung', 'taichung-tw'), ('sidewalk_cliffside_park', 'cliffside-park-nj'),
  ('sidewalk_blackhawk_hills', 'blackhawk-hills-il'), ('sidewalk_columbia', 'columbia-sc'),
  ('sidewalk_west_chester', 'west-chester-pa'), ('sidewalk_danville', 'danville-il'), ('sidewalk_detroit', 'detroit-mi'),
  ('sidewalk_hackensack', 'hackensack-nj'), ('sidewalk_clifton', 'clifton-nj'), ('sidewalk_maywood', 'maywood-nj'),
  ('sidewalk_madison', 'madison-wi'), ('sidewalk_tainan', 'tainan-tw'), ('sidewalk_niagara_falls', 'niagara-falls-ny'),
  ('sidewalk_chandigarh', 'chandigarh-india'), ('sidewalk_rancagua', 'rancagua-chile'),
  ('sidewalk_vancouver', 'vancouver-wa'), ('sidewalk_santiago', 'santiago-chile'), ('sidewalk_tucson', 'tucson-az'),
  ('sidewalk_paterson', 'paterson-nj'), ('sidewalk_richmond', 'richmond-va'), ('sidewalk_fort_wayne', 'fort-wayne-in'),
  ('sidewalk_virden', 'virden-il'), ('sidewalk_gainesville', 'gainesville-fl'),
  ('sidewalk_sao_paulo', 'sao-paulo-brazil'), ('sidewalk_winterthur_infra3d', 'winterthur-infra3d'),
  ('sidewalk_waltham', 'waltham-ma'), ('sidewalk_houston', 'houston-tx'), ('sidewalk_newport_ky', 'newport-ky'),
  ('sidewalk_bayonne_fr', 'bayonne-fr'), ('sidewalk_laurens_ia', 'laurens-ia'), ('sidewalk_juneau_ak', 'juneau-ak'),
  ('sidewalk_beringen_be', 'beringen-be'), ('sidewalk_goiania_br', 'goiania-br'),
  ('sidewalk_evansdale_ia', 'evansdale-ia'), ('sidewalk_niteroi_br', 'niteroi-br'),
  ('sidewalk_rio_linda_ca', 'rio-linda-ca');

-- Each account's first sign-up and last sign-in in each city, one statement per city (\gexec runs each on its own).
CREATE TEMP TABLE activity_by_city (
  user_id TEXT, city_schema TEXT, signed_up_at TIMESTAMPTZ, last_sign_in_at TIMESTAMPTZ
);
SELECT format(
  $sql$INSERT INTO activity_by_city
       SELECT user_id, %1$L,
              MIN(timestamp) FILTER (WHERE activity = 'SignUp'),
              MAX(timestamp)
       FROM %1$I.webpage_activity
       WHERE user_id IS NOT NULL
         AND (activity = 'SignUp' OR activity = 'SignIn' OR activity LIKE 'SignInSuccess%%')
       GROUP BY user_id$sql$,
  table_schema)
FROM information_schema.tables
WHERE table_name = 'webpage_activity' AND table_schema LIKE 'sidewalk\_%'
ORDER BY table_schema
\gexec

-- One row per existing account that has either: its first sign-up anywhere (ties go to the first schema by name, so
-- a re-run picks the same city) and its last sign-in anywhere, next to what the columns hold now.
CREATE TEMP TABLE found AS
WITH first_sign_up AS (
  SELECT DISTINCT ON (user_id) user_id, city_schema, signed_up_at
  FROM activity_by_city
  WHERE signed_up_at IS NOT NULL
  ORDER BY user_id, signed_up_at, city_schema
), last_sign_in AS (
  SELECT user_id, MAX(last_sign_in_at) AS last_sign_in_at FROM activity_by_city GROUP BY user_id
)
SELECT last_sign_in.user_id, user_role.role::text AS role, sidewalk_user.created_at,
       first_sign_up.city_schema, first_sign_up.signed_up_at, city_ids.city_id,
       last_sign_in.last_sign_in_at,
       sidewalk_user.registered_at AS live_registered_at, sidewalk_user.last_sign_in_at AS live_last_sign_in_at
FROM last_sign_in
INNER JOIN sidewalk_login.sidewalk_user ON sidewalk_user.user_id = last_sign_in.user_id
LEFT JOIN sidewalk_login.user_role ON user_role.user_id = last_sign_in.user_id
LEFT JOIN first_sign_up ON first_sign_up.user_id = last_sign_in.user_id
LEFT JOIN city_ids ON city_ids.city_schema = first_sign_up.city_schema
WHERE left(sidewalk_user.username, length(:'username_prefix')) = :'username_prefix';
ALTER TABLE found ADD PRIMARY KEY (user_id);
ANALYZE found;

-- An anonymous account keeps all three NULL, as the app leaves it, so a later sign-up can still stamp it.
CREATE TEMP TABLE to_register AS
SELECT * FROM found
WHERE signed_up_at IS NOT NULL AND live_registered_at IS NULL AND role IS DISTINCT FROM 'Anonymous';
CREATE TEMP TABLE to_sign_in AS
SELECT * FROM found
WHERE last_sign_in_at IS NOT NULL AND (live_last_sign_in_at IS NULL OR live_last_sign_in_at < last_sign_in_at)
  AND role IS DISTINCT FROM 'Anonymous';

-- SignUp rows of the accounts in scope that sit in a schema with no city id. Writing refuses while there are any.
CREATE TEMP TABLE unmapped AS
SELECT activity_by_city.city_schema, COUNT(*) AS sign_ups
FROM activity_by_city
INNER JOIN found ON found.user_id = activity_by_city.user_id
LEFT JOIN city_ids ON city_ids.city_schema = activity_by_city.city_schema
WHERE activity_by_city.signed_up_at IS NOT NULL AND city_ids.city_id IS NULL
GROUP BY activity_by_city.city_schema;

\set QUIET off
SELECT measure, value FROM (
  SELECT 1 AS sort, 'accounts to get registered_at' AS measure, COUNT(*)::text AS value FROM to_register
  UNION ALL
  SELECT 2, 'accounts to get or move last_sign_in_at', COUNT(*)::text FROM to_sign_in
  UNION ALL
  SELECT 3, 'registered (non-Anonymous, non-AI) accounts with no SignUp row anywhere', COUNT(*)::text
  FROM sidewalk_login.sidewalk_user
  INNER JOIN sidewalk_login.user_role ON user_role.user_id = sidewalk_user.user_id
  LEFT JOIN found ON found.user_id = sidewalk_user.user_id AND found.signed_up_at IS NOT NULL
  WHERE user_role.role::text NOT IN ('Anonymous', 'AI') AND found.user_id IS NULL
    AND left(sidewalk_user.username, length(:'username_prefix')) = :'username_prefix'
  UNION ALL
  SELECT 4, 'Anonymous accounts with a SignUp row, left alone (expect 0)', COUNT(*)::text
  FROM found WHERE role = 'Anonymous' AND signed_up_at IS NOT NULL
  UNION ALL
  SELECT 5, 'new registered_at before created_at (expect 0 on prod)', COUNT(*)::text
  FROM to_register WHERE signed_up_at < created_at
  UNION ALL
  SELECT 6, 'median gap from created_at to new registered_at',
         (percentile_cont(0.5) WITHIN GROUP (ORDER BY signed_up_at - created_at))::text
  FROM to_register
  UNION ALL
  SELECT 7, '90th-percentile gap from created_at to new registered_at',
         (percentile_cont(0.9) WITHIN GROUP (ORDER BY signed_up_at - created_at))::text
  FROM to_register
  UNION ALL
  SELECT 8, 'earliest new registered_at', MIN(signed_up_at)::text FROM to_register
  UNION ALL
  SELECT 9, 'latest new registered_at', MAX(signed_up_at)::text FROM to_register
  UNION ALL
  SELECT 10, 'earliest new last_sign_in_at', MIN(last_sign_in_at)::text FROM to_sign_in
  UNION ALL
  SELECT 11, 'latest new last_sign_in_at', MAX(last_sign_in_at)::text FROM to_sign_in
  UNION ALL
  SELECT 12, 'SignUp rows in unmapped schema ' || city_schema, sign_ups::text FROM unmapped
) AS summary
ORDER BY sort, measure;

\if :apply
  SELECT EXISTS (SELECT 1 FROM unmapped) AS has_unmapped \gset
  \if :has_unmapped
    DO $$ BEGIN RAISE EXCEPTION 'Refusing to write: SignUp rows sit in a schema with no city id (listed above). Add it to city_ids and re-run.'; END $$;
  \endif

  BEGIN;
  -- Every row changed, with the sign-in date it had, so the undo script can put back exactly these.
  CREATE TEMP TABLE applied (user_id TEXT, field TEXT, old_at TIMESTAMPTZ, new_at TIMESTAMPTZ, new_city_id TEXT);

  WITH registered AS (
    UPDATE sidewalk_login.sidewalk_user
    SET registered_at = to_register.signed_up_at, registered_city_id = to_register.city_id
    FROM to_register
    WHERE sidewalk_user.user_id = to_register.user_id AND sidewalk_user.registered_at IS NULL
    RETURNING sidewalk_user.user_id, sidewalk_user.registered_at, sidewalk_user.registered_city_id
  )
  INSERT INTO applied SELECT user_id, 'registered', NULL, registered_at, registered_city_id FROM registered;

  -- The subquery locks each row and reads its current date, which UPDATE ... RETURNING alone can't give back.
  WITH signed_in AS (
    UPDATE sidewalk_login.sidewalk_user
    SET last_sign_in_at = to_sign_in.last_sign_in_at
    FROM to_sign_in, (
      SELECT sidewalk_user.user_id, sidewalk_user.last_sign_in_at AS old_at
      FROM sidewalk_login.sidewalk_user
      INNER JOIN to_sign_in ON to_sign_in.user_id = sidewalk_user.user_id
      FOR UPDATE OF sidewalk_user
    ) AS before
    WHERE sidewalk_user.user_id = to_sign_in.user_id AND before.user_id = to_sign_in.user_id
      AND (sidewalk_user.last_sign_in_at IS NULL OR sidewalk_user.last_sign_in_at < to_sign_in.last_sign_in_at)
    RETURNING sidewalk_user.user_id, before.old_at, sidewalk_user.last_sign_in_at
  )
  INSERT INTO applied SELECT user_id, 'last_sign_in', old_at, last_sign_in_at, NULL FROM signed_in;

  SELECT field, COUNT(*) AS rows_written FROM applied GROUP BY field ORDER BY field;
  -- \copy takes no variables, so the line naming this run's file is built here and run as :copy_cmd.
  SELECT EXISTS (SELECT 1 FROM applied) AS has_changes,
         format('\copy applied TO %s CSV HEADER', quote_literal(applied_csv)) AS copy_cmd,
         format('Written. Keep %s: tools/one-off/6196-undo-backfill.sql restores from it.', applied_csv) AS done_msg
  FROM (
    SELECT '6196-backfill-applied-' || to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS.US"Z"')
           || '.csv' AS applied_csv
  ) AS file_name \gset
  \if :has_changes
    -- A failed write here ends psql (ON_ERROR_STOP) before the COMMIT, so nothing is written without its undo file.
    :copy_cmd
    COMMIT;
    \echo :done_msg
  \else
    COMMIT;
    \echo 'Nothing needed writing, so no undo file was written.'
  \endif
\else
  \echo 'Dry run: nothing written. Re-run with \set apply 1 to write.'
\endif
