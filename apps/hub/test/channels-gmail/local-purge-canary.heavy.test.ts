import { statSync, writeFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, expect, it } from "vitest";
import { newId } from "../../src/kernel/ids.ts";
import { openEncrypted } from "../../src/store/open.ts";
import { nativeBinding } from "../store/helpers.ts";
import { canary, START } from "./lifecycle-fixture.ts";
import {
	expectGone,
	filledAccount,
	leaveDeletedText,
	type PurgeFixture,
	purgeFixture,
	rowsOf,
	withTails,
} from "./purge-fixture.ts";

let f: PurgeFixture | undefined;
afterEach(async () => {
	await f?.close();
	f = undefined;
});

const MESSAGES = 240;
const DELETED = 10;
const LARGE = 6 * 1024 * 1024;
const files = (hub: PurgeFixture): number =>
	["", "-wal"].reduce((sum, end) => sum + statSync(`${hub.native.filename}${end}`).size, 0);
/** Pages that hold nothing, and whether the database as a whole is sound. */
function pages(hub: PurgeFixture): { readonly free: unknown; readonly check: unknown } {
	const db = openEncrypted({ filename: hub.native.filename, nativeBinding }, hub.native.key);
	try {
		return {
			free: db.pragma("freelist_count", { simple: true }),
			check: db.pragma("integrity_check", { simple: true }),
		};
	} finally {
		db.close();
	}
}
/** Which needles a table or an index still holds: the pages of a rebuilt copy have no unused space. */
function held(hub: PurgeFixture, needles: readonly string[]): string[] {
	const db = openEncrypted({ filename: hub.native.filename, nativeBinding }, hub.native.key);
	let image: Buffer;
	try {
		image = db.serialize();
	} finally {
		db.close();
	}
	// The copy lives in memory, where no database can have a log.
	image.fill(1, 18, 20);
	const copy = new Database(image, { nativeBinding });
	try {
		copy.exec("VACUUM");
		const rebuilt = copy.serialize();
		return needles.filter((needle) => rebuilt.includes(needle));
	} finally {
		copy.close();
	}
}

it("leaves nothing of a large mailbox in any table or file, also after crashes on the way", async () => {
	const hub = await purgeFixture();
	f = hub;
	// Only a store that was opened with a folder for them keeps snapshots.
	await hub.restart();
	const { life } = hub,
		gone = await filledAccount(hub),
		kept = await filledAccount(hub),
		{ id } = gone.account,
		mail: string[] = [],
		texts: string[] = [];
	for (let at = 0; at < MESSAGES; at++) {
		const [text, sender, name] = [canary(), canary(), canary()] as const;
		await life.mail(gone.account, name, text, {
			from: `${sender}@example.invalid`,
			// Some bodies fill many pages of their own, and most share theirs with other mail.
			rest: "DYTEST filler\r\n".repeat(at % 40 === 0 ? 9_000 : 20),
		});
		if (at % 8 === 0) await life.mail(kept.account, `DYTEST-${at}`, `${kept.words[0]} ${at}`);
		mail.push(text);
		texts.push(text, sender, name);
		// Google no longer has some of it, which leaves free pages and bodies without a message.
		if (at < DELETED) life.forget(gone.account, name);
	}
	for (const filled of [gone, kept]) leaveDeletedText(hub, filled);
	const attached = canary();
	texts.push(...gone.texts, attached);
	await life.rawObject(gone.account, Buffer.from(attached.repeat(Math.ceil(LARGE / 26))));
	writeFileSync(
		path.join(hub.snapshots, `pre-migration-core-${START}-${newId(START)}.db`),
		attached,
	);

	const needles = withTails(texts),
		some = withTails([...gone.texts, attached, ...kept.texts]),
		size = files(hub),
		others = rowsOf(hub, kept.account),
		missing = new Set(needles);
	for (const needle of life.revealed(needles)) missing.delete(needle);
	expect(missing.size).toBeLessThan(DELETED * 6);
	expect(mail.map(life.found)).toEqual(mail.map((_, at) => (at < DELETED ? 0 : 1)));
	expect(size).toBeGreaterThan(LARGE);

	hub.begin(gone.account);
	const crashes: Record<string, number> = {};
	for (let state = hub.purge().state(id); state?.phase !== "done"; ) {
		const phase = `${state?.phase}`,
			stop = new AbortController();
		// The hub dies as soon as the next phase begins, and among the mail much more often.
		let turns = phase === "revoke" ? Number.POSITIVE_INFINITY : 40;
		const watch = (): void => {
			if (hub.purge().state(id)?.phase !== phase || --turns < 0) stop.abort();
			else setImmediate(watch);
		};
		watch();
		state = await hub.run(gone.account, {}, stop.signal);
		crashes[phase] = (crashes[phase] ?? 0) + 1;
		// The files a crash leaves are encrypted wherever it happened, the log included.
		expect(hub.exposed(some)).toEqual(state.counts.snapshots === 0 ? withTails([attached]) : []);
		await hub.restart();
	}
	expect(Object.keys(crashes)).toEqual([
		"cancel",
		"stop",
		"revoke",
		"content",
		"records",
		"credentials",
		"retire",
		"compact",
	]);
	expect(crashes.content).toBeGreaterThan(3);

	expectGone(hub, gone.account, []);
	// A row that SQLite moved can leave a copy in the unused space of a page, which nothing overwrites yet.
	expect(held(hub, withTails(texts))).toEqual([]);
	expect(held(hub, withTails(kept.texts))).toEqual(withTails(kept.texts));
	expect(mail.filter((word) => life.found(word) !== 0)).toEqual([]);
	expect(hub.exposed([...needles, ...withTails(kept.texts)])).toEqual([]);
	expect(pages(hub)).toEqual({ free: 0, check: "ok" });
	expect(files(hub)).toBeLessThan(size - LARGE);
	expect(statSync(`${hub.native.filename}-wal`).size).toBeLessThan(100_000);

	expect(rowsOf(hub, kept.account)).toEqual(others);
	expect(life.revealed(withTails(kept.texts))).toEqual(withTails(kept.texts));
	expect(kept.words.map(life.found)).toEqual([1 + MESSAGES / 8, 1]);
}, 600_000);
