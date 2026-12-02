import type { Buffer } from "node:buffer";
import { stdin, stdout } from "node:process";
import type { Readable, Writable } from "node:stream";
import {
	type BundledChildControl,
	type BundledChildControlResult,
	runBundledChildControl,
} from "./bundled-child-lifetime.ts";

/**
 * Uses the child's exclusive control streams for one original lifetime.
 * A supplied reply stream must signal terminal loss even while idle.
 */
export function runBundledChildStdio(
	lifetime: Pick<BundledChildControl, "start" | "retire">,
	commands: Readable = stdin,
	replies: Writable = stdout,
): Promise<BundledChildControlResult> {
	const failed = new AbortController();
	const unavailable = new Error("Bundled Hub reply stream unavailable");
	let pending: (() => void) | undefined;

	function loseOutput(): void {
		failed.abort();
		pending?.();
	}

	// The stream can emit error after its write callback reports a failure.
	if (!replies.closed) {
		replies.on("error", loseOutput);
		replies.once("finish", loseOutput);
		replies.once("close", () => {
			loseOutput();
			replies.off("error", loseOutput);
			replies.off("finish", loseOutput);
		});
	}
	if (!replies.writable) loseOutput();

	function writeReply(frame: Buffer): Promise<void> {
		return new Promise((resolve, reject) => {
			if (failed.signal.aborted) {
				reject(unavailable);
				return;
			}

			function rejectWrite(): void {
				pending = undefined;
				reject(unavailable);
			}

			pending = rejectWrite;
			try {
				replies.write(frame, (error) => {
					if (pending !== rejectWrite) return;
					if (error) {
						loseOutput();
						return;
					}
					pending = undefined;
					resolve();
				});
			} catch {
				loseOutput();
			}
		});
	}

	return runBundledChildControl({
		start: () => lifetime.start(),
		retire: () => lifetime.retire(),
		commands,
		writeReply,
		replyFailure: failed.signal,
	});
}
