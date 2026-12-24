CREATE TABLE dytest_admin_op_fault (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 action TEXT
) STRICT;
INSERT INTO dytest_admin_op_fault(singleton) VALUES(1);
CREATE TRIGGER dytest_admin_op_audit BEFORE INSERT ON audit_events
WHEN NEW.action=(SELECT action FROM dytest_admin_op_fault WHERE singleton=1)
BEGIN SELECT RAISE(ABORT,'DYTEST audit failure'); END;
DROP TRIGGER device_authority_forward;
