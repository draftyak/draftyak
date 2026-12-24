import type { Writable } from "node:stream";
import { displayHubId } from "@draftyak/protocol/pairing";

export type SidecarOutputCode = "SIDECAR_OUTPUT_LOST" | "SIDECAR_OUTPUT_VALUE";

/** Fixed and content-free: the stream's own error is never carried. */
export class SidecarOutputError extends Error {
	readonly code: SidecarOutputCode;
	constructor(code: SidecarOutputCode) {
		super(code);
		this.name = "SidecarOutputError";
		this.code = code;
	}
}

export interface SidecarOutput {
	/** Says that the store opens next, which can take minutes and lets the hub do nothing else. */
	opening(): Promise<void>;
	/** Names the loopback port the hub listens on and the SPKI hash the app pins there. */
	ready(endpoint: { readonly port: number; readonly hid: string }): Promise<void>;
	/** Asks the app to keep the machine awake until this epoch millisecond; null lets it sleep. */
	keepAwake(untilMs: number | null): Promise<void>;
	/** Settles once the stream can't carry another frame. */
	readonly lost: Promise<void>;
}

/**
 * The hub's frames to the desktop app: a four-byte big-endian length, then one JSON object. A call
 * settles once the stream has taken its whole frame. The stream's write is captured here, so the
 * caller can send every other writer elsewhere afterwards.
 */
export function openSidecarOutput(output: Writable): SidecarOutput {
	const write = output.write;
	const pending = new Set<() => void>();
	const { promise: lost, resolve: lose } = Promise.withResolvers<void>();
	let open = output.writable;

	function close(): void {
		open = false;
		for (const fail of pending) fail();
		pending.clear();
		lose();
	}

	// This listener stays: a stream can emit an error after its write callback reported it.
	output.on("error", close);
	output.once("finish", close);
	output.once("close", close);
	if (!open) close();

	function send(frame: object): Promise<void> {
		const body = Buffer.from(JSON.stringify(frame), "utf8");
		const bytes = Buffer.alloc(4 + body.length);
		bytes.writeUInt32BE(body.length);
		body.copy(bytes, 4);
		return new Promise((resolve, reject) => {
			const fail = (): void => reject(new SidecarOutputError("SIDECAR_OUTPUT_LOST"));
			if (!open) {
				fail();
				return;
			}
			pending.add(fail);
			write.call(output, bytes, "utf8", (error) => {
				if (error) {
					close();
					return;
				}
				pending.delete(fail);
				resolve();
			});
		});
	}

	return Object.freeze({
		lost,
		opening: () => send({ opening: true }),
		ready: async ({ port, hid }: { readonly port: number; readonly hid: string }) =>
			send({ ready: true, l2Port: port, hubId: displayHubId(hid), hid }),
		keepAwake: async (untilMs: number | null) => {
			// JSON turns NaN into null, which would let the machine sleep.
			if (untilMs !== null && (!Number.isSafeInteger(untilMs) || untilMs < 0))
				throw new SidecarOutputError("SIDECAR_OUTPUT_VALUE");
			await send({ keepAwake: untilMs });
		},
	});
}
