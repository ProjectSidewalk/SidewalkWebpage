#!/usr/bin/env bash
#
#     bash tools/one-off/6196-backfill-check.sh [schema-a] [schema-b]
#
# Checks tools/one-off/6196-backfill-user-registration.sql and 6196-undo-backfill.sql against the LOCAL dev database
# (#6196). Never point it anywhere else: it writes fixture accounts.
#
# It seeds a handful of accounts whose usernames share a random prefix, with log rows in two city schemas (default
# sidewalk_seattle and sidewalk_tucson; both must be in the backfill's city list), then:
#   1. dry run: nothing may change and no undo file may appear;
#   2. apply: each fixture must end up with its earliest SignUp's date and city (schema B's), its latest real sign-in,
#      and any newer value the app had already written;
#   3. apply again: nothing may change;
#   4. undo from the first apply's file: every fixture must be back as seeded.
# The backfill runs with username_prefix set to the fixtures' prefix, so no other account is touched. The fixtures and
# the scratch directory are removed on exit, pass or fail, and the script confirms none are left.
#
# Runs psql in the db container (the web container has none). Exits non-zero on any mismatch.

set -euo pipefail

DB_CONTAINER=${DB_CONTAINER:-projectsidewalk-db}
SCHEMA_A=${1:-sidewalk_seattle}
SCHEMA_B=${2:-sidewalk_tucson}
CITY_A=${CITY_A:-seattle-wa}
CITY_B=${CITY_B:-tucson-az}
# Each city schema has a role of the same name that can write sidewalk_login and read every city.
DB_ROLE=${DB_ROLE:-$SCHEMA_A}
HERE="$(cd "$(dirname "$0")" && pwd)"
BACKFILL="$HERE/6196-backfill-user-registration.sql"
UNDO="$HERE/6196-undo-backfill.sql"
PREFIX="zz6196chk$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')_"

for name in "$SCHEMA_A" "$SCHEMA_B" "$DB_ROLE"; do
  [[ "$name" =~ ^[a-z0-9_]+$ ]] || {
    echo "error: '$name' is not a plain schema/role name" >&2
    exit 2
  }
done

WORK=$(docker exec "$DB_CONTAINER" mktemp -d /tmp/6196-check.XXXXXX)
docker exec "$DB_CONTAINER" mkdir "$WORK/run1" "$WORK/run2" "$WORK/dry"

# psql in the db container, in UTC so the printed dates compare as text. $1 is the directory to run in.
db() {
  local dir=$1
  shift
  docker exec -i -e PGTZ=UTC -w "$dir" "$DB_CONTAINER" psql -X -q -v ON_ERROR_STOP=1 -U "$DB_ROLE" -d sidewalk "$@"
}

# Runs the backfill or the undo with the given psql variables set first, as the runner's edited copy would.
run_script() {
  local dir=$1 script=$2
  shift 2
  { printf '%s\n' "$@"; cat "$script"; } | db "$dir"
}

cleanup() {
  db / <<SQL || true
DELETE FROM $SCHEMA_A.webpage_activity WHERE user_id IN (SELECT user_id FROM sidewalk_login.sidewalk_user WHERE starts_with(username, '$PREFIX'));
DELETE FROM $SCHEMA_B.webpage_activity WHERE user_id IN (SELECT user_id FROM sidewalk_login.sidewalk_user WHERE starts_with(username, '$PREFIX'));
DELETE FROM sidewalk_login.user_role WHERE user_id IN (SELECT user_id FROM sidewalk_login.sidewalk_user WHERE starts_with(username, '$PREFIX'));
DELETE FROM sidewalk_login.sidewalk_user WHERE starts_with(username, '$PREFIX');
SQL
  docker exec "$DB_CONTAINER" rm -rf "$WORK" || true
  local left
  left=$(db / -At -c "SELECT COUNT(*) FROM sidewalk_login.sidewalk_user WHERE starts_with(username, '$PREFIX')" || echo "?")
  echo "cleanup: fixture accounts left with prefix $PREFIX: $left"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# Each fixture's three columns, one line per account in username order.
snapshot() {
  db / -At -F'|' -c "SELECT substr(username, length('$PREFIX') + 1), registered_at, registered_city_id, last_sign_in_at
                     FROM sidewalk_login.sidewalk_user WHERE starts_with(username, '$PREFIX') ORDER BY username"
}

expect_snapshot() {
  local label=$1 want=$2 got
  got=$(snapshot)
  if [[ "$got" != "$want" ]]; then
    printf 'want:\n%s\ngot:\n%s\n' "$want" "$got" >&2
    fail "$label"
  fi
  echo "ok: $label"
}

echo "Seeding fixtures with prefix $PREFIX in $SCHEMA_A (A) and $SCHEMA_B (B)"
db / <<SQL
BEGIN;
INSERT INTO sidewalk_login.sidewalk_user (user_id, username, email, created_at, registered_at, registered_city_id,
                                          last_sign_in_at)
VALUES
  (gen_random_uuid()::text, '${PREFIX}a_multi', '${PREFIX}a_multi@example.test', '2020-01-01Z', NULL, NULL, NULL),
  (gen_random_uuid()::text, '${PREFIX}b_live_reg', '${PREFIX}b_live_reg@example.test', '2020-01-01Z', '2020-01-04Z',
   '$CITY_A', NULL),
  (gen_random_uuid()::text, '${PREFIX}c_newer_sign_in', '${PREFIX}c_newer_sign_in@example.test', '2020-01-01Z', NULL,
   NULL, '2020-01-31Z'),
  (gen_random_uuid()::text, '${PREFIX}d_no_sign_up', '${PREFIX}d_no_sign_up@example.test', '2020-01-01Z', NULL, NULL,
   NULL);
INSERT INTO sidewalk_login.user_role (user_id, role)
SELECT user_id, 'Registered' FROM sidewalk_login.sidewalk_user WHERE starts_with(username, '$PREFIX');

CREATE TEMP TABLE fixture_rows (who TEXT, city TEXT, activity TEXT, at TIMESTAMPTZ);
INSERT INTO fixture_rows VALUES
  -- Signed up in both cities, B first. The rejected sign-up is earlier still and the failed sign-in later still, and
  -- neither may count.
  ('a_multi', 'A', 'SignUp', '2020-01-03Z'),
  ('a_multi', 'B', 'SignUp', '2020-01-02Z'),
  ('a_multi', 'A', 'SignIn', '2020-01-11Z'),
  ('a_multi', 'B', 'SignInSuccess_Email="x@example.test"', '2020-01-06Z'),
  ('a_multi', 'A', 'SignUp_Rejected_AlreadySignedIn', '2020-01-01 12:00Z'),
  ('a_multi', 'A', 'SignInFailed_Email="x@example.test"_Reason="invalid credentials"', '2020-01-21Z'),
  -- The app already recorded a registration, which must stay.
  ('b_live_reg', 'B', 'SignUp', '2020-01-02Z'),
  ('b_live_reg', 'A', 'SignIn', '2020-01-05Z'),
  -- The app already recorded a later sign-in, which must stay.
  ('c_newer_sign_in', 'A', 'SignUp', '2020-01-02Z'),
  ('c_newer_sign_in', 'B', 'SignIn', '2020-01-07Z'),
  -- No sign-up logged anywhere: no registration, but the sign-in counts.
  ('d_no_sign_up', 'A', 'SignInSuccess_Email="x@example.test"', '2020-01-08Z');

INSERT INTO $SCHEMA_A.webpage_activity (user_id, activity, timestamp, ip_address)
SELECT sidewalk_user.user_id, fixture_rows.activity, fixture_rows.at, '127.0.0.1'
FROM fixture_rows
INNER JOIN sidewalk_login.sidewalk_user ON sidewalk_user.username = '$PREFIX' || fixture_rows.who
WHERE fixture_rows.city = 'A';
INSERT INTO $SCHEMA_B.webpage_activity (user_id, activity, timestamp, ip_address)
SELECT sidewalk_user.user_id, fixture_rows.activity, fixture_rows.at, '127.0.0.1'
FROM fixture_rows
INNER JOIN sidewalk_login.sidewalk_user ON sidewalk_user.username = '$PREFIX' || fixture_rows.who
WHERE fixture_rows.city = 'B';
COMMIT;
SQL

SEEDED="a_multi|||
b_live_reg|2020-01-04 00:00:00+00|$CITY_A|
c_newer_sign_in|||2020-01-31 00:00:00+00
d_no_sign_up|||"
expect_snapshot "fixtures seeded" "$SEEDED"

echo
echo "== 1. Dry run"
run_script "$WORK/dry" "$BACKFILL" "\\set username_prefix $PREFIX"
expect_snapshot "dry run wrote nothing" "$SEEDED"
if docker exec "$DB_CONTAINER" test -e "$WORK/dry/6196-backfill-applied.csv"; then
  fail "dry run wrote an undo file"
fi
echo "ok: dry run wrote no undo file"

echo
echo "== 2. Apply"
run_script "$WORK/run1" "$BACKFILL" "\\set username_prefix $PREFIX" "\\set apply 1"
expect_snapshot "apply filled each fixture" "a_multi|2020-01-02 00:00:00+00|$CITY_B|2020-01-11 00:00:00+00
b_live_reg|2020-01-04 00:00:00+00|$CITY_A|2020-01-05 00:00:00+00
c_newer_sign_in|2020-01-02 00:00:00+00|$CITY_A|2020-01-31 00:00:00+00
d_no_sign_up|||2020-01-08 00:00:00+00"
APPLIED_ROWS=$(docker exec "$DB_CONTAINER" sh -c "tail -n +2 '$WORK/run1/6196-backfill-applied.csv' | wc -l" | tr -d ' ')
# Registered: a_multi and c_newer_sign_in. Sign-in: a_multi, b_live_reg and d_no_sign_up.
[[ "$APPLIED_ROWS" == "5" ]] || fail "undo file lists $APPLIED_ROWS rows, want 5"
echo "ok: undo file lists the 5 changed rows"
AFTER_APPLY=$(snapshot)

echo
echo "== 3. Apply again"
run_script "$WORK/run2" "$BACKFILL" "\\set username_prefix $PREFIX" "\\set apply 1"
expect_snapshot "second apply changed nothing" "$AFTER_APPLY"
AGAIN_ROWS=$(docker exec "$DB_CONTAINER" sh -c "tail -n +2 '$WORK/run2/6196-backfill-applied.csv' | wc -l" | tr -d ' ')
[[ "$AGAIN_ROWS" == "0" ]] || fail "second apply's undo file lists $AGAIN_ROWS rows, want 0"
echo "ok: second apply's undo file is empty"

echo
echo "== 4. Undo from the first apply's file"
run_script "$WORK/run1" "$UNDO" "\\set apply 1"
expect_snapshot "undo put every fixture back as seeded" "$SEEDED"

echo
echo "PASS: 6196 backfill check"
