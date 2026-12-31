import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { SNAPSHOT_UNICODE_VERSION } from "@draftyak/protocol/snapshot";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openNativeDeviceApi } from "../../hub/src/api/device/context.ts";
import type { HubCompositionLoader } from "../../hub/src/kernel/composition.ts";
import { loadComposition } from "../../hub/src/kernel/compositions.ts";
import { runDesktopHub } from "../../hub/src/lifecycle/desktop-hub.ts";
import { opensEveryStore } from "../../hub/test/lifecycle/composition-load-check.ts";
import {
	nativeBinding,
	type SessionFixture,
	sessionFixture,
} from "../../hub/test/lifecycle/session-helpers.ts";
import type { AuthorityResetFixture } from "../../hub/test/recovery/authority-reset-fixture.ts";

// The hub's own tests load a module of their own: a default run loads none of this package.
let f: SessionFixture;
const archives: AuthorityResetFixture[] = [];
beforeEach(() => {
	f = sessionFixture("draftyak-module-loading-");
});
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const archive of archives.splice(0)) await archive.close();
	await f.remove();
});

it("one load opens its backup, the restored file and the next session", async () => {
	await opensEveryStore(f, archives, loadComposition);
});

function frame(value: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(value), "utf8");
	const header = Buffer.alloc(4);
	header.writeUInt32BE(body.length);
	return Buffer.concat([header, body]);
}
function sink() {
	const chunks: Buffer[] = [];
	const stream = new Writable({
		write(chunk: Buffer, _encoding, done) {
			chunks.push(Buffer.from(chunk));
			done();
		},
	});
	return { stream, bytes: () => Buffer.concat(chunks) };
}
/** The folder of a built hub, whose binding only has to exist: the store opens with the real one. */
function builtHub(): string {
	const native = path.join(f.scratch(), "native");
	mkdirSync(native);
	writeFileSync(path.join(native, `${process.platform}-${process.arch}.node`), "DYTEST binding");
	return path.dirname(native);
}
function launch(load?: HubCompositionLoader) {
	const [stdin, stdout, stderr] = [new Readable({ read() {} }), sink(), sink()];
	const exit = vi.fn((_code: 0 | 1) => {});
	const done = runDesktopHub({
		stdin,
		stdout: stdout.stream,
		stderr: stderr.stream,
		argv: [],
		execArgv: ["--disable-sigusr1"],
		ipc: false,
		unicodeVersion: SNAPSHOT_UNICODE_VERSION,
		temporal: {},
		env: { DRAFTYAK_DATA_DIR: f.folder },
		entryFolder: builtHub(),
		events: new EventEmitter(),
		version: "0.4.0",
		exit,
		// Windows removes no loaded binding, so this opens the built one instead of a copy.
		open: (session, ...rest) => openNativeDeviceApi({ ...session, nativeBinding }, ...rest),
		load,
	});
	return { stdin, stdout, stderr, exit, done };
}

it("starts with the hub every time, and its store never opens without it", async () => {
	for (const name of Object.keys(process.env))
		if (/^(?:NODE_(?!ENV$)|OPENSSL_CONF$|CREDENTIALS_DIRECTORY$|DRAFTYAK_MASTER_KEY$)/i.test(name))
			vi.stubEnv(name, undefined);
	const masterKey = randomBytes(32).toString("hex");
	// A new frame for each start: the hub erases the one it read.
	const initial = () => frame({ masterKey, bootstrapSecret: randomBytes(16).toString("hex") });
	for (let start = 0; start < 2; start++) {
		const hub = launch(loadComposition);
		hub.stdin.push(initial());
		await vi.waitFor(() => expect(hub.stdout.bytes().length).toBeGreaterThan(4), 15_000);
		expect(JSON.parse(hub.stdout.bytes().toString("utf8", 4))).toMatchObject({ ready: true });
		hub.stdin.push(frame({ shutdown: true }));
		await hub.done;
		expect(hub.exit).toHaveBeenCalledExactlyOnceWith(0);
	}
	const hub = launch();
	hub.stdin.push(initial());
	await hub.done;
	expect(hub.exit).toHaveBeenCalledExactlyOnceWith(1);
	expect(hub.stderr.bytes().toString()).toBe("hub: STORE_UNAVAILABLE\n");
});
