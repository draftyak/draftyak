-- The addresses and long numbers in a mail's cleaned text, to find what a draft took from another
-- conversation. They outlive the text itself, which goes whenever the message has to be read again.
CREATE TABLE content_message_tokens (
  message_id TEXT NOT NULL REFERENCES content_messages(id) ON DELETE CASCADE,
  token TEXT NOT NULL CHECK(length(token) BETWEEN 1 AND 320),
  PRIMARY KEY(message_id,token)
) STRICT, WITHOUT ROWID;
CREATE INDEX content_message_tokens_token ON content_message_tokens(token);
-- What the messages stored so far hold is unknown until they are read again.
INSERT INTO content_message_tokens(message_id,token) SELECT id,'?' FROM content_messages;
