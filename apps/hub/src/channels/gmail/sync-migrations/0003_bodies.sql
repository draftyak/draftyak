CREATE TABLE gmail_bodies (
 message_id TEXT PRIMARY KEY NOT NULL CHECK(length(CAST(message_id AS BLOB))=26),
 account_id TEXT NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
 generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
 raw_ref TEXT NOT NULL UNIQUE CHECK(length(CAST(raw_ref AS BLOB))=26),
 fetched_at INTEGER NOT NULL CHECK(fetched_at BETWEEN 0 AND 9007199254740991),
 accessed_at INTEGER NOT NULL CHECK(accessed_at BETWEEN 0 AND 9007199254740991),
 eviction_id TEXT CHECK(eviction_id IS NULL OR length(CAST(eviction_id AS BLOB))=26),
 unfinished INTEGER NOT NULL DEFAULT 0 CHECK(unfinished BETWEEN 0 AND 100)
) STRICT;
CREATE INDEX gmail_bodies_idle ON gmail_bodies(account_id,accessed_at,message_id);
CREATE TABLE committed_body_evictions (
 eviction_id TEXT PRIMARY KEY NOT NULL CHECK(length(eviction_id)=26 AND eviction_id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
 message_id TEXT NOT NULL CHECK(length(message_id)=26 AND message_id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
 raw_ref TEXT UNIQUE NOT NULL CHECK(length(raw_ref)=26 AND raw_ref NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
 account_id TEXT NOT NULL CHECK(length(account_id)=26 AND account_id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
 generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
 user_id TEXT NOT NULL CHECK(length(user_id)=26 AND user_id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
 plugin_instance_id TEXT NOT NULL CHECK(length(plugin_instance_id)=26 AND plugin_instance_id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
 mode TEXT NOT NULL CHECK(mode IN ('full','read_only')),
 owner_epoch INTEGER NOT NULL CHECK(owner_epoch BETWEEN 0 AND 9007199254740991),
 raw_sha256 TEXT NOT NULL CHECK(length(raw_sha256)=64 AND raw_sha256 NOT GLOB '*[^0-9a-f]*'),
 raw_bytes INTEGER NOT NULL CHECK(raw_bytes BETWEEN 0 AND 33554432),
 chunk_count INTEGER NOT NULL CHECK(chunk_count BETWEEN 0 AND 512 AND chunk_count=(raw_bytes+65535)/65536),
 raw_created_at INTEGER NOT NULL CHECK(raw_created_at BETWEEN 0 AND 9007199254740991),
 raw_expires_at INTEGER NOT NULL CHECK(raw_expires_at-raw_created_at BETWEEN 1 AND 60000),
 raw_max_bytes INTEGER NOT NULL CHECK(raw_max_bytes BETWEEN raw_bytes AND 33554432),
 phase TEXT NOT NULL CHECK(phase IN ('discarding','complete')),
 refetch_state TEXT NOT NULL CHECK(refetch_state IN ('pending','acknowledged','superseded'))
) STRICT;
