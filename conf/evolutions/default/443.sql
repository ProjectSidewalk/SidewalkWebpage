# --- !Ups
CREATE TABLE IF NOT EXISTS sidewalk_login.banner_message (
  banner_id SERIAL PRIMARY KEY,
  city_id VARCHAR,
  message TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  landing_only BOOLEAN NOT NULL DEFAULT TRUE,
  link_url VARCHAR,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by VARCHAR NOT NULL REFERENCES sidewalk_login.sidewalk_user (user_id),
  updated_by VARCHAR NOT NULL REFERENCES sidewalk_login.sidewalk_user (user_id),
  CONSTRAINT banner_message_message_trim_check CHECK (NOT enabled OR btrim(message) <> ''),
  CONSTRAINT banner_message_message_length_check CHECK (char_length(message) <= 2000),
  CONSTRAINT banner_message_link_check CHECK (
    link_url IS NULL OR (char_length(link_url) <= 500 AND link_url ~ '^https?://[^[:space:]]+$')
  ),
  CONSTRAINT banner_message_city_link_check CHECK (
    (city_id IS NULL) OR (city_id <> '')
  )
);

ALTER TABLE sidewalk_login.banner_message OWNER TO sidewalk;

CREATE UNIQUE INDEX IF NOT EXISTS banner_message_global_scope_unique
  ON sidewalk_login.banner_message ((city_id IS NULL))
  WHERE city_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS banner_message_city_scope_unique
  ON sidewalk_login.banner_message (city_id)
  WHERE city_id IS NOT NULL;

# --- !Downs
DROP TABLE IF EXISTS sidewalk_login.banner_message;
