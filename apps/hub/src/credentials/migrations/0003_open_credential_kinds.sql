-- kind now also takes the kinds a credential kind registry holds: 1 to 32 lower-case ASCII letters,
-- digits and hyphens, starting with a letter. The four built-in kinds keep their owner kinds and
-- every other kind belongs to a provider. Rows are copied unchanged, so sealed values stay valid.
CREATE TABLE credentials_open (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(id)=26),
  owner_kind TEXT NOT NULL CHECK(owner_kind IN ('account','provider')),
  owner_id TEXT NOT NULL CHECK(length(owner_id)=26),
  kind TEXT NOT NULL CHECK(length(CAST(kind AS BLOB)) BETWEEN 1 AND 32 AND length(kind)=length(CAST(kind AS BLOB)) AND kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z0-9-]*'),
  data_class TEXT NOT NULL GENERATED ALWAYS AS (CASE WHEN kind IN ('slack-token','slack-app-token') THEN 'slack.metadata' ELSE 'credentials' END) STORED,
  generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
  status TEXT NOT NULL CHECK(status IN ('active','refreshing','revoked','disconnected','deleted')),
  value BLOB CHECK(value IS NULL OR length(value) BETWEEN 30 AND 24605),
  CHECK((status='active' AND value IS NOT NULL) OR status='refreshing' OR (status NOT IN ('active','refreshing') AND value IS NULL)),
  CHECK((kind IN ('gmail-oauth','slack-token','slack-app-token') AND owner_kind='account') OR (kind NOT IN ('gmail-oauth','slack-token','slack-app-token') AND owner_kind='provider'))
) STRICT;
INSERT INTO credentials_open(id,owner_kind,owner_id,kind,generation,status,value)
  SELECT id,owner_kind,owner_id,kind,generation,status,value FROM credentials;
DROP TABLE credentials;
ALTER TABLE credentials_open RENAME TO credentials;
