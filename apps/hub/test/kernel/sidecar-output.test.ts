import { Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { openSidecarOutput } from "../../src/kernel/sidecar-output.ts";

const hid = `0cdac297491e0980${"ab".repeat(24)}`;
const LOST = { name: "SidecarOutputError", code: "SIDECAR_OUTPUT_LOST" };
const READY = `{"ready":true,"l2Port":47614,"hubId":"DYK-0CDA-C297-491E-0980","hid":"${hid}"}`;

function payload(frame: Buffer | undefined): string | undefined {
	expect(frame?.readUInt32BE(0)).toBe((frame?.length ?? 0) - 4);
	return frame?.toString("utf8", 4);
}

function sink(): { readonly frames: Buffer[]; readonly output: Writable } {
	const frames: Buffer[] = [];
	const output = new Writable({
		write(frame: Buffer, _encoding, done) {
			frames.push(frame);
			done();
		},
	});
	return { frames, output };
}

describe("sidecar output frames", () => {
	it("announces the port, the display ID and the full key hash", async () => {
		const { frames, output } = sink();
		await openSidecarOutput(output).ready({ port: 47_614, hid });
		expect(frames.map(payload)).toEqual([READY]);
	});

	it("says that the store is about to open", async () => {
		const { frames, output } = sink();
		await openSidecarOutput(output).opening();
		expect(frames.map(payload)).toEqual(['{"opening":true}']);
	});

	it("asks for keep-awake and releases it", async () => {
		const { frames, output } = sink();
		const app = openSidecarOutput(output);
		await app.keepAwake(1_800_000_000_000);
		await app.keepAwake(null);
		expect(frames.map(payload)).toEqual(['{"keepAwake":1800000000000}', '{"keepAwake":null}']);
	});

	it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, 2 ** 53])(
		"refuses to turn keep-awake until %s into a release",
		async (untilMs) => {
			const { frames, output } = sink();
			await expect(openSidecarOutput(output).keepAwake(untilMs)).rejects.toMatchObject({
				code: "SIDECAR_OUTPUT_VALUE",
			});
			expect(frames).toEqual([]);
		},
	);

	it("settles each frame only when the stream has taken it, in order", async () => {
		const taken: { readonly frame: Buffer; readonly done: () => void }[] = [];
		const output = new Writable({
			highWaterMark: 1,
			write: (frame: Buffer, _encoding, done) => void taken.push({ frame, done }),
		});
		const app = openSidecarOutput(output);
		const settled: string[] = [];
		const ready = app.ready({ port: 47_614, hid }).then(() => settled.push("ready"));
		const awake = app.keepAwake(null).then(() => settled.push("awake"));
		await new Promise((resolve) => setImmediate(resolve));
		expect([taken.length, settled]).toEqual([1, []]);
		taken[0]?.done();
		await ready;
		expect([taken.length, settled]).toEqual([2, ["ready"]]);
		taken[1]?.done();
		await awake;
		expect(taken.map(({ frame }) => payload(frame))).toEqual([READY, '{"keepAwake":null}']);
	});

	it("reports a failed write as a lost stream and refuses later frames", async () => {
		const write = vi.fn((_frame: Buffer, _encoding: string, done: (error?: Error) => void) =>
			done(new Error("private detail")),
		);
		const app = openSidecarOutput(new Writable({ write }));
		const error: unknown = await app.ready({ port: 47_614, hid }).catch((reason) => reason);
		expect(error).toMatchObject(LOST);
		expect(String(error)).not.toContain("private detail");
		await app.lost;
		await expect(app.keepAwake(null)).rejects.toMatchObject(LOST);
		expect(write).toHaveBeenCalledTimes(1);
	});

	it("gives up on every waiting frame when the stream closes first", async () => {
		const output = new Writable({ write: () => {} });
		const app = openSidecarOutput(output);
		const waiting = [app.ready({ port: 47_614, hid }), app.keepAwake(null)];
		output.destroy();
		for (const result of await Promise.allSettled(waiting))
			expect(result).toMatchObject({ status: "rejected", reason: LOST });
		await app.lost;
	});

	it("starts lost on a closed stream whose error is still on its way", async () => {
		const output = new Writable({ write: () => {} });
		output.destroy(new Error("already gone"));
		const app = openSidecarOutput(output);
		await app.lost;
		await expect(app.ready({ port: 47_614, hid })).rejects.toMatchObject(LOST);
	});

	it("keeps its own write when the caller redirects the stream", async () => {
		const { frames, output } = sink();
		const app = openSidecarOutput(output);
		const redirected = vi.fn(() => true);
		output.write = redirected;
		output.write("a dependency's console line");
		await app.keepAwake(null);
		expect(redirected).toHaveBeenCalledTimes(1);
		expect(frames.map(payload)).toEqual(['{"keepAwake":null}']);
	});
});
