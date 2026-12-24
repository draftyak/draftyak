import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	abstractName,
	acquirePortLock,
	benchLockPath,
	openFlags,
	PortLockBusyError,
} from "./support/port-lock.ts";

const kit = fs.readFileSync(new URL("../../../spikes/kit/lock.ts", import.meta.url), "utf8");
const temps: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("The lock path matches the kit", () => {
	expect(kit).toContain(
		'path.join(process.platform === "win32" ? local : state, "draftyak-dev", "bench.lock")',
	);
	expect(kit).toContain("env.LOCALAPPDATA ??");
	expect(kit).toContain('env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state")');
	const home = "/home/dytest";
	const local = "\\Users\\dytest\\Local";
	expect(benchLockPath({ LOCALAPPDATA: local }, "win32", home)).toBe(
		"\\Users\\dytest\\Local\\draftyak-dev\\bench.lock",
	);
	expect(benchLockPath({ LOCALAPPDATA: "" }, "win32", home)).toBe("draftyak-dev\\bench.lock");
	for (const platform of ["linux", "darwin"] as const) {
		expect(benchLockPath({}, platform, home)).toBe(
			"/home/dytest/.local/state/draftyak-dev/bench.lock",
		);
		expect(benchLockPath({ XDG_STATE_HOME: "/var/dytest/state" }, platform, home)).toBe(
			"/var/dytest/state/draftyak-dev/bench.lock",
		);
		expect(benchLockPath({ XDG_STATE_HOME: "" }, platform, home)).toBe("draftyak-dev/bench.lock");
		expect(benchLockPath({ LOCALAPPDATA: local }, platform, home)).toBe(
			"/home/dytest/.local/state/draftyak-dev/bench.lock",
		);
	}
	expect(() => benchLockPath({}, "win32", home)).toThrow(TypeError);
	expect(() => benchLockPath({ XDG_STATE_HOME: "/var/dytest/state" }, "win32", home)).toThrow(
		TypeError,
	);
});

it("The abstract-socket name", () => {
	expect(kit).toMatch(
		/`\\0draftyak-bench-\$\{createHash\("sha256"\)\.update\(file\)\.digest\("hex"\)\.slice\(0, 32\)\}`/,
	);
	const file = "/home/dytest/.local/state/draftyak-dev/bench.lock";
	const name = abstractName(file);
	expect(name).toBe(
		`\0draftyak-bench-${createHash("sha256").update(file).digest("hex").slice(0, 32)}`,
	);
	expect(name).toHaveLength(1 + "draftyak-bench-".length + 32);
	expect(name.charCodeAt(0)).toBe(0);
	expect(abstractName(`${file}x`)).not.toBe(name);
});

it("The open flags", () => {
	expect(kit).toContain(
		'const exclusive = process.platform === "win32" ? 0x1000_0000 : 0x20 | fs.constants.O_NONBLOCK;',
	);
	expect(kit).toContain("fs.constants.O_RDWR | fs.constants.O_CREAT | exclusive");
	const base = fs.constants.O_RDWR | fs.constants.O_CREAT;
	expect(openFlags("win32")).toBe(base | 0x1000_0000);
	for (const platform of ["darwin", "linux"] as const)
		expect(openFlags(platform)).toBe(base | 0x20 | fs.constants.O_NONBLOCK);
});

it("Acquire, wait and release on a temporary path", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "draftyak-port-lock-"));
	temps.push(dir);
	const file = path.join(dir, "nested", "bench.lock");
	const writes: string[] = [];
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
		writes.push(String(chunk));
		return true;
	});
	const first = await acquirePortLock({ label: "dytest-first", path: file });
	expect(first.path).toBe(file);
	expect(JSON.parse(fs.readFileSync(`${file}.owner`, "utf8"))).toMatchObject({
		pid: process.pid,
		label: "dytest-first",
	});
	expect(writes).toEqual([]);
	const busy = await acquirePortLock({
		label: "dytest-busy",
		path: file,
		timeoutMs: 60,
		pollMs: 20,
	}).then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(busy).toBeInstanceOf(PortLockBusyError);
	expect((busy as PortLockBusyError).code).toBe("machine-busy");
	expect(writes[0]).toMatch(
		/^bench lock: waiting for dytest-first \(pid \d+, since .+\) to release /,
	);
	const second = acquirePortLock({ label: "dytest-second", path: file, pollMs: 20 });
	await new Promise((resolve) => setTimeout(resolve, 60));
	first.release();
	first.release();
	const handed = await second;
	expect(handed.waitedMs).toBeGreaterThanOrEqual(50);
	expect(JSON.parse(fs.readFileSync(`${file}.owner`, "utf8"))).toMatchObject({
		label: "dytest-second",
	});
	expect(writes.length).toBe(2);
	handed.release();
	expect(fs.existsSync(`${file}.owner`)).toBe(false);
	const third = await acquirePortLock({ label: "dytest-third", path: file });
	third.release();
	const stopped = new AbortController();
	const holder = await acquirePortLock({ label: "dytest-holder", path: file });
	const waiting = acquirePortLock({
		label: "dytest-stopped",
		path: file,
		pollMs: 20,
		signal: stopped.signal,
	});
	stopped.abort();
	await expect(waiting).rejects.toThrow();
	holder.release();
});
