# --- !Ups
INSERT INTO version VALUES ('11.23.0', now(), 'How many validations/labels come from AI is now shown on every page.');

# --- !Downs
DELETE FROM version WHERE version_id = '11.23.0';
