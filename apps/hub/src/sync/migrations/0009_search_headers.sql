-- The search also looks in the subject and in the names and addresses that a mail's page shows:
-- the first 2,000 characters of the subject, 100 mailboxes of each list, 256 characters of a name.
ALTER TABLE main.content_parsed_messages
ADD COLUMN subject TEXT NOT NULL DEFAULT ''
CHECK(length(CAST(subject AS BLOB))<=8000);
ALTER TABLE main.content_parsed_messages
ADD COLUMN addresses TEXT NOT NULL DEFAULT ''
CHECK(length(CAST(addresses AS BLOB))<=1048576);
UPDATE main.content_parsed_messages
SET subject=coalesce(substr(parsed_json->>'$.subject',1,2000),''),
 addresses=coalesce((SELECT
  group_concat(substr(coalesce(box.value->>'$.name',''),1,256) || ' ' || (box.value->>'$.address'),
   char(10) ORDER BY list.key,box.key)
  FROM json_each('["from","replyTo","to","cc","bcc"]') AS list,
   json_each(parsed_json,'$.' || list.value) AS box
  WHERE box.key<100),'');

-- An FTS5 table can't get another column, so the index is built again from the stored rows.
DROP TRIGGER content_parsed_fts_ai;
DROP TRIGGER content_parsed_fts_ad;
DROP TRIGGER content_parsed_fts_au;
DROP TABLE main.content_parsed_fts;
CREATE VIRTUAL TABLE main.content_parsed_fts USING fts5(
 scope_token,subject,addresses,cleaned_body,content='content_parsed_messages',content_rowid='seq',
 tokenize='unicode61 remove_diacritics 2');
INSERT INTO content_parsed_fts(content_parsed_fts,rank) VALUES('secure-delete',1);
INSERT INTO content_parsed_fts(content_parsed_fts) VALUES('rebuild');

CREATE TRIGGER content_parsed_fts_ai AFTER INSERT ON content_parsed_messages
BEGIN
 INSERT INTO content_parsed_fts(rowid,scope_token,subject,addresses,cleaned_body)
 VALUES(NEW.seq,NEW.scope_token,NEW.subject,NEW.addresses,NEW.cleaned_body);
END;
CREATE TRIGGER content_parsed_fts_ad AFTER DELETE ON content_parsed_messages
BEGIN
 INSERT INTO content_parsed_fts(content_parsed_fts,rowid,scope_token,subject,addresses,cleaned_body)
 VALUES('delete',OLD.seq,OLD.scope_token,OLD.subject,OLD.addresses,OLD.cleaned_body);
END;
CREATE TRIGGER content_parsed_fts_au
AFTER UPDATE OF seq,scope_token,subject,addresses,cleaned_body ON content_parsed_messages
BEGIN
 INSERT INTO content_parsed_fts(content_parsed_fts,rowid,scope_token,subject,addresses,cleaned_body)
 VALUES('delete',OLD.seq,OLD.scope_token,OLD.subject,OLD.addresses,OLD.cleaned_body);
 INSERT INTO content_parsed_fts(rowid,scope_token,subject,addresses,cleaned_body)
 VALUES(NEW.seq,NEW.scope_token,NEW.subject,NEW.addresses,NEW.cleaned_body);
END;
