-- The one instance each account uses, with a hash of what the owner saw when choosing it. The hub
-- authenticates each row, so the checks here only bound sizes.
CREATE TABLE ai_account_providers (
 account_id TEXT PRIMARY KEY NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
 owner_user_id TEXT NOT NULL REFERENCES users(id),
 instance_id TEXT NOT NULL CHECK(length(CAST(instance_id AS BLOB))=26),
 destination TEXT NOT NULL CHECK(length(CAST(destination AS BLOB)) BETWEEN 1 AND 32),
 target_sha256 TEXT NOT NULL CHECK(length(CAST(target_sha256 AS BLOB))=64),
 audit_seq INTEGER NOT NULL CHECK(audit_seq BETWEEN 1 AND 9007199254740991),
 audit_mac TEXT NOT NULL CHECK(length(CAST(audit_mac AS BLOB))=64),
 mac TEXT NOT NULL CHECK(length(CAST(mac AS BLOB))=64)
) STRICT;
CREATE TRIGGER ai_account_providers_account AFTER UPDATE OF account_json ON accounts WHEN NEW.account_json IS NULL BEGIN DELETE FROM ai_account_providers WHERE account_id=NEW.id; END;
