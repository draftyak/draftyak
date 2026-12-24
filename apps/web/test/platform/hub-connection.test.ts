// @vitest-environment node
import { EventFrame } from "@draftyak/protocol/device-api";
import { describe, expect, it, vi } from "vitest";
import { createHubConnection } from "../../src/platform/hub-connection.ts";
import type { SpaPlatform } from "../../src/platform/spa-platform.ts";

const request = (signal?: AbortSignal) =>
	new Request("https://dytest-hub.example.invalid/api/v1/settings", { signal });
const ready = EventFrame.parse({ type: "ready", cursor: "DYTEST-1" });

function fixture(overrides: Partial<SpaPlatform> = {}) {
	const platform = {
		fetch: vi.fn<SpaPlatform["fetch"]>(overrides.fetch ?? (async () => new Response("{}"))),
		events: vi.fn<SpaPlatform["events"]>(overrides.events ?? (async () => {})),
		close: vi.fn<SpaPlatform["close"]>(overrides.close ?? (async () => {})),
	};
	const hub = createHubConnection(platform);
	const notify = vi.fn();
	hub.subscribe(notify);
	return { platform, hub, notify };
}

async function flush(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

describe("hub connection", () => {
	it("passes requests and frames through unchanged and notes the first answer once", async () => {
		const answer = new Response("{}", { status: 503 });
		const { hub, platform, notify } = fixture({ fetch: async () => answer });
		expect(hub.getReach()).toBe("unknown");
		const asked = request();
		expect(await hub.platform.fetch(asked)).toBe(answer);
		expect(platform.fetch).toHaveBeenCalledExactlyOnceWith(asked);
		expect(hub.getReach()).toBe("reached");
		await hub.platform.fetch(request());
		expect(notify).toHaveBeenCalledTimes(1);

		const receive = vi.fn();
		const { signal } = new AbortController();
		platform.events.mockImplementation(async (_request, _signal, send) => send(ready));
		await hub.platform.events({ after: "DYTEST-0" }, signal, receive);
		expect(platform.events).toHaveBeenCalledExactlyOnceWith(
			{ after: "DYTEST-0" },
			signal,
			expect.any(Function),
		);
		expect(receive).toHaveBeenCalledExactlyOnceWith(ready);
	});

	it("counts a frame of the event stream as an answer", async () => {
		const { hub } = fixture({ events: async (_request, _signal, send) => send(ready) });
		await hub.platform.events({ after: null }, new AbortController().signal, vi.fn());
		expect(hub.getReach()).toBe("reached");
	});

	it("notes a request without an answer until the first answer, and never afterwards", async () => {
		const { hub, platform, notify } = fixture();
		platform.fetch.mockRejectedValue(new Error("DYTEST off"));
		await expect(hub.platform.fetch(request())).rejects.toThrow("DYTEST off");
		await expect(hub.platform.fetch(request())).rejects.toThrow("DYTEST off");
		expect(hub.getReach()).toBe("unreachable");
		expect(notify).toHaveBeenCalledTimes(1);
		platform.fetch.mockResolvedValueOnce(new Response("{}"));
		await hub.platform.fetch(request());
		expect(hub.getReach()).toBe("reached");
		await expect(hub.platform.fetch(request())).rejects.toThrow("DYTEST off");
		expect(hub.getReach()).toBe("reached");
		expect(notify).toHaveBeenCalledTimes(2);
	});

	it("doesn't take a cancelled request for a missing hub", async () => {
		const { hub, notify } = fixture({
			fetch: (asked) =>
				new Promise((_resolve, reject) => {
					asked.signal.addEventListener("abort", () => reject(new Error("DYTEST cancelled")));
				}),
		});
		const cancel = new AbortController();
		const asked = hub.platform.fetch(request(cancel.signal));
		cancel.abort();
		await expect(asked).rejects.toThrow("DYTEST cancelled");
		expect(hub.getReach()).toBe("unknown");
		expect(notify).not.toHaveBeenCalled();
	});

	it("closes the platform once, waits for open work and refuses everything afterwards", async () => {
		const fetched = Promise.withResolvers<Response>();
		const streamed = Promise.withResolvers<void>();
		const { hub, platform, notify } = fixture({
			fetch: () => fetched.promise,
			events: () => streamed.promise,
		});
		const open = [
			hub.platform.fetch(request()),
			hub.platform.events({ after: null }, new AbortController().signal, vi.fn()),
		];
		const closing = hub.close();
		expect(hub.close()).toBe(closing);
		expect(platform.close).toHaveBeenCalledTimes(1);
		const settled = vi.fn();
		void closing.then(settled);
		await expect(hub.platform.fetch(request())).rejects.toThrow(/^HUB_UNAVAILABLE$/);
		await expect(
			hub.platform.events({ after: null }, new AbortController().signal, vi.fn()),
		).rejects.toThrow(/^HUB_UNAVAILABLE$/);
		expect(platform.fetch).toHaveBeenCalledTimes(1);
		expect(platform.events).toHaveBeenCalledTimes(1);
		streamed.resolve();
		await flush();
		expect(settled).not.toHaveBeenCalled();
		fetched.resolve(new Response("{}"));
		await Promise.all([closing, ...open]);
		expect(hub.getReach()).toBe("unknown");
		expect(notify).not.toHaveBeenCalled();
	});

	it.each([
		["rejects", () => Promise.reject(new Error("DYTEST private"))],
		[
			"throws",
			() => {
				throw new Error("DYTEST private");
			},
		],
	])("reports a platform whose close %s without its reason", async (_label, close) => {
		const { hub } = fixture({ close });
		await expect(hub.close()).rejects.toThrow(/^Hub connection cleanup failed$/);
	});

	it("notifies only the observers that are still there", async () => {
		const { hub, notify } = fixture();
		const other = vi.fn();
		const stop = hub.subscribe(notify);
		hub.subscribe(other);
		stop();
		stop();
		await hub.platform.fetch(request());
		expect(notify).toHaveBeenCalledTimes(1);
		expect(other).toHaveBeenCalledTimes(1);
	});
});
