import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { HOST_FRAME_TAG, HostFetchParams, HostMessage } from "@draftyak/protocol/host-channel";

// Readiness, ported from the SDK's stdio test helper.
export const STDIO_FIXTURE_STARTUP_MS = 10_000;
export const STDIO_FIXTURE_REQUEST_MS = 3_000;
const DIAGNOSTIC_CHARS = 65_536;

export function stdioFixtureRequestDeadline(): number {
	return performance.now() + STDIO_FIXTURE_REQUEST_MS;
}

export interface StdioFixture {
	readonly stopped: Promise<void>;
	stderrText(): string;
	nextLine(
		iterator: AsyncIterator<string>,
		method: string,
		id: unknown,
		monotonicDeadline?: number,
	): Promise<string>;
	checkId(actual: unknown, expected: unknown, method: string): void;
}

export function observeStdioFixture(child: ChildProcessWithoutNullStreams): StdioFixture {
	const started = performance.now();
	const changes = new Set<() => void>();
	const stopped = Promise.withResolvers<void>();
	let closed = false;
	let stdoutEOF = false;
	let stderr = "";
	let failure = "";
	const changed = (): void => {
		for (const listener of [...changes]) listener();
	};
	child.stderr.on("data", (chunk: Buffer) => {
		stderr = `${stderr}${chunk.toString("utf8")}`.slice(0, DIAGNOSTIC_CHARS);
		changed();
	});
	child.stdout.once("end", () => {
		stdoutEOF = true;
		changed();
	});
	const recordFailure = (error: Error): void => {
		failure = error.message.slice(0, 1024);
		changed();
	};
	child.on("error", recordFailure);
	child.stdin.on("error", recordFailure);
	child.once("close", () => {
		closed = true;
		stopped.resolve();
		changed();
	});
	const describe = (method: string, id: unknown): string =>
		`method=${method}; id=${String(id).slice(0, 128)}; elapsedMs=${Math.max(0, performance.now() - started)}; stdoutEOF=${stdoutEOF}; closed=${closed}; exit=${child.exitCode}; signal=${child.signalCode}; stderr=${stderr}`;
	const error = (reason: string, method: string, id: unknown): Error =>
		new Error(
			`Fixture ${reason}; ${describe(method, id)}${failure ? `; childError=${failure}` : ""}`,
		);
	return {
		stopped: stopped.promise,
		stderrText: () => stderr,
		async nextLine(iterator, method, id, monotonicDeadline = stdioFixtureRequestDeadline()) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let failed: (() => void) | undefined;
			try {
				const childFailure = new Promise<never>((_, reject) => {
					failed = () => {
						if (failure) reject(error("child error", method, id));
					};
					changes.add(failed);
					failed();
				});
				const line = await Promise.race([
					iterator.next(),
					childFailure,
					new Promise<never>((_, reject) => {
						timer = setTimeout(
							() => reject(error("response timeout", method, id)),
							Math.max(0, monotonicDeadline - performance.now()),
						);
					}),
				]);
				if (failure) throw error("child error", method, id);
				if (line.done) throw error("stdout EOF", method, id);
				return line.value;
			} finally {
				if (failed) changes.delete(failed);
				clearTimeout(timer);
			}
		},
		checkId(actual, expected, method) {
			if (actual !== expected) throw error("reply correlation mismatch", method, expected);
		},
	};
}

export interface UpstreamCall {
	readonly method: string;
	readonly url: string;
	readonly headers: readonly (readonly [string, string])[];
	readonly body: Buffer;
	readonly stream: unknown;
}
/** What the scripted upstream answers: a status, headers and the body bytes. */
export interface ScriptedAnswer {
	readonly status: number;
	readonly headers: readonly (readonly [string, string])[];
	readonly body: Uint8Array;
}

export interface ScriptedHost {
	readonly stdinBytes: Buffer[];
	readonly stdoutBytes: Buffer[];
	readonly stderrBytes: Buffer[];
	readonly upstream: UpstreamCall[];
	readonly hostFetches: HostFetchParams[];
	write(text: string): void;
	/** Handles one host frame line; returns false for any other line. */
	handle(line: string): boolean;
}

/**
 * The scripted host for a plugin child: each host/fetch gets a streamId and host/stream.chunk
 * frames, never an inline body. Only its upstream side sees the canary bearer.
 */
export function scriptedHost(options: {
	readonly child: ChildProcessWithoutNullStreams;
	readonly bearer: string;
	readonly answer: (call: UpstreamCall) => ScriptedAnswer;
}): ScriptedHost {
	const { child, bearer } = options;
	const stdinBytes: Buffer[] = [];
	const stdoutBytes: Buffer[] = [];
	const stderrBytes: Buffer[] = [];
	const upstream: UpstreamCall[] = [];
	const hostFetches: HostFetchParams[] = [];
	const cancelled = new Set<string>();
	child.stdout.on("data", (chunk: Buffer) => stdoutBytes.push(Buffer.from(chunk)));
	child.stderr.on("data", (chunk: Buffer) => stderrBytes.push(Buffer.from(chunk)));
	const write = (text: string): void => {
		const bytes = Buffer.from(text, "utf8");
		stdinBytes.push(bytes);
		child.stdin.write(bytes);
	};
	let streams = 0;
	return {
		stdinBytes,
		stdoutBytes,
		stderrBytes,
		upstream,
		hostFetches,
		write,
		handle(line: string): boolean {
			if (!line.startsWith(HOST_FRAME_TAG)) return false;
			const frame = HostMessage.parse(JSON.parse(line.slice(1)));
			if ("method" in frame && frame.method === "host/cancel") {
				cancelled.add(String((frame.params as { requestId: string }).requestId));
				return true;
			}
			if (!("method" in frame) || !("id" in frame) || frame.method !== "host/fetch")
				throw new Error("Unexpected host operation");
			const params = HostFetchParams.parse(frame.params);
			hostFetches.push(params);
			// Only the exact brokered pair is replaced, and only on the upstream side.
			const headers = params.headers.map(([name, value]): [string, string] =>
				name === "authorization" && value === "Bearer brokered"
					? ["authorization", `Bearer ${bearer}`]
					: [name, value],
			);
			const call: UpstreamCall = {
				method: params.method,
				url: params.url,
				headers,
				body:
					params.body && "base64" in params.body
						? Buffer.from(params.body.base64, "base64url")
						: Buffer.alloc(0),
				stream: params.stream,
			};
			upstream.push(call);
			const answer = options.answer(call);
			const streamId = `plan-stream-${++streams}`;
			write(
				`${HOST_FRAME_TAG}${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { status: answer.status, headers: answer.headers, streamId } })}\n`,
			);
			let sequence = 0;
			for (let offset = 0; offset < answer.body.byteLength; offset += 16_384) {
				if (cancelled.has(String(frame.id))) return true;
				write(
					`${HOST_FRAME_TAG}${JSON.stringify({ jsonrpc: "2.0", method: "host/stream.chunk", params: { streamId, sequence: sequence++, base64: Buffer.from(answer.body.subarray(offset, offset + 16_384)).toString("base64url"), done: false } })}\n`,
				);
			}
			if (!cancelled.has(String(frame.id)))
				write(
					`${HOST_FRAME_TAG}${JSON.stringify({ jsonrpc: "2.0", method: "host/stream.chunk", params: { streamId, sequence, base64: "", done: true } })}\n`,
				);
			return true;
		},
	};
}
