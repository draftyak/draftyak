-- What the lists still show of a mail once its text was removed: its sender, recipients, subject and
-- attachments, as the hub read them. A mail that the hub never read has none.
ALTER TABLE main.content_messages
ADD COLUMN head_json TEXT
CHECK(head_json IS NULL OR length(CAST(head_json AS BLOB)) BETWEEN 2 AND 32768);

-- The lists go through a mailbox and through a conversation by date, and read no more than a page.
CREATE INDEX content_messages_recent
ON content_messages(account_id,generation,internal_date,conversation_id);
DROP INDEX content_messages_conversation;
CREATE INDEX content_messages_conversation
ON content_messages(conversation_id,account_id,generation,internal_date,id);

-- With another size, what was read from the old bytes may no longer be the mail's.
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
  UPDATE content_messages SET raw_ref=NULL,head_json=NULL
  WHERE id=NEW.id AND NEW.size_bytes IS NOT OLD.size_bytes;
END;
