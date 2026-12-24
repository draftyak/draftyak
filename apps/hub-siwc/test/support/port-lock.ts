import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// The port-only part of spikes/kit/lock.ts (the machine-wide bench lock), without the idle check.

export const PORT_LOCK_WAIT_MS = 240_000;

export class PortLockBusyError extends Error {
	override name = "PortLockBusyError";
	readonly code = "machine-busy";
}

interface LockHolder {
	readonly pid: number;
	readonly label: string;
	readonly since: string;
}

export interface PortLock {
	readonly path: string;
	readonly waitedMs: number;
	release(): void;
}

export interface PortLockOptions {
	readonly label: string;
	readonly signal?: AbortSignal;
	readonly path?: string;
	readonly timeoutMs?: number;
	readonly pollMs?: number;
}

/** The kit's lock file: the Windows local data folder, or the XDG state folder elsewhere. */
export function benchLockPath(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	home: string,
): string {
	if (platform === "win32") {
		const local = env.LOCALAPPDATA;
		if (local === undefined) throw new TypeError("bench lock: LOCALAPPDATA is not set");
		return path.win32.join(local, "draftyak-dev", "bench.lock");
	}
	const state = env.XDG_STATE_HOME ?? path.posix.join(home, ".local", "state");
	return path.posix.join(state, "draftyak-dev", "bench.lock");
}

export function abstractName(file: string): string {
	return `\0draftyak-bench-${createHash("sha256").update(file).digest("hex").slice(0, 32)}`;
}

export function openFlags(platform: NodeJS.Platform): number {
	const exclusive = platform === "win32" ? 0x1000_0000 : 0x20 | fs.constants.O_NONBLOCK;
	return fs.constants.O_RDWR | fs.constants.O_CREAT | exclusive;
}

const ownerFile = (file: string): string => `${file}.owner`;

function readHolder(file: string): LockHolder | null {
	try {
		const holder = JSON.parse(fs.readFileSync(ownerFile(file), "utf8")) as Partial<LockHolder>;
		return typeof holder.pid === "number" && typeof holder.label === "string"
			? (holder as LockHolder)
			: null;
	} catch {
		return null;
	}
}

// The OS drops each lock with its holder: Linux binds an abstract socket named after the file,
// Windows and macOS open the file locked.
async function tryLock(file: string): Promise<(() => void) | null> {
	if (process.platform === "linux") {
		const server = createServer();
		const bound = await new Promise<boolean>((resolve, reject) => {
			server.once("error", (error: NodeJS.ErrnoException) =>
				error.code === "EADDRINUSE" ? resolve(false) : reject(error),
			);
			server.listen({ path: abstractName(file), exclusive: true }, () => resolve(true));
		});
		if (!bound) return null;
		server.unref();
		return () => server.close();
	}
	try {
		const fd = fs.openSync(file, openFlags(process.platform));
		return () => fs.closeSync(fd);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "";
		if (/^(?:EBUSY|EPERM|EACCES|EAGAIN|EWOULDBLOCK)$/.test(code)) return null;
		throw error;
	}
}

function printWait(holder: LockHolder | null, file: string): void {
	const who = holder ? `${holder.label} (pid ${holder.pid}, since ${holder.since})` : "another run";
	process.stderr.write(`bench lock: waiting for ${who} to release ${file}\n`);
}

/** Holds the machine-wide lock for a fixed-port test; pass the test's signal. */
export async function acquirePortLock(options: PortLockOptions): Promise<PortLock> {
	const {
		label,
		signal,
		timeoutMs = PORT_LOCK_WAIT_MS,
		pollMs = 500,
		path: file = benchLockPath(process.env, process.platform, os.homedir()),
	} = options;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const begun = performance.now();
	const waited = (): number => Math.round(performance.now() - begun);
	let unlock = await tryLock(file);
	if (unlock === null) printWait(readHolder(file), file);
	while (unlock === null) {
		if (waited() >= timeoutMs)
			throw new PortLockBusyError(`machine-busy: ${file} still held after ${timeoutMs / 1000} s`);
		await sleep(pollMs, undefined, { signal });
		unlock = await tryLock(file);
	}
	const waitedMs = waited();
	const held = unlock;
	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		fs.rmSync(ownerFile(file), { force: true });
		held();
	};
	try {
		signal?.throwIfAborted();
		const holder: LockHolder = { pid: process.pid, label, since: new Date().toISOString() };
		fs.writeFileSync(ownerFile(file), JSON.stringify(holder));
		return { path: file, waitedMs, release };
	} catch (error) {
		release();
		throw error;
	}
}
