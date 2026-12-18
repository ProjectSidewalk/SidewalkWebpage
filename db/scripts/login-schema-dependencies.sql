-- =====================================================================================================================
-- login-schema-dependencies.sql — everything in a city schema that depends on the shared sidewalk_login schema, and
-- the step that makes sure a new city has all of it.
--
-- WHY THIS EXISTS: a new city's structure is copied from a donor city in a dev database, and a dev database loses
-- these without a sound. Replacing the login schema (import-users.sh --replace) drops them from every city, and a
-- city restored before its users exist comes up without the foreign keys its rows fail. No evolution recreates the
-- oldest keys, so a city cloned from such a donor would launch without them (#6229).
--
-- HOW IT'S RUN:  psql -v ON_ERROR_STOP=1 -U postgres -d sidewalk -v schema=<schema> -f login-schema-dependencies.sql
--   create-new-schema.sh runs it on the fresh clone and setup_new_city.py's dump_schema on the copy it ships. It
--   adds the foreign keys the schema lacks, and fails if the column or the view is gone, since neither can be
--   rebuilt here. Safe to rerun.
--   Add -v exact=1 to change nothing and fail unless the schema holds exactly what is listed. CI runs that on a
--   schema built from the committed template and every evolution (test/e2e/fixtures/build-ci-city.sh), which is
--   what keeps the two lists below true.
--
-- AN EVOLUTION THAT ADDS, DROPS OR RENAMES ONE OF THESE changes the lists below in the same PR; CI names what differs.
-- =====================================================================================================================
SET search_path TO :"schema", sidewalk_login, public;

-- Foreign keys from a city table to sidewalk_login.sidewalk_user (user_id). on_delete is '' or 'CASCADE'.
-- since_evolution is the evolution that creates the key, 0 for the ones the 2024 move to a shared login schema made
-- by hand. A key is only added to a schema that has applied its evolution: a clone of an older donor leaves the key
-- to that evolution, which would otherwise find it already there at the next boot and fail.
CREATE TEMP TABLE expected_user_key (table_name, column_name, constraint_name, on_delete, since_evolution) AS
VALUES
  ('audit_task', 'user_id', 'audit_task_user_id_fkey', '', 0),
  ('gallery_task_environment', 'user_id', 'gallery_task_environment_user_id_fkey', '', 0),
  ('gallery_task_interaction', 'user_id', 'gallery_task_interaction_user_id_fkey', '', 0),
  ('label_history', 'edited_by', 'label_history_edited_by_fkey', '', 0),
  ('label_validation', 'user_id', 'label_validation_user_id_fkey', '', 0),
  ('mission', 'user_id', 'mission_user_id_fkey', '', 0),
  ('route', 'user_id', 'route_user_id_fkey', '', 0),
  ('user_route', 'user_id', 'user_route_user_id_fkey', '', 0),
  ('user_stat', 'user_id', 'user_stat_user_id_fkey', '', 0),
  ('user_survey_option_submission', 'user_id', 'user_survey_option_submission_user_id_fkey', '', 0),
  ('user_survey_text_submission', 'user_id', 'user_survey_text_submission_user_id_fkey', '', 0),
  -- Named for the table's pre-263 name, user_org, in every city.
  ('user_team', 'user_id', 'user_org_user_id_fkey', '', 0),
  ('validation_task_comment', 'user_id', 'validation_task_comment_user_id_fkey', '', 0),
  ('webpage_activity', 'user_id', 'webpage_activity_user_id_fkey', '', 0),
  ('audit_task_comment', 'user_id', 'audit_task_comment_user_id_fkey', '', 337),
  ('auth_tokens', 'user_id', 'auth_tokens_user_id_fkey', '', 337),
  ('label', 'user_id', 'label_user_id_fkey', '', 337),
  ('street_edge_issue', 'user_id', 'street_edge_issue_user_id_fkey', '', 337),
  ('user_current_region', 'user_id', 'user_current_region_user_id_fkey', 'CASCADE', 337),
  ('user_mistake_response', 'user_id', 'user_mistake_response_user_id_fkey', '', 337),
  ('story', 'user_id', 'story_user_id_fkey', '', 339),
  ('voided_label_history', 'edited_by', 'voided_label_history_edited_by_fkey', '', 355),
  ('voided_label_validation', 'user_id', 'voided_label_validation_user_id_fkey', '', 355),
  ('label_edit', 'user_id', 'label_edit_user_id_fkey', '', 361),
  ('validation_task_comment_history', 'user_id', 'validation_task_comment_history_user_id_fkey', '', 378),
  ('label', 'deleted_by', 'label_deleted_by_fkey', '', 400),
  ('gold_example', 'user_id', 'gold_example_user_id_fkey', '', 430),
  ('gold_example_response', 'user_id', 'gold_example_response_user_id_fkey', '', 430),
  ('story', 'moderated_by', 'story_moderated_by_fkey', '', 442);

-- What else depends on sidewalk_login. A dropped login schema takes these with it too, and unlike a key on an empty
-- table they cannot be put back from a list, so a schema without one is refused.
CREATE TEMP TABLE expected_other_dependency (dependency) AS
VALUES
  ('column survey_question.survey_user_role of type role'),
  ('view label_comments_agg');

CREATE TEMP VIEW actual_user_key AS
SELECT pg_class.relname::text AS table_name,
  pg_attribute.attname::text AS column_name,
  pg_constraint.conname::text AS constraint_name,
  CASE pg_constraint.confdeltype WHEN 'a' THEN '' WHEN 'c' THEN 'CASCADE' ELSE pg_constraint.confdeltype::text END
    AS on_delete
FROM pg_constraint
JOIN pg_class ON pg_class.oid = pg_constraint.conrelid
JOIN pg_attribute ON pg_attribute.attrelid = pg_constraint.conrelid AND pg_attribute.attnum = pg_constraint.conkey[1]
WHERE pg_constraint.contype = 'f'
  AND pg_constraint.connamespace = current_schema()::regnamespace
  AND pg_constraint.confrelid = 'sidewalk_login.sidewalk_user'::regclass
  AND cardinality(pg_constraint.conkey) = 1;

-- Columns of a login type, views that read a login table, and any key the list above has no shape for (one to
-- another login table, or over several columns), so that -v exact=1 reports it instead of passing it by.
CREATE TEMP VIEW actual_other_dependency AS
SELECT format('column %s.%s of type %s', pg_class.relname, pg_attribute.attname, pg_type.typname) AS dependency
FROM pg_attribute
JOIN pg_class ON pg_class.oid = pg_attribute.attrelid
JOIN pg_type ON pg_type.oid = pg_attribute.atttypid
WHERE pg_class.relnamespace = current_schema()::regnamespace
  AND pg_class.relkind IN ('r', 'p')
  AND pg_attribute.attnum > 0
  AND NOT pg_attribute.attisdropped
  AND pg_type.typnamespace = 'sidewalk_login'::regnamespace
UNION
SELECT format('view %s', pg_class.relname)
FROM pg_rewrite
JOIN pg_class ON pg_class.oid = pg_rewrite.ev_class
JOIN pg_depend ON pg_depend.classid = 'pg_rewrite'::regclass AND pg_depend.objid = pg_rewrite.oid
WHERE pg_class.relnamespace = current_schema()::regnamespace
  AND pg_depend.refclassid = 'pg_class'::regclass
  AND pg_depend.refobjid IN (SELECT oid FROM pg_class WHERE relnamespace = 'sidewalk_login'::regnamespace)
UNION
SELECT format('foreign key %s on %s to %s', pg_constraint.conname, pg_class.relname, pg_constraint.confrelid::regclass)
FROM pg_constraint
JOIN pg_class ON pg_class.oid = pg_constraint.conrelid
WHERE pg_constraint.contype = 'f'
  AND pg_constraint.connamespace = current_schema()::regnamespace
  AND pg_constraint.confrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'sidewalk_login'::regnamespace)
  AND (pg_constraint.confrelid <> 'sidewalk_login.sidewalk_user'::regclass OR cardinality(pg_constraint.conkey) <> 1);

\if :{?exact}

DO $$
DECLARE
  differences text;
BEGIN
  WITH listed AS (
    SELECT concat_ws(' ', format('foreign key %s on %s (%s)', constraint_name, table_name, column_name),
      'ON DELETE ' || nullif(on_delete, '')) AS dependency
    FROM expected_user_key
    UNION ALL
    SELECT dependency FROM expected_other_dependency
  ), found AS (
    SELECT concat_ws(' ', format('foreign key %s on %s (%s)', constraint_name, table_name, column_name),
      'ON DELETE ' || nullif(on_delete, '')) AS dependency
    FROM actual_user_key
    UNION ALL
    SELECT dependency FROM actual_other_dependency
  )
  SELECT string_agg(
    CASE WHEN found.dependency IS NULL THEN 'listed, but not in the schema: ' || listed.dependency
      ELSE 'in the schema, but not listed: ' || found.dependency END,
    E'\n  ' ORDER BY coalesce(listed.dependency, found.dependency)) INTO differences
  FROM listed
  FULL JOIN found ON found.dependency = listed.dependency
  WHERE listed.dependency IS NULL OR found.dependency IS NULL;

  IF differences IS NOT NULL THEN
    RAISE EXCEPTION E'% and db/scripts/login-schema-dependencies.sql disagree on what depends on sidewalk_login:'
      '\n  %\nAn evolution that adds, drops or renames one of these changes that file''s lists in the same PR.',
      current_schema(), differences;
  END IF;
END $$;

\else

DO $$
DECLARE
  gone text;
  applied integer;
  missing_key record;
  added text[] := '{}';
BEGIN
  SELECT string_agg(dependency, ', ' ORDER BY dependency) INTO gone
  FROM expected_other_dependency
  WHERE NOT EXISTS (
    SELECT FROM actual_other_dependency
    WHERE actual_other_dependency.dependency = expected_other_dependency.dependency
  );
  IF gone IS NOT NULL THEN
    RAISE EXCEPTION '% is missing: %. A replaced login schema (make import-users replace=1) takes that out of '
      'every city, and nothing here can rebuild it. A clone gets it from its donor: re-import the donor city '
      '(make import-dump) or clone another one.', current_schema(), gone;
  END IF;

  SELECT max(id) INTO applied FROM play_evolutions;
  FOR missing_key IN
    SELECT table_name, column_name, constraint_name, on_delete
    FROM expected_user_key
    WHERE since_evolution <= applied
      AND NOT EXISTS (
        SELECT FROM actual_user_key
        WHERE actual_user_key.table_name = expected_user_key.table_name
          AND actual_user_key.column_name = expected_user_key.column_name
      )
    ORDER BY table_name, column_name
  LOOP
    EXECUTE format(
      'ALTER TABLE %I.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES sidewalk_login.sidewalk_user (user_id)%s',
      current_schema(), missing_key.table_name, missing_key.constraint_name, missing_key.column_name,
      CASE missing_key.on_delete WHEN '' THEN '' ELSE ' ON DELETE ' || missing_key.on_delete END);
    added := added || missing_key.constraint_name;
  END LOOP;
  IF cardinality(added) > 0 THEN
    RAISE NOTICE '%: added % foreign keys to sidewalk_login.sidewalk_user that it lacked: %',
      current_schema(), cardinality(added), array_to_string(added, ', ');
  END IF;
END $$;

\endif
