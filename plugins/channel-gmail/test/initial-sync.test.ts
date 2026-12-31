import { createHash } from "node:crypto";
import { channelV1, type SyncPage } from "@draftyak/protocol/channel-v1";
import { HostFetchParams, type HostFetchResult } from "@draftyak/protocol/host-channel";
import { canonicalize } from "@draftyak/protocol/jcs";
import { MAX_CHANGES } from "@draftyak/protocol/normalized-change";
import {
	createPluginContext,
	HostError,
	memoryHost,
	type PluginContext,
	PluginError,
} from "@draftyak/sdk";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
	type GmailInitialOptions,
	type GmailInitialRequest,
	syncGmailInitial,
} from "../src/history/initial.ts";

const SINCE = 1_710_000_000_123;
const PROFILE = "/gmail/v1/users/me/profile";
const LIST = "/gmail/v1/users/me/messages";
const requests = channelV1.tools.channel_sync;
type Reply = (
	request: HostFetchParams,
	fixture: Fixture,
) => HostFetchResult | Promise<HostFetchResult>;
const active = new Set<Fixture>();

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
function encoded(value: unknown): Buffer {
	return Buffer.from(JSON.stringify(value), "utf8");
}
function json(value: unknown, size?: number): HostFetchResult {
	const bytes = encoded(value);
	if (size !== undefined && size < bytes.length) throw new Error("DATA fixture size unavailable");
	return {
		status: 200,
		headers: [["content-type", "application/json"]],
		body: {
			base64: (size === undefined
				? bytes
				: Buffer.concat([bytes, Buffer.alloc(size - bytes.length, 32)])
			).toString("base64url"),
		},
	};
}
function profile(historyId = "1000") {
	return {
		emailAddress: "synthetic@draftyak.example",
		messagesTotal: 3,
		threadsTotal: 3,
		historyId,
	};
}
function ref(id: string) {
	return { id, threadId: `thread-${id}` };
}
function metadata(id: string, date = SINCE) {
	return {
		...ref(id),
		labelIds: ["INBOX", "UNREAD"],
		internalDate: String(date),
		sizeEstimate: 10,
	};
}
function fixed(error: unknown, code: string): boolean {
	return (
		error instanceof PluginError &&
		error.message === code &&
		error.result.code === code &&
		!Object.hasOwn(error, "cause") &&
		!Object.hasOwn(error.result, "detail")
	);
}
async function refuses(work: Promise<unknown>, code: string): Promise<void> {
	let failure: unknown;
	try {
		await work;
	} catch (error) {
		failure = error;
	}
	expect(fixed(failure, code)).toBe(true);
}

/** In-memory SDK responses only; no native account, authorization or vendor fixture. */
class Fixture {
	readonly reply: Reply;
	readonly calls: HostFetchParams[] = [];
	readonly controller = new AbortController();
	readonly released = deferred();
	readonly operations = new Set<Promise<unknown>>();
	readonly responses = new Set<Promise<HostFetchResult>>();
	readonly releases: (() => void)[] = [];
	context?: PluginContext;
	host?: ReturnType<typeof memoryHost>;
	body?: Promise<void>;
	private open = true;
	private teardown?: Promise<void>;
	constructor(reply: Reply) {
		this.reply = reply;
	}
	admit(): void {
		if (!this.open) throw new Error("DATA fixture admission closed");
	}
	start(work: (fixture: Fixture) => Promise<void>): Promise<void> {
		this.body = Promise.resolve().then(async () => {
			this.admit();
			this.host = memoryHost((method, params) => {
				this.admit();
				if (method !== "host/fetch") throw new HostError("UNSUPPORTED");
				const task = Promise.resolve().then(() => {
					this.admit();
					const request = HostFetchParams.parse(params);
					this.calls.push(request);
					return this.reply(request, this);
				});
				this.responses.add(task);
				void task.catch(() => {});
				return task;
			});
			this.context = createPluginContext(
				{ plugin: "@example/gmail-initial-data" },
				this.host,
				this.controller.signal,
			);
			await work(this);
		});
		void this.body.catch(() => {});
		return this.body;
	}
	run(request: GmailInitialRequest, options?: GmailInitialOptions): Promise<SyncPage> {
		this.admit();
		if (!this.context) throw new Error("DATA fixture not initialized");
		const original = syncGmailInitial(this.context, request, options);
		this.operations.add(original);
		void original.catch(() => {});
		return original;
	}
	async wait(original: Promise<void>): Promise<void> {
		await Promise.race([
			original,
			this.released.promise.then(() => {
				throw new Error("DATA fixture wait cancelled");
			}),
		]);
		this.admit();
	}
	finish(): Promise<void> {
		if (this.teardown) return this.teardown;
		this.open = false;
		this.controller.abort();
		this.released.resolve();
		for (const release of this.releases) release();
		this.teardown = (async () => {
			await Promise.allSettled(this.body ? [this.body] : []);
			await Promise.allSettled([...this.operations, ...this.responses]);
			this.host?.close();
			active.delete(this);
		})();
		return this.teardown;
	}
}
async function owned(reply: Reply, work: (fixture: Fixture) => Promise<void>): Promise<void> {
	const fixture = new Fixture(reply);
	active.add(fixture);
	const body = fixture.start(work);
	let failure: unknown,
		failed = false;
	try {
		await body;
	} catch (error) {
		failure = error;
		failed = true;
	}
	try {
		await fixture.finish();
	} catch (error) {
		if (!failed) failure = error;
		failed = true;
	}
	if (failed) throw failure;
}
async function finishAll(): Promise<void> {
	const outcomes = await Promise.allSettled([...active].map((fixture) => fixture.finish()));
	const failure = outcomes.find((value) => value.status === "rejected");
	if (failure?.status === "rejected") throw failure.reason;
}
afterEach(finishAll);
afterAll(finishAll);

function standard(page: unknown = { messages: [ref("one")] }): Reply {
	return (request) => {
		const url = new URL(request.url);
		if (url.pathname === PROFILE) return json(profile());
		if (url.pathname === LIST) return json(page);
		return json(metadata(decodeURIComponent(url.pathname.slice(LIST.length + 1))));
	};
}
const stamp = (text: string): string =>
	createHash("sha256").update("gmail-initial-data-v1\0").update(text).digest("base64url");
/**
 * The continuation as Gmail DATA: mode, since, position, first end, window end, length, last id and
 * where the second look begins.
 */
const data = (cursor: string): string =>
	Buffer.from(cursor.split(".")[2] ?? "", "base64url").toString("utf8");
const signed = (text: string): string =>
	`gi1.w.${Buffer.from(text).toString("base64url")}.${stamp(text)}`;
function rewritten(cursor: string, change: (value: unknown[]) => void): string {
	const value = JSON.parse(data(cursor)) as unknown[];
	change(value);
	return signed(canonicalize(value));
}
/** A page that ended after its first message, so that its cursor is somewhere in the middle. */
const half = (reads: { left: number }): Reply => {
	const reply = standard({ messages: [ref("one"), ref("two")] });
	return (request, fixture) =>
		new URL(request.url).pathname.startsWith(`${LIST}/`) && reads.left-- <= 0
			? { status: 503, headers: [], body: { base64: "" } }
			: reply(request, fixture);
};

describe("Gmail initial/resync metadata DATA pages", () => {
	it.each(["initial", "resync"] as const)(
		"hydrates %s metadata with an inclusive window and a pre-read provider position",
		(mode) =>
			owned(
				(request) => {
					const url = new URL(request.url);
					if (url.pathname === PROFILE) return json(profile("18446744073709551615"));
					if (url.pathname === LIST)
						return json({ messages: [ref("old"), ref("edge"), ref("new")] });
					const id = url.pathname.slice(LIST.length + 1);
					return json(metadata(id, id === "old" ? SINCE - 1 : id === "edge" ? SINCE : SINCE + 1));
				},
				async (f) => {
					const page = await f.run({ mode, since: SINCE });
					expect(
						page.changes.map((change) => change.kind === "email.message" && change.providerId),
					).toEqual(["new", "edge"]);
					expect(page.cursor).toMatch(/^gh1\.l\.[\w-]+\.gh1\.p\.18446744073709551615$/);
					expect(page.more).toBe(false);
					expect(requests.output.safeParse(page).success).toBe(true);
					expect(Object.isFrozen(page) && Object.isFrozen(page.changes)).toBe(true);
					expect(Object.keys(page).sort()).toEqual(["changes", "cursor", "more"]);
					expect(f.calls.every((call) => call.method === "GET")).toBe(true);
					expect(f.calls.map((call) => new URL(call.url).pathname)).toEqual([
						PROFILE,
						LIST,
						`${LIST}/old`,
						`${LIST}/new`,
						`${LIST}/edge`,
					]);
				},
			),
	);

	it.each(["initial", "resync"] as const)(
		"continues %s behind the last message that it read, with the first provider position",
		(mode) => {
			const reads = { left: 1 };
			return owned(half(reads), async (f) => {
				const first = await f.run({ mode, since: SINCE });
				expect(first).toMatchObject({ changes: [{ providerId: "two" }], more: true });
				reads.left = 1;
				const last = await f.run({ mode, since: SINCE, cursor: first.cursor });
				expect(last).toMatchObject({ changes: [{ providerId: "one" }], more: false });
				expect(last.cursor).toMatch(/^gh1\.l\.[\w-]+\.gh1\.p\.1000$/);
				expect(f.calls.map((call) => new URL(call.url).pathname)).toEqual([
					PROFILE,
					LIST,
					`${LIST}/two`,
					`${LIST}/one`,
					LIST,
					`${LIST}/one`,
				]);
			});
		},
	);

	it("returns an empty provider page without inventing deletions or whole-scan evidence", () =>
		owned(standard({ resultSizeEstimate: 100000 }), async (f) => {
			const page = await f.run({ mode: "initial", since: SINCE });
			expect(page).toEqual({
				changes: [],
				cursor: expect.stringMatching(/^gh1\.l\.[\w-]+\.gh1\.p\.1000$/),
				more: false,
			});
			expect(f.calls).toHaveLength(2);
		}));

	it.each(["mode", "since"] as const)(
		"refuses a continuation with a mismatched %s before I/O",
		(field) =>
			owned(half({ left: 1 }), async (f) => {
				const page = await f.run({ mode: "initial", since: SINCE });
				const count = f.calls.length;
				await refuses(
					f.run({
						mode: field === "mode" ? "resync" : "initial",
						since: field === "since" ? SINCE + 1 : SINCE,
						cursor: page.cursor,
					}),
					"CURSOR_EXPIRED",
				);
				expect(f.calls).toHaveLength(count);
			}),
	);

	it.each<[string, number, unknown]>([
		["history leading zero", 2, "01000"],
		["history overflow", 2, "18446744073709551616"],
		["window behind the last day", 4, Math.floor(SINCE / 1_000) - 86_400],
		["window past the first one", 4, 9_999_999_999],
		["part of a second", 4, Math.floor(SINCE / 1_000) + 0.5],
		["empty window", 5, 0],
		["endless window", 5, 10_000_000_000],
		["path as an id", 6, ".."],
		["control character in an id", 6, "one\n"],
		["number as an id", 6, 1],
		["second look before all time", 7, -1],
		["second look after all time", 7, 10_000_000_000],
		["part of a second in the second look", 7, 0.5],
		["unknown field", 8, true],
	])("rejects canonical but malformed continuation DATA: %s", (_name, index, value) =>
		owned(half({ left: 1 }), async (f) => {
			const first = await f.run({ mode: "initial", since: SINCE });
			const cursor = rewritten(first.cursor, (fields) => {
				fields[index] = value;
			});
			const count = f.calls.length;
			await refuses(f.run({ mode: "initial", since: SINCE, cursor }), "CURSOR_EXPIRED");
			expect(f.calls).toHaveLength(count);
			// The same way of writing it is accepted as long as nothing in it has changed.
			expect(rewritten(first.cursor, () => {})).toBe(first.cursor);
		}),
	);

	it.each(["digest", "base64", "whitespace", "other kind", "more parts"] as const)(
		"rejects noncanonical or inconsistent continuation bytes: %s",
		(kind) =>
			owned(half({ left: 1 }), async (f) => {
				const { cursor } = await f.run({ mode: "initial", since: SINCE });
				const parts = cursor.split(".");
				const altered = {
					digest: cursor.slice(0, -1) + (cursor.endsWith("A") ? "B" : "A"),
					base64: `gi1.w.${parts[2]}=.${parts[3]}`,
					whitespace: signed(` ${data(cursor)}`),
					"other kind": cursor.replace("gi1.w.", "gi1.c."),
					"more parts": `${cursor}.${parts[3]}`,
				}[kind];
				const count = f.calls.length;
				await refuses(f.run({ mode: "initial", since: SINCE, cursor: altered }), "CURSOR_EXPIRED");
				expect(f.calls).toHaveLength(count);
			}),
	);

	it.each([
		{ mode: "delta", cursor: "gh1.p.1000" },
		{ mode: "selected", work: { kind: "slack.catalog" } },
		{ mode: "initial", since: -1 },
		{ mode: "initial", since: 0.5 },
		{ mode: "initial", since: SINCE, unexpected: true },
		{ mode: "initial", since: SINCE, cursor: "" },
		{ mode: "initial", since: SINCE, cursor: "x".repeat(4097) },
	])("refuses invalid request DATA before reads: %j", (request) =>
		owned(standard(), async (f) => {
			await refuses(f.run(request as GmailInitialRequest), "INVALID_INPUT");
			expect(f.calls).toHaveLength(0);
		}),
	);

	it("does not invoke request accessors or proxy traps", () =>
		owned(standard(), async (f) => {
			let calls = 0;
			const accessor = {
				mode: "initial",
				get since() {
					calls++;
					return SINCE;
				},
			};
			await refuses(f.run(accessor as GmailInitialRequest), "INVALID_INPUT");
			const proxy = new Proxy(
				{ mode: "initial", since: SINCE },
				{
					ownKeys() {
						calls++;
						return [];
					},
				},
			);
			await refuses(f.run(proxy as GmailInitialRequest), "INVALID_INPUT");
			expect(calls).toBe(0);
			expect(f.calls).toHaveLength(0);
		}));

	it("shortens the time it asks for instead of keeping provider tokens", () =>
		owned(standard({ messages: [ref("unread")], nextPageToken: "next" }), async (f) => {
			const first = await f.run({ mode: "initial", since: SINCE });
			expect(first).toMatchObject({ changes: [], more: true });
			expect(f.calls.map((call) => new URL(call.url).pathname)).toEqual([
				PROFILE,
				...Array.from({ length: 8 }, () => LIST),
			]);
			const spans = f.calls
				.slice(1)
				.map((call) => Object.fromEntries(new URL(call.url).searchParams));
			expect(spans.every((query) => !Object.hasOwn(query, "pageToken"))).toBe(true);
			const starts = spans.map(({ q }) => Number(/^after:([0-9]+)$/.exec(q ?? "")?.[1]));
			expect(starts).toEqual(starts.toSorted((a, b) => a - b));
			expect(new Set(starts).size).toBe(8);
			const second = await f.run({ mode: "initial", since: SINCE, cursor: first.cursor });
			expect(second).toMatchObject({ changes: [], more: true });
			expect(second.cursor).not.toBe(first.cursor);
		}));

	it("gives up when a single second holds more than one page may list", () =>
		owned(standard({ messages: [ref("unread")], nextPageToken: "next" }), async (f) => {
			const second = Math.floor(SINCE / 1_000);
			const text = canonicalize(["initial", SINCE, "1000", second + 9, second, 1, "", 0]);
			await refuses(
				f.run({ mode: "initial", since: SINCE, cursor: signed(text) }),
				"QUOTA_EXCEEDED",
			);
			const queries = f.calls.map((call) => new URL(call.url).searchParams);
			expect(queries).toHaveLength(8);
			expect(new Set(queries.map((query) => query.get("q")))).toEqual(
				new Set([`after:${second - 2} before:${second + 1}`]),
			);
			expect(queries.map((query) => query.get("pageToken"))).toEqual([
				null,
				...Array.from({ length: 7 }, () => "next"),
			]);
		}));

	it("keeps page wire-byte accounting across filtered and emitted metadata", () => {
		const list = { messages: [ref("old"), ref("new")] },
			limit = encoded(list).length + 400;
		return owned(
			(request) => {
				const url = new URL(request.url);
				if (url.pathname === PROFILE) return json(profile());
				if (url.pathname === LIST) return json(list);
				const id = url.pathname.slice(LIST.length + 1);
				return json(metadata(id, id === "old" ? SINCE - 1 : SINCE), 200);
			},
			async (f) => {
				const page = await f.run({ mode: "initial", since: SINCE }, { maxBytes: limit });
				expect(page).toMatchObject({ changes: { length: 1 }, more: false });
				const short = await f.run({ mode: "initial", since: SINCE }, { maxBytes: limit - 1 });
				expect(short).toMatchObject({ changes: [], more: true });
				await refuses(
					f.run({ mode: "initial", since: SINCE, cursor: short.cursor }, { maxBytes: limit - 201 }),
					"QUOTA_EXCEEDED",
				);
			},
		);
	});

	it.each([0, -1, 1.5, 4 * 1024 * 1024 + 1])(
		"refuses unavailable or invalid byte capacity before I/O: %s",
		(maxBytes) =>
			owned(standard(), async (f) => {
				await refuses(
					f.run({ mode: "initial", since: SINCE }, { maxBytes }),
					maxBytes === 0 ? "QUOTA_EXCEEDED" : "INVALID_INPUT",
				);
				expect(f.calls).toHaveLength(0);
			}),
	);

	it("keeps the protocol change bound on the actual list request", () =>
		owned(
			(request) => {
				const url = new URL(request.url);
				if (url.pathname === PROFILE) return json(profile());
				expect(url.searchParams.get("maxResults")).toBe(String(MAX_CHANGES));
				return json({
					messages: Array.from({ length: MAX_CHANGES + 1 }, (_, index) => ref(`m${index}`)),
				});
			},
			async (f) => {
				await refuses(f.run({ mode: "initial", since: SINCE }), "QUOTA_EXCEEDED");
				expect(f.calls).toHaveLength(2);
			},
		));

	it("rejects a metadata/list thread mismatch without returning partial changes", () =>
		owned(
			(request) => {
				const url = new URL(request.url);
				if (url.pathname === PROFILE) return json(profile());
				if (url.pathname === LIST) return json({ messages: [ref("one")] });
				return json({ ...metadata("one"), threadId: "different" });
			},
			async (f) => {
				await refuses(f.run({ mode: "initial", since: SINCE }), "TRANSIENT");
			},
		));

	it("observes cancellation before any read", () =>
		owned(standard(), async (f) => {
			f.controller.abort();
			await refuses(f.run({ mode: "initial", since: SINCE }), "TRANSIENT");
			expect(f.calls).toHaveLength(0);
		}));

	it("joins an originally held DATA response and admits no metadata after cancellation", () => {
		const entered = deferred(),
			gate = deferred();
		return owned(
			async (request) => {
				const url = new URL(request.url);
				if (url.pathname === PROFILE) return json(profile());
				entered.resolve();
				await gate.promise;
				return json({ messages: [ref("unread")] });
			},
			async (f) => {
				f.releases.push(gate.resolve);
				const original = f.run({ mode: "initial", since: SINCE });
				await f.wait(entered.promise);
				f.controller.abort();
				gate.resolve();
				await refuses(original, "TRANSIENT");
				expect(f.calls.map((call) => new URL(call.url).pathname)).toEqual([PROFILE, LIST]);
			},
		);
	});
});
