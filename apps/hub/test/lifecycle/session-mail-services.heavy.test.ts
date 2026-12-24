import { spawn } from "node:child_process";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MetadataAccountRef } from "../../src/sync/account-ref.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const [
	root,
	{ nativeMailServices },
	{ RAW_CONTENT_MAX_BYTES, RawContentError },
	{ mailHub, rawRows },
	{ nativeBinding },
] = await Promise.all([
	import("../../src/index.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../../src/sync/raw-store.ts"),
	import("./mail-services-fixture.ts"),
	import("./session-helpers.ts"),
]);

const child = path.join(import.meta.dirname, "fixtures", "mail-services-child.ts");
const env: NodeJS.ProcessEnv = {};
for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP"])
	if (process.env[name] !== undefined) env[name] = process.env[name];
const live = (): AbortSignal => new AbortController().signal;

it("keeps the services off the package root", () => {
	expect(Object.keys(root)).toContain("openHubSession");
	expect(Object.keys(root).filter((name) => /mailservices/i.test(name))).toEqual([]);
});

describe("a hub that stops in the middle of a write", () => {
	let hub: Awaited<ReturnType<typeof mailHub>>;
	beforeEach(async () => {
		hub = await mailHub();
	});
	afterEach(() => hub.remove());

	/** Closes the hub here, lets another process write into it and kills that process halfway. */
	async function killedWhileWriting(
		ref: MetadataAccountRef,
		writers: number,
		whole = 0,
	): Promise<void> {
		await hub.session.close();
		const writing = spawn(
			process.execPath,
			[
				"--disable-sigusr1",
				child,
				hub.folder,
				nativeBinding,
				String(writers),
				JSON.stringify(ref),
				String(whole),
			],
			{ env, stdio: "pipe", windowsHide: true, shell: false },
		);
		const ended = new Promise<void>((resolve) => writing.once("close", () => resolve()));
		try {
			let output = "",
				errors = "";
			writing.stdout.setEncoding("utf8");
			writing.stderr.setEncoding("utf8");
			writing.stderr.on("data", (chunk: string) => {
				errors += chunk;
			});
			await new Promise<void>((resolve, reject) => {
				writing.stdout.on("data", (chunk: string) => {
					output += chunk;
					if (output.includes("writing\n")) resolve();
				});
				writing.once("error", reject);
				writing.once("exit", (code) => reject(new Error(`writer exited (${code}): ${errors}`)));
			});
		} finally {
			if (writing.exitCode === null && writing.signalCode === null) writing.kill("SIGKILL");
			await ended;
		}
		expect(writing.signalCode).toBe("SIGKILL");
		hub.session = await hub.open();
		// The clock goes on from the start of the last killed writer, however slow this machine is.
		const begun = hub.session.store.read((sql) =>
			sql.get<{ at: number }>("SELECT max(created_at) AS at FROM main.rawcontent_objects"),
		);
		if (!begun) throw new Error("The killed process left nothing");
		hub.time.wall = begun.at;
	}

	it("lets the next process write at once, and drops the killed one's bytes after the limit", async () => {
		const ref = hub.mailbox();
		await killedWhileWriting(ref, 1);
		const [unfinished, chunks, committed] = rawRows(hub.session);
		expect([unfinished, committed]).toEqual([1, 0]);
		expect(chunks).toBeGreaterThanOrEqual(3);

		const mail = nativeMailServices(hub.session);
		const writer = await mail.openRawWriter(ref);
		await writer.write(Buffer.from("DYTEST next process"), live());
		const blob = await writer.commit(live());
		hub.time.wall += 60_000;
		await (await mail.openRawWriter(ref)).abort();
		expect(rawRows(hub.session)).toEqual([0, 1, 1]);
		const { bytes } = mail.database.write((scope) => mail.raw.read(scope, ref, blob));
		expect(Buffer.from(bytes).toString()).toBe("DYTEST next process");
	});

	it("waits no longer than the limit when the killed process held every place", async () => {
		const ref = hub.mailbox();
		await killedWhileWriting(ref, 2);
		const mail = nativeMailServices(hub.session);
		await expect(mail.openRawWriter(ref)).rejects.toBeInstanceOf(RawContentError);
		expect(rawRows(hub.session)[0]).toBe(2);
		hub.time.wall += 60_000;
		const writers = [await mail.openRawWriter(ref), await mail.openRawWriter(ref)];
		expect(rawRows(hub.session)).toEqual([2, 0, 0]);
		for (const writer of writers) await writer.abort();
		expect(rawRows(hub.session)).toEqual([0, 0, 0]);
	});

	it("drops the whole messages that the killed process never recorded, a day later", async () => {
		const ref = hub.mailbox();
		await killedWhileWriting(ref, 1, 2);
		expect(rawRows(hub.session)[2]).toBe(2);
		hub.time.wall += 86_400_000 + 60_000;
		nativeMailServices(hub.session);
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		expect(rawRows(hub.session)).toEqual([0, 0, 0]);
	});

	it("closes in the middle of the largest message and leaves none of it", async () => {
		const ref = hub.mailbox();
		const mail = nativeMailServices(hub.session);
		const writer = await mail.openRawWriter(ref);
		const writing = writer.write(new Uint8Array(RAW_CONTENT_MAX_BYTES), live());
		const refused = expect(writing).rejects.toBeInstanceOf(RawContentError);
		while (rawRows(hub.session)[1] < 200) await new Promise((resolve) => setImmediate(resolve));
		await hub.session.close();
		await refused;
		hub.session = await hub.open();
		expect(rawRows(hub.session)).toEqual([0, 0, 0]);
	});
});
