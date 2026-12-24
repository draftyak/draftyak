-- The addresses and long numbers in a chat message, to find what a draft took from another thread.
-- A message has at most 64 rows: with more tokens than that, each row lists some of them in held.
CREATE TABLE chatcontent_message_tokens (
  token TEXT NOT NULL CHECK(length(token) BETWEEN 1 AND 320),
  message_id TEXT NOT NULL REFERENCES chatcontent_messages(id) ON DELETE CASCADE,
  held TEXT CHECK(held IS NULL OR token GLOB '#[0-9]*'),
  PRIMARY KEY(token,message_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX chatcontent_message_tokens_message ON chatcontent_message_tokens(message_id);
-- What the messages stored so far hold is unknown until they are stored again.
INSERT INTO chatcontent_message_tokens(token,message_id)
SELECT '?',id FROM chatcontent_messages WHERE deleted=0;
