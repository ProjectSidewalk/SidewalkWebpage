# --- !Ups
-- When an account registered, in which city, and when it last signed in with a password (#6196). Accounts that
-- registered before this get their dates from tools/one-off/6196-backfill-user-registration.sql.
-- This runs once per city on a shared table, and an ALTER takes an exclusive lock even when it has nothing to do,
-- holding up sign-ins everywhere until that city's evolutions finish. Hence the check first, with the constraint
-- inside it too, so later cities never take the lock again. The constraint is NOT VALID because validating it would
-- scan the whole table while that lock blocks every city, and every row is NULL here, so there is nothing to check.
-- The handler covers two cities starting at once and both getting past the check.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'sidewalk_login' AND table_name = 'sidewalk_user'
                   AND column_name = 'registered_at') THEN
    ALTER TABLE sidewalk_login.sidewalk_user
      ADD COLUMN IF NOT EXISTS registered_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS registered_city_id TEXT,
      ADD COLUMN IF NOT EXISTS last_sign_in_at TIMESTAMPTZ;;
    BEGIN
      ALTER TABLE sidewalk_login.sidewalk_user
        ADD CONSTRAINT sidewalk_user_registered_city_needs_date_check
        CHECK (registered_city_id IS NULL OR registered_at IS NOT NULL) NOT VALID;;
    EXCEPTION WHEN duplicate_object THEN NULL;;
    END;;
  END IF;;
END $$;

# --- !Downs
-- partial-downs: dropping the columns would lose the backfilled dates and break sign-up and sign-in in every city
-- still on this release, and older code works with them there.
