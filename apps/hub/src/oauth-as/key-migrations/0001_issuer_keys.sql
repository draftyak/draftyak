CREATE TABLE oauth_issuer_keys (
  kid TEXT PRIMARY KEY NOT NULL CHECK(
    length(CAST(kid AS BLOB)) = 43 AND kid NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  state TEXT NOT NULL CHECK(state IN ('active', 'retired')),
  wrapped BLOB CHECK(length(wrapped) BETWEEN 30 AND 4096),
  public_jwk TEXT NOT NULL CHECK(length(CAST(public_jwk AS BLOB)) BETWEEN 2 AND 1024),
  created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991),
  retired_at INTEGER CHECK(retired_at BETWEEN created_at AND 9007199254740991),
  CHECK((state = 'active') = (wrapped IS NOT NULL)),
  CHECK((state = 'retired') = (retired_at IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX oauth_issuer_keys_one_active ON oauth_issuer_keys(state) WHERE state = 'active';
CREATE TRIGGER oauth_issuer_keys_fixed BEFORE UPDATE OF kid, public_jwk, created_at ON oauth_issuer_keys BEGIN
  SELECT RAISE(ABORT, 'Issuer key identity is fixed');
END;
CREATE TRIGGER oauth_issuer_keys_final BEFORE UPDATE ON oauth_issuer_keys WHEN OLD.state = 'retired' BEGIN
  SELECT RAISE(ABORT, 'Issuer key retirement is final');
END;
CREATE TRIGGER oauth_issuer_keys_no_delete BEFORE DELETE ON oauth_issuer_keys BEGIN
  SELECT RAISE(ABORT, 'Issuer keys are never deleted');
END;
-- Slot 0 signs new cookies; slot 1, when present, only verifies those signed before the last rotation.
CREATE TABLE oauth_cookie_keys (
  slot INTEGER PRIMARY KEY CHECK(slot IN (0, 1)),
  kid TEXT NOT NULL UNIQUE CHECK(
    length(CAST(kid AS BLOB)) = 26 AND substr(kid, 1, 1) BETWEEN '0' AND '7' AND
    kid NOT GLOB '*[^0-9A-HJKMNP-TV-Z]*'
  ),
  wrapped BLOB NOT NULL CHECK(length(wrapped) = 61),
  created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991)
) STRICT;
