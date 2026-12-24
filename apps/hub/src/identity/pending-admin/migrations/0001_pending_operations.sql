CREATE TABLE pending_admin_operations (
 id TEXT PRIMARY KEY CHECK(length(id)=26),
 operation TEXT NOT NULL CHECK(length(CAST(operation AS BLOB)) BETWEEN 2 AND 4096),
 target_digest TEXT NOT NULL CHECK(length(target_digest)=64),
 device_id TEXT NOT NULL REFERENCES devices(id),
 user_id TEXT NOT NULL REFERENCES users(id),
 epoch INTEGER NOT NULL CHECK(epoch BETWEEN 0 AND 9007199254740991),
 opened_at INTEGER NOT NULL CHECK(opened_at BETWEEN 0 AND 9007199254740991),
 expires_at INTEGER NOT NULL CHECK(expires_at BETWEEN opened_at+1 AND opened_at+120000),
 challenge_id TEXT CHECK(length(challenge_id)=26),
 statement_digest TEXT CHECK(length(statement_digest)=64),
 consumed_at INTEGER CHECK(consumed_at BETWEEN opened_at AND 9007199254740991),
 mac TEXT NOT NULL CHECK(length(mac)=64),
 CHECK((challenge_id IS NULL)=(statement_digest IS NULL)),
 CHECK(consumed_at IS NULL OR challenge_id IS NOT NULL)
) STRICT;
CREATE INDEX pending_admin_operations_expiry ON pending_admin_operations(expires_at) WHERE consumed_at IS NULL;
CREATE TRIGGER pending_admin_operations_fixed BEFORE UPDATE OF id,operation,target_digest,device_id,user_id,epoch,opened_at,expires_at ON pending_admin_operations BEGIN SELECT RAISE(ABORT,'Operation is fixed'); END;
CREATE TRIGGER pending_admin_operations_final BEFORE UPDATE ON pending_admin_operations WHEN OLD.consumed_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'Operation is settled'); END;
