import { randomBytes } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { type EventEmitter, once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { Readable } from "node:stream";
import { setTimeout as pause, setImmediate as turn } from "node:timers/promises";
import {
	HOST_DRAFT_TOTAL_TIMEOUT_MS,
	HOST_MAX_STREAM_BYTES,
	type HostStreamChunk,
} from "@draftyak/protocol/host-channel";
import { MAX_INLINE_BYTES } from "@draftyak/protocol/normalized-change";
import { afterEach, expect, it, vi } from "vitest";
import { MAX_PROVIDER_STREAM_EVENTS } from "../../../src/ai/providers/streaming.ts";
import { createBuiltinAiProfileRegistry } from "../../../src/plugins/broker/ai/index.ts";
import {
	createProviderHttpBroker,
	JOIN_MS,
	ProviderHttpError,
	type ProviderHttpStream,
} from "../../../src/plugins/broker/provider-http.ts";
import { compatibleDraft } from "./provider-fixture.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Scene {
	readonly stream: ProviderHttpStream;
	/** The provider's answer. */
	readonly answer: ServerResponse;
	/** The hub's end of the connection. */
	readonly hub: Socket;
	/** What the checks let through, and the error of a stream that ended early. */
	readonly passed: HostStreamChunk[];
	/** Sends each as a piece of its own, and waits until the hub has them all. */
	send(...pieces: readonly string[]): Promise<void>;
	/** Ends the answer, and waits until the hub knows. */
	end(): Promise<void>;
}
/** An answer on loopback. Each notification waits for `check` first, as a draft's do. */
async function answering(check: (chunk: HostStreamChunk) => void | Promise<void>): Promise<Scene> {
	const asked = Promise.withResolvers<ServerResponse>();
	const server = createServer((request, response) => {
		request.resume().once("end", () => asked.resolve(response));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanups.push(async () => {
		const closed = once(server, "close");
		server.close();
		server.closeAllConnections();
		await closed;
	});
	const connections: Socket[] = [];
	const connected = (message: unknown): void => {
		connections.push((message as { readonly socket: Socket }).socket);
	};
	subscribe("net.client.socket", connected);
	cleanups.push(() => unsubscribe("net.client.socket", connected));
	const broker = createProviderHttpBroker({
		registry: createBuiltinAiProfileRegistry(),
		networkPolicy: { deniedAddresses: [], deniedPorts: [], allowLocal: true },
	});
	cleanups.push(() => broker.close());
	const { port } = server.address() as AddressInfo;
	const { profile, candidate, binding } = compatibleDraft(`http://127.0.0.1:${port}`, {
		authentication: "none",
		expectedDestination: "local",
	});
	const passed: HostStreamChunk[] = [];
	const stream = broker.stream(
		profile,
		candidate,
		binding,
		undefined,
		undefined,
		new AbortController().signal,
		async (notification) => {
			if (notification.method !== "host/stream.chunk") throw new Error("DYTEST notification");
			if (notification.params.error === undefined) await check(notification.params);
			passed.push(notification.params);
		},
	);
	const answer = await asked.promise;
	answer.writeHead(200, { "content-type": "text/event-stream" });
	answer.flushHeaders();
	await stream.response;
	const provider = answer.socket as Socket;
	const hub = connections[0] as Socket;
	const arrived = async (): Promise<void> => {
		while (!hub.destroyed && hub.bytesRead < provider.bytesWritten) await turn();
		await turn();
	};
	return {
		stream,
		answer,
		hub,
		passed,
		send: async (...pieces) => {
			for (const piece of pieces)
				await new Promise<unknown>((resolve) => answer.write(piece, resolve));
			await arrived();
		},
		end: async () => {
			await new Promise<void>((resolve) => answer.end(resolve));
			await arrived();
		},
	};
}
const bytesOf = ({ base64 }: HostStreamChunk): Buffer => Buffer.from(base64, "base64url");
const text = (chunk: HostStreamChunk): string => bytesOf(chunk).toString();
const closing = (end: EventEmitter): Promise<void> =>
	new Promise((resolve) => end.once("close", () => resolve()));
const DENIED = { base64: "", done: true, error: "DENIED" };

it("ends long before its time is up when small pieces come faster than the checks", async () => {
	const pieces = Array.from({ length: 60 }, (_, index) => `data: ${index}\n\n`);
	// The clock of this test: a check takes 500 ms, and a piece comes every 16 ms.
	let now = 0;
	let sent = 0;
	const catchUp = async (): Promise<void> => {
		const due = pieces.slice(sent, Math.floor(now / 16) + 1);
		sent += due.length;
		await scene.send(...due);
		if (sent === pieces.length && !scene.answer.writableEnded) await scene.end();
	};
	const scene: Scene = await answering(async () => {
		now += 500;
		await catchUp();
		if (now > 29_000) throw new Error("DYTEST time is up");
	});
	await catchUp();
	scene.stream.start();
	await scene.stream.completion;
	expect(scene.passed.map(text)).toEqual([
		pieces[0],
		pieces.slice(1, 32).join(""),
		pieces.slice(32).join(""),
		"",
	]);
	expect(scene.passed.map(({ done }) => done)).toEqual([false, false, false, true]);
	expect(now).toBe(2_000);
});

it("joins small pieces for a tenth of a second, so that ten minutes of them aren't too many", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const scene = await answering(() => {});
	scene.stream.start();
	const pieces = Array.from({ length: 20 }, (_, index) => `data: ${index}\n\n`);
	for (const piece of pieces) {
		await scene.send(piece);
		await vi.advanceTimersByTimeAsync(20);
	}
	await scene.end();
	await scene.stream.completion;
	expect(scene.passed.map(text)).toEqual([
		pieces[0],
		pieces.slice(1, 5).join(""),
		pieces.slice(5, 10).join(""),
		pieces.slice(10, 15).join(""),
		pieces.slice(15).join(""),
		"",
	]);
	const most = HOST_DRAFT_TOTAL_TIMEOUT_MS / JOIN_MS + HOST_MAX_STREAM_BYTES / MAX_INLINE_BYTES + 2;
	expect(most).toBeLessThan(MAX_PROVIDER_STREAM_EVENTS);
});

it("holds up neither a piece after a pause, nor a full one, nor the last", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const scene = await answering(() => {});
	scene.stream.start();
	const pieces = ["first", "after a pause", "x".repeat(MAX_INLINE_BYTES), "last"];
	const passed = async (count: number): Promise<void> => {
		while (scene.passed.length < count) await turn();
		for (let turns = 0; turns < 5; turns++) await turn();
		expect(scene.passed.map(text)).toEqual(pieces.slice(0, count));
	};
	await scene.send("first");
	await passed(1);
	await vi.advanceTimersByTimeAsync(JOIN_MS);
	await scene.send("after a pause");
	await passed(2);
	await scene.send("x".repeat(MAX_INLINE_BYTES));
	await passed(3);
	await scene.send("last");
	await passed(3);
	await scene.end();
	await scene.stream.completion;
	expect(scene.passed.map(text)).toEqual([...pieces, ""]);
});

it("hands on the same bytes in the same order, never more than 64 KiB at a time", async () => {
	const parts = [Buffer.from("first"), randomBytes(200_000), Buffer.from("last")];
	let checks = 0;
	const scene: Scene = await answering(async () => {
		if (checks++ > 0) return;
		scene.answer.write(parts[1]);
		scene.answer.end(parts[2]);
		// With the headers that is more than one piece can hold.
		while (!scene.hub.destroyed && scene.hub.bytesRead < MAX_INLINE_BYTES + 2_000) await turn();
		await turn();
	});
	scene.answer.write(parts[0]);
	scene.stream.start();
	await scene.stream.completion;
	expect(Buffer.concat(scene.passed.map(bytesOf)).equals(Buffer.concat(parts))).toBe(true);
	const sizes = scene.passed.map((chunk) => bytesOf(chunk).length);
	expect(sizes[1]).toBe(MAX_INLINE_BYTES);
	expect(Math.max(...sizes)).toBe(MAX_INLINE_BYTES);
	expect(scene.passed.map(({ sequence }) => sequence)).toEqual(scene.passed.map((_, at) => at));
	expect(scene.passed.filter(({ done }) => done)).toEqual([scene.passed.at(-1)]);
});

it("makes the provider wait while a check takes long", async () => {
	const { promise, resolve } = Promise.withResolvers<void>();
	const scene: Scene = await answering(() => promise);
	const pieces = Array<Buffer>(64).fill(Buffer.alloc(MAX_INLINE_BYTES, "x"));
	Readable.from(pieces).pipe(scene.answer);
	scene.stream.start();
	for (let before = -1; scene.hub.bytesRead !== before; await pause(100))
		before = scene.hub.bytesRead;
	expect(scene.hub.bytesRead).toBeLessThan(8 * MAX_INLINE_BYTES);
	resolve();
	await scene.stream.completion;
	const sizes = scene.passed.map((chunk) => bytesOf(chunk).length);
	expect(sizes.reduce((sum, size) => sum + size)).toBe(pieces.length * MAX_INLINE_BYTES);
});

it("hands on nothing that a refused check held back or that came after it", async () => {
	const checked: string[] = [];
	const scene: Scene = await answering(async (chunk) => {
		checked.push(text(chunk));
		await scene.send(checked.length === 1 ? "second" : "third");
		if (checked.length === 2) throw new Error("DYTEST refused");
	});
	await scene.send("first");
	scene.stream.start();
	await expect(scene.stream.completion).rejects.toThrow(ProviderHttpError);
	expect(checked).toEqual(["first", "second"]);
	expect(scene.passed).toMatchObject([{ sequence: 0, done: false }, DENIED]);
});

it("drops what it holds when it is stopped while a check runs", async () => {
	const checked: string[] = [];
	const scene: Scene = await answering(async (chunk) => {
		checked.push(text(chunk));
		await scene.send("second");
		scene.stream.cancel();
	});
	const closed = closing(scene.answer);
	await scene.send("first");
	scene.stream.start();
	await expect(scene.stream.completion).rejects.toThrow(ProviderHttpError);
	await closed;
	await turn();
	expect(checked).toEqual(["first"]);
	// Whoever still answers can get the error that ends such a stream, but nothing of the answer.
	expect(scene.passed.map(text).join("")).toBe("first");
	expect(scene.passed.slice(1).every(({ error }) => error === "DENIED")).toBe(true);
});

it("tells of an answer that broke off after what had come before it", async () => {
	const checked: string[] = [];
	const scene: Scene = await answering(async (chunk) => {
		if (checked.push(text(chunk)) > 1) return;
		await scene.send("second");
		const closed = closing(scene.hub);
		scene.answer.destroy();
		await closed;
	});
	await scene.send("first");
	scene.stream.start();
	await expect(scene.stream.completion).rejects.toThrow(ProviderHttpError);
	expect(checked).toEqual(["first", "second"]);
	expect(scene.passed.map(text)).toEqual(["first", "second", ""]);
	expect(scene.passed.at(-1)).toMatchObject(DENIED);
});
