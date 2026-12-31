import { afterEach, expect, it } from "vitest";
import {
	GMAIL_BODY_PAGE,
	type GmailMailbox,
	gmailBodyPage,
	storedGmailBodies,
} from "../../src/channels/gmail/body-index.ts";
import { newId } from "../../src/kernel/ids.ts";
import { type EmailAccount, type LifecycleFixture, lifecycleFixture } from "./lifecycle-fixture.ts";

let f: LifecycleFixture;
afterEach(() => f.cleanup());

const page = (mailbox: GmailMailbox, afterId: string | null = null) =>
	f.database.write((scope) =>
		gmailBodyPage(f.database.sql(scope), mailbox, storedGmailBodies, afterId),
	);
const of = ({ id, userId }: EmailAccount): GmailMailbox => ({ accountId: id, userId });

it("lists the mailbox's own complete bodies by message", async () => {
	f = await lifecycleFixture();
	const account = f.mailbox(),
		other = f.mailbox({ alias: "dytest-other" });
	const kept = [];
	for (const name of ["one", "two", "three"]) {
		f.advance(1_000);
		const { messageId, rawRef } = await f.mail(account, name, "DYTEST");
		kept.push({ messageId, rawRef, lastUsedAt: f.time.wall });
	}
	kept.sort((a, b) => (a.messageId < b.messageId ? -1 : 1));
	const theirs = await f.mail(other, "one", "DYTEST");
	expect(page(of(account))).toEqual(kept);
	expect(page(of(account), kept[0]?.messageId)).toEqual(kept.slice(1));
	expect(page(of(account), kept.at(-1)?.messageId)).toEqual([]);
	expect(page(of(other))).toEqual([
		{ messageId: theirs.messageId, rawRef: theirs.rawRef, lastUsedAt: f.time.wall },
	]);
	expect(page({ ...of(account), userId: newId() })).toEqual([]);
	expect(page({ ...of(account), accountId: newId() })).toEqual([]);
});

it("leaves out a body that is still arriving, being dropped, or of an earlier connection", async () => {
	f = await lifecycleFixture();
	const account = f.mailbox(),
		whole = await f.mail(account, "whole", "DYTEST"),
		dropped = await f.mail(account, "dropped", "DYTEST"),
		arriving = f.metadataOf(account, "arriving"),
		last = Promise.withResolvers<void>(),
		transfer = f.rawObject(account, Buffer.from("DYTEST"), last.promise),
		staged = f.store.read((sql) =>
			sql.get<{ id: string }>("SELECT id FROM main.rawcontent_objects WHERE state='staged'"),
		)?.id as string;
	f.keep(account, arriving, staged);
	f.store.write((sql) =>
		sql.run("UPDATE main.rawcontent_objects SET state='discarding',sha256='' WHERE id=?", [
			dropped.rawRef,
		]),
	);
	const listed = () => page(of(account)).map(({ messageId }) => messageId);
	expect(listed()).toEqual([whole.messageId]);
	last.resolve();
	expect(await transfer).toBe(staged);
	expect(listed()).toEqual([whole.messageId, arriving].sort());
	// The mail of a new connection to the account isn't what this body belongs to.
	f.store.write((sql) =>
		sql.run("UPDATE main.gmail_bodies SET generation=generation+1 WHERE message_id=?", [
			whole.messageId,
		]),
	);
	expect(listed()).toEqual([arriving]);
});

it("goes on after a full page", async () => {
	f = await lifecycleFixture();
	const account = f.mailbox(),
		{ rawRef, messageId } = await f.mail(account, "first", "DYTEST"),
		ids = [messageId];
	f.store.write((sql) => {
		for (let left = GMAIL_BODY_PAGE; left > 0; left--) {
			const [message, raw] = [newId(), newId()];
			ids.push(message);
			sql.run(
				`INSERT INTO main.rawcontent_objects(id,user_id,account_id,generation,plugin_instance_id,mode,owner_epoch,
 state,created_at,expires_at,max_bytes,byte_count,chunk_count,sha256)
 SELECT ?,user_id,account_id,generation,plugin_instance_id,mode,owner_epoch,
 state,created_at,expires_at,max_bytes,byte_count,chunk_count,sha256
 FROM main.rawcontent_objects WHERE id=?`,
				[raw, rawRef],
			);
			sql.run(
				`INSERT INTO main.gmail_bodies(message_id,account_id,generation,raw_ref,fetched_at,accessed_at)
 SELECT ?,account_id,generation,?,fetched_at,accessed_at FROM main.gmail_bodies WHERE message_id=?`,
				[message, raw, messageId],
			);
		}
	});
	ids.sort();
	const first = page(of(account)),
		second = page(of(account), first.at(-1)?.messageId);
	expect([first.length, second.length]).toEqual([GMAIL_BODY_PAGE, 1]);
	expect([...first, ...second].map((body) => body.messageId)).toEqual(ids);
});
