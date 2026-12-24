CREATE TABLE siwc_host (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  host_id TEXT NOT NULL UNIQUE CHECK(length(host_id) = 45 AND host_id GLOB 'urn:uuid:[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]' AND instr(host_id, char(0)) = 0)
) STRICT;

CREATE TRIGGER siwc_host_no_update BEFORE UPDATE ON siwc_host BEGIN
  SELECT RAISE(ABORT, 'The host ID is fixed');
END;
CREATE TRIGGER siwc_host_no_delete BEFORE DELETE ON siwc_host BEGIN
  SELECT RAISE(ABORT, 'The host ID is fixed');
END;

CREATE TABLE siwc_endpoints (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  issuer TEXT NOT NULL CHECK(issuer = 'https://auth.openai.com'),
  authorization_endpoint TEXT NOT NULL CHECK(authorization_endpoint = 'https://auth.openai.com/api/accounts/authorize'),
  token_endpoint TEXT NOT NULL CHECK(length(token_endpoint) BETWEEN 25 AND 2048 AND substr(token_endpoint, 1, 24) = 'https://auth.openai.com/' AND NOT token_endpoint GLOB '*[^!-~]*' AND instr(token_endpoint, '?') = 0 AND instr(token_endpoint, '#') = 0 AND instr(token_endpoint, '%') = 0 AND instr(token_endpoint, char(0)) = 0),
  revocation_endpoint TEXT NOT NULL CHECK(length(revocation_endpoint) BETWEEN 25 AND 2048 AND substr(revocation_endpoint, 1, 24) = 'https://auth.openai.com/' AND NOT revocation_endpoint GLOB '*[^!-~]*' AND instr(revocation_endpoint, '?') = 0 AND instr(revocation_endpoint, '#') = 0 AND instr(revocation_endpoint, '%') = 0 AND instr(revocation_endpoint, char(0)) = 0),
  jwks_uri TEXT NOT NULL CHECK(length(jwks_uri) BETWEEN 25 AND 2048 AND substr(jwks_uri, 1, 24) = 'https://auth.openai.com/' AND NOT jwks_uri GLOB '*[^!-~]*' AND instr(jwks_uri, '?') = 0 AND instr(jwks_uri, '#') = 0 AND instr(jwks_uri, '%') = 0 AND instr(jwks_uri, char(0)) = 0)
) STRICT;

CREATE TABLE siwc_registrations (
  instance_id TEXT PRIMARY KEY NOT NULL CHECK(length(instance_id) = 26 AND length(CAST(instance_id AS BLOB)) = 26 AND instance_id GLOB '[0-7]*' AND NOT instance_id GLOB '*[^0-9A-HJKMNP-TV-Z]*'),
  issuer TEXT NOT NULL CHECK(issuer = 'https://auth.openai.com'),
  host_id TEXT NOT NULL REFERENCES siwc_host(host_id),
  client_id TEXT CHECK(client_id IS NULL OR (length(client_id) BETWEEN 1 AND 200 AND NOT client_id GLOB '*[^A-Za-z0-9_.-]*' AND client_id <> 'dynamic_agent_client' AND instr(client_id, char(0)) = 0)),
  subject TEXT NOT NULL CHECK(length(subject) BETWEEN 1 AND 255 AND NOT subject GLOB '*[^!-~]*' AND instr(subject, char(0)) = 0),
  account TEXT CHECK(account IS NULL OR (length(account) BETWEEN 3 AND 254 AND instr(account, '@') > 1 AND NOT account GLOB '*[^!-~]*' AND instr(account, char(0)) = 0)),
  plan_usage TEXT NOT NULL CHECK(plan_usage IN ('on', 'off')),
  sign_in TEXT NOT NULL CHECK(sign_in IN ('declined', 'signed-in', 'signed-out', 'reauth-required')),
  notice TEXT CHECK(notice IS NULL OR notice IN ('revoke-unconfirmed', 'transfer-expired', 'restored')),
  credential_id TEXT CHECK(credential_id IS NULL OR (length(credential_id) = 26 AND length(CAST(credential_id AS BLOB)) = 26 AND credential_id GLOB '[0-7]*' AND NOT credential_id GLOB '*[^0-9A-HJKMNP-TV-Z]*')),
  refresh_unanswered INTEGER NOT NULL CHECK(refresh_unanswered IN (0, 1)),
  CHECK(plan_usage = 'off' OR sign_in IN ('signed-in', 'reauth-required')),
  CHECK(credential_id IS NOT NULL OR sign_in = 'signed-out')
) STRICT;
