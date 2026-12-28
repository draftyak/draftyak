-- The stored bytes of a message, from which it can be parsed again once its text was removed.
ALTER TABLE main.content_messages
ADD COLUMN raw_ref TEXT
CHECK(raw_ref IS NULL OR
  (length(raw_ref)=26 AND length(CAST(raw_ref AS BLOB))=26
   AND raw_ref GLOB '[0-7]*' AND raw_ref NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'));
CREATE INDEX content_messages_raw ON content_messages(account_id,raw_ref) WHERE raw_ref IS NOT NULL;

-- A mail's labels change whenever it is read, archived or starred. Its text doesn't depend on them.
-- With another size, the stored bytes may no longer be the mail either.
DROP TRIGGER content_parsed_invalidate_update;
CREATE TRIGGER content_parsed_invalidate_update
AFTER UPDATE ON content_messages
WHEN NEW.id IS NOT OLD.id
  OR NEW.user_id IS NOT OLD.user_id
  OR NEW.account_id IS NOT OLD.account_id
  OR NEW.generation IS NOT OLD.generation
  OR NEW.provider_id IS NOT OLD.provider_id
  OR NEW.conversation_id IS NOT OLD.conversation_id
  OR NEW.internal_date IS NOT OLD.internal_date
  OR NEW.size_bytes IS NOT OLD.size_bytes
  OR NEW.received_at IS NOT OLD.received_at
  OR NEW.ingress_source_id IS NOT OLD.ingress_source_id
  OR NEW.state IS NOT OLD.state
  OR NEW.direction IS NOT OLD.direction
BEGIN
  DELETE FROM content_parsed_messages WHERE message_id=OLD.id;
  UPDATE content_messages SET raw_ref=NULL WHERE id=NEW.id AND NEW.size_bytes IS NOT OLD.size_bytes;
END;
UPDATE main.content_messages
SET raw_ref=(SELECT p.raw_ref FROM main.content_parsed_messages AS p
  WHERE p.message_id=content_messages.id)
WHERE id IN (SELECT message_id FROM main.content_parsed_messages);

-- The digest of a text stored before this file also covers the labels of that time. SQLite can't
-- compute a SHA-256 again, so the row keeps those labels for the comparison.
ALTER TABLE main.content_parsed_messages
ADD COLUMN digest_labels TEXT
CHECK(digest_labels IS NULL OR length(CAST(digest_labels AS BLOB))<=131841);
UPDATE main.content_parsed_messages
SET digest_labels=(SELECT m.label_json FROM main.content_messages AS m WHERE m.id=message_id);

-- These walked through every character of a text in SQL. The hub refuses malformed text before it
-- writes, and the column keeps its length limits.
DROP TRIGGER content_parsed_body_bi;
DROP TRIGGER content_parsed_body_bu;
