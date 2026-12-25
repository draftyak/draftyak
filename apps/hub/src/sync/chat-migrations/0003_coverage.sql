-- What the hub's own reads of the thread showed; NULL until it reads the thread.
ALTER TABLE chatcontent_threads ADD COLUMN coverage_json TEXT
  CHECK(coverage_json IS NULL OR length(CAST(coverage_json AS BLOB)) BETWEEN 2 AND 65536);
