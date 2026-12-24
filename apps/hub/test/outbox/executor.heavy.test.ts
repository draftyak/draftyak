import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { systemClock } from "../../src/kernel/clock.ts";
import type { DueSend } from "../../src/outbox/executor.ts";
import type { SendAttemptState } from "../../src/outbox/ticket-storage.ts";
import { withNetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import { createTlsFixture } from "../plugins/broker/tls-fixture.ts";
import {
	addAccount,
	addItem,
	attemptState,
	itemState,
	loopbackTo,
	openHub,
	SLACK_CHANNEL,
	startNative,
	TestClaims,
	type TestHub,
} from "./executor-fixture.ts";
import type { ExecutorChildClaim, ExecutorChildInput } from "./fixtures/executor-child.ts";

const CHILD = fileURLToPath(new URL("./fixtures/executor-child.ts", import.meta.url)),
	PRELOAD = fileURLToPath(new URL("../helpers/loopback-preload.cjs", import.meta.url)),
	{ signal } = new AbortController(),
	fenced = { kind: "refused", reason: "fenced" },
	cleanup: (() => unknown)[] = [];
let tls: Awaited<ReturnType<typeof createTlsFixture>>;
beforeAll(async () => {
	tls = await createTlsFixture(["gmail.googleapis.com", "slack.com"]);
});
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(() => void tls?.key.fill(0));

function newFolder(): string {
	const folder = mkdtempSync(path.join(os.tmpdir(), "draftyak-executor-"));
	cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
	return folder;
}
/** A provider on this machine, reached through the transport's real TLS. */
async function provide(answer: (request: IncomingMessage, response: ServerResponse) => unknown) {
	const requests: string[] = [],
		first = Promise.withResolvers<void>(),
		server = createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
			request.on("error", () => undefined).resume();
			request.once("end", () => {
				requests.push(`${request.method} ${request.headers.host}`);
				first.resolve();
				void answer(request, response);
			});
		}).on("tlsClientError", () => undefined);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const close = async (): Promise<void> => {
		if (!server.listening) return;
		const closed = once(server, "close");
		server.close();
		server.closeAllConnections();
		await closed;
	};
	cleanup.push(close);
	const { port } = server.address() as AddressInfo;
	return { requests, first: first.promise, hooks: loopbackTo(tls.ca, port), port, close };
}
const states = (hub: TestHub, due: DueSend) => [attemptState(hub, due), itemState(hub, due)];

describe("a hub that is killed", () => {
	function launch(input: ExecutorChildInput) {
		const env: NodeJS.ProcessEnv = { NODE_ENV: "test", VITEST: "true" };
		for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"])
			if (process.env[name] !== undefined) env[name] = process.env[name];
		const child = spawn(process.execPath, ["--require", PRELOAD, CHILD, JSON.stringify(input)], {
				env,
				stdio: ["ignore", "pipe", "inherit"],
				windowsHide: true,
			}),
			closed = once(child, "close"),
			claimed = new Promise<ExecutorChildClaim>((resolve, reject) => {
				let text = "";
				child.stdout.setEncoding("utf8").on("data", (more: string) => {
					text += more;
					if (text.endsWith("\n")) resolve(JSON.parse(text) as ExecutorChildClaim);
				});
				closed.then(() => reject(new Error("DYTEST-child-ended")), reject);
			}),
			kill = async (): Promise<unknown> => {
				child.kill("SIGKILL");
				return (await closed)[1];
			};
		cleanup.push(kill);
		return { claimed, kill };
	}

	it.each<[string, ExecutorChildInput["stage"], SendAttemptState, SendAttemptState, number]>([
		["after its claim", "claimed", "ISSUED", "NEEDS_REAPPROVAL", 0],
		["during its request", "requested", "SENDING", "UNKNOWN", 1],
	])("sends nothing again after it was killed %s", async (_, stage, left, end, sent) => {
		const provider = await provide(() => undefined),
			folder = newFolder(),
			masterKey = randomBytes(32),
			child = launch({
				stage,
				folder,
				masterKey: masterKey.toString("hex"),
				ca: tls.ca,
				port: provider.port,
			}),
			{ account, due } = await child.claimed;
		if (stage === "requested") await provider.first;
		expect(await child.kill()).toBe("SIGKILL");

		const hub = await openHub({ folder, masterKey, clock: systemClock });
		cleanup.push(hub.close);
		expect(states(hub, due)).toEqual([left, "SENDING"]);
		const { executor, settlement, transport } = startNative(
			hub,
			new TestClaims(hub, [account]),
			systemClock,
		);
		cleanup.push(transport.drain);
		expect(states(hub, due)).toEqual([end, end]);
		expect(settlement.calls).toHaveLength(1);
		await expect(
			withNetworkTestHooks(provider.hooks, () => executor.execute(due, signal)),
		).resolves.toEqual(fenced);
		expect(provider.requests).toHaveLength(sent);
		hub.store.read((db) => hub.audit.verify(db));
	});
});

describe("the hub's own sender", () => {
	async function start(kind: DueSend["kind"], answer: Parameters<typeof provide>[0]) {
		const provider = await provide(answer),
			clock = new FakeClock(),
			hub = await openHub({
				folder: newFolder(),
				masterKey: randomBytes(32),
				clock: systemClock,
				create: true,
			});
		cleanup.push(hub.close);
		const account = addAccount(hub, kind),
			due = addItem(hub, account),
			run = startNative(hub, new TestClaims(hub, [account]), clock);
		cleanup.push(run.transport.drain);
		return {
			...run,
			provider,
			hub,
			state: () => states(hub, due),
			/** Sends the one item, with the account's pace already past. */
			send: () => {
				clock.advance(2_000);
				return withNetworkTestHooks(provider.hooks, () => run.executor.execute(due, signal));
			},
			clock,
		};
	}
	const ended = (state: SendAttemptState) => ({
		kind: "ended",
		settled: true,
		attempt: expect.objectContaining({ state }),
	});
	const json = (response: ServerResponse, value: unknown): unknown =>
		response.setHeader("content-type", "application/json").end(JSON.stringify(value));
	const mail = (request: IncomingMessage, response: ServerResponse): unknown =>
		json(
			response,
			request.method === "POST"
				? { id: "DYTEST-message" }
				: {
						id: "DYTEST-message",
						threadId: "DYTEST-thread",
						internalDate: "1800000000000",
						labelIds: ["SENT"],
						sizeEstimate: 321,
						payload: { headers: [{ name: "Message-ID", value: "<DYTEST@example.test>" }] },
					},
		);

	it("sends a mail once and has its receipt when the item moves", async () => {
		const f = await start("email", mail);
		let receipt: unknown;
		f.settlement.last = (tx) => {
			const row = f.hub.attempts.find(tx, "id", f.settlement.calls[0]?.attemptId ?? "");
			receipt = row && f.hub.attempts.gmailReceipt(tx, row);
		};
		await expect(f.send()).resolves.toEqual(ended("SENT"));
		expect(receipt).toMatchObject({
			message: { providerId: "DYTEST-message" },
			messageIdHeader: "<DYTEST@example.test>",
		});
		expect(f.state()).toEqual(["SENT", "SENT"]);
		await expect(f.send()).resolves.toEqual(fenced);
		expect(f.provider.requests).toEqual(["POST gmail.googleapis.com", "GET gmail.googleapis.com"]);
	});

	it("sends a chat once and has its receipt when the item moves", async () => {
		const receipt = { channelId: SLACK_CHANNEL, ts: "1800000000.000100" },
			f = await start("chat", (_, response) =>
				json(response, { ok: true, channel: receipt.channelId, ts: receipt.ts }),
			);
		let stored: unknown;
		f.settlement.last = (tx) => {
			const row = f.hub.attempts.find(tx, "id", f.settlement.calls[0]?.attemptId ?? "");
			stored = row && f.hub.attempts.slackReceipt(tx, row);
		};
		await expect(f.send()).resolves.toEqual(ended("SENT"));
		expect(stored).toEqual(receipt);
		expect(f.state()).toEqual(["SENT", "SENT"]);
		await expect(f.send()).resolves.toEqual(fenced);
		expect(f.provider.requests).toEqual(["POST slack.com"]);
	});

	it.each<[string, number, string]>([
		["refuses it", 200, "not_in_channel"],
		["limits the rate", 429, "ratelimited"],
	])("ends FAILED when Slack %s, and never asks again", async (_, status, error) => {
		const f = await start("chat", (_, response) => {
			response.statusCode = status;
			json(response, { ok: false, error });
		});
		await expect(f.send()).resolves.toEqual(ended("FAILED"));
		expect(f.state()).toEqual(["FAILED", "FAILED"]);
		await expect(f.send()).resolves.toEqual(fenced);
		expect(f.provider.requests).toEqual(["POST slack.com"]);
	});

	it.each<[string, DueSend["kind"], Parameters<typeof provide>[0]]>([
		["the connection is lost after the request", "email", (request) => request.socket.destroy()],
		[
			"the answer proves nothing",
			"chat",
			(_, response) => json(response, { ok: true, channel: "C0DYTEST02", ts: "1.000001" }),
		],
	])("ends UNKNOWN when %s, and never asks again", async (_, kind, answer) => {
		const f = await start(kind, answer);
		await expect(f.send()).resolves.toEqual(ended("UNKNOWN"));
		expect(f.state()).toEqual(["UNKNOWN", "UNKNOWN"]);
		await expect(f.send()).resolves.toEqual(fenced);
		expect(f.provider.requests).toHaveLength(1);
	});

	it("ends FAILED when no connection comes about", async () => {
		const f = await start("chat", () => undefined);
		await f.provider.close();
		await expect(f.send()).resolves.toEqual(ended("FAILED"));
		expect(f.state()).toEqual(["FAILED", "FAILED"]);
		expect(f.provider.requests).toEqual([]);
	});

	it("waits at a stop until the answer is stored", async () => {
		const answer = Promise.withResolvers<void>(),
			f = await start("email", async (request, response) => {
				await answer.promise;
				mail(request, response);
			}),
			sending = f.send();
		await f.provider.first;
		let stopped: unknown;
		const drained = f.executor.drain().then(() => {
			stopped = f.state();
		});
		f.clock.advance(7_900);
		await settle();
		expect(stopped).toBeUndefined();
		answer.resolve();
		await drained;
		expect(stopped).toEqual(["SENT", "SENT"]);
		await expect(sending).resolves.toEqual(ended("SENT"));
	});

	it("cuts a request without an answer eight seconds into a stop", async () => {
		const f = await start("email", () => undefined),
			sending = f.send();
		await f.provider.first;
		const drained = f.executor.drain();
		// The transport's own limit runs on the same clock, so only the cut can end the request.
		f.clock.advance(8_000);
		await drained;
		expect(f.state()).toEqual(["UNKNOWN", "UNKNOWN"]);
		await expect(sending).resolves.toEqual(ended("UNKNOWN"));
		expect(f.provider.requests).toHaveLength(1);
	});
});
