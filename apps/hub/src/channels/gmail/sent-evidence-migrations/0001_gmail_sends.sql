CREATE TABLE native_gmail_sends (
  attempt_id TEXT PRIMARY KEY NOT NULL CHECK(length(CAST(attempt_id AS BLOB))=26)
    REFERENCES native_send_attempts(id) ON DELETE CASCADE,
  outbox_id TEXT NOT NULL CHECK(length(CAST(outbox_id AS BLOB))=26),
  account_id TEXT NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
  claimed_at INTEGER NOT NULL CHECK(claimed_at>=0),
  updated_at INTEGER NOT NULL CHECK(updated_at>=claimed_at),
  outcome TEXT NOT NULL CHECK(outcome IN ('open','sent','not_sent','unproven')),
  provider_id TEXT CHECK(length(CAST(provider_id AS BLOB)) BETWEEN 1 AND 256),
  payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB)) BETWEEN 1 AND 32768),
  mac TEXT NOT NULL CHECK(length(mac)=64),
  CHECK((outcome='sent')=(provider_id IS NOT NULL))
) STRICT;
CREATE INDEX gmail_sends_by_time ON native_gmail_sends(account_id,claimed_at);
CREATE INDEX gmail_sends_open ON native_gmail_sends(attempt_id) WHERE outcome='open';
CREATE UNIQUE INDEX gmail_sends_by_message ON native_gmail_sends(account_id,provider_id)
  WHERE provider_id IS NOT NULL;
