# --- !Ups
-- Crosswalk's 'broken surface', 'uneven surface' and 'bumpy' tags become one tag, 'bumpy/cracked surface' (#4082):
-- neither labelers nor the AI tagger could tell the three apart. Tags are stored by name, so every Crosswalk label is
-- rewritten. The history tables are left as they are. SurfaceProblem's 'bumpy' is another tag row.

-- A label with two or three of the old tags gets the new one once, where the first of them was.
UPDATE label
SET tags = ARRAY(
  SELECT merged.tag
  FROM (
    SELECT CASE WHEN old_tag.tag IN ('broken surface', 'uneven surface', 'bumpy') THEN 'bumpy/cracked surface'
                ELSE old_tag.tag END AS tag,
           MIN(old_tag.position) AS position
    FROM UNNEST(label.tags) WITH ORDINALITY AS old_tag(tag, position)
    GROUP BY 1
  ) AS merged
  ORDER BY merged.position
)
WHERE label.label_type = 'Crosswalk'
  AND label.tags && ARRAY['broken surface', 'uneven surface', 'bumpy'];

UPDATE tag SET tag = 'bumpy/cracked surface' WHERE label_type = 'Crosswalk' AND tag = 'broken surface';
DELETE FROM tag WHERE label_type = 'Crosswalk' AND tag IN ('uneven surface', 'bumpy');

UPDATE config
SET excluded_tags = REPLACE(excluded_tags::text, '"broken surface"', '"bumpy/cracked surface"')::jsonb
WHERE excluded_tags @> '[{"label_type": "Crosswalk", "tag": "broken surface"}]';

# --- !Downs
-- Which of the three tags a label carried is not kept, so a merged label comes back with 'broken surface' only.
UPDATE config
SET excluded_tags = REPLACE(excluded_tags::text, '"bumpy/cracked surface"', '"broken surface"')::jsonb
WHERE excluded_tags @> '[{"label_type": "Crosswalk", "tag": "bumpy/cracked surface"}]';

UPDATE tag SET tag = 'broken surface' WHERE label_type = 'Crosswalk' AND tag = 'bumpy/cracked surface';
-- The ids are fixed because the example images and tag descriptions are filed by tag id.
INSERT INTO tag (tag_id, label_type, tag, mutually_exclusive_with)
VALUES (46, 'Crosswalk', 'uneven surface', NULL), (52, 'Crosswalk', 'bumpy', NULL);

UPDATE label SET tags = ARRAY_REPLACE(tags, 'bumpy/cracked surface', 'broken surface')
WHERE 'bumpy/cracked surface' = ANY(tags);

-- History rows written while the merged tag existed carry its name.
UPDATE label_history SET tags = ARRAY_REPLACE(tags, 'bumpy/cracked surface', 'broken surface')
WHERE 'bumpy/cracked surface' = ANY(tags);

UPDATE label_edit
SET old_tags = ARRAY_REPLACE(old_tags, 'bumpy/cracked surface', 'broken surface'),
    new_tags = ARRAY_REPLACE(new_tags, 'bumpy/cracked surface', 'broken surface')
WHERE 'bumpy/cracked surface' = ANY(old_tags) OR 'bumpy/cracked surface' = ANY(new_tags);

UPDATE voided_label_history SET tags = ARRAY_REPLACE(tags, 'bumpy/cracked surface', 'broken surface')
WHERE 'bumpy/cracked surface' = ANY(tags);

UPDATE voided_label_validation
SET old_history_tags = ARRAY_REPLACE(old_history_tags, 'bumpy/cracked surface', 'broken surface'),
    old_tags = ARRAY_REPLACE(old_tags, 'bumpy/cracked surface', 'broken surface'),
    new_tags = ARRAY_REPLACE(new_tags, 'bumpy/cracked surface', 'broken surface')
WHERE 'bumpy/cracked surface' = ANY(old_history_tags)
  OR 'bumpy/cracked surface' = ANY(old_tags)
  OR 'bumpy/cracked surface' = ANY(new_tags);
