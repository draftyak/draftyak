import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { displayHubId } from "@draftyak/protocol/pairing";
import { expect, vi } from "vitest";

export const PACKAGE: string = path.resolve(import.meta.dirname, "../..");
export const ENTRY: string = path.join(PACKAGE, "dist/hub.mjs");
export const WAIT = { timeout: 60_000, interval: 25 };

export function frame(value: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(value), "utf8");
	const header = Buffer.alloc(4);
	header.writeUInt32BE(body.length);
	return Buffer.concat([header, body]);
}
export const initial = (
	key: Uint8Array = randomBytes(32),
	secret: Uint8Array = randomBytes(16),
	code?: Uint8Array,
): Buffer =>
	frame({
		masterKey: Buffer.from(key).toString("hex"),
		bootstrapSecret: Buffer.from(secret).toString("hex"),
		...(code && { recoveryCode: Buffer.from(code).toString("hex") }),
	});
export const shutdown = (): Buffer => frame({ shutdown: true });
/** The hub says this before it opens its store. */
export const OPENING: Buffer = frame({ opening: true });

export interface Ready {
	readonly l2Port: number;
	readonly hubId: string;
	readonly hid: string;
}

export interface LaunchOptions {
	readonly folder?: string | undefined;
	readonly entry?: string;
	readonly execArgv?: readonly string[];
	readonly args?: readonly string[];
}

export interface HubProcess {
	send(bytes: Buffer): boolean;
	end(): void;
	loseStdout(): void;
	terminate(): boolean;
	/** How the process ended, with everything it wrote. */
	exited(): Promise<{
		readonly code?: number | null;
		readonly signal?: NodeJS.Signals | null;
		readonly stdout: string;
		readonly stderr: string;
	}>;
	says(text: string): Promise<unknown>;
	ready(): Promise<Ready>;
	/** Stdout has to end with what it carried when the stop was asked for. */
	stopped(code: 0 | 1, stderr?: string): Promise<void>;
	refused(code: string, said?: string): Promise<void>;
	refusedOpening(code: string): Promise<void>;
	cleanup(): Promise<void>;
}

/** Starts the built entry as the app does: over three pipes, with almost no environment. */
export function launch(options: LaunchOptions): HubProcess {
	const { folder, entry = ENTRY, execArgv = ["--disable-sigusr1"], args = [] } = options;
	const env: NodeJS.ProcessEnv = {};
	for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP"])
		if (process.env[name] !== undefined) env[name] = process.env[name];
	if (folder !== undefined) env.DRAFTYAK_DATA_DIR = folder;
	const child = spawn(process.execPath, [...execArgv, entry, ...args], {
		env,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	let stdout = Buffer.alloc(0);
	let stderr = "";
	let exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
	const closed = new Promise<void>((resolve) => {
		child.once("close", (code, signal) => {
			exit = { code, signal };
			resolve();
		});
	});
	child.stdin.on("error", () => {});
	child.stdout.on("data", (chunk: Buffer) => {
		stdout = Buffer.concat([stdout, chunk]);
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	const announced = (): boolean => {
		const next = stdout.subarray(OPENING.length);
		return next.length > 4 && next.length >= 4 + next.readUInt32BE(0);
	};
	const exited = async () => {
		await vi.waitUntil(() => exit !== undefined, WAIT);
		return { ...exit, stdout: stdout.toString("latin1"), stderr };
	};
	return {
		send: (bytes) => child.stdin.write(bytes),
		end: () => void child.stdin.end(),
		loseStdout: () => void child.stdout.destroy(),
		terminate: () => child.kill("SIGTERM"),
		exited,
		says: (text) => vi.waitUntil(() => exit !== undefined || stderr.includes(text), WAIT),
		async ready() {
			await vi.waitUntil(() => exit !== undefined || announced(), WAIT);
			expect(announced(), stderr).toBe(true);
			expect(stdout.subarray(0, OPENING.length)).toEqual(OPENING);
			const last = stdout.subarray(OPENING.length);
			expect(last.length).toBe(4 + last.readUInt32BE(0));
			const ready = JSON.parse(last.toString("utf8", 4)) as Ready;
			expect(ready).toEqual({
				ready: true,
				l2Port: expect.any(Number),
				hubId: displayHubId(ready.hid),
				hid: expect.stringMatching(/^[0-9a-f]{64}$/),
			});
			return ready;
		},
		async stopped(code, stderr = "") {
			const before = stdout.toString("latin1");
			expect(await exited()).toEqual({ code, signal: null, stdout: before, stderr });
		},
		async refused(code, said = "") {
			const line = `hub: ${code}\n`;
			expect(await exited()).toEqual({ code: 1, signal: null, stdout: said, stderr: line });
		},
		refusedOpening(code) {
			return this.refused(code, OPENING.toString("latin1"));
		},
		async cleanup() {
			if (exit === undefined) child.kill("SIGKILL");
			await closed;
		},
	};
}
