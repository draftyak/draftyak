CREATE TABLE gmail_prefetch (
 message_id TEXT PRIMARY KEY NOT NULL CHECK(length(CAST(message_id AS BLOB))=26),
 account_id TEXT NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
 generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
 internal_date INTEGER NOT NULL CHECK(internal_date BETWEEN 0 AND 9007199254740991),
 attempts INTEGER NOT NULL CHECK(attempts BETWEEN 0 AND 100),
 next_at INTEGER CHECK(next_at BETWEEN 0 AND 9007199254740991)
) STRICT;
CREATE INDEX gmail_prefetch_account ON gmail_prefetch(account_id,internal_date,message_id);
