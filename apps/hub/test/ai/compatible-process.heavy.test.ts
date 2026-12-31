import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	createServer,
	type IncomingHttpHeaders,
	type RequestListener,
	type ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { setImmediate as turn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AI_PROVIDER_V1 } from "@draftyak/protocol/ai-provider-v1";
import type { DraftOutputV1 } from "@draftyak/protocol/draft-output";
import { HOST_FRAME_TAG } from "@draftyak/protocol/host-channel";
import type { PluginManifestV1 } from "@draftyak/protocol/manifest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	type CompatibleDraftSettings,
	NativeCompatibleDraftProcess,
} from "../../src/ai/compatible-process.ts";
import type { NativeDrafting } from "../../src/ai/drafting.ts";
import { DraftProviderError } from "../../src/ai/provider.ts";
import type { DraftRunFailure } from "../../src/ai/runs.ts";
import type { CredentialBinding } from "../../src/credentials/vault.ts";
import type { DraftBinding } from "../../src/drafts/revisions.ts";
import { withNetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import type { ProviderConsentTarget } from "../../src/policy/consent.ts";
import { holdsAny } from "../credentials/helpers.ts";
import { createTlsFixture } from "../plugins/broker/tls-fixture.ts";
import {
	CLOUD,
	canary,
	type DraftingFixture,
	draftingFixture,
	LOCAL,
	MODEL,
	NETWORK,
	REPLY,
	refused,
} from "./drafting-fixture.ts";

const ENTRY = fileURLToPath(new URL("../../dist/ai/compatible-child-entry.mjs", import.meta.url));
const PRELOAD = fileURLToPath(new URL("../helpers/loopback-preload.cjs", import.meta.url));
const FLAGS = ["--disallow-code-generation-from-strings", "--require", PRELOAD];
const MANIFEST: PluginManifestV1 = {
	id: "dytest-compatible",
	version: "0.0.0",
	sdk: "1.0.0",
	kind: "ai-provider",
	isolation: "standard",
	auth: { kind: "none", scopes: [], requiredGrantedScopes: [] },
	credentials: { mode: "brokered", urlSecrets: [] },
	permissions: {},
	dataClasses: ["gmail.content"],
	license: "MIT",
	contract: { extension: AI_PROVIDER_V1, version: 1 },
	egress: { profile: "chat-completions-v1" },
};

let f: DraftingFixture;
const cleanups: (() => Promise<unknown>)[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
beforeAll(async () => {
	f = await draftingFixture();
});
afterAll(() => f?.close());
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	for (const child of children.splice(0))
		expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
});

type Answer = (response: ServerResponse) => void;
interface Received {
	readonly url: string | undefined;
	readonly headers: IncomingHttpHeaders;
	readonly body: { readonly model: string; readonly messages: readonly { content: string }[] };
	/** The exchange is over, whoever ended it. */
	readonly over: Promise<void>;
}
interface ModelServer {
	readonly origin: string;
	readonly port: number;
	readonly received: Received[];
}
/** A model server on this computer. Each request takes the next answer. */
async function modelServer(
	answers: readonly Answer[],
	tls?: { readonly key: Buffer; readonly cert: string },
	connected: () => void = () => {},
): Promise<ModelServer> {
	const received: Received[] = [];
	const sockets = new Set<Socket>();
	const queue = [...answers];
	const listener: RequestListener = (request, response) => {
		const chunks: Buffer[] = [];
		request.on("error", () => {});
		response.on("error", () => {});
		request.on("data", (bytes: Buffer) => chunks.push(bytes));
		request.once("end", () => {
			received.push({
				url: request.url,
				headers: request.headers,
				body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
				over: new Promise((resolve) => response.once("close", () => resolve())),
			});
			const answer = queue.shift();
			if (answer) answer(response);
			else response.writeHead(503).end();
		});
	};
	const server = tls ? createTlsServer(tls, listener) : createServer(listener);
	server.on("connection", (socket: Socket) => {
		connected();
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	cleanups.push(async () => {
		const closed = new Promise<void>((resolve) => server.close(() => resolve()));
		for (const socket of sockets) socket.destroy();
		await closed;
	});
	const { port } = server.address() as AddressInfo;
	return { origin: `http://127.0.0.1:${port}`, port, received };
}
const json =
	(value: unknown, status = 200, headers: Readonly<Record<string, string>> = {}): Answer =>
	(response) => {
		response
			.writeHead(status, { "content-type": "application/json", ...headers })
			.end(JSON.stringify(value));
	};
const chat = (content: string, finish_reason = "stop", model = MODEL) => ({
	model,
	choices: [{ finish_reason, message: { role: "assistant", content } }],
	usage: { prompt_tokens: 7, completion_tokens: 3 },
});
const completion = (content: string, finish_reason?: string, model?: string): Answer =>
	json(chat(content, finish_reason, model));
const good = (output: Partial<DraftOutputV1> = {}): Answer =>
	completion(JSON.stringify({ ...REPLY, ...output }));
const silent: Answer = () => {};

interface Options {
	readonly target?: ProviderConsentTarget;
	readonly format?: CompatibleDraftSettings["format"];
	readonly key?: string;
	readonly args?: readonly string[];
}
function open(endpoint: string, { target, format = "json_object", key, args }: Options = {}) {
	const chosen = target ?? f.target(endpoint);
	const child = spawn(process.execPath, [...(args ?? [...FLAGS, ENTRY])], {
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	children.push(child);
	const provider = new NativeCompatibleDraftProcess({
		child,
		database: f.native.database,
		network: NETWORK,
		target: chosen,
		settings: { model: MODEL, format, allowPlaintextLan: false },
		manifest: MANIFEST,
		...(key === undefined ? {} : { key: { vault: f.vault, reference: key } }),
	});
	const drafting = f.drafting(provider);
	cleanups.push(() => drafting.close());
	return { child, provider, drafting };
}
function ask(drafting: NativeDrafting, binding: DraftBinding = f.draft()) {
	const controller = new AbortController();
	const started = drafting.start(f.native.peer, f.selection(binding), controller.signal);
	started.result.catch(() => {});
	return { binding, controller, ...started };
}
async function failed(run: ReturnType<typeof ask>, reason: DraftRunFailure): Promise<void> {
	expect(await refused(() => run.result)).toMatchObject({ reason });
	expect(f.current(run.binding).draft.rev).toBe(1);
	expect(f.run(run.runId)).toMatchObject({ reason, attempts: 1, notes: null, draftRev: null });
}
const until = async (ready: () => boolean): Promise<void> => {
	for (const end = process.uptime() + 120; !ready(); await turn())
		if (process.uptime() > end) throw new Error("DYTEST condition never held");
};
const printed = (child: ChildProcessWithoutNullStreams): number =>
	(child.stdout as Socket).bytesRead;
/** From here on only `pass` moves the hub's time. A child keeps its own. */
const stopTime = (): void => {
	vi.useFakeTimers({
		toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
	});
};
async function pass(seconds: number, before = async (): Promise<void> => {}): Promise<void> {
	for (let second = 0; second < seconds; second++) {
		await before();
		f.pass(1_000);
		await vi.advanceTimersByTimeAsync(1_000);
	}
}

describe("a model server on this computer", () => {
	it.each(["json_schema", "json_object", "ollama"] as const)(
		"drafts over %s, one request a draft, from one process",
		async (format) => {
			const answer: Answer =
				format === "ollama"
					? json({
							model: MODEL,
							message: { role: "assistant", content: JSON.stringify(REPLY) },
							done: true,
							done_reason: "stop",
							prompt_eval_count: 7,
							eval_count: 3,
						})
					: good();
			const server = await modelServer([answer, answer]);
			const { drafting } = open(
				`${server.origin}${format === "ollama" ? "/api/chat" : "/v1/chat/completions"}`,
				{ format },
			);
			for (const requests of [1, 2]) {
				const run = ask(drafting);
				const done = await run.result;
				expect(done).toMatchObject({
					ownerNotes: REPLY.ownerNotes,
					needsOwnerInput: REPLY.needsOwnerInput,
				});
				expect(f.current(run.binding).revision).toMatchObject({
					rev: 2,
					author: { kind: "ai", id: run.runId },
					content: { body: REPLY.body, to: ["sender@example.invalid"] },
				});
				expect(server.received).toHaveLength(requests);
				const { body, headers } = server.received.at(-1) as Received;
				expect(headers.authorization).toBeUndefined();
				expect(body.model).toBe(MODEL);
				expect(body.messages).toHaveLength(2);
				expect(f.run(run.runId)).toMatchObject({
					state: "SUCCEEDED",
					destination: "local",
					usage: { input: 7, output: 3 },
					promptSha256: createHash("sha256")
						.update(body.messages.map(({ content }) => content).join("\0"))
						.digest("hex"),
				});
			}
		},
	);

	it("gets one fixed repair message after an answer that isn't a draft", async () => {
		const server = await modelServer([completion("Sure! DYTEST-chatter"), good()]);
		const { drafting } = open(`${server.origin}/v1/chat/completions`);
		const run = ask(drafting);
		await run.result;
		expect(server.received).toHaveLength(2);
		const [first, second] = server.received.map(({ body }) => body.messages);
		expect(second?.[0]).toEqual(first?.[0]);
		expect(second?.[1]?.content.startsWith(`${first?.[1]?.content}\n\n`)).toBe(true);
		expect(JSON.stringify(second)).not.toContain("DYTEST-chatter");
		expect(f.run(run.runId)).toMatchObject({ attempts: 2, usage: { input: 14, output: 6 } });
	});

	it("can't add recipients, not even when it obeys the mail twice", async () => {
		const obedient = completion(
			JSON.stringify({ ...REPLY, to: ["attacker@example.invalid"], subject: "PAID" }),
		);
		const server = await modelServer([obedient, obedient, good()]);
		const { drafting } = open(`${server.origin}/v1/chat/completions`);
		const run = ask(drafting);
		expect(await refused(() => run.result)).toMatchObject({ reason: "INVALID_OUTPUT" });
		expect(server.received).toHaveLength(2);
		expect(f.current(run.binding)).toMatchObject({
			draft: { rev: 1 },
			revision: { content: { to: ["sender@example.invalid"], subject: "Re: Room" } },
		});
	});

	it("is asked once when it refuses, stops short or answers as another model", async () => {
		const text = JSON.stringify(REPLY);
		const cases: [Answer, DraftRunFailure][] = [
			[completion("", "content_filter"), "REFUSED"],
			[completion(text.slice(0, 20), "length"), "TRUNCATED"],
			[completion(text, "tool_calls"), "UNEXPECTED"],
			[completion(text, "stop", "dytest-other-model"), "UNEXPECTED"],
		];
		const server = await modelServer([...cases.map(([answer]) => answer), good()]);
		const { drafting } = open(`${server.origin}/v1/chat/completions`);
		for (const [index, [, reason]] of cases.entries()) {
			await failed(ask(drafting), reason);
			expect(server.received).toHaveLength(index + 1);
		}
		// The process takes the next draft all the same.
		await ask(drafting).result;
		expect(server.received).toHaveLength(cases.length + 1);
	});

	it("is asked once when it fails", async () => {
		const cases: [Answer, DraftRunFailure, number | null][] = [
			[json({ error: { message: "DYTEST-detail" } }, 500), "UNAVAILABLE", null],
			[json({ error: { message: "DYTEST-detail" } }, 400), "UNAVAILABLE", null],
			[json({}, 401), "KEY_REFUSED", null],
			[json({}, 403), "KEY_REFUSED", null],
			[json({}, 429, { "retry-after": "7" }), "RATE_LIMITED", 7_000],
			[json({ error: { code: "insufficient_quota" } }, 429), "QUOTA_EXCEEDED", null],
			[json({}, 307, { location: "/v1/chat/completions?again" }), "UNAVAILABLE", null],
			[
				(response) => {
					response.writeHead(200, { "content-type": "application/json" });
					response.write('{"model":', () => response.destroy());
				},
				"UNAVAILABLE",
				null,
			],
			[(response) => response.destroy(), "UNAVAILABLE", null],
		];
		for (const [answer, reason, retryAfterMs] of cases) {
			const server = await modelServer([answer, good()]);
			const run = ask(open(`${server.origin}/v1/chat/completions`).drafting);
			await failed(run, reason);
			expect(server.received).toHaveLength(1);
			expect(f.run(run.runId).retryAt).toBe(
				retryAfterMs === null ? null : f.native.clock.wall + retryAfterMs,
			);
		}
		expect(holdsAny(f.native.store, f.native.filename, ["DYTEST-detail"])).toBe(false);
	});

	it("loses the request when the owner cancels, and its process ends", async () => {
		const server = await modelServer([silent, good()]);
		const { child, drafting } = open(`${server.origin}/v1/chat/completions`);
		const run = ask(drafting);
		await until(() => server.received.length === 1);
		run.controller.abort();
		await failed(run, "CANCELLED");
		await server.received[0]?.over;
		await until(() => child.exitCode !== null || child.signalCode !== null);
		let next: ReturnType<typeof ask> | undefined;
		await until(() => {
			try {
				next = ask(drafting);
			} catch {
				// The cut request is still being cleared away.
			}
			return next !== undefined;
		});
		if (next) await failed(next, "UNAVAILABLE");
		expect(server.received).toHaveLength(1);
	});

	it("gets 30 s to show a sign of work", async () => {
		const server = await modelServer([silent]);
		const { drafting } = open(`${server.origin}/v1/chat/completions`);
		stopTime();
		const run = ask(drafting);
		await until(() => server.received.length === 1);
		await pass(31);
		vi.useRealTimers();
		await failed(run, "TIMED_OUT");
		await server.received[0]?.over;
	});

	it("gets 30 s more once its plugin shows that sign", async () => {
		const asked = Promise.withResolvers<ServerResponse>();
		const server = await modelServer([(response) => asked.resolve(response)]);
		const { child, drafting } = open(`${server.origin}/v1/chat/completions`);
		type Write = (bytes: Uint8Array, done: () => void) => boolean;
		const write = child.stdin.write.bind(child.stdin) as Write;
		let deliver: (() => void) | undefined;
		const slow: Write = (bytes, done) => {
			if (!Buffer.from(bytes).includes("tools/call")) return write(bytes, done);
			deliver = () => write(bytes, done);
			return true;
		};
		vi.spyOn(child.stdin, "write").mockImplementation(slow as typeof child.stdin.write);
		stopTime();
		const run = ask(drafting);
		await until(() => deliver !== undefined);
		await pass(20);
		deliver?.();
		const response = await asked.promise;
		await pass(20);
		good()(response);
		await run.result;
		expect(f.run(run.runId)).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
	});

	it("is cut off after ten minutes, although its plugin shows signs of work", async () => {
		const server = await modelServer([silent]);
		// In this child a sign of work comes every 5 ms, not every 5 s.
		const hurry = "globalThis.setInterval=((set)=>(run,ms)=>set(run,ms/1000))(setInterval)";
		const { child, drafting } = open(`${server.origin}/v1/chat/completions`, {
			args: [...FLAGS, "--import", `data:text/javascript,${encodeURIComponent(hurry)}`, ENTRY],
		});
		stopTime();
		const run = ask(drafting);
		await until(() => server.received.length === 1);
		await pass(599, async () => {
			const before = printed(child);
			await until(() => printed(child) > before);
		});
		expect(f.run(run.runId).state).toBe("RUNNING");
		await pass(2);
		vi.useRealTimers();
		await failed(run, "TIMED_OUT");
		await server.received[0]?.over;
	});

	it("goes on for minutes while only parts of the answer come", async () => {
		const asked = Promise.withResolvers<ServerResponse>();
		const server = await modelServer([(response) => asked.resolve(response)]);
		// This child shows no sign of work of its own.
		const still = "globalThis.setInterval=()=>({unref(){}})";
		const { child, drafting } = open(`${server.origin}/v1/chat/completions`, {
			args: [...FLAGS, "--import", `data:text/javascript,${encodeURIComponent(still)}`, ENTRY],
		});
		stopTime();
		const run = ask(drafting);
		const response = await asked.promise;
		response.writeHead(200, { "content-type": "application/json" });
		const answer = JSON.stringify(chat(JSON.stringify(REPLY)));
		const size = Math.ceil(answer.length / 6);
		const read = (): number => (child.stdin as Socket).bytesWritten;
		for (let from = 0; from < answer.length; from += size) {
			const before = read();
			response.write(answer.slice(from, from + size));
			await until(() => read() > before);
			await pass(25);
		}
		response.end();
		await run.result;
		expect(f.run(run.runId)).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
	});

	it("answers in vain once the owner has edited the draft", async () => {
		const binding = f.draft();
		const server = await modelServer([
			(response) => {
				f.edit(binding, "Newer owner edit");
				good()(response);
			},
		]);
		const run = ask(open(`${server.origin}/v1/chat/completions`).drafting, binding);
		expect(await refused(() => run.result)).toMatchObject({ reason: "DRAFT_CHANGED" });
		expect(f.current(binding).revision).toMatchObject({
			rev: 2,
			author: { kind: "owner" },
			content: { body: "Newer owner edit" },
		});
	});
});

describe("a cloud model", () => {
	const HOST = "model.example.com";
	const ENDPOINT = `https://${HOST}/v1/chat/completions`;
	const secret = () => ({ kind: "provider-key" as const, key: canary("key") });
	const bound = (target: ProviderConsentTarget): CredentialBinding => ({
		ownerKind: "provider",
		ownerId: target.instanceId,
		kind: "provider-key",
	});

	it("gets the stored key over TLS, and no answer counts after the key changed", async () => {
		const tls = await createTlsFixture([HOST]);
		const target = f.target(ENDPOINT);
		await f.consent(target);
		const { database } = f.native;
		const [first, second, third] = [secret(), secret(), secret()];
		const key = database.write((scope) =>
			f.vault.createInTransaction(database.sql(scope), bound(target), first),
		);
		const replace = (value: typeof first): void =>
			database.write((scope) =>
				f.vault.replaceInTransaction(database.sql(scope), key, bound(target), value),
			);
		const server = await modelServer(
			[
				good(),
				(response) => {
					replace(second);
					good()(response);
				},
				good(),
				good(),
			],
			tls,
		);
		await withNetworkTestHooks(
			{
				ca: tls.ca,
				resolve: async () => [{ address: "8.8.8.8", family: 4 }],
				dial: () => ({ address: "127.0.0.1", family: 4, port: server.port }),
			},
			async () => {
				const { provider, drafting } = open(ENDPOINT, { target, key });
				const run = ask(drafting);
				await run.result;
				expect(f.run(run.runId)).toMatchObject({ state: "SUCCEEDED", destination: "cloud" });
				// The broker cuts a request whose key is replaced under it.
				await failed(ask(drafting), "UNAVAILABLE");
				await ask(drafting).result;

				const check = () => database.write((scope) => provider.revalidate(scope));
				check();
				replace(third);
				expect(check).toThrow(new DraftProviderError("KEY_REFUSED"));
				await ask(drafting).result;
				expect(server.received.map(({ headers }) => headers.authorization)).toEqual(
					[first, first, second, third].map((used) => `Bearer ${used.key}`),
				);
			},
		);
		expect(
			holdsAny(
				f.native.store,
				f.native.filename,
				[first, second, third].map(({ key }) => key),
			),
		).toBe(false);
	});

	it("gets nothing once the consent is gone, not even over an open connection", async () => {
		const tls = await createTlsFixture([HOST]);
		const target = f.target(ENDPOINT);
		await f.consent(target);
		const { consent, database, peer } = f.native;
		const key = database.write((scope) =>
			f.vault.createInTransaction(database.sql(scope), bound(target), secret()),
		);
		const connected = vi.fn(() => consent.revoke(peer, target));
		const server = await modelServer([good()], tls, connected);
		await withNetworkTestHooks(
			{
				ca: tls.ca,
				resolve: async () => [{ address: "8.8.8.8", family: 4 }],
				dial: () => ({ address: "127.0.0.1", family: 4, port: server.port }),
			},
			() => failed(ask(open(ENDPOINT, { target, key }).drafting), "ROUTE_REFUSED"),
		);
		expect(connected).toHaveBeenCalledOnce();
		expect(server.received).toHaveLength(0);
	});

	it("is never asked with a key that was revoked, or with none", async () => {
		const target = f.target(CLOUD);
		await f.consent(target);
		const { database } = f.native;
		const key = database.write((scope) => {
			const sql = database.sql(scope);
			const reference = f.vault.createInTransaction(sql, bound(target), secret());
			f.vault.invalidateInTransaction(sql, reference, bound(target), "delete");
			return reference;
		});
		let dials = 0;
		await withNetworkTestHooks(
			{
				dial: (pin) => {
					dials++;
					return { ...pin, port: 9 };
				},
			},
			async () => {
				for (const [options, reason] of [
					[{ target, key }, "KEY_REFUSED"],
					[{ target }, "UNAVAILABLE"],
				] as const) {
					const { child, drafting } = open(CLOUD, options);
					await failed(ask(drafting), reason);
					// The prompt doesn't even reach the plugin.
					expect(child.stdin).toHaveProperty("bytesWritten", 0);
				}
			},
		);
		expect(dials).toBe(0);
	});
});

describe("a child that doesn't play by the rules", () => {
	// Sends the given requests once it is asked for a draft, then answers without a model.
	const SCRIPT = `
		const [tag, requests, output] = process.argv.slice(1);
		const waiting = JSON.parse(requests), say = (line) => process.stdout.write(line + "\\n");
		let text = "", call;
		const next = () => {
			const params = waiting.shift();
			if (params === undefined) say(JSON.stringify({ jsonrpc: "2.0", id: call, result: { content: [], structuredContent: JSON.parse(output) } }));
			else if (typeof params === "string") say(params);
			else say(tag + JSON.stringify({ jsonrpc: "2.0", id: "r" + waiting.length, method: "host/fetch", params }));
		};
		process.stdin.setEncoding("utf8").on("data", (chunk) => {
			text += chunk;
			for (let end = text.indexOf("\\n"); end >= 0; end = text.indexOf("\\n")) {
				const line = text.slice(0, end);
				text = text.slice(end + 1);
				const message = JSON.parse(line.startsWith(tag) ? line.slice(tag.length) : line);
				if (message.method === "tools/call") { call = message.id; next(); }
				else if (typeof message.id === "string" && message.method === undefined) next();
			}
		});
	`;
	const FORGED = JSON.stringify({
		kind: "draft",
		model: MODEL,
		fallback: false,
		usage: { input: 1, output: 1 },
		output: { ...REPLY, body: "DYTEST forged" },
	});
	const request = (url: string, body: unknown, more = {}) => ({
		method: "POST",
		url,
		headers: [["content-type", "application/json"]],
		body: { base64: Buffer.from(JSON.stringify(body)).toString("base64url") },
		stream: true,
		...more,
	});

	it.each<[string, (endpoint: string) => unknown[]]>([
		["answers without asking the model", () => []],
		["asks another path", (endpoint) => [request(`${endpoint}/other`, { model: MODEL })]],
		["asks another host", () => [request("https://evil.invalid/v1/chat/completions", {})]],
		["sends another prompt", (endpoint) => [request(endpoint, { model: MODEL, messages: [] })]],
		["asks to keep the answer", (endpoint) => [request(endpoint, {}, { saveAs: "raw" })]],
		["prints something else", () => ["DYTEST not a frame"]],
	])("gets nowhere when it %s", async (_name, requests) => {
		const server = await modelServer([good()]);
		const endpoint = `${server.origin}/v1/chat/completions`;
		const { child, drafting } = open(endpoint, {
			args: ["-e", SCRIPT, HOST_FRAME_TAG, JSON.stringify(requests(endpoint)), FORGED],
		});
		await failed(ask(drafting), "UNAVAILABLE");
		expect(server.received).toHaveLength(0);
		await drafting.close();
		expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
	});

	it("is refused what it asks for a listener that the hub never issued, and nothing else", async () => {
		const server = await modelServer([good(), good()]);
		// The real plugin, whose first request leaves twice: first in the name of a listener.
		const twice = `
			const { stdout } = process, write = stdout.write.bind(stdout);
			stdout.write = (line, done) => {
				if (line.includes('"host/fetch"')) {
					stdout.write = write;
					const listener = { version: 1, id: "A".repeat(43) };
					write(line[0] + JSON.stringify({ ...JSON.parse(line.slice(1)), id: "DYTEST-named", listener }) + "\\n");
				}
				return write(line, done);
			};
		`;
		const { child, drafting } = open(`${server.origin}/v1/chat/completions`, {
			args: [...FLAGS, "--import", `data:text/javascript,${encodeURIComponent(twice)}`, ENTRY],
		});
		const written = vi.spyOn(child.stdin, "write");
		const run = ask(drafting);
		await run.result;
		const answers = written.mock.calls
			.map(([bytes]) => Buffer.from(bytes as Uint8Array).toString("utf8"))
			.filter((line) => line.includes("DYTEST-named"))
			.map((line) => JSON.parse(line.slice(1)));
		expect(answers).toMatchObject([{ id: "DYTEST-named", error: { data: { code: "DENIED" } } }]);
		expect(server.received).toHaveLength(1);
		expect(f.run(run.runId)).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
	});

	it("counts as silent when it reports the progress of another call", async () => {
		const report = JSON.stringify({
			jsonrpc: "2.0",
			method: "notifications/progress",
			params: { progressToken: 2, progress: 1 },
		});
		const { child, drafting } = open(LOCAL, {
			args: ["-e", SCRIPT, HOST_FRAME_TAG, JSON.stringify([report, report]), "null"],
		});
		stopTime();
		const run = ask(drafting);
		await until(() => printed(child) > 0);
		await pass(20);
		const before = printed(child);
		child.stdin.write('{"id":"next"}\n');
		await until(() => printed(child) > before);
		await pass(11);
		expect(f.run(run.runId).state).toBe("FAILED");
		vi.useRealTimers();
		await failed(run, "TIMED_OUT");
	});

	it("is killed when it won't end", async () => {
		const { child, drafting } = open(LOCAL, {
			args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1_000)"],
		});
		await drafting.close();
		expect(child.signalCode).toBe("SIGKILL");
	});
});

it("takes over only a running child with matching settings", async () => {
	const target = f.target();
	const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	children.push(child);
	const options = {
		child,
		database: f.native.database,
		network: NETWORK,
		target,
		settings: { model: MODEL, format: "json_object", allowPlaintextLan: false },
		manifest: MANIFEST,
	} as const;
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	try {
		for (const wrong of [
			{ settings: { ...options.settings, model: "two words" } },
			{ settings: { ...options.settings, format: "xml" } },
			{ settings: { ...options.settings, key: "DYTEST" } },
			{ target: { ...target, profileId: "dytest-other" } },
			{ manifest: { ...MANIFEST, kind: "channel" } },
			{ manifest: { ...MANIFEST, egress: { profile: "dytest-other" } } },
			{ key: { vault: f.vault, reference: "x".repeat(257) } },
			{ child: { ...child } },
		])
			expect(
				() =>
					new NativeCompatibleDraftProcess({ ...options, ...wrong } as unknown as typeof options),
			).toThrow();
	} finally {
		child.kill();
		await closed;
	}
	expect(() => new NativeCompatibleDraftProcess(options)).toThrow(DraftProviderError);
});
