import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { HOST_FRAME_TAG } from "@draftyak/protocol/host-channel";
import { describe, expect, it } from "vitest";
import { encodePluginBootstrap } from "../src/stdio.ts";

// Shorter than the wait for a first frame, so a process that only ends after that wait is late.
const LIMIT_MS = 25_000;

const root = fileURLToPath(new URL("../../../", import.meta.url));
const OWNER_VALUE = "DYTEST-owner-value";

const discover = (id: number): string =>
	`${JSON.stringify({ jsonrpc: "2.0", id, method: "server/discover", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } })}\n`;

/** The entry file as the process a host starts. It answers on stdout and holds no host. */
function start(entry: URL) {
	const child = spawn(
		process.execPath,
		[
			"--permission",
			`--allow-fs-read=${root}`,
			"--disallow-code-generation-from-strings",
			fileURLToPath(entry),
		],
		{
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			env: {
				SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
				TEMP: tmpdir(),
				TMP: tmpdir(),
			},
		},
	);
	let stdout = "";
	let stderr = "";
	const answered = Promise.withResolvers<void>();
	child.stdout.setEncoding("utf8").on("data", (text: string) => {
		stdout += text;
		if (stdout.endsWith("\n")) answered.resolve();
	});
	child.stderr.setEncoding("utf8").on("data", (text: string) => {
		stderr += text;
	});
	// The process may end before it has read what a test writes.
	child.stdin.on("error", () => {});
	const ended = new Promise<number | null>((resolve) => child.once("close", resolve));
	const within = async <T>(wait: Promise<T>): Promise<T> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				wait,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() => reject(new Error(`No answer and no end; stderr: ${stderr}`)),
						LIMIT_MS,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	};
	return {
		stdin: child.stdin,
		answer: () => within(answered.promise),
		end: async () => ({ code: await within(ended), stdout, stderr }),
		stop: async () => {
			child.stdin.end();
			child.kill();
			await ended;
		},
	};
}

/** An entry file serves one instance, from the one frame that comes first, or nothing at all. */
export function describeFirstFrame(
	entry: URL,
	settings: Readonly<Record<string, unknown>>,
	/** Settings the plugin has no use for, holding the given owner value. */
	refused: (value: string) => Readonly<Record<string, unknown>>,
): void {
	const frame = (config: object): string =>
		encodePluginBootstrap({ id: "dytest-instance", config });

	// The host leaves the input open throughout, so the process has to end by itself.
	describe("the first frame of the entry file", () => {
		it.each([
			["is missing", discover(1)],
			["holds other settings", frame(refused(OWNER_VALUE)) + discover(1)],
			["isn't a frame of the host", `${HOST_FRAME_TAG}{"owner":"${OWNER_VALUE}"}\n${discover(1)}`],
			["isn't JSON", `${HOST_FRAME_TAG}${OWNER_VALUE}\n${discover(1)}`],
		])(
			"ends the process without an answer when it %s",
			async (_name, input) => {
				const child = start(entry);
				try {
					child.stdin.write(input);
					const { code, stdout, stderr } = await child.end();
					expect(code).toBe(1);
					expect(stdout).toBe("");
					expect(stderr).not.toContain(OWNER_VALUE);
				} finally {
					await child.stop();
				}
			},
			60_000,
		);

		it("ends the process when it comes again", async () => {
			const child = start(entry);
			try {
				child.stdin.write(frame(settings) + discover(1));
				await child.answer();
				child.stdin.write(frame({ ...settings, owner: OWNER_VALUE }) + discover(2));
				const { code, stdout, stderr } = await child.end();
				const answers = stdout.trim().split("\n");
				expect(answers.map((line) => JSON.parse(line).id)).toEqual([1]);
				expect(stdout).not.toContain(OWNER_VALUE);
				expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
			} finally {
				await child.stop();
			}
		}, 60_000);
	});
}
