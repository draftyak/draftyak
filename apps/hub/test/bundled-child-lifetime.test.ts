import { Buffer } from "node:buffer";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runBundledChildControl } from "../src/bundled-child-lifetime.ts";
import { encodeBundledChildReply } from "../src/bundled-child-wire.ts";

const stop = Buffer.from("000000157b2276223a312c2274797065223a2273746f70227d", "hex");
const endpoint = { address: "127.0.0.1", port: 1234, hid: "test-hub" } as const;

describe("bundled Hub child lifetime", () => {
	it("fences late readiness and waits for the original retirement before one STOP reply", async () => {
		const commands = new PassThrough();
		const ready = Promise.withResolvers<typeof endpoint>();
		const retired = Promise.withResolvers<void>();
		const retiring = Promise.withResolvers<void>();
		const retire = vi.fn(() => {
			retiring.resolve();
			return retired.promise;
		});
		const writeReply = vi.fn(async (_frame: Buffer) => {});
		const outcome = runBundledChildControl({
			commands,
			writeReply,
			start: () => ready.promise,
			retire,
		});

		commands.end(Buffer.concat([stop, stop]));
		await retiring.promise;
		ready.resolve(endpoint);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(writeReply).not.toHaveBeenCalled();
		retired.resolve();

		expect(await outcome).toEqual({ startupFailed: false, status: "stopped" });
		expect(retire).toHaveBeenCalledTimes(1);
		expect(writeReply.mock.calls).toEqual([[encodeBundledChildReply({ type: "stopped" })]]);
	});

	it.each([true, false])(
		"reuses completed startup-failure cleanup for a delayed STOP (positive acknowledgement %s)",
		async (successful) => {
			const commands = new PassThrough();
			const failureReported = Promise.withResolvers<void>();
			const replies: Buffer[] = [];
			const cleanup = Promise.withResolvers<void>();
			const retire = vi.fn(() => cleanup.promise);
			const outcome = runBundledChildControl({
				commands,
				start: async () => {
					throw new Error("startup failed");
				},
				retire,
				writeReply: async (frame) => {
					replies.push(frame);
					failureReported.resolve();
				},
			});

			await failureReported.promise;
			expect(replies).toEqual([encodeBundledChildReply({ type: "start_failed" })]);
			expect(retire).toHaveBeenCalledTimes(1);
			if (successful) cleanup.resolve();
			else cleanup.reject(new Error("cleanup failed"));
			await new Promise<void>((resolve) => setImmediate(resolve));
			commands.end(stop);

			const status = successful ? "stopped" : "retirement_failed";
			expect(await outcome).toEqual({ startupFailed: true, status });
			expect(retire).toHaveBeenCalledTimes(1);
			expect(replies).toEqual([
				encodeBundledChildReply({ type: "start_failed" }),
				encodeBundledChildReply({ type: status }),
			]);
		},
	);

	it("starts retirement while an earlier readiness write is still in flight", async () => {
		const commands = new PassThrough();
		const writing = Promise.withResolvers<void>();
		const flush = Promise.withResolvers<void>();
		const retiring = Promise.withResolvers<void>();
		const writeReply = vi.fn(async (_frame: Buffer) => {
			writing.resolve();
			await flush.promise;
		});
		const outcome = runBundledChildControl({
			commands,
			start: async () => endpoint,
			retire: async () => retiring.resolve(),
			writeReply,
		});

		await writing.promise;
		commands.end(stop);
		await retiring.promise;
		expect(writeReply.mock.calls).toEqual([[encodeBundledChildReply({ type: "ready", endpoint })]]);
		flush.resolve();

		expect(await outcome).toEqual({ startupFailed: false, status: "stopped" });
		expect(writeReply.mock.calls).toEqual([
			[encodeBundledChildReply({ type: "ready", endpoint })],
			[encodeBundledChildReply({ type: "stopped" })],
		]);
	});

	it.each([
		[undefined, "parent_closed"],
		[stop.subarray(0, 6), "control_failed"],
	] as const)(
		"retains cleanup without a positive STOP reply on EOF or truncation",
		async (bytes, status) => {
			const commands = new PassThrough();
			const ready = Promise.withResolvers<typeof endpoint>();
			const writeReply = vi.fn(async (_frame: Buffer) => {});
			const retire = vi.fn(async () => ready.resolve(endpoint));
			const outcome = runBundledChildControl({
				commands,
				writeReply,
				start: () => ready.promise,
				retire,
			});
			commands.end(bytes);

			expect(await outcome).toEqual({ startupFailed: false, status });
			expect(retire).toHaveBeenCalledTimes(1);
			expect(writeReply).not.toHaveBeenCalled();
		},
	);

	it("does not report STOP success when the final acknowledgement write fails", async () => {
		const commands = new PassThrough();
		const ready = Promise.withResolvers<typeof endpoint>();
		const retire = vi.fn(async () => ready.resolve(endpoint));
		const writeReply = vi.fn(async (_frame: Buffer) => {
			throw new Error("acknowledgement write failed");
		});
		const outcome = runBundledChildControl({
			commands,
			writeReply,
			start: () => ready.promise,
			retire,
		});
		commands.end(stop);

		expect(await outcome).toEqual({ startupFailed: false, status: "control_failed" });
		expect(retire).toHaveBeenCalledTimes(1);
		expect(writeReply.mock.calls).toEqual([[encodeBundledChildReply({ type: "stopped" })]]);
	});

	it.each([true, false])(
		"retires on reply failure while input is open (close event %s)",
		async (emitClose) => {
			const commands = new PassThrough({ emitClose });
			const retire = vi.fn(async () => {});
			const outcome = runBundledChildControl({
				commands,
				start: async () => endpoint,
				retire,
				writeReply: async () => {
					throw new Error("output failed");
				},
			});

			expect(await outcome).toEqual({ startupFailed: false, status: "control_failed" });
			expect(commands.destroyed).toBe(true);
			expect(retire).toHaveBeenCalledTimes(1);
		},
	);
});
