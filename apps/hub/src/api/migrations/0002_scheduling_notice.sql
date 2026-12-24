CREATE TABLE scheduling_notices (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  acknowledged_at INTEGER NOT NULL CHECK(acknowledged_at BETWEEN 0 AND 8640000000000000)
) STRICT;
