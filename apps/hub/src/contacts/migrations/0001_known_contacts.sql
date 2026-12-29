CREATE TABLE known_contacts (
  account_id TEXT NOT NULL CHECK(length(CAST(account_id AS BLOB))=26),
  address_norm TEXT NOT NULL CHECK(length(CAST(address_norm AS BLOB)) BETWEEN 3 AND 762),
  first_kind TEXT NOT NULL CHECK(first_kind IN ('verified-send','provider-sent')),
  first_ref TEXT NOT NULL CHECK(length(CAST(first_ref AS BLOB))=CASE first_kind WHEN 'verified-send' THEN 26 ELSE 64 END),
  first_at INTEGER NOT NULL CHECK(first_at BETWEEN 0 AND 9007199254740991),
  last_kind TEXT NOT NULL CHECK(last_kind IN ('verified-send','provider-sent')),
  last_ref TEXT NOT NULL CHECK(length(CAST(last_ref AS BLOB))=CASE last_kind WHEN 'verified-send' THEN 26 ELSE 64 END),
  last_at INTEGER NOT NULL CHECK(last_at BETWEEN first_at AND 9007199254740991),
  PRIMARY KEY(account_id,address_norm),
  FOREIGN KEY(account_id) REFERENCES accounts(id)
) STRICT, WITHOUT ROWID;
