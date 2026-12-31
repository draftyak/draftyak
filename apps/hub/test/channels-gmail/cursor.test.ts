import type { SyncPage, SyncRequest } from "@draftyak/protocol/channel-v1";
import type { NormalizedChange } from "@draftyak/protocol/normalized-change";
import { afterEach, describe, expect, it } from "vitest";
import {
	advanceGmailSyncState,
	GmailPageError,
	gmailPagePosition,
	setGmailSyncStop,
} from "../../src/channels/gmail/cursor.ts";
import { purgeGmailSync } from "../../src/channels/gmail/sync-purge.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";
import { mail, mailbox, NOW, page } from "./sync-fixture.ts";

const opened: NativeApplyFixture[] = [];
afterEach(async () => {
	for (const f of opened.splice(0)) await f.cleanup();
});

const delta = (cursor: string): SyncRequest => ({ mode: "delta", cursor });
const initial: SyncRequest = { mode: "initial", since: 0 };
const MAX = "18446744073709551615";

function fault(value: SyncPage, request: SyncRequest, stored: string | null): string {
	try {
		gmailPagePosition(value, request, stored);
	} catch (error) {
		if (error instanceof GmailPageError) return error.code;
		throw error;
	}
	return "accepted";
}

describe("a page's mailbox position", () => {
	it("reads the position of a finished pass and none of an unfinished one", () => {
		expect(gmailPagePosition(page("gh1.p.120"), delta("gh1.p.100"), "100")).toBe("120");
		expect(gmailPagePosition(page("gh1.p.100"), delta("gh1.p.100"), "100")).toBe("100");
		expect(gmailPagePosition(page(`gh1.p.${MAX}`), initial, null)).toBe(MAX);
		expect(gmailPagePosition(page("gi1.c.e30.digest", [], true), initial, null)).toBeNull();
		expect(
			gmailPagePosition(page("gh1.c.100.120.dG9r", [mail(1)], true), delta("gh1.p.100"), "100"),
		).toBeNull();
		expect(
			gmailPagePosition(page("gh1.n.110", [mail(1)], true), delta("gh1.p.100"), "100"),
		).toBeNull();
	});

	it("reads the position behind both of them, in this order only", () => {
		const look = "gh1.l.WzEsMl0.";
		const part = "gh1.o.WyIxMTEiLCJtMSJd.";
		const request = delta(`${look}gh1.n.110`);
		expect(gmailPagePosition(page(`${look}${part}gh1.n.110`, [], true), request, "100")).toBeNull();
		expect(fault(page(`${look}${part}gh1.n.109`, [], true), request, "100")).toBe(
			"HISTORY_REGRESSED",
		);
		expect(fault(page(`${part}${look}gh1.p.120`), request, "100")).toBe("PAGE_INVALID");
	});

	it("reads the position behind a part of a change", () => {
		const part = "gh1.o.WyIxMTEiLCJtMSJd.";
		const other = "gh1.o.WyIxMTEiLCJtMiJd.";
		const request = delta(`${part}gh1.n.110`);
		for (const next of [`${other}gh1.n.110`, `${other}gh1.c.110.120.dG9r`, "gh1.n.111"])
			expect(gmailPagePosition(page(next, [], true), request, "100")).toBeNull();
		for (const next of ["gh1.n.109", `${other}gh1.n.109`, `${other}gh1.c.110.109.dG9r`])
			expect(fault(page(next, [], true), request, "100")).toBe("HISTORY_REGRESSED");
		for (const next of [`${part}gh1.n.110`, `${other}gh1.n.0110`, `${other}gh1.p.120`])
			expect(fault(page(next, [], true), request, "100")).toBe("PAGE_INVALID");
		for (const next of [`${other}gh1.n.110`, `${part}${other}gh1.p.120`, "gh1.o.gh1.p.120"])
			expect(fault(page(next), request, "100")).toBe("PAGE_INVALID");
	});

	it("reads the position behind what the plugin still looks for", () => {
		const look = "gh1.l.WzEsMl0.";
		expect(gmailPagePosition(page(`${look}gh1.p.120`), initial, null)).toBe("120");
		const request = delta(`${look}gh1.p.100`);
		expect(gmailPagePosition(page(`${look}gh1.p.100`), request, "100")).toBe("100");
		for (const next of ["gh1.n.100", `${look}gh1.n.110`, `${look}gh1.c.100.120.dG9r`])
			expect(gmailPagePosition(page(next, [], true), request, "100")).toBeNull();
		for (const [cursor, more] of [
			["gh1.p.99", false],
			[`${look}gh1.p.99`, false],
			[`${look}gh1.n.99`, true],
			[`${look}gh1.c.99.120.dG9r`, true],
			[`${look}gh1.c.100.99.dG9r`, true],
		] as const) {
			expect(fault(page(cursor, [], more), request, null)).toBe("HISTORY_REGRESSED");
			expect(fault(page(cursor, [], more), delta(`${look}gh1.n.100`), null)).toBe(
				"HISTORY_REGRESSED",
			);
		}
		for (const [cursor, more] of [
			[`${look}gh1.p.120`, true],
			[`${look}gh1.p.0120`, false],
			[`${look}gh1.n.120`, false],
			[`${look}gh1.n.0120`, true],
			[`${look}${look}gh1.p.120`, false],
			["gh1.l.gh1.p.120", false],
		] as const)
			expect(fault(page(cursor, [], more), request, "100")).toBe("PAGE_INVALID");
	});

	it.each([
		["a finished pass without a position", page("gi1.c.e30.digest")],
		["a finished pass with a page of history", page("gh1.c.100.120.dG9r")],
		["a leading zero", page("gh1.p.0100")],
		["more than 64 bits", page("gh1.p.18446744073709551616")],
		["a sign", page("gh1.p.-1")],
		["an unfinished pass that names a final position", page("gh1.p.120", [], true)],
		["an unfinished pass that repeats its request", page("gh1.p.100", [], true)],
		["a broken page of history", page("gh1.c.100.dG9r", [], true)],
		["a page of history after no exact change", page("gh1.n.0110", [], true)],
		["a finished pass with more history to come", page("gh1.n.120")],
		[
			"another channel's change",
			page("gh1.p.120", [{ kind: "chat.deleted", channelId: "C1", ts: "1.2" }]),
		],
	])("refuses %s", (_name, value) => {
		expect(fault(value, delta("gh1.p.100"), "100")).toBe("PAGE_INVALID");
	});

	it("compares positions beyond exact JavaScript integers", () => {
		const stored = "9007199254740993";
		const request = delta(`gh1.p.${stored}`);
		expect(fault(page("gh1.p.9007199254740992"), request, stored)).toBe("HISTORY_REGRESSED");
		expect(fault(page("gh1.p.9007199254740994"), request, stored)).toBe("accepted");
	});

	it("holds a delta to the stored position and to the one it asked from", () => {
		expect(fault(page("gh1.p.99"), delta("gh1.p.100"), "100")).toBe("HISTORY_REGRESSED");
		expect(fault(page("gh1.p.99"), delta("gh1.p.100"), null)).toBe("HISTORY_REGRESSED");
		expect(fault(page("gh1.p.99"), delta("gh1.c.100.120.dG9r"), null)).toBe("HISTORY_REGRESSED");
		expect(fault(page("gh1.c.99.120.dG9r", [], true), delta("gh1.p.100"), "100")).toBe(
			"HISTORY_REGRESSED",
		);
		expect(fault(page("gh1.c.100.99.dG9r", [], true), delta("gh1.p.100"), "100")).toBe(
			"HISTORY_REGRESSED",
		);
		expect(fault(page("gh1.n.99", [], true), delta("gh1.p.100"), "100")).toBe("HISTORY_REGRESSED");
		expect(fault(page("gh1.n.109", [], true), delta("gh1.n.110"), "100")).toBe("HISTORY_REGRESSED");
		expect(fault(page("gh1.p.109"), delta("gh1.n.110"), "100")).toBe("HISTORY_REGRESSED");
		expect(fault(page("gh1.p.110"), delta("gh1.n.110"), "100")).toBe("accepted");
	});

	it("takes deletions and label changes from the history, never from a listing", () => {
		const providerId = "DYTEST-m1";
		const changes: NormalizedChange[] = [
			{ kind: "email.deleted", providerId },
			{ kind: "email.labels", providerId, threadId: "DYTEST-t1", labelIds: ["INBOX"] },
		];
		for (const change of changes) {
			const value = page("gh1.p.120", [mail(2), change]);
			expect(fault(value, delta("gh1.p.100"), "100")).toBe("accepted");
			expect(fault(value, initial, null)).toBe("PAGE_INVALID");
			expect(fault(value, { mode: "resync", since: 0 }, "100")).toBe("PAGE_INVALID");
		}
	});

	it("lets a complete rescan restart below the stored position", () => {
		expect(fault(page("gh1.p.7"), { mode: "resync", since: 0 }, "100")).toBe("accepted");
	});
});

describe("the stored position", () => {
	it("moves forward, refuses to move back and restarts only after a rescan", async () => {
		const box = await mailbox(opened);
		const { f } = box;
		const key = { accountId: f.account.id, userId: f.account.userId, generation: 1 };
		const advance = (historyId: string, rescanned = false, now = NOW) =>
			f.store.write((sql) => advanceGmailSyncState(sql, key, { historyId, rescanned, now }));
		expect(box.state()).toEqual({ historyId: null, syncedAt: null, stopCode: null });
		advance("9007199254740993");
		expect(() => advance("9007199254740992")).toThrow(GmailPageError);
		expect(box.state()).toEqual({ historyId: "9007199254740993", syncedAt: NOW, stopCode: null });
		f.store.write((sql) => setGmailSyncStop(sql, key, "AUTH_REVOKED"));
		expect(box.state().stopCode).toBe("AUTH_REVOKED");
		advance("12", true, NOW + 1);
		expect(box.state()).toEqual({ historyId: "12", syncedAt: NOW + 1, stopCode: null });
	});

	it("never passes to a new generation, nor back to an old one or another owner", async () => {
		const { f } = await mailbox(opened);
		const key = { accountId: f.account.id, userId: f.account.userId, generation: 2 };
		const at = { historyId: "50", rescanned: false, now: NOW };
		f.store.write((sql) => advanceGmailSyncState(sql, key, at));
		const { readGmailSyncState } = await import("../../src/channels/gmail/cursor.ts");
		const read = (generation: number) =>
			f.store.read((sql) => readGmailSyncState(sql, { ...key, generation }).historyId);
		expect([read(1), read(2), read(3)]).toEqual([null, "50", null]);
		expect(() =>
			f.store.write((sql) => advanceGmailSyncState(sql, { ...key, generation: 1 }, at)),
		).toThrow(GmailPageError);
		const other = { ...key, userId: f.account.id };
		expect(() => f.store.read((sql) => readGmailSyncState(sql, other))).toThrow(GmailPageError);
		expect(() => f.store.write((sql) => advanceGmailSyncState(sql, other, at))).toThrow(
			GmailPageError,
		);
		expect(read(2)).toBe("50");
		expect(f.store.write((sql) => purgeGmailSync(sql, f.account.id))).toEqual({
			deleted: 1,
			more: false,
		});
		expect(read(2)).toBeNull();
	});
});
