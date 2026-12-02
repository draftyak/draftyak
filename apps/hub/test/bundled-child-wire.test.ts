import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { encodeBundledChildReply, readBundledChildStop } from "../src/bundled-child-wire.ts";

function frame(payload: string): Buffer {
	const body = Buffer.from(payload, "utf8");
	const header = Buffer.alloc(4);
	header.writeUInt32BE(body.length);
	return Buffer.concat([header, body]);
}

async function* chunks(...parts: Uint8Array[]): AsyncIterable<Uint8Array> {
	yield* parts;
}

const stop = frame('{"v":1,"type":"stop"}');

describe("bundled Hub child control wire", () => {
	it("recognizes the original stop across split prefix and payload", async () => {
		await expect(
			readBundledChildStop(chunks(stop.subarray(0, 2), stop.subarray(2, 7), stop.subarray(7))),
		).resolves.toBe("stop");
	});

	it("consumes only the original stop when requests arrive together", async () => {
		await expect(readBundledChildStop(chunks(Buffer.concat([stop, stop])))).resolves.toBe("stop");
	});

	it("distinguishes clean EOF from a truncated request", async () => {
		await expect(readBundledChildStop(chunks())).resolves.toBe("eof");
		await expect(readBundledChildStop(chunks(stop.subarray(0, 2)))).rejects.toThrow("Incomplete");
		await expect(readBundledChildStop(chunks(stop.subarray(0, -1)))).rejects.toThrow("Incomplete");
	});

	it("refuses a different length and does not interpret other JSON requests", async () => {
		await expect(readBundledChildStop(chunks(Buffer.from([0, 0, 16, 1])))).rejects.toThrow(
			"Invalid",
		);
		await expect(
			readBundledChildStop(chunks(frame('{"v":1,"v":1,"type":"stop"}'))),
		).rejects.toThrow("Invalid");
	});

	it("refuses a same-length non-STOP payload", async () => {
		const unknown = frame('{"v":1,"type":"noop"}');
		expect(unknown.length).toBe(stop.length);
		await expect(readBundledChildStop(chunks(unknown))).rejects.toThrow("Invalid");
	});

	it("writes the three fixed status and acknowledgement payloads", () => {
		for (const type of ["start_failed", "stopped", "retirement_failed"] as const) {
			expect(encodeBundledChildReply({ type })).toEqual(frame(`{"v":1,"type":"${type}"}`));
		}
	});

	it("writes only admitted endpoint fields in readiness", () => {
		const endpoint = {
			address: "127.0.0.1" as const,
			port: 1234,
			hid: "test-hub",
			extra: "irrelevant",
		};
		expect(encodeBundledChildReply({ type: "ready", endpoint })).toEqual(
			frame(
				'{"v":1,"type":"ready","endpoint":{"address":"127.0.0.1","port":1234,"hid":"test-hub"}}',
			),
		);
	});
});
