// @vitest-environment node
import { setImmediate } from "node:timers/promises";
import { onlineManager } from "@tanstack/react-query";
import { expect, it } from "vitest";
import {
	type ApplicationClient,
	createQueryApplicationClient,
} from "../../src/app/query-application-client.ts";

it("serves local Hub account and settings requests while the WebView is offline", async () => {
	const previousOnline = onlineManager.isOnline();
	const settings: Awaited<ReturnType<ApplicationClient["getOwnerSettings"]>> = {
		zone: "UTC",
		workingHours: { days: ["mon"], start: "09:00", end: "17:00" },
	};
	const updated = { ...settings, zone: "Asia/Tokyo" };
	const page = { accounts: [], nextId: null };
	const cursor = String(100).padStart(26, "0");
	const calls: [action: string, input?: unknown][] = [];
	const query = createQueryApplicationClient({
		async getOwnerSettings() {
			calls.push(["read settings"]);
			return settings;
		},
		async pageAccounts(afterId) {
			calls.push(["page accounts", afterId]);
			return page;
		},
		async putOwnerSettings(value) {
			calls.push(["write settings", value]);
			return updated;
		},
	});

	onlineManager.setOnline(false);
	const operations = Promise.all([
		query.getOwnerSettings(),
		query.pageAccounts(cursor),
		query.putOwnerSettings(updated),
	]);
	void operations.catch(() => {});
	let allStarted = false;
	try {
		await setImmediate();
		expect(calls).toHaveLength(3);
		allStarted = true;
		expect(calls).toEqual(
			expect.arrayContaining([
				["read settings"],
				["page accounts", cursor],
				["write settings", updated],
			]),
		);
		await expect(operations).resolves.toEqual([settings, page, updated]);
		expect(onlineManager.isOnline()).toBe(false);
	} finally {
		onlineManager.setOnline(previousOnline);
		// An offline-paused operation in a failing run may never resume on this unmounted client.
		if (allStarted) await query.close();
	}
});
