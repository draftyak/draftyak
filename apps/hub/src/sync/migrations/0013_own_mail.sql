-- The mail that an account sent itself, as far as the hub has evidence for it: the receipt of its
-- own proven send, or the provider's SENT label in the answer that brought the mail's bytes. A mail
-- without a row counts as received, whatever its labels or its From line say.
CREATE TABLE content_own_mail (
  account_id TEXT NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
  provider_id TEXT NOT NULL CHECK(length(CAST(provider_id AS BLOB)) BETWEEN 1 AND 256),
  kind TEXT NOT NULL CHECK(kind IN ('verified-send','provider-sent')),
  -- The send attempt, or the SHA-256 of the bytes.
  proof TEXT NOT NULL CHECK(length(CAST(proof AS BLOB))=CASE kind WHEN 'verified-send' THEN 26 ELSE 64 END),
  message_id TEXT CHECK(length(CAST(message_id AS BLOB)) BETWEEN 3 AND 250),
  PRIMARY KEY(account_id,provider_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX content_own_mail_sends ON content_own_mail(proof) WHERE kind='verified-send';
