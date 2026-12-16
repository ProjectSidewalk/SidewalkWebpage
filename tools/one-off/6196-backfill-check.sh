#!/usr/bin/env bash
#
#     bash tools/one-off/6196-backfill-check.sh
#     CITY_A=<city id> CITY_B=<city id> bash tools/one-off/6196-backfill-check.sh <schema-a> <schema-b>
#
# Checks tools/one-off/6196-backfill-user-registration.sql and 6196-undo-backfill.sql against the LOCAL dev database
# (#6196). Never point it anywhere else: it writes fixture accounts.
#
# It seeds a handful of accounts whose usernames share a random prefix, with log rows in two city schemas (default
# sidewalk_seattle and sidewalk_tucson; both must be in the backfill's city list, and naming others means naming their
# city ids too), then:
#   1. dry run: nothing may change and no undo file may appear;
#   2. apply with one of the two schemas missing from the city list: it must refuse, exit non-zero and write nothing;
#   3. apply in a directory psql can't write to: it must exit non-zero and commit nothing;
#   4. apply: each fixture must end up with its earliest SignUp's date and city, its latest sign-up or real sign-in,
#      and any newer value the app had already written, and an anonymous account with nothing;
#   5. apply again in the same directory: nothing may change, and the first apply's undo file must survive whole;
#   6. after the "app" changes two fixtures, undo from the first apply's file: every other fixture must be back as
#      seeded, including an earlier sign-in date, and the two changed values must be left alone.
# The backfill runs with username_prefix set to the fixtures' prefix, so no other account is touched. The fixtures and
# the scratch directory are removed on exit, pass or fail, and the script confirms none are left.
#
# Runs psql in the db container (the web container has none), as the container's postgres OS user so that file
# permissions apply to it. Exits non-zero on any mismatch.

set -euo pipefail

DB_CONTAINER=${DB_CONTAINER:-projectsidewalk-db}
if [[ $# -gt 0 && ( -z "${CITY_A:-}" || -z "${CITY_B:-}" ) ]]; then
  echo "error: naming schemas means naming their city ids too: CITY_A=<id> CITY_B=<id> $0 $*" >&2
  exit 2
fi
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
WORK=""

for name in "$SCHEMA_A" "$SCHEMA_B" "$DB_ROLE"; do
  [[ "$name" =~ ^[a-z0-9_]+$ ]] || {
    echo "error: '$name' is not a plain schema/role name" >&2
    exit 2
  }
done
for id in "$CITY_A" "$CITY_B"; do
  [[ "$id" =~ ^[a-z0-9-]+$ ]] || {
    echo "error: '$id' is not a plain city id" >&2
    exit 2
  }
done

# psql in the db container, in UTC so the printed dates compare as text. $1 is the directory to run in.
db() {
  local dir=$1
  shift
  docker exec -i -u postgres -e PGTZ=UTC -w "$dir" "$DB_CONTAINER" \
    psql -X -q -v ON_ERROR_STOP=1 -U "$DB_ROLE" -d sidewalk "$@"
}

# Runs the backfill or the undo with the given psql variables set first, as the runner's edited copy would.
run_script() {
  local dir=$1 script=$2
  shift 2
  { printf '%s\n' "$@"; cat "$script"; } | db "$dir"
}

cleanup() {
  db / <<SQL || true
DELETE FROM $SCHEMA_A.webpage_activity WHERE user_id IN (SELECT user_id FROM sidewalk_login.sidewalk_user WHERE left(username, length('$PREFIX')) = '$PREFIX');
DELETE FROM $SCHEMA_B.webpage_activity WHERE user_id IN (SELECT user_id FROM sidewalk_login.sidewalk_user WHERE left(username, length('$PREFIX')) = '$PREFIX');
DELETE FROM sidewalk_login.user_role WHERE user_id IN (SELECT user_id FROM sidewalk_login.sidewalk_user WHERE left(username, length('$PREFIX')) = '$PREFIX');
DELETE FROM sidewalk_login.sidewalk_user WHERE left(username, length('$PREFIX')) = '$PREFIX';
SQL
  if [[ -n "$WORK" ]]; then
    docker exec "$DB_CONTAINER" rm -rf "$WORK" || true
  fi
  local left
  left=$(db / -At -c "SELECT COUNT(*) FROM sidewalk_login.sidewalk_user WHERE left(username, length('$PREFIX')) = '$PREFIX'" ||
    echo "?")
  echo "cleanup: fixture accounts left with prefix $PREFIX: $left"
}
trap cleanup EXIT

WORK=$(docker exec -u postgres "$DB_CONTAINER" mktemp -d /tmp/6196-check.XXXXXX)
docker exec -u postgres "$DB_CONTAINER" mkdir "$WORK/run" "$WORK/dry" "$WORK/unmapped" "$WORK/readonly"
docker exec -u postgres "$DB_CONTAINER" chmod 555 "$WORK/readonly"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# Each fixture's three columns, one line per account in username order.
snapshot() {
  db / -At -F'|' -c "SELECT substr(username, length('$PREFIX') + 1), registered_at, registered_city_id, last_sign_in_at
                     FROM sidewalk_login.sidewalk_user WHERE left(username, length('$PREFIX')) = '$PREFIX'
                     ORDER BY username"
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

# The undo files in a directory, one name per line.
undo_files() {
  docker exec "$DB_CONTAINER" sh -c "cd '$1' && ls 6196-backfill-applied-*.csv 2>/dev/null || true"
}

expect_no_undo_file() {
  [[ -z "$(undo_files "$1")" ]] || fail "$2 wrote an undo file"
  echo "ok: $2 wrote no undo file"
}

# The data rows in one undo file, after checking it exists.
undo_rows() {
  docker exec "$DB_CONTAINER" test -f "$1" || fail "no undo file at $1"
  docker exec "$DB_CONTAINER" sh -c "tail -n +2 '$1' | wc -l" | tr -d ' '
}

echo "Seeding fixtures with prefix $PREFIX in $SCHEMA_A (A) and $SCHEMA_B (B)"
db / <<SQL
BEGIN;
CREATE TEMP TABLE fixture_users (who TEXT, role TEXT, registered_at TIMESTAMPTZ, registered_city_id TEXT,
                                 last_sign_in_at TIMESTAMPTZ);
INSERT INTO fixture_users VALUES
  ('a_multi', 'Registered', NULL, NULL, NULL),
  ('b_live_reg', 'Registered', '2020-01-04Z', '$CITY_A', NULL),
  ('c_newer_sign_in', 'Registered', NULL, NULL, '2020-01-31Z'),
  ('d_no_sign_up', 'Registered', NULL, NULL, NULL),
  ('e_sign_up_only', 'Registered', NULL, NULL, NULL),
  ('f_older_sign_in', 'Registered', NULL, NULL, '2020-01-03Z'),
  ('g_anonymous', 'Anonymous', NULL, NULL, NULL);
INSERT INTO sidewalk_login.sidewalk_user (user_id, username, email, created_at, registered_at, registered_city_id,
                                          last_sign_in_at)
SELECT gen_random_uuid()::text, '$PREFIX' || who, '$PREFIX' || who || '@example.test', '2020-01-01Z', registered_at,
       registered_city_id, last_sign_in_at
FROM fixture_users;
INSERT INTO sidewalk_login.user_role (user_id, role)
SELECT sidewalk_user.user_id, fixture_users.role::role
FROM fixture_users
INNER JOIN sidewalk_login.sidewalk_user ON sidewalk_user.username = '$PREFIX' || fixture_users.who;

CREATE TEMP TABLE fixture_rows (who TEXT, city TEXT, activity TEXT, at TIMESTAMPTZ);
INSERT INTO fixture_rows VALUES
  -- Signed up in both cities, B first, and again in B later, so the earliest has to win within a city and across
  -- them. Signed in twice in A, so the latest has to win within a city too. The rejected sign-up is earlier still and
  -- the failed sign-in later still, and neither may count.
  ('a_multi', 'A', 'SignUp', '2020-01-03Z'),
  ('a_multi', 'B', 'SignUp', '2020-01-02Z'),
  ('a_multi', 'B', 'SignUp', '2020-01-09Z'),
  ('a_multi', 'A', 'SignIn', '2020-01-04Z'),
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
  ('d_no_sign_up', 'A', 'SignInSuccess_Email="x@example.test"', '2020-01-08Z'),
  -- A sign-up with no sign-in row: signing up signed them in.
  ('e_sign_up_only', 'A', 'SignUp', '2020-01-09Z'),
  -- An earlier sign-in already recorded: it moves, and the undo must bring that date back, not NULL.
  ('f_older_sign_in', 'A', 'SignIn', '2020-01-10Z'),
  -- An anonymous account gets nothing, whatever its log says.
  ('g_anonymous', 'A', 'SignUp', '2020-01-02Z'),
  ('g_anonymous', 'A', 'SignIn', '2020-01-05Z');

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
d_no_sign_up|||
e_sign_up_only|||
f_older_sign_in|||2020-01-03 00:00:00+00
g_anonymous|||"
expect_snapshot "fixtures seeded" "$SEEDED"

echo
echo "== 1. Dry run"
run_script "$WORK/dry" "$BACKFILL" "\\set username_prefix $PREFIX"
expect_snapshot "dry run wrote nothing" "$SEEDED"
expect_no_undo_file "$WORK/dry" "dry run"

echo
echo "== 2. Apply with $SCHEMA_B missing from the city list"
unmapped_copy() { sed "s/('$SCHEMA_B', '$CITY_B'),//" "$BACKFILL"; }
if grep -q "'$SCHEMA_B'" < <(unmapped_copy); then
  fail "could not take $SCHEMA_B out of the city list"
fi
set +e
run_script "$WORK/unmapped" <(unmapped_copy) "\\set username_prefix $PREFIX" "\\set apply 1" 2>&1 | tail -3
status=${PIPESTATUS[0]}
set -e
[[ "$status" != "0" ]] || fail "apply with an unmapped schema exited 0"
echo "ok: apply with an unmapped schema refused (exit $status)"
expect_snapshot "the refused apply wrote nothing" "$SEEDED"
expect_no_undo_file "$WORK/unmapped" "the refused apply"

echo
echo "== 3. Apply where the undo file can't be written"
set +e
run_script "$WORK/readonly" "$BACKFILL" "\\set username_prefix $PREFIX" "\\set apply 1" 2>&1 | tail -2
status=${PIPESTATUS[0]}
set -e
[[ "$status" != "0" ]] || fail "apply with no undo file exited 0"
echo "ok: apply with no undo file failed (exit $status)"
expect_snapshot "the failed apply committed nothing" "$SEEDED"

echo
echo "== 4. Apply"
run_script "$WORK/run" "$BACKFILL" "\\set username_prefix $PREFIX" "\\set apply 1"
APPLIED="a_multi|2020-01-02 00:00:00+00|$CITY_B|2020-01-11 00:00:00+00
b_live_reg|2020-01-04 00:00:00+00|$CITY_A|2020-01-05 00:00:00+00
c_newer_sign_in|2020-01-02 00:00:00+00|$CITY_A|2020-01-31 00:00:00+00
d_no_sign_up|||2020-01-08 00:00:00+00
e_sign_up_only|2020-01-09 00:00:00+00|$CITY_A|2020-01-09 00:00:00+00
f_older_sign_in|||2020-01-10 00:00:00+00
g_anonymous|||"
expect_snapshot "apply filled each fixture" "$APPLIED"
FILES=$(undo_files "$WORK/run")
[[ $(wc -l <<<"$FILES") -eq 1 && -n "$FILES" ]] || fail "want one undo file, found: $FILES"
UNDO_FILE=$FILES
# Registered: a, c, e. Sign-in: a, b, d, e, f.
ROWS=$(undo_rows "$WORK/run/$UNDO_FILE")
[[ "$ROWS" == "8" ]] || fail "undo file lists $ROWS rows, want 8"
echo "ok: undo file $UNDO_FILE lists the 8 changed rows"

echo
echo "== 5. Apply again in the same directory"
sleep 1 # A new file would get a new name, never this one's.
run_script "$WORK/run" "$BACKFILL" "\\set username_prefix $PREFIX" "\\set apply 1"
expect_snapshot "second apply changed nothing" "$APPLIED"
[[ "$(undo_files "$WORK/run")" == "$UNDO_FILE" ]] || fail "second apply left: $(undo_files "$WORK/run")"
ROWS=$(undo_rows "$WORK/run/$UNDO_FILE")
[[ "$ROWS" == "8" ]] || fail "after the second apply the first undo file lists $ROWS rows, want 8"
echo "ok: second apply wrote no file and left the first one whole"

echo
echo "== 6. Undo, after the app has changed two fixtures since"
db / -c "UPDATE sidewalk_login.sidewalk_user SET last_sign_in_at = '2020-02-01Z'
         WHERE username = '${PREFIX}a_multi';
         UPDATE sidewalk_login.sidewalk_user SET registered_at = '2020-01-15Z'
         WHERE username = '${PREFIX}c_newer_sign_in';"
run_script "$WORK/run" "$UNDO" "\\set applied_csv $UNDO_FILE" "\\set apply 1"
expect_snapshot "undo restored every row it wrote except the two changed since" "a_multi|||2020-02-01 00:00:00+00
b_live_reg|2020-01-04 00:00:00+00|$CITY_A|
c_newer_sign_in|2020-01-15 00:00:00+00|$CITY_A|2020-01-31 00:00:00+00
d_no_sign_up|||
e_sign_up_only|||
f_older_sign_in|||2020-01-03 00:00:00+00
g_anonymous|||"

echo
echo "PASS: 6196 backfill check"
