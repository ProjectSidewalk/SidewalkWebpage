# --- !Ups
-- Finds the opens of one label's card, counted on every load of its share page (#6260). WebpageActivityTable's
-- cardOpenLabelId must stay the same expression, or Postgres won't use this index.
-- The id stays text and is capped at 10 digits because any visitor can log any text, and a value that failed to cast
-- or was too long to index would make the insert fail.
CREATE INDEX webpage_activity_card_open_label_id_idx
  ON webpage_activity ((substring(activity FROM '^LabelDetail_Show_labelId=([0-9]{1,10})_source=')))
  WHERE substring(activity FROM '^LabelDetail_Show_labelId=([0-9]{1,10})_source=') IS NOT NULL;

# --- !Downs
DROP INDEX webpage_activity_card_open_label_id_idx;
