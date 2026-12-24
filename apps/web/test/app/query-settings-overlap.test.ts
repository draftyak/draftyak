// @vitest-environment node
import { expect, it, vi } from "vitest";
import {
	type ApplicationClient,
	createQueryApplicationClient,
} from "../../src/app/query-application-client.ts";

type Settings = Awaited<ReturnType<ApplicationClient["getOwnerSettings"]>>;

function settings(zone: string): Settings {
	return { zone, workingHours: { days: ["mon"], start: "09:00", end: "17:00" } };
}

it("keeps overlapping settings reads distinct when the second response arrives first", async () => {
	const first = Promise.withResolvers<Settings>();
	const second = Promise.withResolvers<Settings>();
	const getOwnerSettings = vi
		.fn<ApplicationClient["getOwnerSettings"]>()
		.mockReturnValueOnce(first.promise)
		.mockReturnValueOnce(second.promise);
	const query = createQueryApplicationClient({
		getOwnerSettings,
		putOwnerSettings: vi.fn(),
		pageAccounts: vi.fn(),
	});
	const firstSignal = new AbortController().signal;
	const secondSignal = new AbortController().signal;
	const firstRead = query.getOwnerSettings({ signal: firstSignal });
	const secondRead = query.getOwnerSettings({ signal: secondSignal });
	let firstSettled = false;
	function noteFirstSettlement(): void {
		firstSettled = true;
	}
	void firstRead.then(noteFirstSettlement, noteFirstSettlement);
	void secondRead.catch(() => {});
	const earlier = settings("UTC");
	const later = settings("Asia/Tokyo");
	try {
		await vi.waitFor(() => {
			expect(getOwnerSettings.mock.calls).toEqual([
				[{ signal: firstSignal }],
				[{ signal: secondSignal }],
			]);
		});
		second.resolve(later);
		await expect(secondRead).resolves.toEqual(later);
		expect(firstSettled).toBe(false);
		first.resolve(earlier);
		await expect(firstRead).resolves.toEqual(earlier);
	} finally {
		first.resolve(earlier);
		second.resolve(later);
		await Promise.allSettled([firstRead, secondRead, query.close()]);
	}
});
