-- One row per disconnected account, kept after its purge: identifiers, times and counts only.
CREATE TABLE gmail_disconnects (
 account_id TEXT PRIMARY KEY NOT NULL CHECK(length(account_id)=26 AND account_id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
 user_id TEXT NOT NULL CHECK(length(user_id)=26 AND user_id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
 purge_id TEXT UNIQUE NOT NULL CHECK(length(purge_id)=26 AND purge_id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
 reason TEXT NOT NULL CHECK(reason IN ('owner','deadline')),
 phase TEXT NOT NULL CHECK(phase IN ('cancel','stop','revoke','content','records','credentials','retire','compact','done')),
 revocation TEXT NOT NULL CHECK(revocation IN ('pending','revoked','unconfirmed')),
 job_id TEXT CHECK(job_id IS NULL OR (length(job_id)=26 AND job_id NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*')),
 requested_at INTEGER NOT NULL CHECK(requested_at BETWEEN 0 AND 9007199254740991),
 retry_at INTEGER CHECK(retry_at BETWEEN 0 AND 9007199254740991),
 completed_at INTEGER CHECK(completed_at BETWEEN 0 AND 9007199254740991),
 counts TEXT NOT NULL CHECK(length(CAST(counts AS BLOB)) BETWEEN 2 AND 1024),
 CHECK((phase='done')=(completed_at IS NOT NULL)),
 CHECK(phase NOT IN ('retire','compact','done') OR revocation<>'pending')
) STRICT;
