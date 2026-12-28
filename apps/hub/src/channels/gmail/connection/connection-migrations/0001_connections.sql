-- One row per sign-in flow. State, verifier, code, client secret and tokens stay in memory, so a
-- live row left by an earlier hub process can't go on; the sign-in service ends it when it opens.
CREATE TABLE gmail_connection_flows (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(CAST(id AS BLOB))=26),
 generation INTEGER UNIQUE NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
 live INTEGER UNIQUE CHECK(live IS NULL OR live=1),
 user_id TEXT NOT NULL CHECK(length(CAST(user_id AS BLOB))=26),
 device_id TEXT NOT NULL CHECK(length(CAST(device_id AS BLOB))=26),
 account_id TEXT NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
 reconnect INTEGER NOT NULL CHECK(reconnect IN (0,1)),
 alias TEXT NOT NULL CHECK(length(CAST(alias AS BLOB)) BETWEEN 1 AND 32),
 mode TEXT NOT NULL CHECK(mode IN ('full','read_only')),
 history_limit_days INTEGER NOT NULL CHECK(history_limit_days BETWEEN 1 AND 365),
 disclosure_version INTEGER NOT NULL CHECK(disclosure_version BETWEEN 1 AND 9007199254740991),
 phase TEXT NOT NULL CHECK(phase IN ('open','exchanging','review','connected','failed')),
 reason TEXT CHECK(reason IS NULL OR length(CAST(reason AS BLOB)) BETWEEN 1 AND 32),
 cleanup TEXT NOT NULL CHECK(cleanup IN ('none','pending','revoked','unconfirmed','kept')),
 created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
 expires_at INTEGER NOT NULL CHECK(expires_at>created_at AND expires_at<=9007199254740991),
 CHECK((live IS NULL)=(phase IN ('connected','failed'))),
 CHECK((reason IS NULL)=(phase<>'failed')),
 CHECK(cleanup='none' OR phase='failed' OR (phase='connected' AND cleanup='unconfirmed'))
) STRICT;
-- The OAuth client each connected mailbox signed in with. Its secret is sealed in credentials.
CREATE TABLE gmail_account_clients (
 account_id TEXT PRIMARY KEY NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
 client_id TEXT NOT NULL CHECK(length(CAST(client_id AS BLOB)) BETWEEN 1 AND 512),
 secret_ref TEXT UNIQUE REFERENCES credentials(id) ON DELETE CASCADE
) STRICT;
