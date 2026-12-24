-- The hub authenticates each row. It decides which profiles and settings an instance may have, so
-- the checks here only bound sizes.
CREATE TABLE ai_instances (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(CAST(id AS BLOB))=26),
 owner_user_id TEXT NOT NULL REFERENCES users(id),
 plugin_id TEXT NOT NULL CHECK(length(CAST(plugin_id AS BLOB)) BETWEEN 1 AND 214),
 provider_name TEXT NOT NULL CHECK(length(CAST(provider_name AS BLOB)) BETWEEN 1 AND 64),
 profile TEXT NOT NULL CHECK(length(CAST(profile AS BLOB)) BETWEEN 1 AND 64),
 endpoint TEXT NOT NULL CHECK(length(CAST(endpoint AS BLOB)) BETWEEN 1 AND 2048),
 allow_plaintext_lan INTEGER NOT NULL CHECK(allow_plaintext_lan IN(0,1)),
 format TEXT CHECK(length(CAST(format AS BLOB)) BETWEEN 1 AND 32),
 model TEXT CHECK(length(CAST(model AS BLOB)) BETWEEN 1 AND 256),
 settings TEXT NOT NULL CHECK(length(CAST(settings AS BLOB)) BETWEEN 2 AND 4096),
 training TEXT NOT NULL CHECK(training IN('no-train','may-train')),
 configuration_revision INTEGER NOT NULL CHECK(configuration_revision BETWEEN 1 AND 9007199254740991),
 state TEXT NOT NULL CHECK(state IN('enabled','disabled','removing')),
 created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
 audit_seq INTEGER NOT NULL CHECK(audit_seq BETWEEN 1 AND 9007199254740991),
 audit_mac TEXT NOT NULL CHECK(length(CAST(audit_mac AS BLOB))=64),
 mac TEXT NOT NULL CHECK(length(CAST(mac AS BLOB))=64)
) STRICT;
CREATE INDEX ai_instances_owner ON ai_instances(owner_user_id,id);
CREATE TRIGGER ai_instances_fixed BEFORE UPDATE OF id,owner_user_id,plugin_id,provider_name,profile,created_at ON ai_instances BEGIN SELECT RAISE(ABORT,'Instance is fixed'); END;
CREATE TRIGGER ai_instances_forward BEFORE UPDATE ON ai_instances WHEN OLD.state='removing' OR NEW.configuration_revision<OLD.configuration_revision OR NEW.audit_seq<=OLD.audit_seq BEGIN SELECT RAISE(ABORT,'Instance only moves forward'); END;
CREATE TRIGGER ai_instances_removal BEFORE DELETE ON ai_instances WHEN OLD.state<>'removing' BEGIN SELECT RAISE(ABORT,'Instance is in use'); END;
