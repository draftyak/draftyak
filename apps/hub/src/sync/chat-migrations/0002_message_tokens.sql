-- The addresses and long numbers in a chat message, to find what a draft took from another thread.
CREATE TABLE chatcontent_message_tokens (
  message_id TEXT NOT NULL REFERENCES chatcontent_messages(id) ON DELETE CASCADE,
  token TEXT NOT NULL CHECK(length(token) BETWEEN 1 AND 320),
  PRIMARY KEY(message_id,token)
) STRICT, WITHOUT ROWID;
CREATE INDEX chatcontent_message_tokens_token ON chatcontent_message_tokens(token);
-- What the messages stored so far hold is unknown until they are stored again.
INSERT INTO chatcontent_message_tokens(message_id,token)
SELECT id,'?' FROM chatcontent_messages WHERE deleted=0;
