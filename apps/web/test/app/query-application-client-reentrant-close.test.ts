// @vitest-environment node
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import {
	type ApplicationClient,
	createQueryApplicationClient,
} from "../../src/app/query-application-client.ts";

it("joins an account-page request that calls close before returning its promise", async () => {
	const entered = Promise.withResolvers<void>();
	const page = Promise.withResolvers<Awaited<ReturnType<ApplicationClient["pageAccounts"]>>>();
	const emptyPage = { accounts: [], nextId: null };
	const unexpectedSettings = async (): Promise<never> => {
		throw new Error("DYTEST unexpected settings request");
	};
	let closed = false;
	let calls = 0;
	let closing: Promise<void> | undefined;
	const query = createQueryApplicationClient({
		getOwnerSettings: unexpectedSettings,
		putOwnerSettings: unexpectedSettings,
		pageAccounts() {
			calls++;
			closing = query.close();
			void closing.then(
				() => {
					closed = true;
				},
				() => {},
			);
			entered.resolve();
			return page.promise;
		},
	});
	const request = query.pageAccounts();
	void request.catch(() => {});
	try {
		await entered.promise;
		expect(query.close()).toBe(closing);
		await expect(query.pageAccounts()).rejects.toThrow("Application request unavailable");
		await setImmediate();
		expect(calls).toBe(1);
		expect(closed).toBe(false);

		page.resolve(emptyPage);
		await expect(request).resolves.toEqual(emptyPage);
		await closing;
		expect(closed).toBe(true);
	} finally {
		page.resolve(emptyPage);
		await Promise.allSettled([request, query.close()]);
	}
});
