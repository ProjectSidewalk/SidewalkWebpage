# --- !Ups
-- How often each label has been viewed, kept as a count so a page can show it with one lookup (#6260).
-- page_load_count is requests for the label's share page, crawlers and link previews included.
CREATE TABLE label_view_count (
  label_id INT PRIMARY KEY REFERENCES label (label_id),
  view_count INT NOT NULL DEFAULT 0 CHECK (view_count >= 0),
  page_load_count INT NOT NULL DEFAULT 0 CHECK (page_load_count >= 0)
);
ALTER TABLE label_view_count OWNER TO sidewalk;

-- Who has been counted: an IP address adds at most one view to a label per day, which this key enforces.
CREATE TABLE label_view (
  label_id INT NOT NULL REFERENCES label (label_id),
  ip_address INET NOT NULL,
  view_date DATE NOT NULL DEFAULT CURRENT_DATE,
  PRIMARY KEY (label_id, ip_address, view_date)
);
ALTER TABLE label_view OWNER TO sidewalk;

-- Start from what the activity log already holds: card opens since October 2026, and every share page load.
-- The LIKEs are only for speed: the log has over a million rows in a big city, and the regex is slow to rule one out.
INSERT INTO label_view (label_id, ip_address, view_date)
SELECT DISTINCT label.label_id, webpage_activity.ip_address, webpage_activity.timestamp::date
FROM webpage_activity
INNER JOIN label
  ON label.label_id = substring(webpage_activity.activity FROM '^LabelDetail_Show_labelId=([0-9]{1,9})_source=')::int
WHERE webpage_activity.activity LIKE 'LabelDetail\_Show\_labelId=%';

INSERT INTO label_view_count (label_id, view_count)
SELECT label_id, COUNT(*)
FROM label_view
GROUP BY label_id;

INSERT INTO label_view_count (label_id, page_load_count)
SELECT label.label_id, COUNT(*)
FROM webpage_activity
INNER JOIN label
  ON label.label_id = substring(webpage_activity.activity FROM '^Visit_SharedLabel=([0-9]{1,9})(?:_storyId=.*)?$')::int
WHERE webpage_activity.activity LIKE 'Visit\_SharedLabel=%'
GROUP BY label.label_id
ON CONFLICT (label_id) DO UPDATE SET page_load_count = EXCLUDED.page_load_count;

# --- !Downs
-- partial-downs: re-running the Ups rebuilds the counts from webpage_activity, which may hold rows they left out.
DROP TABLE label_view;
DROP TABLE label_view_count;
