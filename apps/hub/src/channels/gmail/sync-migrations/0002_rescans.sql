CREATE TABLE gmail_rescans (
 account_id TEXT PRIMARY KEY NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
 user_id TEXT NOT NULL CHECK(length(CAST(user_id AS BLOB))=26),
 generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
 plugin_instance_id TEXT NOT NULL CHECK(length(CAST(plugin_instance_id AS BLOB))=26),
 owner_epoch INTEGER NOT NULL CHECK(owner_epoch BETWEEN 0 AND 9007199254740991),
 mode TEXT NOT NULL CHECK(mode IN ('full','read_only')),
 scan_id TEXT NOT NULL CHECK(length(CAST(scan_id AS BLOB))=26),
 since INTEGER NOT NULL CHECK(since BETWEEN 0 AND 9007199254740991),
 scanned_at INTEGER NOT NULL CHECK(scanned_at BETWEEN 0 AND 9007199254740991),
 attempts INTEGER NOT NULL CHECK(attempts BETWEEN 0 AND 100),
 next_at INTEGER NOT NULL CHECK(next_at BETWEEN 0 AND 9007199254740991),
 removed INTEGER NOT NULL CHECK(removed BETWEEN 0 AND 9007199254740991),
 kept INTEGER NOT NULL CHECK(kept BETWEEN 0 AND 9007199254740991),
 completed_at INTEGER CHECK(completed_at IS NULL OR completed_at BETWEEN 0 AND 9007199254740991),
 older_since INTEGER CHECK(older_since IS NULL OR older_since BETWEEN 0 AND 9007199254740991),
 older_cursor TEXT CHECK(older_cursor IS NULL OR length(CAST(older_cursor AS BLOB)) BETWEEN 1 AND 4096),
 older_pages INTEGER CHECK(older_pages IS NULL OR older_pages BETWEEN 0 AND 4096)
) STRICT;

CREATE TABLE gmail_rescan_checks (
 account_id TEXT NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
 tries INTEGER NOT NULL DEFAULT 0 CHECK(tries BETWEEN 0 AND 9007199254740991),
 message_id TEXT NOT NULL CHECK(length(CAST(message_id AS BLOB))=26),
 PRIMARY KEY(account_id,tries,message_id)
) STRICT;
