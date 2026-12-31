// @vitest-environment node
import { createApiClient } from "@draftyak/client";
import { describe, expect, it } from "vitest";
import type { DesktopOperation, DesktopReply } from "../../src/desktop/desktop-bridge.ts";
import {
	createDesktopPlatform,
	DESKTOP_API_ORIGIN,
	type DesktopPlatform,
	DesktopPlatformError,
} from "../../src/desktop/desktop-platform.ts";
import type { GmailFlowStart, GmailFlowStatus } from "../../src/gmail-connection/gmail-records.ts";
import {
	accountPage,
	fakeBridge,
	gmailFlow,
	id,
	mailbox,
	mailboxPage,
	mailRecord,
	reply,
} from "../desktop/desktop-fixtures.ts";

const signal = (): AbortSignal => new AbortController().signal;
const fresh = { mode: "full", disclosureVersion: 1, historyLimitDays: 30 } as const;
const again = { mode: "read_only", disclosureVersion: 1, accountId: id(50) } as const;
const cancelled = gmailFlow({ phase: "failed", reason: "cancelled" });

async function code(work: Promise<unknown>): Promise<unknown> {
	return work.then(
		() => "resolved",
		(error: unknown) => (error instanceof DesktopPlatformError ? error.code : error),
	);
}

describe("accounts and Gmail sign-ins over the desktop platform", () => {
	it("names operations and ids, and sends only the choices of a start", async () => {
		const page = accountPage([mailbox(50)], id(50));
		const known = gmailFlow({ reconnect: true, accountId: id(50), mode: "read_only" });
		const mail = mailboxPage([mailRecord(50), mailRecord(51, { syncedAt: null })], id(51));
		const answers: Partial<Record<DesktopOperation, readonly unknown[]>> = {
			pageAccounts: [page],
			pageMailboxes: [mail],
			getGmailFlow: [gmailFlow()],
			startGmailFlow: [known, gmailFlow()],
			cancelGmailFlow: [cancelled],
		};
		const left = new Map(Object.entries(answers).map(([name, values]) => [name, [...values]]));
		const bridge = fakeBridge(({ operation }) => reply(left.get(operation)?.pop()));
		const platform = createDesktopPlatform(bridge);
		await expect(platform.pageAccounts(id(49), signal())).resolves.toEqual(page);
		await expect(platform.pageMailboxes(id(49), signal())).resolves.toEqual(mail);
		await expect(platform.gmailFlow(signal())).resolves.toEqual(gmailFlow());
		await expect(platform.startGmailFlow(fresh, signal())).resolves.toEqual(gmailFlow());
		await expect(platform.startGmailFlow(again, signal())).resolves.toEqual(known);
		await expect(platform.cancelGmailFlow(id(60), signal())).resolves.toEqual(cancelled);
		expect(
			bridge.calls.map(({ call: { operation, id: asked, body } }) => [
				operation,
				asked,
				body === null ? null : JSON.parse(new TextDecoder().decode(body)),
			]),
		).toEqual([
			["pageAccounts", id(49), null],
			["pageMailboxes", id(49), null],
			["getGmailFlow", null, null],
			["startGmailFlow", null, fresh],
			["startGmailFlow", null, again],
			["cancelGmailFlow", id(60), null],
		]);
		await platform.close();
	});

	it("reads the same account page as the typed client", async () => {
		const page = accountPage([mailbox(50), mailbox(51)]);
		const platform = createDesktopPlatform(fakeBridge(() => reply(page)));
		const client = createApiClient({ transport: platform, baseUrl: new URL(DESKTOP_API_ORIGIN) });
		expect(await platform.pageAccounts(null, signal())).toEqual(await client.pageAccounts());
		await platform.close();
	});

	const asks: readonly [string, (platform: DesktopPlatform) => Promise<unknown>][] = [
		["the accounts", (platform) => platform.pageAccounts(null, signal())],
		["how current their mail is", (platform) => platform.pageMailboxes(null, signal())],
		["the sign-in", (platform) => platform.gmailFlow(signal())],
		["a start", (platform) => platform.startGmailFlow(fresh, signal())],
		["a cancellation", (platform) => platform.cancelGmailFlow(id(60), signal())],
	];

	it.each(asks)("keeps every failure of %s apart", async (name, ask) => {
		let answer: () => DesktopReply = () => reply({ code: "UNAVAILABLE" }, 503);
		const platform = createDesktopPlatform(fakeBridge(() => answer()));
		expect(await code(ask(platform))).toBe("UNAVAILABLE");
		answer = () => {
			throw new Error("DYTEST-private-native-path");
		};
		expect(await code(ask(platform))).toBe("UNREACHABLE");
		answer = () => reply({ code: "FORBIDDEN" }, 403);
		expect(await code(ask(platform))).toBe("FORBIDDEN");
		answer = () => reply({ code: "NOT_FOUND" }, 404);
		expect(await code(ask(platform))).toBe(name === "the sign-in" ? "resolved" : "NOT_FOUND");
		answer = () => reply({ ...gmailFlow(), token: "DYTEST-token" });
		expect(await code(ask(platform))).toBe("INVALID_RESPONSE");
		await platform.close();
	});

	it("reports no sign-in when the hub has none", async () => {
		const platform = createDesktopPlatform(fakeBridge(() => reply({ code: "NOT_FOUND" }, 404)));
		await expect(platform.gmailFlow(signal())).resolves.toBeNull();
		await platform.close();
	});

	it.each<[string, GmailFlowStart, GmailFlowStatus]>([
		["another mode", fresh, gmailFlow({ mode: "read_only" })],
		["another version of the disclosure", fresh, gmailFlow({ disclosureVersion: 2 })],
		["more history", fresh, gmailFlow({ historyLimitDays: 90 })],
		["another name", { ...fresh, alias: "dytest" }, gmailFlow()],
		["a new mailbox instead of the account", again, gmailFlow({ mode: "read_only" })],
		[
			"another account",
			again,
			gmailFlow({ mode: "read_only", reconnect: true, accountId: id(51) }),
		],
	])("refuses a start that the hub answers with %s", async (_name, start, answer) => {
		const platform = createDesktopPlatform(fakeBridge(() => reply(answer)));
		expect(await code(platform.startGmailFlow(start, signal()))).toBe("INVALID_RESPONSE");
		await platform.close();
	});

	it("refuses the end of another sign-in as the answer to a cancellation", async () => {
		const other = { ...cancelled, id: id(62) };
		const platform = createDesktopPlatform(fakeBridge(() => reply(other)));
		expect(await code(platform.cancelGmailFlow(id(60), signal()))).toBe("INVALID_RESPONSE");
		await platform.close();
	});

	it("asks the native side for nothing with a wrong choice, id or review", async () => {
		const bridge = fakeBridge();
		const platform = createDesktopPlatform(bridge);
		for (const start of [
			{ ...fresh, historyLimitDays: 6 },
			{ ...fresh, alias: "Dytest Mail" },
			{ ...fresh, clientSecret: "DYTEST-secret" },
			{ ...again, accountId: "dytest" },
		])
			expect(await code(platform.startGmailFlow(start, signal()))).toBe("INVALID_REQUEST");
		expect(await code(platform.cancelGmailFlow("../status", signal()))).toBe("INVALID_REQUEST");
		expect(await code(platform.pageAccounts("dytest", signal()))).toBe("INVALID_REQUEST");
		expect(await code(platform.pageMailboxes("dytest", signal()))).toBe("INVALID_REQUEST");
		const review = { kind: "account.connect", ids: ["dytest"] } as const;
		expect(await code(platform.openReview(review, signal()))).toBe("INVALID_REQUEST");
		expect(bridge.calls).toEqual([]);
		expect(bridge.reviews).toEqual([]);
		await platform.close();
	});
});
