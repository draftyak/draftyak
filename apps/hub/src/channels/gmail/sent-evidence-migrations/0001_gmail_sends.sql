-- What a look at Gmail's sent mail has to find for each send, and how one that stayed uncertain
-- ended. The attempt's own receipt says what was sent.
CREATE TABLE native_gmail_sends (
 attempt_id TEXT PRIMARY KEY NOT NULL CHECK(length(CAST(attempt_id AS BLOB))=26)
  REFERENCES native_send_attempts(id) ON DELETE CASCADE,
 outbox_id TEXT UNIQUE NOT NULL CHECK(length(CAST(outbox_id AS BLOB))=26),
 account_id TEXT NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
 claimed_at INTEGER NOT NULL CHECK(claimed_at BETWEEN 0 AND 9007199254740991),
 named_id TEXT CHECK(named_id IS NULL OR length(CAST(named_id AS BLOB)) BETWEEN 1 AND 256),
 ended TEXT CHECK(ended IS NULL OR ended IN ('proven','not_found','copies','partial','unreadable')),
 evidence TEXT NOT NULL CHECK(length(CAST(evidence AS BLOB)) BETWEEN 1 AND 4096),
 mac TEXT NOT NULL CHECK(length(mac)=64),
 CHECK(ended IS NOT 'proven' OR named_id IS NOT NULL)
) STRICT;
CREATE INDEX gmail_sends_by_time ON native_gmail_sends(account_id,claimed_at);
CREATE UNIQUE INDEX gmail_sends_by_name ON native_gmail_sends(account_id,named_id)
 WHERE named_id IS NOT NULL;
