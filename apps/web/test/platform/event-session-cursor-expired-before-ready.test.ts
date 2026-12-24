// @vitest-environment node
import { EventFrame, type EventsRequest } from "@draftyak/protocol/device-api";
import { afterEach, expect, it, vi } from "vitest";
import { createEventSession } from "../../src/platform/event-session.ts";

interface Stream {
	readonly request: EventsRequest;
	readonly signal: AbortSignal;
	readonly receive: (frame: EventFrame) => void;
	readonly completion: PromiseWithResolvers<void>;
}

function at<T>(values: readonly T[], index: number): T {
	const value = values[index];
	if (value === undefined) throw new Error(`Expected operation ${index}`);
	return value;
}

const ready = (cursor: string) => EventFrame.parse({ type: "ready", cursor });

afterEach(() => vi.useRealTimers());

it("restarts from a null cursor after a resumed stream expires before ready", async () => {
	vi.useFakeTimers();
	const streams: Stream[] = [];
	const readbacks: PromiseWithResolvers<void>[] = [];
	const session = createEventSession({
		platform: {
			events(request, signal, receive) {
				const completion = Promise.withResolvers<void>();
				streams.push({ request, signal, receive, completion });
				return completion.promise;
			},
		},
		refetch() {
			const completion = Promise.withResolvers<void>();
			readbacks.push(completion);
			return completion.promise;
		},
	});

	try {
		session.start();
		const first = at(streams, 0);
		first.receive(ready("DYTEST-committed"));
		at(readbacks, 0).resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(session.getState().refresh.cursor).toBe("DYTEST-committed");
		first.completion.resolve();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(250);

		const resumed = at(streams, 1);
		expect(resumed.request).toEqual({ after: "DYTEST-committed" });
		resumed.receive(EventFrame.parse({ type: "reset", reason: "cursor_expired" }));
		expect(resumed.signal.aborted).toBe(true);
		expect(session.getState().refresh.cursor).toBeNull();
		resumed.receive(ready("DYTEST-retired"));
		await vi.advanceTimersByTimeAsync(1_000);
		expect(session.getState().connection.status).not.toBe("streaming");
		expect(readbacks).toHaveLength(1);
		expect(streams).toHaveLength(2);
		expect(session.getState().refresh.cursor).toBeNull();

		resumed.completion.resolve();
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(500);
		const replacement = at(streams, 2);
		expect(replacement.request).toEqual({ after: null });
		expect(readbacks).toHaveLength(1);
		replacement.receive(ready("DYTEST-recovered"));
		expect(readbacks).toHaveLength(2);
		expect(session.getState().refresh.cursor).toBeNull();
		at(readbacks, 1).resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(session.getState().refresh).toEqual({ status: "current", cursor: "DYTEST-recovered" });
	} finally {
		const closing = session.close();
		for (const stream of streams) stream.completion.resolve();
		for (const readback of readbacks) readback.resolve();
		await closing;
	}
});
