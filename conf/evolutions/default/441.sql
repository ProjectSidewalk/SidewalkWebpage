# --- !Ups
INSERT INTO version VALUES ('11.24.0', now(), 'Label Map has a new Progress view, and AccessScore neighborhoods open in a side panel.');

# --- !Downs
DELETE FROM version WHERE version_id = '11.24.0';
