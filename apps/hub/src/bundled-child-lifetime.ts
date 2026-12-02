import type { Buffer } from "node:buffer";
import type { Readable } from "node:stream";
import type { NativeDeviceEndpoint } from "./api/device/context.ts";
import {
	type BundledChildReply,
	encodeBundledChildReply,
	readBundledChildStop,
} from "./bundled-child-wire.ts";

export interface BundledChildControl {
	readonly commands: Readable;
	readonly writeReply: (frame: Buffer) => Promise<void>;
	readonly replyFailure?: AbortSignal;
	readonly start: () => Promise<NativeDeviceEndpoint>;
	/**
	 * Retires the original owner, including partial or late startup, physical
	 * cleanup and that owner's Session close. Available before start runs.
	 */
	readonly retire: () => Promise<void>;
}

export interface BundledChildControlResult {
	readonly startupFailed: boolean;
	readonly status: "stopped" | "parent_closed" | "control_failed" | "retirement_failed";
}

/**
 * Handles one retained child lifetime. An unresolved result does not release
 * the original owner. The caller owns that lifetime and the actual stdio.
 */
export async function runBundledChildControl({
	commands,
	writeReply,
	replyFailure,
	start,
	retire,
}: BundledChildControl): Promise<BundledChildControlResult> {
	let retirement: Promise<boolean> | undefined;
	let report: Promise<void> | undefined;
	let startupFailed = false;

	function retireOnce(): Promise<boolean> {
		retirement ??= Promise.resolve()
			.then(retire)
			.then(
				() => true,
				() => false,
			);
		return retirement;
	}

	async function write(reply: BundledChildReply): Promise<void> {
		await writeReply(encodeBundledChildReply(reply));
	}

	const failedWrite = Promise.withResolvers<"control_failed">();

	function loseControl(): void {
		void retireOnce();
		failedWrite.resolve("control_failed");
		if (!commands.destroyed) commands.destroy();
	}

	function reportStartup(reply: BundledChildReply): void {
		report = write(reply).catch((error: unknown) => {
			loseControl();
			throw error;
		});
		void report.catch(() => {});
	}

	const next = readBundledChildStop(commands).then(
		(command) => {
			void retireOnce();
			return command;
		},
		() => {
			void retireOnce();
			return "control_failed" as const;
		},
	);

	replyFailure?.addEventListener("abort", loseControl, { once: true });
	if (replyFailure?.aborted) loseControl();

	void (async () => {
		if (retirement !== undefined) return;
		try {
			const endpoint = await start();
			if (retirement === undefined) reportStartup({ type: "ready", endpoint });
		} catch {
			if (retirement === undefined) {
				startupFailed = true;
				void retireOnce();
				reportStartup({ type: "start_failed" });
			}
		}
	})();

	try {
		const command = await Promise.race([next, failedWrite.promise]);
		const retired = await retireOnce();
		try {
			// A readiness write already in flight drains before the final reply.
			// It must never delay requesting retirement.
			await report;
			if (command === "stop") {
				await write({ type: retired ? "stopped" : "retirement_failed" });
			}
		} catch {
			return { startupFailed, status: retired ? "control_failed" : "retirement_failed" };
		}

		if (!retired) return { startupFailed, status: "retirement_failed" };
		return {
			startupFailed,
			status: command === "stop" ? "stopped" : command === "eof" ? "parent_closed" : command,
		};
	} finally {
		replyFailure?.removeEventListener("abort", loseControl);
	}
}
