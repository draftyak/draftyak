CREATE TABLE native_slack_send_receipts (
  attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES native_send_attempts(id) CHECK(length(attempt_id)=26),
  receipt BLOB NOT NULL CHECK(length(receipt) BETWEEN 1 AND 256)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER native_slack_send_receipts_no_update BEFORE UPDATE ON native_slack_send_receipts BEGIN
  SELECT RAISE(ABORT, 'Slack send receipts are immutable');
END;
CREATE TRIGGER native_slack_send_receipts_no_replace BEFORE INSERT ON native_slack_send_receipts
WHEN EXISTS (
  SELECT 1 FROM native_slack_send_receipts WHERE attempt_id = NEW.attempt_id
) BEGIN
  SELECT RAISE(ABORT, 'Slack send receipts are immutable');
END;
