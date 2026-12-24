CREATE TABLE dytest_settle_faults (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 step TEXT NOT NULL
) STRICT;
INSERT INTO dytest_settle_faults(singleton,step) VALUES(1,'');
CREATE TRIGGER dytest_settle_attempt BEFORE UPDATE ON native_send_attempts
WHEN (SELECT step FROM dytest_settle_faults WHERE singleton=1)='attempt'
BEGIN SELECT RAISE(ABORT,'DYTEST attempt step failure'); END;
CREATE TRIGGER dytest_settle_draft BEFORE UPDATE ON native_drafts
WHEN (SELECT step FROM dytest_settle_faults WHERE singleton=1)='draft'
BEGIN SELECT RAISE(ABORT,'DYTEST draft step failure'); END;
CREATE TRIGGER dytest_settle_audit BEFORE INSERT ON audit_events
WHEN (SELECT step FROM dytest_settle_faults WHERE singleton=1)=NEW.action
BEGIN SELECT RAISE(ABORT,'DYTEST audit step failure'); END;
CREATE TRIGGER dytest_settle_item BEFORE UPDATE ON outbox
WHEN (SELECT step FROM dytest_settle_faults WHERE singleton=1)='item'
BEGIN SELECT RAISE(ABORT,'DYTEST item step failure'); END;
CREATE TRIGGER dytest_settle_event BEFORE INSERT ON events
WHEN (SELECT step FROM dytest_settle_faults WHERE singleton=1)='event'
BEGIN SELECT RAISE(ABORT,'DYTEST event step failure'); END;
