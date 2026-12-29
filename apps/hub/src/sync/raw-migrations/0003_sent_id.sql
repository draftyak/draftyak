-- The provider's id of a mail that it files as sent, as the answer said that brought these bytes.
-- Bytes of any other mail have none, and neither have those stored before this file.
ALTER TABLE main.rawcontent_objects
ADD COLUMN sent_id TEXT
CHECK(sent_id IS NULL OR
  (length(CAST(sent_id AS BLOB)) BETWEEN 1 AND 256 AND sent_id NOT GLOB '*[^!-~]*'));
