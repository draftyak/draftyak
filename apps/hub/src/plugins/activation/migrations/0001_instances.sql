-- Whether an instance is switched on is not repeated here: it is while its registry record is still
-- 'staged' at the generation the owner approved, and every change of that record ends it.
-- plugin_id takes any id that has a plugin's form. Which plugins can be switched on is not repeated
-- here either: only the hub's list of bundled plugins says so.
CREATE TABLE plugin_instances (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(CAST(id AS BLOB))=26),
  plugin_id TEXT UNIQUE NOT NULL CHECK(length(CAST(plugin_id AS BLOB)) BETWEEN 1 AND 64
    AND length(plugin_id)=length(CAST(plugin_id AS BLOB))
    AND plugin_id GLOB '[a-z0-9]*' AND plugin_id NOT GLOB '*[^a-z0-9-]*'),
  registry_id TEXT UNIQUE NOT NULL REFERENCES plugin_generations(id),
  version_id TEXT NOT NULL REFERENCES plugin_versions(id),
  epoch INTEGER NOT NULL CHECK(epoch BETWEEN 0 AND 9007199254740991),
  generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
  artifact_digest TEXT NOT NULL
    CHECK(length(artifact_digest)=64 AND NOT artifact_digest GLOB '*[^0-9a-f]*'),
  surface_digest TEXT NOT NULL
    CHECK(length(surface_digest)=64 AND NOT surface_digest GLOB '*[^0-9a-f]*'),
  review_digest TEXT NOT NULL
    CHECK(length(review_digest)=64 AND NOT review_digest GLOB '*[^0-9a-f]*'),
  operation_id TEXT UNIQUE NOT NULL CHECK(length(CAST(operation_id AS BLOB))=26),
  activated_at INTEGER NOT NULL CHECK(activated_at BETWEEN 0 AND 9007199254740991)
) STRICT;
CREATE TRIGGER plugin_instances_forward BEFORE UPDATE ON plugin_instances
WHEN NEW.id<>OLD.id OR NEW.plugin_id<>OLD.plugin_id OR NEW.registry_id<>OLD.registry_id
  OR NEW.epoch<OLD.epoch OR NEW.generation<=OLD.generation OR NEW.operation_id=OLD.operation_id
BEGIN
  SELECT RAISE(ABORT,'Plugin instances only move forward');
END;
