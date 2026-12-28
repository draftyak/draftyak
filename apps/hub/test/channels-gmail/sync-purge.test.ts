import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GmailPolling } from "../../src/channels/gmail/job.ts";
import { GmailPrefetch } from "../../src/channels/gmail/prefetch.ts";
import { purgeGmailSync } from "../../src/channels/gmail/sync-purge.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";
import { rawMail } from "./plugin-port.ts";
import { body, DAY_MS, gmailBodies, mail, mailbox, page, reply } from "./sync-fixture.ts";

const opened: NativeApplyFixture[] = [];
afterEach(async () => {
	for (const f of opened.splice(0)) await f.cleanup();
});

const TABLES = ["sync-migrations", "poll-journal-migrations"].flatMap((name) => {
	const folder = path.resolve(import.meta.dirname, "../../src/channels/gmail", name);
	return readdirSync(folder).flatMap((file) =>
		[
			...readFileSync(path.join(folder, file), "utf8").matchAll(/CREATE TABLE (?:main\.)?(\w+)/g),
		].map(([, table]) => table ?? ""),
	);
});

describe("purging an account's sync records", () => {
	it("clears every table in batches and leaves other accounts alone", async () => {
		const box = await mailbox(opened, { bodies: true });
		const { signal } = new AbortController();
		box.answers.push(reply(page("gh1.p.100", [mail(1), mail(2), mail(3)])));
		await new GmailPolling(box.services).step(box.ref(), signal);
		const bodies = gmailBodies(box, { keepDays: 1 });
		const prefetch = new GmailPrefetch({ services: box.services, bodies });
		const large = rawMail("m1", "DYTEST large\r\n".repeat(330_000));
		box.bodyAnswers.push(body(mail(1), large), body(mail(2), rawMail("m2")));
		box.bodyAnswers.push(body(mail(3), rawMail("m3")));
		for (let left = 3; left > 0; left--) {
			expect((await prefetch.step(box.ref(), signal)).worked).toBe(true);
			// The large body, fetched first, is then the first to go and takes several steps.
			box.clock.advance(1);
		}
		box.clock.advance(DAY_MS);
		bodies.evict(box.ref());
		const [message] = box.messages();
		box.f.store.write((sql) =>
			sql.run("INSERT INTO main.gmail_rescan_checks(account_id,message_id) VALUES(?,?)", [
				box.f.account.id,
				message?.id ?? "",
			]),
		);

		const other = newId();
		box.f.store.write((sql) => {
			for (const table of TABLES)
				for (const row of sql.all<Record<string, string | number | null>>(
					`SELECT * FROM main.${table}`,
				)) {
					const copy: Record<string, string | number | null> = { ...row, account_id: other };
					for (const key of ["message_id", "eviction_id", "raw_ref"])
						if (row[key]) copy[key] = newId();
					sql.run(
						`INSERT INTO main.${table}(${Object.keys(copy)}) VALUES(${Object.keys(copy).fill("?")})`,
						Object.values(copy),
					);
				}
		});
		const count = (table: string, accountId: string) =>
			box.rows(`SELECT 1 FROM main.${table} WHERE account_id=?`, [accountId]).length;
		const before = TABLES.map((table) => [table, count(table, box.f.account.id)]);
		expect(before).toEqual([
			["gmail_sync_state", 1],
			["gmail_rescans", 1],
			["gmail_rescan_checks", 1],
			["gmail_bodies", 3],
			["committed_body_evictions", 1],
			["gmail_prefetch", 3],
			["gmail_poll_journal", 1],
		]);

		const purge = () => box.f.store.write((sql) => purgeGmailSync(sql, box.f.account.id, 1));
		expect(purge()).toEqual({ deleted: 7, more: true });
		expect(purge()).toEqual({ deleted: 2, more: true });
		expect(purge()).toEqual({ deleted: 2, more: false });
		expect(purge()).toEqual({ deleted: 0, more: false });
		expect(TABLES.map((table) => [table, count(table, box.f.account.id)])).toEqual(
			TABLES.map((table) => [table, 0]),
		);
		expect(TABLES.map((table) => [table, count(table, other)])).toEqual(before);
	});
});
