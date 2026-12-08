# --- !Ups
-- #5533: what a public API call says about who made it, so use from outside can be told apart from our own pages
-- and from crawlers. Only API request rows fill these. Every other row, and every API row from before this, is NULL.
--
-- fetch_site and fetch_mode are the Sec-Fetch-Site and Sec-Fetch-Mode request headers. A browser sets them itself on
-- every request and a page's script cannot change them. A script, curl, and most crawlers normally send neither.
CREATE TYPE fetch_site AS ENUM ('same-origin', 'same-site', 'cross-site', 'none');
CREATE TYPE fetch_mode AS ENUM ('cors', 'navigate', 'no-cors', 'same-origin', 'websocket');

-- The length limits match what the app trims to. Checking them reads the table once, 0.1 s on Chicago's 1.3M rows.
ALTER TABLE webpage_activity
  ADD COLUMN user_agent TEXT CHECK (char_length(user_agent) <= 512),
  ADD COLUMN fetch_site fetch_site,
  ADD COLUMN fetch_mode fetch_mode,
  ADD COLUMN origin_host TEXT CHECK (char_length(origin_host) <= 253);

# --- !Downs
-- partial-downs: dropping the columns loses the caller details logged since the Ups ran, and nothing can rebuild them.
ALTER TABLE webpage_activity
  DROP COLUMN origin_host,
  DROP COLUMN fetch_mode,
  DROP COLUMN fetch_site,
  DROP COLUMN user_agent;

DROP TYPE fetch_mode;
DROP TYPE fetch_site;
