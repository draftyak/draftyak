import { Buffer } from "node:buffer";
import { once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runBundledChildStdio } from "../src/bundled-child-stdio.ts";
import { encodeBundledChildReply } from "../src/bundled-child-wire.ts";

const stop = Buffer.from("000000157b2276223a312c2274797065223a2273746f70227d", "hex");
const endpoint = { address: "127.0.0.1", port: 1234, hid: "test-hub" } as const;

describe("bundled Hub child stdio", () => {
	it("waits for the actual STOP write callback before reporting success", async () => {
		const commands = new PassThrough();
		const ready = Promise.withResolvers<void>();
		const writingStop = Promise.withResolvers<() => void>();
		const report = new Writable({
			write(frame: Buffer, _encoding, callback) {
				if (frame.equals(encodeBundledChildReply({ type: "ready", endpoint }))) {
					callback();
					ready.resolve();
				} else {
					expect(frame).toEqual(encodeBundledChildReply({ type: "stopped" }));
					writingStop.resolve(callback);
				}
			},
		});
		class Owner {
			retired = 0;

			async start() {
				return endpoint;
			}

			async retire() {
				this.retired++;
			}
		}
		const owner = new Owner();
		const result = runBundledChildStdio(owner, commands, report);
		const settled = vi.fn();
		void result.then(settled);

		await ready.promise;
		commands.end(stop);
		const release = await writingStop.promise;
		expect(owner.retired).toBe(1);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(settled).not.toHaveBeenCalled();
		release();

		expect(await result).toEqual({ startupFailed: false, status: "stopped" });
		report.end();
	});

	it("retires once when stdout is lost before readiness is available", async () => {
		const commands = new PassThrough({ emitClose: false });
		const ready = Promise.withResolvers<typeof endpoint>();
		const write = vi.fn();
		const output = new Writable({ write });
		const retire = vi.fn(async () => ready.resolve(endpoint));
		const result = runBundledChildStdio({ start: () => ready.promise, retire }, commands, output);

		output.destroy(new Error("controlled idle output error"));

		expect(await result).toEqual({ startupFailed: false, status: "control_failed" });
		expect(commands.destroyed).toBe(true);
		expect(retire).toHaveBeenCalledTimes(1);
		expect(write).not.toHaveBeenCalled();
	});

	it("handles a write callback error followed by a stream error", async () => {
		const commands = new PassThrough();
		const output = new Writable({
			write(_frame, _encoding, callback) {
				callback(new Error("controlled reply error"));
			},
		});
		const retire = vi.fn(async () => {});
		const result = runBundledChildStdio({ start: async () => endpoint, retire }, commands, output);

		expect(await result).toEqual({ startupFailed: false, status: "control_failed" });
		expect(retire).toHaveBeenCalledTimes(1);
	});

	it("refuses STOP success if stdout closes before its write callback", async () => {
		const commands = new PassThrough();
		const ready = Promise.withResolvers<typeof endpoint>();
		const writing = Promise.withResolvers<void>();
		const output = new Writable({
			write(frame: Buffer, _encoding, _callback) {
				expect(frame).toEqual(encodeBundledChildReply({ type: "stopped" }));
				writing.resolve();
			},
		});
		const retire = vi.fn(async () => ready.resolve(endpoint));
		const result = runBundledChildStdio({ start: () => ready.promise, retire }, commands, output);
		commands.end(stop);
		await writing.promise;
		output.destroy();

		expect(await result).toEqual({ startupFailed: false, status: "control_failed" });
		expect(retire).toHaveBeenCalledTimes(1);
	});

	it("observes an error queued before an already-closed output delivers it", async () => {
		const commands = new PassThrough();
		const output = new Writable({
			write: vi.fn(),
			destroy(error, callback) {
				callback(error);
			},
		});
		output.destroy(new Error("controlled terminal output error"));
		expect(output.closed).toBe(true);
		expect(output.listenerCount("error")).toBe(0);

		const retire = vi.fn(async () => {});
		const start = vi.fn(async () => endpoint);
		const result = await runBundledChildStdio({ start, retire }, commands, output);

		expect(result).toEqual({ startupFailed: false, status: "control_failed" });
		expect(retire).toHaveBeenCalledTimes(1);
		expect(start).not.toHaveBeenCalled();
		expect(output.listenerCount("error")).toBe(0);
	});

	it("does not start after the output is already closed", async () => {
		const commands = new PassThrough();
		const output = new Writable({ write: vi.fn() });
		const closed = once(output, "close");
		output.end();
		await closed;
		const retire = vi.fn(async () => {});
		const start = vi.fn(async () => endpoint);

		expect(await runBundledChildStdio({ start, retire }, commands, output)).toEqual({
			startupFailed: false,
			status: "control_failed",
		});
		expect(start).not.toHaveBeenCalled();
		expect(retire).toHaveBeenCalledTimes(1);
		for (const event of ["error", "finish", "close"]) {
			expect(output.listenerCount(event)).toBe(0);
		}
	});
});
