import { Buffer } from "node:buffer";
import type { NativeDeviceEndpoint } from "./api/device/context.ts";

const maximumPayloadBytes = 4096;

function encodeFrame(payload: string): Buffer {
	const bytes = Buffer.from(payload, "utf8");
	if (bytes.length === 0 || bytes.length > maximumPayloadBytes) {
		throw new Error("Invalid bundled Hub control payload length");
	}

	const frame = Buffer.alloc(4 + bytes.length);
	frame.writeUInt32BE(bytes.length);
	bytes.copy(frame, 4);
	return frame;
}

const stopFrame = encodeFrame('{"v":1,"type":"stop"}');

/**
 * Recognizes the one parent request. A clean EOF before a request starts
 * requests cleanup without an acknowledgement. The request direction closes
 * after STOP, so subsequent bytes cannot initiate another retirement.
 */
export async function readBundledChildStop(
	input: AsyncIterable<Uint8Array>,
): Promise<"stop" | "eof"> {
	let matched = 0;
	for await (const chunk of input) {
		const expected = stopFrame.subarray(matched, matched + chunk.length);
		if (!expected.equals(chunk.subarray(0, expected.length))) {
			throw new Error("Invalid bundled Hub stop frame");
		}

		matched += expected.length;
		if (matched === stopFrame.length) return "stop";
	}

	if (matched !== 0) throw new Error("Incomplete bundled Hub stop frame");
	return "eof";
}

export type BundledChildReply =
	| { type: "ready"; endpoint: NativeDeviceEndpoint }
	| { type: "start_failed" | "stopped" | "retirement_failed" };

export function encodeBundledChildReply(reply: BundledChildReply): Buffer {
	if (reply.type === "ready") {
		const { address, port, hid } = reply.endpoint;
		return encodeFrame(
			JSON.stringify({ v: 1, type: reply.type, endpoint: { address, port, hid } }),
		);
	}

	return encodeFrame(JSON.stringify({ v: 1, type: reply.type }));
}
