// @vitest-environment node
import { setImmediate as settle } from "node:timers/promises";
import { ApiClientError } from "@draftyak/client";
import { DEVICE_API_ROUTES, SendReview } from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { HUB_RUNTIME_ROUTES, SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createReviewReaders,
	REVIEW_BYTES,
	SCHEDULING_BYTES,
} from "../../src/approvals/review-client.ts";
import { createUnavailableSpaPlatform } from "../../src/platform/spa-platform.ts";
import { id, NOT_BEFORE, OWNER, proposal, RUNNING, reviewOf } from "./proposal-fixture.ts";

const BASE = new URL("https://hub.example.invalid/ignored/path?query#fragment");
const signal = (): AbortSignal => new AbortController().signal;

function readers(answer: (request: Request) => Response | Promise<Response>) {
	const requests: Request[] = [];
	const platform = {
		async fetch(request: Request) {
			requests.push(request);
			return answer(request);
		},
	};
	return { ...createReviewReaders({ platform, baseUrl: BASE }), requests };
}

/** The error code of a refused read, or "accepted". */
async function outcome(read: Promise<unknown>): Promise<string> {
	try {
		await read;
		return "accepted";
	} catch (error) {
		return error instanceof ApiClientError ? error.code : "unexpected";
	}
}

type Json = Record<string, unknown>;

/** Changes a copy of a good review at one path, and signs its hashes again. */
function altered(path: readonly (string | number)[], value: unknown, { hash = true } = {}): Json {
	const review = email();
	let target = review as Record<string | number, unknown>;
	for (const key of path.slice(0, -1)) target = target[key] as Json;
	const last = path.at(-1) as string | number;
	if (value === undefined) delete target[last];
	else target[last] = value;
	if (hash && path[0] === "snapshot") review.contentHash = jcsSha256(review.snapshot);
	if (hash && path[0] === "flags") review.flagsHash = jcsSha256(review.flags);
	return review;
}

const email = (): Json => structuredClone(reviewOf(proposal(1))) as unknown as Json;
const AT = {
	kind: "at",
	notBefore: NOT_BEFORE,
	zone: "America/Chicago",
	localWallTime: "2030-01-15T11:45-06:00",
	latenessSec: 900,
	holdIfNewInbound: true,
};
const CHAT = {
	channelId: "C1",
	channelName: "general",
	channelType: "private",
	external: false,
	shared: false,
	memberCount: 3,
	broadcast: false,
};
function chat(change: Json = {}, conversation: unknown = id(7)): Json {
	const { email: _email, ...snapshot } = email().snapshot as Json;
	const content = { ...snapshot, kind: "chat", conversation, chat: { ...CHAT, ...change } };
	// Through JSON, so that a member set to undefined is really gone.
	return altered(["snapshot"], JSON.parse(JSON.stringify(content)));
}

afterEach(() => vi.unstubAllGlobals());

describe("the two reads", () => {
	it("ask for exactly one review and the status, without a body", async () => {
		const h = readers((request) =>
			Response.json(request.url.endsWith("snapshot") ? email() : RUNNING),
		);
		const abort = new AbortController();
		expect(await h.readReview(id(1), abort.signal)).toEqual(reviewOf(proposal(1)));
		expect(await h.readScheduling(abort.signal)).toEqual(RUNNING);
		expect(h.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
			`GET https://hub.example.invalid/device/v1/outbox/${id(1)}/snapshot`,
			"GET https://hub.example.invalid/device/v1/scheduling",
		]);
		for (const request of h.requests) {
			expect(request.body).toBeNull();
			expect([...request.headers]).toEqual([["accept", "application/json"]]);
			expect(request.signal.aborted).toBe(false);
		}
		abort.abort();
		expect(h.requests.every((request) => request.signal.aborted)).toBe(true);
	});

	it("use the hub's own paths and answer limits", () => {
		const review = DEVICE_API_ROUTES.find((route) => route.id === "send-review");
		const status = HUB_RUNTIME_ROUTES.find((route) => route.id === "scheduling");
		expect(review).toMatchObject({
			method: "GET",
			path: "/device/v1/outbox/<id>/snapshot",
			responseBytes: REVIEW_BYTES,
		});
		expect(status).toMatchObject({
			method: "GET",
			path: "/device/v1/scheduling",
			responseBytes: SCHEDULING_BYTES,
		});
	});

	it.each(["", "x", `${id(1)}/approve`, `../${id(1)}`, `${id(1)}?x=1`, null, { id: id(1) }])(
		"never turn the unreadable id %j into a request",
		async (outboxId) => {
			const h = readers(() => Response.json(email()));
			expect(await outcome(h.readReview(outboxId as string, signal()))).toBe(
				"CLIENT_INVALID_REQUEST",
			);
			expect(h.requests).toHaveLength(0);
		},
	);

	it("refuse the good review of another proposal", async () => {
		const h = readers(() => Response.json(email()));
		expect(await outcome(h.readReview(id(2), signal()))).toBe("CLIENT_INVALID_RESPONSE");
	});
});

describe("the browser copies of the hub's schemas", () => {
	it.each<[string, Json, boolean]>([
		["an email", email(), true],
		["a scheduled email", altered(["snapshot", "schedule"], AT), true],
		["a chat message", chat(), true],
		["an older chat message", chat({ shared: undefined }), true],
		["a chat broadcast in a thread", chat({ threadTs: "T1", broadcast: true }), true],
		[
			"flags in another order",
			{
				...email(),
				flags: [
					{ code: "TOOL_CONTEXT_USED", severity: "info", detail: "b" },
					{ code: "NEW_RECIPIENT", severity: "ack", detail: "z" },
					{ code: "NEW_RECIPIENT", severity: "ack", detail: "a" },
					{ code: "NEW_RECIPIENT", severity: "ack" },
				],
				flagsHash: jcsSha256([
					{ code: "NEW_RECIPIENT", severity: "ack" },
					{ code: "NEW_RECIPIENT", severity: "ack", detail: "a" },
					{ code: "NEW_RECIPIENT", severity: "ack", detail: "z" },
					{ code: "TOOL_CONTEXT_USED", severity: "info", detail: "b" },
				]),
			},
			true,
		],
		[
			"a rendered request",
			altered(["snapshot", "render"], {
				method: "POST",
				url: "https://mail.example.invalid/send",
				headersSha256: "a".repeat(64),
				bodySha256: "b".repeat(64),
			}),
			true,
		],
		[
			"an attachment",
			altered(
				["snapshot", "attachments"],
				[{ filename: "a.txt", contentType: "text/plain", size: 0, sha256: "a".repeat(64) }],
			),
			true,
		],
		[
			"a state with a reason",
			{ ...email(), state: "NEEDS_REAPPROVAL", stateReason: "missed" },
			true,
		],
		["another content hash", altered(["contentHash"], "e".repeat(64)), false],
		["another flags hash", altered(["flagsHash"], "e".repeat(64)), false],
		[
			"a subject that its hash doesn't cover",
			altered(["snapshot", "email", "subject"], "Other", { hash: false }),
			false,
		],
		["an unknown member", altered(["extra"], 1), false],
		["an unknown member of the content", altered(["snapshot", "extra"], 1), false],
		["a missing member", altered(["requiredUsers"], undefined), false],
		["nobody who approves", altered(["requiredUsers"], []), false],
		["a repeated approver", altered(["requiredUsers"], [OWNER, OWNER]), false],
		["an unknown state", altered(["state"], "INVENTED"), false],
		["an unknown reason", altered(["stateReason"], "invented"), false],
		["a time before 1970", altered(["expiresAt"], -1), false],
		["no recipients", altered(["snapshot", "email", "to"], []), false],
		["an unreadable recipient", altered(["snapshot", "email", "to"], ["x"]), false],
		["a line break in the subject", altered(["snapshot", "email", "subject"], "a\nb"), false],
		["a carriage return in the text", altered(["snapshot", "body", "text"], "a\r\nb"), false],
		["text that isn't normalized", altered(["snapshot", "body", "text"], "e\u0301"), false],
		["too much text", altered(["snapshot", "body", "text"], "x".repeat(100_001)), false],
		["another version", altered(["snapshot", "v"], 2), false],
		["a revision of zero", altered(["snapshot", "source", "rev"], 0), false],
		["no author", altered(["snapshot", "source", "authors"], []), false],
		["an unknown schedule", altered(["snapshot", "schedule"], { kind: "later" }), false],
		["an unknown window", altered(["snapshot", "schedule"], { ...AT, latenessSec: 5 }), false],
		["an unknown zone", altered(["snapshot", "schedule"], { ...AT, zone: "a b" }), false],
		[
			"a day that doesn't exist",
			altered(["snapshot", "schedule"], { ...AT, localWallTime: "2030-02-30T11:45-06:00" }),
			false,
		],
		[
			"an unknown offset",
			altered(["snapshot", "schedule"], { ...AT, localWallTime: "2030-01-15T11:45-00:00" }),
			false,
		],
		["a chat message without a conversation", chat({}, null), false],
		["a chat broadcast without a thread", chat({ broadcast: true }), false],
		["an unknown kind of channel", chat({ channelType: "secret" }), false],
		[
			"a flag with another severity",
			altered(["flags"], [{ code: "NEW_RECIPIENT", severity: "info" }]),
			false,
		],
		["an unknown flag", altered(["flags"], [{ code: "INVENTED", severity: "ack" }]), false],
		[
			"a repeated flag",
			altered(
				["flags"],
				[
					{ code: "NEW_RECIPIENT", severity: "ack" },
					{ code: "NEW_RECIPIENT", severity: "ack" },
				],
			),
			false,
		],
	])("judge %s as the hub does", async (_name, value, accepted) => {
		expect(SendReview.safeParse(value).success).toBe(accepted);
		const h = readers(() => Response.json(value));
		expect(await outcome(h.readReview(id(1), signal()))).toBe(
			accepted ? "accepted" : "CLIENT_INVALID_RESPONSE",
		);
	});

	it.each<[unknown, boolean]>([
		[RUNNING, true],
		[{ mode: "sidecar", scheduler: "unavailable", syncPaused: true }, true],
		[{ ...RUNNING, mode: "invented" }, false],
		[{ ...RUNNING, scheduler: "invented" }, false],
		[{ ...RUNNING, syncPaused: 1 }, false],
		[{ ...RUNNING, extra: 1 }, false],
		[{ mode: "service", scheduler: "running" }, false],
		[null, false],
	])("judge the status %j as the hub does", async (value, accepted) => {
		expect(SchedulingStatus.safeParse(value).success).toBe(accepted);
		const h = readers(() => Response.json(value));
		expect(await outcome(h.readScheduling(signal()))).toBe(
			accepted ? "accepted" : "CLIENT_INVALID_RESPONSE",
		);
	});
});

describe("a refused read", () => {
	it.each([
		[400, "INVALID_REQUEST"],
		[401, "CLIENT_INVALID_RESPONSE"],
		[403, "FORBIDDEN"],
		[404, "NOT_FOUND"],
		[409, "CLIENT_INVALID_RESPONSE"],
		[500, "CLIENT_INVALID_RESPONSE"],
		[503, "UNAVAILABLE"],
		[204, "CLIENT_INVALID_RESPONSE"],
		[206, "CLIENT_INVALID_RESPONSE"],
	])("maps status %i to %s and drops the answer", async (status, code) => {
		const cancel = vi.fn(() => {
			throw new Error("DYTEST the connection is gone");
		});
		const h = readers(
			() => new Response(status === 204 ? null : new ReadableStream({ cancel }), { status }),
		);
		expect(await outcome(h.readReview(id(1), signal()))).toBe(code);
		expect(await outcome(h.readScheduling(signal()))).toBe(code);
		expect(cancel).toHaveBeenCalledTimes(status === 204 ? 0 : 2);
	});

	it.each([
		["another content type", () => new Response(JSON.stringify(RUNNING))],
		[
			"a type that only starts like JSON",
			() =>
				new Response(JSON.stringify(RUNNING), { headers: { "content-type": "application/json5" } }),
		],
		["no body", () => new Response(null, { headers: { "content-type": "application/json" } })],
		["broken JSON", () => json("{")],
		[
			"a repeated member",
			() => json('{"mode":"sidecar","mode":"service","scheduler":"running","syncPaused":false}'),
		],
	])("is one with %s", async (_name, answer) => {
		const h = readers(answer);
		expect(await outcome(h.readScheduling(signal()))).toBe("CLIENT_INVALID_RESPONSE");
	});

	it("takes the full answer limit and not one byte more", async () => {
		const text = JSON.stringify(RUNNING);
		const fits = text + " ".repeat(SCHEDULING_BYTES - text.length);
		expect(await outcome(readers(() => json(fits)).readScheduling(signal()))).toBe("accepted");
		const cancel = vi.fn();
		const pull = vi.fn((stream: ReadableStreamDefaultController<Uint8Array>) =>
			stream.enqueue(new TextEncoder().encode(`${fits} `)),
		);
		const endless = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
		const h = readers(
			() => new Response(endless, { headers: { "content-type": "application/json" } }),
		);
		expect(await outcome(h.readScheduling(signal()))).toBe("CLIENT_INVALID_RESPONSE");
		expect(pull).toHaveBeenCalledTimes(1);
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("says when the hub can't be reached, without the reason", async () => {
		const platform = createUnavailableSpaPlatform();
		const h = createReviewReaders({ platform, baseUrl: BASE });
		expect(await outcome(h.readReview(id(1), signal()))).toBe("CLIENT_UNAVAILABLE");
		const broken = readers(() => {
			throw new Error("DYTEST private reason");
		});
		const refused = broken.readScheduling(signal());
		await expect(refused).rejects.not.toThrow("DYTEST private reason");
		expect(await outcome(refused)).toBe("CLIENT_UNAVAILABLE");
	});

	it("makes no request once it is cancelled, and drops an answer that comes later", async () => {
		const answer = Promise.withResolvers<Response>();
		const h = readers(() => answer.promise);
		expect(await outcome(h.readReview(id(1), AbortSignal.abort()))).toBe("CLIENT_ABORTED");
		expect(h.requests).toHaveLength(0);
		const abort = new AbortController();
		const late = outcome(h.readReview(id(1), abort.signal));
		await settle();
		abort.abort();
		answer.resolve(Response.json(email()));
		expect(await late).toBe("CLIENT_ABORTED");
	});

	it("ends when it is cancelled, even if the body stalls and ignores that", async () => {
		const cancel = vi.fn(() => new Promise<void>(() => {}));
		const stalled = (): Response =>
			new Response(new ReadableStream({ cancel }), {
				headers: { "content-type": "application/json" },
			});
		const abort = new AbortController();
		const read = outcome(readers(stalled).readReview(id(1), abort.signal));
		await settle();
		expect(cancel).not.toHaveBeenCalled();
		abort.abort();
		expect(await read).toBe("CLIENT_ABORTED");
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("shows no review that the browser can't check", async () => {
		vi.stubGlobal("crypto", {});
		const h = readers(() => Response.json(email()));
		expect(await outcome(h.readReview(id(1), signal()))).toBe("CLIENT_INVALID_RESPONSE");
	});
});

function json(text: string): Response {
	return new Response(text, { headers: { "content-type": "application/json; charset=utf-8" } });
}
