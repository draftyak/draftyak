import {
	createFake,
	createGmailFake,
	GMAIL_HOST,
	GMAIL_READONLY_SCOPE,
	type GmailFake,
	manualClock,
} from "@draftyak/fakes";
import { createMockHub, type MockHub, type MockPlugin } from "@draftyak/plugin-testkit";
import { CHANNEL_V1, channelV1 } from "@draftyak/protocol/channel-v1";
import { extensionDeclaration } from "@draftyak/protocol/extension";
import { createPluginContext, type PluginContext, PluginError } from "@draftyak/sdk";
import { describe, expect, it, vi } from "vitest";
import type { HistoryOptions } from "../src/history/page.ts";
import { readHistoryPage } from "../src/history/read.ts";
import type { HistoryReduction } from "../src/history/reduce.ts";

const MAX_BYTES = 4 * 1024 * 1024;
const DATE = 1_710_000_000_123;
const ACCOUNT = "00000000000000000000000001";
const RAW = new TextEncoder().encode("Subject: DYTEST history\r\n\r\nSynthetic body.\r\n");
const PLUGIN = "@example/gmail-history-read";
const HISTORY = "/gmail/v1/users/me/history";
const MESSAGES = "/gmail/v1/users/me/messages/";

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});
}
/** One change for every number, which names as many messages. */
function addedPage(...counts: number[]) {
	let index = 0;
	return {
		historyId: String(1000 + counts.length),
		history: counts.map((count, position) => {
			const messages = Array.from({ length: count }, () => {
				const suffix = count >= 500 ? String(index).padStart(32, "0") : String(index);
				index++;
				return { id: `m${suffix}`, threadId: `t${suffix}` };
			});
			const messagesAdded = messages.map((message) => ({ message }));
			return { id: String(1001 + position), messages, messagesAdded };
		}),
	};
}
function metadata(id = "m0") {
	return { id, threadId: `t${id.slice(1)}`, internalDate: String(DATE), labelIds: ["INBOX"] };
}
function padded(value: unknown, bytes: number, status = 200): Response {
	const text = JSON.stringify(value);
	if (text.length > bytes) throw new Error("Synthetic padding fixture unavailable");
	return new Response(text + " ".repeat(bytes - text.length), {
		status,
		headers: { "content-type": "application/json", "content-length": "1" },
	});
}
interface FixtureOptions {
	readonly prepare?: (backend: GmailFake) => void;
	readonly options?: HistoryOptions;
	readonly reply?: (request: Request) => Response | Promise<Response> | undefined;
}
interface Fixture {
	readonly hub: MockHub;
	readonly context: PluginContext;
	readonly backend: GmailFake;
	readonly start: string;
	readonly options: HistoryOptions;
	abort(): void;
	count(): number;
	requests(): readonly { method: string; path: string; query: string }[];
	call(): Promise<HistoryReduction>;
	close(): Promise<void>;
}

function fixture(settings: FixtureOptions = {}): Fixture {
	const clock = manualClock(DATE);
	const backend = createGmailFake({
		clock,
		accessGrant: () => ({ scopes: [GMAIL_READONLY_SCOPE], expiresAt: DATE + 60_000 }),
	});
	const start = backend.historyId;
	settings.prepare?.(backend);
	const options = settings.options ?? { startHistoryId: start };
	let count = 0;
	const upstream = createFake(
		{
			async fetch(request) {
				count++;
				const scripted = settings.reply?.(request);
				if (scripted !== undefined) return scripted;
				// Synthetic fixture authentication only; the component never supplies a credential.
				const headers = new Headers(request.headers);
				headers.set("authorization", "Bearer synthetic-history-fixture");
				return backend.fetch(new Request(request, { headers }));
			},
		},
		{ host: GMAIL_HOST },
	);
	const plugin: MockPlugin = {
		manifest: {
			id: PLUGIN,
			version: "1.0.0",
			kind: "channel",
			sdk: "1.0.0",
			runtime: "node",
			isolation: "standard",
			contract: { extension: CHANNEL_V1, version: 1 },
			auth: { kind: "none", scopes: [], requiredGrantedScopes: [] },
			credentials: { mode: "brokered", urlSecrets: [] },
			permissions: {},
			dataClasses: ["example.content"],
			license: "Apache-2.0",
			egress: {
				rules: [
					{
						class: "read",
						method: "GET",
						host: GMAIL_HOST,
						pathTemplate: HISTORY,
						query: ["startHistoryId", "maxResults", "pageToken", "historyTypes"],
						maxBytes: MAX_BYTES + 1024,
						timeoutMs: 30_000,
					},
					{
						class: "read",
						method: "GET",
						host: GMAIL_HOST,
						pathTemplate: `${MESSAGES}{id}`,
						query: ["format"],
						maxBytes: MAX_BYTES + 1024,
						timeoutMs: 30_000,
					},
				],
			},
		},
		entry: {
			name: "gmail-history-read",
			version: "1.0.0",
			plugin: PLUGIN,
			account: ACCOUNT,
			extensions: { [CHANNEL_V1]: extensionDeclaration(channelV1) },
			tools: [
				{
					name: "gmail_history_read",
					timeoutMs: 120_000,
					handler: (_args, context) => readHistoryPage(context, options),
				},
			],
		},
	};
	const hub = createMockHub({
		mode: "in-memory",
		plugin,
		upstreams: [upstream],
		account: { id: ACCOUNT, mode: "read_only" },
	});
	const controller = new AbortController();
	const context = createPluginContext(
		{ plugin: PLUGIN, account: ACCOUNT },
		hub.host,
		controller.signal,
	);
	return {
		hub,
		context,
		backend,
		start,
		options,
		abort: () => controller.abort(),
		count: () => count,
		requests: () =>
			upstream.recorder.takeRequests().map(({ method, path, query }) => ({ method, path, query })),
		async call() {
			const result = await hub.call("gmail_history_read", {});
			if (
				result.isError === true ||
				!result.structuredContent ||
				typeof result.structuredContent !== "object"
			)
				throw new Error("Synthetic history invocation refused");
			return result.structuredContent as unknown as HistoryReduction;
		},
		async close() {
			controller.abort();
			await hub.close();
		},
	};
}

async function refused(
	operation: () => Promise<unknown>,
	code: string,
	retryAfter?: number | ((milliseconds: number) => boolean),
): Promise<boolean> {
	return operation().then(
		() => false,
		(error: unknown) => {
			if (!(error instanceof PluginError)) return false;
			const value = error.result.retryAfterMs;
			const matches =
				retryAfter === undefined
					? !Object.hasOwn(error.result, "retryAfterMs")
					: typeof value === "number" &&
						Object.hasOwn(error.result, "retryAfterMs") &&
						(typeof retryAfter === "number" ? value === retryAfter : retryAfter(value));
			return (
				error.message === code &&
				error.result.code === code &&
				matches &&
				!Object.hasOwn(error, "retryAfterMs") &&
				!Object.hasOwn(error, "cause") &&
				!Object.hasOwn(error.result, "detail") &&
				Object.keys(error.result).every((key) => key === "code" || key === "retryAfterMs")
			);
		},
	);
}
async function direct(f: Fixture): Promise<HistoryReduction> {
	return readHistoryPage(f.context, f.options);
}
function httpDate(date: Date, format: "imf" | "rfc850" | "asctime"): string {
	const text = date.toUTCString();
	if (format === "imf") return text;
	const [weekday, day, month, year, time] = text.split(" ");
	if (format === "rfc850") {
		const full = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][
			date.getUTCDay()
		];
		return `${full}, ${day}-${month}-${year?.slice(-2)} ${time} GMT`;
	}
	return `${weekday?.slice(0, 3)} ${month} ${String(date.getUTCDate()).padStart(2, " ")} ${time} ${year}`;
}
function seeded(backend: GmailFake, id = "m1", labels = ["INBOX"]): void {
	backend.addMessage({
		id,
		threadId: `t${id.slice(1)}`,
		raw: RAW,
		internalDate: DATE,
		labelIds: labels,
	});
}

describe("Gmail history transport", () => {
	it("uses the actual served SDK context and genuine Gmail state for add plus labels", async () => {
		const f = fixture({
			prepare: (backend) => {
				seeded(backend);
				backend.setLabels("m1", ["INBOX", "UNREAD"]);
			},
		});
		try {
			const result = await f.call();
			expect(result.changes.length).toBe(1);
			expect(result.changes[0]).toMatchObject({
				kind: "email.message",
				providerId: "m1",
				threadId: "t1",
				internalDate: DATE,
				labelIds: ["INBOX", "UNREAD"],
			});
			expect(
				result.historyId === f.backend.historyId && !result.more && result.nextPageToken === null,
			).toBe(true);
			const requests = f.requests();
			expect(requests.length).toBe(2);
			expect(requests.every((request) => request.method === "GET")).toBe(true);
			expect(new URLSearchParams(requests[0]?.query).get("maxResults")).toBe("50");
			expect(requests[1]?.path).toBe(`${MESSAGES}m1`);
			expect(new URLSearchParams(requests[1]?.query).get("format")).toBe("minimal");
		} finally {
			await f.close();
		}
	});

	it("keeps labels-only changes complete without a read, and does not fabricate an upsert", async () => {
		const f = fixture({ prepare: (backend) => seeded(backend) });
		try {
			const start = f.backend.historyId;
			f.backend.setLabels("m1", ["STARRED"]);
			const result = await readHistoryPage(f.context, { startHistoryId: start });
			expect(result.changes).toEqual([
				{ kind: "email.labels", providerId: "m1", threadId: "t1", labelIds: ["STARRED"] },
			]);
			expect(f.count()).toBe(1);
		} finally {
			await f.close();
		}
	});

	it("reports a message as deleted that is gone while more changes follow", async () => {
		const f = fixture({
			prepare: (backend) => {
				for (let at = 0; at < 60; at++) seeded(backend, `m${at}`);
				backend.deleteMessage("m7");
			},
		});
		try {
			const first = await f.call();
			expect(first.more).toBe(true);
			// Asking for what is deleted later leaves room for one message less.
			expect(first.changes.length).toBe(49);
			expect(first.changes[7]).toEqual({ kind: "email.deleted", providerId: "m7" });
			expect(first.changes.filter(({ kind }) => kind === "email.deleted").length).toBe(1);
			expect(f.count()).toBe(51);
			const rest = await readHistoryPage(f.context, { startHistoryId: String(first.lastId) });
			expect(rest.more).toBe(false);
			expect(rest.changes.length).toBe(12);
			expect(rest.changes[11]).toEqual({ kind: "email.deleted", providerId: "m7" });
		} finally {
			await f.close();
		}
	});

	it("reads a full page of messages that have more headers than a page can hold", async () => {
		const headers = [{ name: "X-DYTEST", value: "a".repeat(90_000) }];
		const f = fixture({
			options: { startHistoryId: "1000" },
			reply: (request) => {
				const { pathname, searchParams } = new URL(request.url);
				if (pathname === HISTORY) return json(addedPage(50));
				const message = metadata(pathname.slice(MESSAGES.length));
				return json(
					searchParams.get("format") === "minimal" ? message : { ...message, payload: { headers } },
				);
			},
		});
		try {
			expect((await direct(f)).changes.length).toBe(50);
		} finally {
			await f.close();
		}
	});

	it("finds the deletion of a message that goes while its page is read", async () => {
		const f = fixture({
			prepare: (backend) => {
				seeded(backend, "m1");
				seeded(backend, "m2");
			},
			reply: (request) => {
				if (new URL(request.url).pathname === `${MESSAGES}m1` && f.backend.message("m1"))
					f.backend.deleteMessage("m1");
				return undefined;
			},
		});
		try {
			const [m1, m2] = [
				{ kind: "email.deleted", providerId: "m1" },
				{ kind: "email.message", providerId: "m2" },
			];
			expect((await direct(f)).changes).toMatchObject([m1, m2]);
			expect((await direct(f)).changes).toMatchObject([m2, m1]);
		} finally {
			await f.close();
		}
	});

	it.each([
		["on a page with more behind it", 60, "m7"],
		["on the last page", 8, "m7"],
		["in the first change", 60, "m0"],
	])(
		"doesn't take a message as deleted that Google doesn't show yet, %s",
		async (_name, messages, late) => {
			let hidden = true;
			const f = fixture({
				prepare: (backend) => {
					for (let at = 0; at < messages; at++) seeded(backend, `m${at}`);
				},
				reply: (request) =>
					hidden && new URL(request.url).pathname === `${MESSAGES}${late}`
						? new Response("{}", { status: 404 })
						: undefined,
			});
			try {
				const before = Number(late.slice(1));
				let start = f.start;
				if (before > 0) {
					const { changes, lastId, more } = await direct(f);
					expect(changes.length).toBe(before);
					expect(changes.every(({ kind }) => kind === "email.message")).toBe(true);
					expect(more).toBe(true);
					start = String(lastId);
				}
				const rest = () => readHistoryPage(f.context, { startHistoryId: start });
				expect(await refused(rest, "TRANSIENT")).toBe(true);
				hidden = false;
				const { changes } = await rest();
				expect(changes[0]).toMatchObject({ kind: "email.message", providerId: late });
				expect(changes.length).toBe(Math.min(50, messages - before));
			} finally {
				await f.close();
			}
		},
	);

	it("looks for deletions as far as the history goes", async () => {
		const deletions = Array.from({ length: 1_200 }, (_, n) => ({
			id: String(2000 + n),
			messagesDeleted: [{ message: { id: `d${n}`, threadId: `t${n}` } }],
		}));
		deletions.push({
			id: "9000",
			messagesDeleted: [0, 1].map((n) => ({ message: { id: `m${n}`, threadId: `t${n}` } })),
		});
		const f = fixture({
			options: { startHistoryId: "1000" },
			reply: (request) => {
				const { pathname, searchParams } = new URL(request.url);
				if (pathname !== HISTORY) return new Response("{}", { status: 404 });
				const start = Number(searchParams.get("startHistoryId"));
				const all = [...addedPage(1, 1).history, ...deletions];
				const only = searchParams.get("historyTypes") === "messageDeleted";
				const history = (only ? deletions : all).filter(({ id }) => Number(id) > start);
				const most = Number(searchParams.get("maxResults"));
				const more = history.length > most ? { nextPageToken: "DYTEST" } : {};
				return json({ historyId: "9000", history: history.slice(0, most), ...more });
			},
		});
		try {
			const { changes } = await direct(f);
			expect(changes.slice(0, 2)).toEqual([
				{ kind: "email.deleted", providerId: "m0" },
				{ kind: "email.deleted", providerId: "m1" },
			]);
			// The changes, one message, and three answers with what is deleted later.
			expect(f.count()).toBe(5);
		} finally {
			await f.close();
		}
	});

	it("does not hydrate a final explicit delete", async () => {
		const f = fixture({
			prepare: (backend) => {
				seeded(backend);
				backend.deleteMessage("m1");
			},
		});
		try {
			const result = await f.call();
			expect(result.changes).toEqual([{ kind: "email.deleted", providerId: "m1" }]);
			expect(f.count()).toBe(1);
		} finally {
			await f.close();
		}
	});

	it("hydrates a later explicit re-add without treating the intermediate delete as final", async () => {
		const f = fixture({
			prepare: (backend) => {
				seeded(backend);
				backend.deleteMessage("m1");
				seeded(backend, "m1", ["STARRED"]);
			},
		});
		try {
			const result = await f.call();
			expect(result.changes.length).toBe(1);
			expect(result.changes[0]).toMatchObject({
				kind: "email.message",
				providerId: "m1",
				labelIds: ["STARRED"],
			});
			expect(f.count()).toBe(2);
		} finally {
			await f.close();
		}
	});

	it("keeps an opaque continued-page token truthful without auto-draining", async () => {
		const f = fixture({
			options: {
				startHistoryId: "18446744073709551614",
				pageToken: "old/+token",
				seenPageTokens: ["old/+token"],
			},
			reply: () => json({ historyId: "18446744073709551615", nextPageToken: "next/+token" }),
		});
		try {
			const result = await f.call();
			expect(result.changes.length).toBe(0);
			expect(
				result.more &&
					result.nextPageToken === "next/+token" &&
					result.historyId === "18446744073709551615",
			).toBe(true);
			expect(f.count()).toBe(1);
			const query = new URLSearchParams(f.requests()[0]?.query);
			expect(query.get("startHistoryId")).toBe("18446744073709551614");
			expect(query.get("pageToken")).toBe("old/+token");
		} finally {
			await f.close();
		}
	});

	it.each([500, 501])("streams a change that names %i messages and reads fifty", async (named) => {
		const wire = addedPage(named);
		expect(new TextEncoder().encode(JSON.stringify(wire)).byteLength > 65_536).toBe(true);
		const f = fixture({
			reply: (request) => {
				const url = new URL(request.url);
				return url.pathname === HISTORY
					? json(wire)
					: json(metadata(decodeURIComponent(url.pathname.slice(MESSAGES.length))));
			},
		});
		try {
			const { changes, ...position } = await f.call();
			expect(changes.length).toBe(50);
			expect(f.count()).toBe(51);
			expect(changes.every((change) => change.kind === "email.message")).toBe(true);
			const last = changes.at(-1);
			expect(position).toEqual({
				historyId: "1001",
				nextPageToken: null,
				more: true,
				lastId: null,
				part: { record: "1001", done: last && "providerId" in last ? last.providerId : null },
			});
		} finally {
			await f.close();
		}
	});

	it("reads fifty messages at most for the changes of a page, and leaves the others", async () => {
		const f = fixture({
			reply: (request) => {
				const url = new URL(request.url);
				return url.pathname === HISTORY
					? json({ ...addedPage(20, 30, 1), nextPageToken: "DYTEST" })
					: json(metadata(url.pathname.slice(MESSAGES.length)));
			},
		});
		try {
			const { changes, ...position } = await direct(f);
			expect(changes.length).toBe(50);
			expect(f.count()).toBe(51);
			expect(position).toEqual({
				historyId: "1003",
				nextPageToken: null,
				more: true,
				lastId: "1002",
				part: null,
			});
		} finally {
			await f.close();
		}
	});

	it("takes a page that deletes more messages than one answer may name in parts", async () => {
		const history = [0, 1, 2].map((at) => ({
			id: String(1001 + at),
			messagesDeleted: Array.from({ length: 200 }, (_, n) => ({
				message: { id: `m${at}-${n}`, threadId: `t${at}-${n}` },
			})),
		}));
		const f = fixture({
			options: { startHistoryId: "1000" },
			reply: () => json({ historyId: "1003", history }),
		});
		try {
			const { changes, ...position } = await direct(f);
			expect(changes.length).toBe(400);
			expect(f.count()).toBe(1);
			expect(position).toEqual({
				historyId: "1003",
				nextPageToken: null,
				more: true,
				lastId: "1002",
				part: null,
			});
		} finally {
			await f.close();
		}
	});

	it.each([MAX_BYTES, MAX_BYTES + 1])(
		"charges aggregate response bytes across history and metadata at %i bytes",
		async (total) => {
			const message = metadata();
			const metadataBytes = new TextEncoder().encode(JSON.stringify(message)).byteLength;
			const f = fixture({
				reply: (request) =>
					new URL(request.url).pathname === HISTORY
						? padded(addedPage(1), total - metadataBytes)
						: json(message),
			});
			try {
				if (total === MAX_BYTES) expect((await direct(f)).changes.length).toBe(1);
				else expect(await refused(() => direct(f), "CURSOR_EXPIRED")).toBe(true);
				expect(f.count()).toBe(2);
			} finally {
				await f.close();
			}
		},
	);

	it("asks for fewer changes when an answer is larger than a page may be", async () => {
		const large = new Set(["50", "12"]);
		const f = fixture({
			reply: (request) => {
				const { pathname, searchParams } = new URL(request.url);
				if (pathname !== HISTORY) return json(metadata(pathname.slice(MESSAGES.length)));
				const records = String(searchParams.get("maxResults"));
				return large.has(records) ? padded({}, MAX_BYTES + 1) : json(addedPage(1, 2));
			},
		});
		const asked = () =>
			f
				.requests()
				.filter(({ path }) => path === HISTORY)
				.map(({ query }) => new URLSearchParams(query).get("maxResults"));
		try {
			expect((await direct(f)).changes.length).toBe(3);
			expect(asked()).toEqual(["50", "12", "3"]);
			for (const records of ["3", "1"]) large.add(records);
			expect(await refused(() => direct(f), "CURSOR_EXPIRED")).toBe(true);
			expect(asked()).toEqual(["50", "12", "3", "1"]);
		} finally {
			await f.close();
		}
	});

	it("gives up its place when an answer never holds as few changes as it was asked for", async () => {
		const f = fixture({
			reply: (request) =>
				new URL(request.url).pathname === HISTORY
					? padded(addedPage(...Array<number>(300).fill(1)), MAX_BYTES)
					: padded({}, MAX_BYTES),
		});
		try {
			expect(await refused(() => direct(f), "CURSOR_EXPIRED")).toBe(true);
			const histories = f.requests().filter(({ path }) => path === HISTORY);
			expect(histories.map(({ query }) => new URLSearchParams(query).get("maxResults"))).toEqual([
				"50",
				"12",
				"3",
				"1",
			]);
		} finally {
			await f.close();
		}
	});

	it("ends a page before the messages that it has no room for", async () => {
		const f = fixture({
			reply: (request) => {
				const { pathname } = new URL(request.url);
				if (pathname !== HISTORY) return padded(metadata(pathname.slice(MESSAGES.length)), 9_999);
				return padded(addedPage(7, 2, 3), MAX_BYTES - 100_000);
			},
		});
		try {
			expect(await direct(f)).toMatchObject({ more: true, lastId: "1002", part: null });
			expect(f.count()).toBe(11);
		} finally {
			await f.close();
		}
	});

	it("doesn't cost more when it had to ask for its changes again", async () => {
		const f = fixture({
			reply: (request) => {
				const { pathname, searchParams } = new URL(request.url);
				if (pathname !== HISTORY) return json(metadata(pathname.slice(MESSAGES.length)));
				const large = searchParams.get("maxResults") === "50";
				return large ? padded({}, MAX_BYTES + 1) : json(addedPage(60));
			},
		});
		try {
			const { changes, more } = await direct(f);
			expect(more).toBe(true);
			const histories = f.requests().filter(({ path }) => path === HISTORY).length;
			expect([histories, changes.length, f.count()]).toEqual([2, 49, 51]);
		} finally {
			await f.close();
		}
	});

	it("ends a page early on a slow connection, but never without progress", async () => {
		const large = new Set<string | null>();
		let elapsed = 0,
			delay = 3_000;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
		const f = fixture({
			options: { startHistoryId: "1000" },
			reply: (request) => {
				elapsed += delay;
				const { pathname, searchParams } = new URL(request.url);
				if (pathname !== HISTORY) return json(metadata(pathname.slice(MESSAGES.length)));
				if (large.has(searchParams.get("maxResults"))) return padded({}, MAX_BYTES + 1);
				const { history, historyId } = addedPage(...Array<number>(18).fill(1), 30);
				const start = String(searchParams.get("startHistoryId"));
				return json({ historyId, history: history.filter(({ id }) => id > start) });
			},
		});
		try {
			const first = await direct(f);
			expect(first.changes.length).toBe(18);
			expect(first).toMatchObject({ more: true, lastId: "1018", part: null });
			expect(f.count()).toBe(20);
			delay = 10_000;
			const second = await readHistoryPage(f.context, { startHistoryId: "1018" });
			expect(second.changes.length).toBe(5);
			expect(second).toMatchObject({ lastId: null, part: { record: "1019", done: "m22" } });
			delay = 25_000;
			for (const records of ["50", "12"]) large.add(records);
			const third = await direct(f);
			expect(third.changes.length).toBe(1);
			expect(third).toMatchObject({ more: true, lastId: "1001" });
		} finally {
			clock.mockRestore();
			await f.close();
		}
	});

	it("gives up its place when a single change is larger than a page may be", async () => {
		const labelIds = Array.from({ length: 100 }, (_, n) => `label-${n}`);
		const messagesDeleted = Array.from({ length: 200 }, (_, n) => ({
			message: { id: `m${n}`, threadId: `t${n}`, labelIds },
		}));
		const f = fixture({
			options: { startHistoryId: "1000" },
			reply: () => json({ historyId: "1001", history: [{ id: "1001", messagesDeleted }] }),
		});
		try {
			expect(await refused(() => direct(f), "CURSOR_EXPIRED")).toBe(true);
			expect(f.count()).toBe(1);
		} finally {
			await f.close();
		}
	});

	it.each([
		["history", 404, "CURSOR_EXPIRED"],
		["history", 410, "TRANSIENT"],
		["metadata", 404, "TRANSIENT"],
		["metadata", 410, "TRANSIENT"],
		["history", 401, "AUTH_EXPIRED"],
		["history", 403, "PERMISSION_DENIED"],
		["history", 429, "RATE_LIMITED"],
		["metadata", 401, "AUTH_EXPIRED"],
		["metadata", 403, "PERMISSION_DENIED"],
		["metadata", 429, "RATE_LIMITED"],
		["history", 503, "TRANSIENT"],
	] as const)(
		"maps %s status%i to fixed%s without retry or partial deletion",
		async (where, status, code) => {
			const f = fixture({
				reply: (request) => {
					const history = new URL(request.url).pathname === HISTORY;
					return (where === "history") === history
						? new Response("synthetic upstream detail", { status, headers: { "retry-after": "2" } })
						: json(addedPage(1));
				},
			});
			try {
				expect(
					await refused(() => direct(f), code, code === "RATE_LIMITED" ? 2000 : undefined),
				).toBe(true);
				// After a 404 the history is asked whether the message was deleted.
				expect(f.count()).toBe(where === "history" ? 1 : status === 404 ? 3 : 2);
			} finally {
				await f.close();
			}
		},
	);

	it.each([
		["history", "rateLimitExceeded"],
		["history", "userRateLimitExceeded"],
		["history", "dailyLimitExceeded"],
		["hydration", "rateLimitExceeded"],
		["hydration", "userRateLimitExceeded"],
		["hydration", "dailyLimitExceeded"],
	] as const)(
		"maps %s HTTP 403 reason %s without retry or a partial page",
		async (where, reason) => {
			const f = fixture({
				reply: (request) => {
					const pathname = new URL(request.url).pathname;
					if (
						(where === "history" && pathname === HISTORY) ||
						(where === "hydration" && pathname === `${MESSAGES}m1`)
					) {
						const response = json(
							{ error: { message: "DYTEST-provider-private-text", errors: [{ reason }] } },
							403,
						);
						response.headers.set("retry-after", "3");
						return response;
					}
					return pathname === HISTORY
						? json(addedPage(3))
						: json(metadata(pathname.slice(MESSAGES.length)));
				},
			});
			try {
				expect(await refused(() => direct(f), "RATE_LIMITED", 3000)).toBe(true);
				expect(f.requests().map((request) => request.path)).toEqual(
					where === "history" ? [HISTORY] : [HISTORY, `${MESSAGES}m0`, `${MESSAGES}m1`],
				);
				expect(f.count()).toBe(where === "history" ? 1 : 3);
			} finally {
				await f.close();
			}
		},
	);

	it.each([
		["history", 429, "rateLimitExceeded"],
		["metadata", 429, "rateLimitExceeded"],
		["history", 403, "rateLimitExceeded"],
		["metadata", 403, "userRateLimitExceeded"],
	] as const)(
		"passes on the wait Gmail asks for when a %s request gets HTTP %i",
		async (where, status, reason) => {
			let answer: { text: string; headers: Record<string, string> } = {
				text: "DYTEST-provider-private-text",
				headers: { "retry-after": "7200" },
			};
			const f = fixture({
				reply: (request) => {
					const history = new URL(request.url).pathname === HISTORY;
					return (where === "history") === history
						? Response.json(
								{ error: { message: answer.text, errors: [{ reason }] } },
								{ status, headers: answer.headers },
							)
						: json(addedPage(1));
				},
			});
			try {
				expect(await refused(() => direct(f), "RATE_LIMITED", 7_200_000)).toBe(true);
				answer = { text: "Retry after 1970-01-01T00:00:00Z", headers: {} };
				expect(await refused(() => direct(f), "RATE_LIMITED", 0)).toBe(true);
			} finally {
				await f.close();
			}
		},
	);

	it("keeps the wait of an HTTP 429 whose text never ends", async () => {
		const f = fixture({
			reply: () =>
				new Response(new ReadableStream({ start: (body) => body.enqueue(new Uint8Array([123])) }), {
					status: 429,
					headers: { "retry-after": "60" },
				}),
		});
		try {
			expect(await refused(() => direct(f), "RATE_LIMITED", 60_000)).toBe(true);
		} finally {
			await f.close();
		}
	});

	it.each([
		["unknown reason", '{"error":{"errors":[{"reason":"forbidden"}]}}'],
		["message only", '{"error":{"message":"rateLimitExceeded"}}'],
		["non-array errors", '{"error":{"errors":{"reason":"rateLimitExceeded"}}}'],
		["non-string reason", '{"error":{"errors":[{"reason":["rateLimitExceeded"]}]}}'],
		["malformed JSON", "{"],
		[
			"duplicate reason",
			'{"error":{"errors":[{"reason":"rateLimitExceeded","reason":"userRateLimitExceeded"}]}}',
		],
	] as const)("keeps %s HTTP 403 bodies a fixed permission refusal", async (_name, body) => {
		const f = fixture({
			reply: () => new Response(body, { status: 403, headers: { "retry-after": "0" } }),
		});
		try {
			expect(await refused(() => direct(f), "PERMISSION_DENIED")).toBe(true);
			expect(f.count()).toBe(1);
		} finally {
			await f.close();
		}
	});

	it.each([
		["zero", "0", 0],
		["leading zeroes", "000002", 2000],
		["OWS", " \t2\t ", 2000],
		["long leading zeroes", `${"0".repeat(8000)}1`, 1000],
		[
			"largest safe whole-second milliseconds",
			String(Math.floor(Number.MAX_SAFE_INTEGER / 1000)),
			Math.floor(Number.MAX_SAFE_INTEGER / 1000) * 1000,
		],
		["overflowing milliseconds", String(Math.floor(Number.MAX_SAFE_INTEGER / 1000) + 1), undefined],
		["huge decimal", "9".repeat(1000), undefined],
		["negative", "-1", undefined],
		["sign", "+1", undefined],
		["fraction", "1.5", undefined],
		["exponent", "1e3", undefined],
		["list", "1, 2", undefined],
		["empty", "", undefined],
		["unavailable", undefined, undefined],
	] as const)(
		"keeps canonical retry metadata or absence for %s delay DATA",
		async (_name, header, expected) => {
			for (const where of ["history", "hydration"] as const) {
				const f = fixture({
					reply: (request) => {
						const history = new URL(request.url).pathname === HISTORY;
						if ((where === "history") !== history) return json(addedPage(1));
						return new Response("DYTEST-private-upstream", {
							status: 429,
							headers: header === undefined ? {} : { "retry-after": header },
						});
					},
				});
				try {
					expect(await refused(() => direct(f), "RATE_LIMITED", expected)).toBe(true);
					expect(f.count()).toBe(where === "history" ? 1 : 2);
				} finally {
					await f.close();
				}
			}
		},
	);

	it.each(["imf", "rfc850", "asctime"] as const)(
		"accepts future %s dates relative to the real system clock",
		async (format) => {
			for (const where of ["history", "hydration"] as const) {
				const target = new Date(Math.floor((Date.now() + 86_400_000) / 1000) * 1000);
				const f = fixture({
					reply: (request) => {
						const history = new URL(request.url).pathname === HISTORY;
						return (where === "history") === history
							? new Response(null, {
									status: 429,
									headers: { "retry-after": httpDate(target, format) },
								})
							: json(addedPage(1));
					},
				});
				try {
					const before = Date.now();
					expect(
						await refused(
							() => direct(f),
							"RATE_LIMITED",
							(milliseconds) =>
								milliseconds >= Math.max(0, target.getTime() - Date.now()) &&
								milliseconds <= target.getTime() - before,
						),
					).toBe(true);
					expect(f.count()).toBe(where === "history" ? 1 : 2);
				} finally {
					await f.close();
				}
			}
		},
	);

	it.each(["imf", "rfc850", "asctime"] as const)(
		"keeps a past %s date as present zero metadata",
		async (format) => {
			const past = new Date(Date.now() - 86_400_000);
			const f = fixture({
				reply: () =>
					new Response(null, { status: 429, headers: { "retry-after": httpDate(past, format) } }),
			});
			try {
				expect(await refused(() => direct(f), "RATE_LIMITED", 0)).toBe(true);
			} finally {
				await f.close();
			}
		},
	);

	it("applies the RFC850 fifty-year boundary using the full UTC date", async () => {
		const near = new Date(Date.now());
		near.setUTCFullYear(near.getUTCFullYear() + 50);
		near.setUTCDate(near.getUTCDate() - 2);
		near.setUTCMilliseconds(0);
		const past = new Date(Date.now());
		past.setUTCFullYear(past.getUTCFullYear() + 50);
		past.setUTCDate(past.getUTCDate() + 2);
		past.setUTCFullYear(past.getUTCFullYear() - 100);
		for (const target of [near, past]) {
			const f = fixture({
				reply: () =>
					new Response(null, {
						status: 429,
						headers: { "retry-after": httpDate(target, "rfc850") },
					}),
			});
			try {
				const before = Date.now();
				expect(
					await refused(
						() => direct(f),
						"RATE_LIMITED",
						target === past
							? 0
							: (milliseconds) =>
									milliseconds >= target.getTime() - Date.now() &&
									milliseconds <= target.getTime() - before,
					),
				).toBe(true);
			} finally {
				await f.close();
			}
		}
	});

	it("accepts the UTC leap-second spelling without using local-time normalization", async () => {
		const f = fixture({
			reply: () =>
				new Response(null, {
					status: 429,
					headers: { "retry-after": "Sat, 31 Dec 2016 23:59:60 GMT" },
				}),
		});
		try {
			expect(await refused(() => direct(f), "RATE_LIMITED", 0)).toBe(true);
		} finally {
			await f.close();
		}
	});

	it.each([
		"2026-11-18T00:00:00Z",
		"Sun, 31 Feb 2027 00:00:00 GMT",
		"Sun, 00 Nov 2026 00:00:00 GMT",
		"Sun, 06 Nov 1994 24:00:00 GMT",
		"Sun, 06 Nov 1994 08:60:00 GMT",
		"Sun, 06 Nov 1994 08:49:61 GMT",
		"Sun, 06 Nov 1994 08:49:60 GMT",
		"Mon, 06 Nov 1994 08:49:37 GMT",
		"Sun, 06 Nov 1994 08:49:37 UTC",
		"sun, 06 Nov 1994 08:49:37 GMT",
		"Sun Nov 6 08:49:37 1994",
		"Sun, 06 Nov 1994 08:49:37 GMT, 2",
	])("ignores malformed HTTP-date hint %# without exposing it", async (header) => {
		const f = fixture({
			reply: () => new Response(null, { status: 429, headers: { "retry-after": header } }),
		});
		try {
			expect(await refused(() => direct(f), "RATE_LIMITED")).toBe(true);
		} finally {
			await f.close();
		}
	});

	it.each(["rateLimitExceeded", "userRateLimitExceeded"] as const)(
		"keeps %s classification when retry metadata is invalid",
		async (reason) => {
			const f = fixture({
				reply: () => {
					const response = json(
						{ error: { message: "DYTEST-private-reason", errors: [{ reason }] } },
						403,
					);
					response.headers.set("retry-after", "-1");
					return response;
				},
			});
			try {
				expect(await refused(() => direct(f), "RATE_LIMITED")).toBe(true);
				expect(f.count()).toBe(1);
			} finally {
				await f.close();
			}
		},
	);

	it("retains quota precedence over a rate reason and a valid zero hint", async () => {
		const f = fixture({
			reply: () => {
				const response = padded(
					{ error: { errors: [{ reason: "rateLimitExceeded" }] } },
					MAX_BYTES + 1,
					403,
				);
				response.headers.set("retry-after", "0");
				return response;
			},
		});
		try {
			expect(await refused(() => direct(f), "QUOTA_EXCEEDED")).toBe(true);
			expect(f.count()).toBe(1);
		} finally {
			await f.close();
		}
	});

	it.each([MAX_BYTES, MAX_BYTES + 1])(
		"charges HTTP 403 reason bytes to the shared aggregate budget at %i bytes",
		async (total) => {
			const error = { error: { errors: [{ reason: "rateLimitExceeded" }] } },
				errorBytes = new TextEncoder().encode(JSON.stringify(error)).byteLength;
			const f = fixture({
				reply: (request) =>
					new URL(request.url).pathname === HISTORY
						? padded(addedPage(1), total - errorBytes)
						: json(error, 403),
			});
			try {
				expect(
					await refused(() => direct(f), total === MAX_BYTES ? "RATE_LIMITED" : "QUOTA_EXCEEDED"),
				).toBe(true);
				expect(f.count()).toBe(2);
			} finally {
				await f.close();
			}
		},
	);

	it.each([8_192, 8_193])("bounds one-byte HTTP 403 reason chunks at %i", async (length) => {
		const text = JSON.stringify({ error: { errors: [{ reason: "rateLimitExceeded" }] } }),
			bytes = new TextEncoder().encode(text + " ".repeat(length - text.length));
		let offset = 0;
		const f = fixture({
			reply: () =>
				new Response(
					new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								if (offset === bytes.length) controller.close();
								else controller.enqueue(bytes.subarray(offset, ++offset));
							},
						},
						{ highWaterMark: 0 },
					),
					{ status: 403 },
				),
		});
		try {
			expect(
				await refused(() => direct(f), length === 8_192 ? "RATE_LIMITED" : "QUOTA_EXCEEDED"),
			).toBe(true);
			expect(offset).toBe(length);
			expect(f.count()).toBe(1);
		} finally {
			await f.close();
		}
	});

	it("aborts an adopted HTTP 403 body read before interpreting a reason or hydrating", async () => {
		const started = Promise.withResolvers<void>(),
			cancelled = Promise.withResolvers<void>();
		const f = fixture({
			reply: () =>
				new Response(
					new ReadableStream<Uint8Array>(
						{
							pull() {
								started.resolve();
								return new Promise<void>(() => {});
							},
							cancel() {
								cancelled.resolve();
							},
						},
						{ highWaterMark: 0 },
					),
					{ status: 403 },
				),
		});
		let pending: Promise<boolean> | undefined;
		try {
			pending = refused(() => direct(f), "TRANSIENT");
			await Promise.race([
				started.promise,
				pending.then(() => {
					throw new Error("403 reader settled before adopting its body");
				}),
			]);
			f.abort();
			expect(await pending).toBe(true);
			await cancelled.promise;
			expect(f.count()).toBe(1);
		} finally {
			f.abort();
			try {
				if (pending) await pending;
			} finally {
				await f.close();
			}
		}
	});

	it.each(["history", "hydration"] as const)(
		"refuses valid JSON206 in the %s response as partial DATA",
		async (where) => {
			const f = fixture({
				reply: (request) => {
					const history = new URL(request.url).pathname === HISTORY;
					const value = history
						? where === "history"
							? { historyId: "1001" }
							: addedPage(1)
						: metadata();
					return new Response(JSON.stringify(value), {
						status: (where === "history") === history ? 206 : 200,
						headers: { "content-type": "application/json" },
					});
				},
			});
			try {
				expect(await refused(() => direct(f), "TRANSIENT")).toBe(true);
				expect(f.count()).toBe(where === "history" ? 1 : 2);
				expect(f.hub.host.denials.length).toBe(0);
			} finally {
				await f.close();
			}
		},
	);

	it.each([
		{ id: "other", threadId: "t0", internalDate: String(DATE), labelIds: ["INBOX"] },
		{ ...metadata(), threadId: "other" },
		{ id: "m0", threadId: "t0", labelIds: ["INBOX"] },
		{ ...metadata(), labelIds: null },
		{ ...metadata(), internalDate: "-1" },
	])("refuses mismatched or incomplete hydration metadata %#", async (message) => {
		const f = fixture({
			reply: (request) => json(new URL(request.url).pathname === HISTORY ? addedPage(1) : message),
		});
		try {
			expect(await refused(() => direct(f), "TRANSIENT")).toBe(true);
			expect(f.count()).toBe(2);
		} finally {
			await f.close();
		}
	});

	it.each(['{"historyId":"1000","historyId":"1001"}', "{", "[]"])(
		"refuses malformed or ambiguous history JSON %#",
		async (body) => {
			const f = fixture({ reply: () => new Response(body) });
			try {
				expect(await refused(() => direct(f), "TRANSIENT")).toBe(true);
				expect(f.count()).toBe(1);
			} finally {
				await f.close();
			}
		},
	);

	it("refuses invalid UTF8 without exposing the response bytes", async () => {
		const f = fixture({ reply: () => new Response(new Uint8Array([0xff, 0xfe, 0x7b])) });
		try {
			expect(await refused(() => direct(f), "TRANSIENT")).toBe(true);
		} finally {
			await f.close();
		}
	});

	it("validates detached options before any request and never invokes caller hooks", async () => {
		const f = fixture();
		let reads = 0;
		const accessor = Object.defineProperty({}, "startHistoryId", {
			enumerable: true,
			get() {
				reads++;
				return "1000";
			},
		});
		const proxy = new Proxy(
			{},
			{
				get() {
					reads++;
					return undefined;
				},
				ownKeys() {
					reads++;
					return [];
				},
			},
		);
		const cycle: Record<string, unknown> = { startHistoryId: "1000" };
		cycle.seenPageTokens = cycle;
		try {
			for (const options of [
				undefined,
				{ startHistoryId: "01" },
				{ startHistoryId: "18446744073709551616" },
				{ startHistoryId: "1000", pageToken: "bad token" },
				{ startHistoryId: "1000", seenPageTokens: Array(129).fill("token") },
				accessor,
				proxy,
				cycle,
			]) {
				expect(
					await refused(
						() => readHistoryPage(f.context, options as HistoryOptions),
						"INVALID_INPUT",
					),
				).toBe(true);
			}
			expect(reads).toBe(0);
			expect(f.count()).toBe(0);
		} finally {
			await f.close();
		}
	});

	it("does not fetch when the genuine SDK context is already aborted", async () => {
		const f = fixture();
		try {
			f.abort();
			expect(await refused(() => direct(f), "TRANSIENT")).toBe(true);
			expect(f.count()).toBe(0);
		} finally {
			await f.close();
		}
	});

	it("cancels an adopted Fake history transport without starting hydration", async () => {
		let entered: () => void = () => {};
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let cancelled = 0;
		const f = fixture({
			reply: () =>
				new Response(
					new ReadableStream<Uint8Array>(
						{
							pull() {
								entered();
								return new Promise<void>(() => {});
							},
							cancel() {
								cancelled++;
							},
						},
						{ highWaterMark: 0 },
					),
				),
		});
		try {
			const pending = refused(() => direct(f), "TRANSIENT");
			await started;
			f.abort();
			expect(await pending).toBe(true);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(cancelled > 0).toBe(true);
			expect(f.count()).toBe(1);
		} finally {
			await f.close();
		}
	});

	it("stops a pending second hydration when its actual context is aborted", async () => {
		let entered: () => void = () => {};
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const f = fixture({
			reply: (request) => {
				const path = new URL(request.url).pathname;
				if (path === HISTORY) return json(addedPage(3));
				if (path.endsWith("m0")) return json(metadata());
				return new Response(
					new ReadableStream<Uint8Array>({
						pull() {
							entered();
							return new Promise<void>(() => {});
						},
					}),
				);
			},
		});
		try {
			const pending = refused(() => direct(f), "TRANSIENT");
			await started;
			f.abort();
			expect(await pending).toBe(true);
			expect(f.count()).toBe(3);
		} finally {
			await f.close();
		}
	});

	it("starts a fresh aggregate budget for a later real invocation after refusal", async () => {
		let large = true;
		const f = fixture({
			reply: () =>
				large ? padded({ historyId: "1000" }, MAX_BYTES + 1) : json({ historyId: "1000" }),
		});
		try {
			expect(await refused(() => direct(f), "CURSOR_EXPIRED")).toBe(true);
			large = false;
			const before = f.count();
			expect((await f.call()).changes.length).toBe(0);
			expect(f.count()).toBe(before + 1);
		} finally {
			await f.close();
		}
	});
});

describe("history metadata fixed-endpoint boundary", () => {
	it.each([".", ".."])("refuses provider dot segment %s before a metadata request", async (id) => {
		let start = "";
		const f = fixture({
			reply(request) {
				if (new URL(request.url).pathname !== HISTORY) return undefined;
				const next = String(BigInt(start) + 1n);
				return json({
					historyId: next,
					history: [{ id: next, messagesAdded: [{ message: { id, threadId: "t0" } }] }],
				});
			},
		});
		start = f.start;
		try {
			expect(await refused(() => direct(f), "TRANSIENT")).toBe(true);
			expect(f.count()).toBe(1);
			expect(f.hub.host.denials.length).toBe(0);
		} finally {
			await f.close();
		}
	});

	it("validates every hydration path before the first metadata request", async () => {
		let start = "";
		const f = fixture({
			reply(request) {
				if (new URL(request.url).pathname !== HISTORY) return undefined;
				const next = String(BigInt(start) + 1n);
				return json({
					historyId: next,
					history: [
						{
							id: next,
							messagesAdded: [
								{ message: { id: "m0", threadId: "t0" } },
								{ message: { id: "..", threadId: "t1" } },
							],
						},
					],
				});
			},
		});
		start = f.start;
		try {
			expect(await refused(() => direct(f), "TRANSIENT")).toBe(true);
			expect(f.count()).toBe(1);
			expect(f.hub.host.denials.length).toBe(0);
		} finally {
			await f.close();
		}
	});
});
