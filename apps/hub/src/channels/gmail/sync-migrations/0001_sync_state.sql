CREATE TABLE gmail_sync_state (
 account_id TEXT PRIMARY KEY NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
 user_id TEXT NOT NULL CHECK(length(CAST(user_id AS BLOB))=26),
 generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
 history_id TEXT CHECK(history_id IS NULL OR
  (length(CAST(history_id AS BLOB)) BETWEEN 1 AND 20 AND history_id NOT GLOB '*[^0-9]*' AND
   (history_id='0' OR history_id NOT GLOB '0*'))),
 synced_at INTEGER CHECK(synced_at IS NULL OR synced_at BETWEEN 0 AND 9007199254740991),
 stop_code TEXT CHECK(stop_code IS NULL OR
  (length(CAST(stop_code AS BLOB)) BETWEEN 1 AND 32 AND stop_code NOT GLOB '*[^A-Z_]*')),
 CHECK((history_id IS NULL)=(synced_at IS NULL))
) STRICT;
