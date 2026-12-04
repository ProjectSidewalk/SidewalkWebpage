# --- !Ups
INSERT INTO version VALUES ('11.22.0', now(), 'New City Reports page (Beta) in the Tools menu.');

# --- !Downs
DELETE FROM version WHERE version_id = '11.22.0';
