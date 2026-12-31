CREATE TABLE native_auto_drafts (
 account_id TEXT PRIMARY KEY CHECK(length(account_id)=26),
 instance_id TEXT NOT NULL CHECK(length(instance_id)=26),
 payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB)) BETWEEN 1 AND 16384),
 mac TEXT NOT NULL CHECK(length(mac)=64)
) STRICT;
