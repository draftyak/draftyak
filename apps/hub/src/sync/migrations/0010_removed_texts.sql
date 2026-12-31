-- Taking a long text out of the search index takes far longer than putting it in, and one sync page
-- can delete 500 of them. So a deleted text goes to content_parsed_removed first, and leaves the
-- index from there in short steps. The index has all of its texts from one view, so that it can
-- always be checked against them or built again.
CREATE TABLE content_parsed_removed (
  seq INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL CHECK(length(account_id)=26),
  scope_token TEXT NOT NULL,
  subject TEXT NOT NULL,
  addresses TEXT NOT NULL,
  cleaned_body TEXT NOT NULL
) STRICT;
CREATE VIEW content_parsed_texts AS
SELECT seq,scope_token,subject,addresses,cleaned_body FROM content_parsed_messages
UNION ALL
SELECT seq,scope_token,subject,addresses,cleaned_body FROM content_parsed_removed;

DROP TABLE content_parsed_fts;
CREATE VIRTUAL TABLE content_parsed_fts USING fts5(
 scope_token,subject,addresses,cleaned_body,content='content_parsed_texts',content_rowid='seq',
 tokenize='unicode61 remove_diacritics 2');
INSERT INTO content_parsed_fts(content_parsed_fts,rank) VALUES('secure-delete',1);
INSERT INTO content_parsed_fts(content_parsed_fts) VALUES('rebuild');

DROP TRIGGER content_parsed_fts_ad;
CREATE TRIGGER content_parsed_fts_ad AFTER DELETE ON content_parsed_messages
BEGIN
 INSERT INTO content_parsed_removed(seq,account_id,scope_token,subject,addresses,cleaned_body)
 VALUES(OLD.seq,OLD.account_id,OLD.scope_token,OLD.subject,OLD.addresses,OLD.cleaned_body);
END;
CREATE TRIGGER content_parsed_removed_ad AFTER DELETE ON content_parsed_removed
BEGIN
 INSERT INTO content_parsed_fts(content_parsed_fts,rowid,scope_token,subject,addresses,cleaned_body)
 VALUES('delete',OLD.seq,OLD.scope_token,OLD.subject,OLD.addresses,OLD.cleaned_body);
END;
