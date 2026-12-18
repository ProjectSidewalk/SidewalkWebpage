# --- !Ups
-- Evens out what only some cities had (#6229).

-- Seattle, DC and Beringen have these two, made by hand. Without them, finding one user's missions or one mission's
-- labels reads the whole table.
CREATE INDEX IF NOT EXISTS mission_user_id_idx ON mission (user_id);
CREATE INDEX IF NOT EXISTS label_mission_id_idx ON label (mission_id);

-- Hand-made in the same cities. mission_end changes on every progress save, so each save must write a new entry in
-- every index on the table, for an index only the nightly stats refresh reads.
DROP INDEX IF EXISTS mission_time_end_idx;

-- Left from before logins moved to sidewalk_login. Nothing uses them, but a new city inherits them from its donor.
DROP SEQUENCE IF EXISTS user_login_info_id_seq;
DROP SEQUENCE IF EXISTS user_password_info_id_seq;

-- Last, because adding it locks the shared user table until this city's evolutions commit.
ALTER TABLE story
  ADD CONSTRAINT story_moderated_by_fkey FOREIGN KEY (moderated_by) REFERENCES sidewalk_login.sidewalk_user (user_id);

# --- !Downs
-- partial-downs: mission_time_end_idx and the two sequences were hand-made leftovers in some cities, not put back.
ALTER TABLE story DROP CONSTRAINT story_moderated_by_fkey;
DROP INDEX label_mission_id_idx;
DROP INDEX mission_user_id_idx;
