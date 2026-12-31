-- The addresses and long numbers in a mail's cleaned text, to find what a draft took from another
-- conversation. They outlive the text itself, which goes whenever the message has to be read again.
-- A message has at most 64 rows: with more tokens than that, each row lists some of them in held.
CREATE TABLE content_message_tokens (
  token TEXT NOT NULL CHECK(length(token) BETWEEN 1 AND 320),
  message_id TEXT NOT NULL REFERENCES content_messages(id) ON DELETE CASCADE,
  held TEXT CHECK(held IS NULL OR token GLOB '#[0-9]*'),
  PRIMARY KEY(token,message_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX content_message_tokens_message ON content_message_tokens(message_id);
-- What the messages stored so far hold is unknown until they are read again.
INSERT INTO content_message_tokens(token,message_id) SELECT '?',id FROM content_messages;
