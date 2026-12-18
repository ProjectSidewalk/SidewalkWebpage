#!/usr/bin/env bash
# =====================================================================================================================
# build-ci-city.sh — rebuild CI's test city the way a launched city is built: cloned from a donor, dumped, restored.
#
# WHY THIS EXISTS: a launched city is never the committed sidewalk_init template. Onboarding clones a donor
# (db/scripts/create-new-schema.sh), dumps the clone without the data of any table it did not write, plus the seed
# rows (tools/city/setup_new_city.py's dump_schema), and the server restores that dump. The clone copies the donor's
# play_evolutions, so a row an evolution seeded reaches a launched city only if seed-city-rows.sql writes it. The
# template still holds every such row, so a suite run on it passes on a schema no launched city has (#6036).
#
# HOW IT'S RUN (from the repo root, in CI, with the db container up and sidewalk_teaneck already evolved to HEAD):
#   bash test/e2e/fixtures/build-ci-city.sh build        clone sidewalk_teaneck into a fresh one via a dump
#   bash test/e2e/fixtures/build-ci-city.sh check        fail if a table lost every row the donor had (see below),
#                                                        or if what the donor holds on to in sidewalk_login is not
#                                                        what db/scripts/login-schema-dependencies.sql lists
#   bash test/e2e/fixtures/build-ci-city.sh check-repair fail unless a donor that lost a key is mended, and one
#                                                        that lost the view is refused; it breaks the donor to ask
#   bash test/e2e/fixtures/build-ci-city.sh drop-donor   drop the donor, so CI stays single-city
#
# It runs the real scripts (create-new-schema.sh, dump_schema, import-dump.sh), so every spec in both DB jobs tests
# a change to any of them. Not covered: fill-new-schema.sh (ci-seed.sql loads the streets and regions instead) and
# the server's own restore (import-dump.sh stands in).
#
# GOTCHA: import-dump.sh terminates every connection to the database first, so stop the app before `build`.
# CI only: on a dev machine these names are the developer's own Teaneck city and its dump, and `build` then
# `drop-donor` would destroy both, so it refuses to run outside CI.
# =====================================================================================================================
set -euo pipefail

if [[ "${CI:-}" != "true" ]]; then
  echo "build-ci-city.sh only runs in CI: here it would replace your sidewalk_teaneck and its db/ dump." >&2
  exit 1
fi

CITY=sidewalk_teaneck
DONOR=sidewalk_ci_donor
DB_CONTAINER=projectsidewalk-db

# Tables a launched city starts empty though the donor has rows, each with the reason. Any other fails `check`.
declare -A EMPTY_AT_LAUNCH=(
  [webpage_activity]="A log of page visits, so a city starts with none; the donor's are from CI's own readiness probe."
  [sidewalk_presence]="Derived from the streets and their labels; SidewalkPresenceActor rebuilds it nightly (#5279)."
)

cd "$(dirname "$0")/../../.."

db_psql() {
  docker exec -i "$DB_CONTAINER" psql -v ON_ERROR_STOP=1 -X -q -U postgres -d sidewalk "$@"
}

build() {
  local head
  head=$(find conf/evolutions/default -name '*.sql' -printf '%f\n' | sed 's/\.sql$//' | sort -n | tail -1)

  echo "Moving the evolved $CITY aside as the donor, $DONOR..."
  db_psql -c "DROP SCHEMA IF EXISTS $DONOR CASCADE; ALTER SCHEMA $CITY RENAME TO $DONOR;"

  echo "Cloning it the way onboarding does..."
  docker exec "$DB_CONTAINER" /opt/scripts/create-new-schema.sh "$CITY" "$DONOR" "$head"

  echo "Dumping the clone the way onboarding does..."
  python3 -c "import sys; sys.path.insert(0, 'tools/city'); import setup_new_city; setup_new_city.dump_schema('$CITY')"

  echo "Restoring the dump the way a launch does..."
  docker exec "$DB_CONTAINER" /opt/scripts/import-dump.sh "$CITY"
  docker exec "$DB_CONTAINER" rm -f "/opt/$CITY-dump"
}

check() {
  local allowed="" table
  for table in "${!EMPTY_AT_LAUNCH[@]}"; do
    allowed+="${allowed:+,}'$table'"
    echo "Allowed to start empty: $table — ${EMPTY_AT_LAUNCH[$table]}"
  done
  db_psql <<-EOSQL
	DO \$\$
	DECLARE
	    table_name text;
	    donor_rows bigint;
	    city_rows  bigint;
	    lost       text[] := '{}';
	    compared   int := 0;
	BEGIN
	    FOR table_name IN SELECT tablename FROM pg_tables WHERE schemaname = '$DONOR' ORDER BY tablename LOOP
	        EXECUTE format('SELECT count(*) FROM %I.%I', '$DONOR', table_name) INTO donor_rows;
	        CONTINUE WHEN donor_rows = 0;
	        compared := compared + 1;
	        EXECUTE format('SELECT count(*) FROM %I.%I', '$CITY', table_name) INTO city_rows;
	        IF city_rows = 0 AND NOT table_name = ANY (ARRAY[$allowed]::text[]) THEN
	            lost := lost || format('%s (%s rows in the donor)', table_name, donor_rows);
	        END IF;
	    END LOOP;
	    IF compared = 0 THEN
	        RAISE EXCEPTION 'No table in $DONOR has rows to compare against: run check before drop-donor.';
	    END IF;
	    IF cardinality(lost) > 0 THEN
	        RAISE EXCEPTION 'The launched city has none of the donor''s rows in: %. A clone, dump and restore loses '
	            'them, so a real city launched today would too. Add them to db/scripts/seed-city-rows.sql, or add '
	            'the table to EMPTY_AT_LAUNCH in build-ci-city.sh with the reason it may start empty.',
	            array_to_string(lost, ', ');
	    END IF;
	END \$\$;
	EOSQL
  echo "Every table the donor has rows in has rows in $CITY, or is allowed to start empty."

  # The donor here is the committed template run through every evolution, which no dev database's copy of a city can
  # be trusted to match. So it is what the list has to agree with, or a real clone would be mended to a stale list.
  db_psql -v schema="$DONOR" -v exact=1 -f /opt/scripts/login-schema-dependencies.sql
  echo "$DONOR depends on sidewalk_login exactly as db/scripts/login-schema-dependencies.sql lists."
}

# A real donor may have lost some of this (#6229), and CI's never has, so nothing above runs the mending. The donor
# is dropped next, which makes it the one to break.
check_repair() {
  db_psql -c "ALTER TABLE $DONOR.audit_task DROP CONSTRAINT audit_task_user_id_fkey;
              ALTER TABLE $DONOR.user_current_region DROP CONSTRAINT user_current_region_user_id_fkey;"
  db_psql -v schema="$DONOR" -f /opt/scripts/login-schema-dependencies.sql
  db_psql -v schema="$DONOR" -v exact=1 -f /opt/scripts/login-schema-dependencies.sql
  echo "A schema that lost foreign keys to sidewalk_login got them back as they were."

  local refusal
  db_psql -c "DROP VIEW $DONOR.label_comments_agg;"
  if refusal=$(db_psql -v schema="$DONOR" -f /opt/scripts/login-schema-dependencies.sql 2>&1) \
      || [[ "$refusal" != *"is missing: view label_comments_agg"* ]]; then
    echo "login-schema-dependencies.sql has to refuse a schema with no label_comments_agg view. It said: $refusal" >&2
    exit 1
  fi
  echo "A schema that lost its view on sidewalk_login was refused."
}

drop_donor() {
  db_psql -c "DROP SCHEMA $DONOR CASCADE;"
}

case "${1:-}" in
  build) build ;;
  check) check ;;
  check-repair) check_repair ;;
  drop-donor) drop_donor ;;
  *) echo "Usage: build-ci-city.sh build|check|check-repair|drop-donor" >&2; exit 2 ;;
esac
