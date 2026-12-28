// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopBridge, DesktopCall, DesktopReply } from "../../src/desktop/desktop-bridge.ts";
import { type HubTrouble, leaseBridge } from "../../src/desktop/leased-bridge.ts";
import { createSnapshotStore, type SnapshotStore } from "../../src/platform/snapshot-store.ts";
import { type FakeBridge, fakeBridge, reply, status } from "./desktop-fixtures.ts";

const CALL: DesktopCall = { operation: "status", id: null, before: null, body: null };
const refusal = (code: string) => Object.assign(new Error("DYTEST private"), { code });
let native: FakeBridge;
let trouble: SnapshotStore<HubTrouble>;
let lease: DesktopBridge;
const askAgain = vi.fn();
const code = (): string | null | undefined => trouble.getSnapshot()?.code;
const ask = (signal = new AbortController().signal) =>
	lease.request(CALL, signal).then(
		() => "answered",
		() => "failed",
	);
const listen = (receive = (_frame: string) => {}, signal = new AbortController().signal) =>
	lease.subscribe(null, signal, receive).then(
		() => "ended",
		() => "failed",
	);
/** Holds the answer to the next question until the test gives it. */
function hold(): PromiseWithResolvers<DesktopReply> {
	const held = Promise.withResolvers<DesktopReply>();
	native.answer = () => held.promise;
	return held;
}

beforeEach(() => {
	askAgain.mockClear();
	native = fakeBridge(() => reply(status));
	trouble = createSnapshotStore<HubTrouble>(null);
	lease = leaseBridge(native, askAgain, trouble);
});

describe("questions", () => {
	it("notes why one wasn't answered until the next answer, and asks the app about the hub", async () => {
		native.answer = () => Promise.reject(refusal("HUB_UNREACHABLE"));
		expect(await ask()).toBe("failed");
		expect(code()).toBe("HUB_UNREACHABLE");
		expect(askAgain).toHaveBeenCalledOnce();
		native.answer = () => Promise.reject(new Error("DYTEST private"));
		await ask();
		expect(trouble.getSnapshot()).toEqual({ code: null });
		native.answer = () => reply({ code: "NOT_FOUND" }, 404);
		expect(await ask()).toBe("answered");
		expect(trouble.getSnapshot()).toBeNull();
		expect(askAgain).toHaveBeenCalledTimes(2);
	});

	it("learns nothing about the hub from a question that the app doesn't pass on", async () => {
		native.answer = () => Promise.reject(refusal("HUB_OPERATION_FORBIDDEN"));
		await ask();
		expect(trouble.getSnapshot()).toBeNull();
		native.answer = () => Promise.reject(refusal("HUB_UNREACHABLE"));
		await ask();
		native.answer = () => Promise.reject(refusal("HUB_OPERATION_FORBIDDEN"));
		await ask();
		expect(code()).toBe("HUB_UNREACHABLE");
	});

	it("forgets the late failure of a question from before an answer", async () => {
		const old = hold();
		const first = ask();
		native.answer = () => reply(status);
		await ask();
		old.reject(refusal("HUB_TIMED_OUT"));
		expect(await first).toBe("failed");
		expect(trouble.getSnapshot()).toBeNull();
	});

	it("notes nothing for a question that the application gave up", async () => {
		const stopped = new AbortController();
		const held = hold();
		const question = ask(stopped.signal);
		stopped.abort();
		held.reject(refusal("NATIVE_CALL_FAILED"));
		expect(await question).toBe("failed");
		expect(trouble.getSnapshot()).toBeNull();
		expect(askAgain).not.toHaveBeenCalled();
	});
});

describe("live updates", () => {
	it("note why they didn't begin, but not why they ended", async () => {
		native.subscribe = () => Promise.reject(refusal("HUB_UNREACHABLE"));
		expect(await listen()).toBe("failed");
		expect(code()).toBe("HUB_UNREACHABLE");
		native.subscribe = async (_after, _signal, receive) => {
			receive("DYTEST frame");
			throw refusal("HUB_DISCONNECTED");
		};
		const receive = vi.fn();
		expect(await listen(receive)).toBe("failed");
		expect(receive.mock.calls).toEqual([["DYTEST frame"]]);
		expect(trouble.getSnapshot()).toBeNull();
		expect(askAgain).toHaveBeenCalledTimes(2);
	});

	it("show that the hub answers when only they are refused", async () => {
		native.answer = () => Promise.reject(refusal("HUB_UNREACHABLE"));
		await ask();
		native.subscribe = () => Promise.reject(refusal("HUB_EVENTS_REFUSED"));
		await listen();
		expect(trouble.getSnapshot()).toBeNull();
	});
});

it("never closes the bridge, which outlives it", async () => {
	await lease.close();
	expect(native.closes).toBe(0);
});
