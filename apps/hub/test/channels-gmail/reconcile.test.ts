import { afterEach, describe, expect, it } from "vitest";
import {
	GMAIL_INDEX_DELAY_MS,
	GMAIL_LOOK_AGAIN_MS,
	GMAIL_SECOND_LOOK_MS,
	GMAIL_UNREADABLE_LIMIT_MS,
} from "../../src/channels/gmail/look-rules.ts";
import type {
	GmailReadFailure,
	GmailReadRequest,
	GmailReadResult,
} from "../../src/channels/gmail/readback-http.ts";
import { type GmailReconciler, startGmailReconciler } from "../../src/channels/gmail/reconcile.ts";
import {
	type GmailSendEvidence,
	gmailAddressesSha256,
	gmailFilesSha256,
	gmailSubjectSha256,
} from "../../src/channels/gmail/send-evidence.ts";
import type { GmailUnproven, UncertainGmailSend } from "../../src/channels/gmail/sent-evidence.ts";
import type { NativeGmailSendReceiptData } from "../../src/outbox/gmail-receipt.ts";
import { FakeClock, FakeGate, observe, settle, ulidFor } from "../outbox/scheduler-fixture.ts";

const MINUTE = 60_000;
type Result = GmailReadResult;
const ok = (json: unknown): Result => ({
	ok: true,
	json,
	body: Buffer.from(JSON.stringify(json)),
	date: null,
});
const failed = (failure: GmailReadFailure, retryAt?: number): Result => ({
	ok: false,
	failure,
	...(retryAt !== undefined && { retryAt }),
});
const sha256 = (text: string): string => gmailSubjectSha256(text);
/** Every look begins with the search for the hub's own Message-ID. */
const isBegin = (request: GmailReadRequest): boolean =>
	request.kind === "search" && request.query.startsWith("rfc822msgid:");
/** When the looks come that find nothing. */
const EMPTY = [0, GMAIL_INDEX_DELAY_MS, GMAIL_INDEX_DELAY_MS + GMAIL_SECOND_LOOK_MS];

/** Uncertain sends in memory, and a Gmail that answers what the test says. */
class World {
	readonly clock = new FakeClock();
	readonly gate = new FakeGate();
	readonly sends = new Map<string, UncertainGmailSend>();
	readonly ended = new Map<string, NativeGmailSendReceiptData | GmailUnproven>();
	readonly asked: { accountId: string; request: GmailReadRequest; at: number }[] = [];
	answer: (request: GmailReadRequest, accountId: string) => Result | Promise<Result> = () => ok({});
	/** How far Gmail's clock is ahead, or undefined if its answers have no Date. */
	aheadMs: number | undefined = 0;
	/** Thrown by the store instead of an answer. */
	fault: Error | undefined;
	#reconciler: GmailReconciler | undefined;

	add(n: number, accountId = "a", change: Partial<UncertainGmailSend> = {}): string {
		const attemptId = ulidFor(n),
			evidence: GmailSendEvidence = {
				dateMs: this.clock.wall,
				messageId: `<${String(n).padStart(40, "0")}@draftyak.invalid>`,
				mimeBoundary: "m",
				uploadBoundary: "u",
				threadId: null,
				toSha256: gmailAddressesSha256(["to@mail.example"]),
				ccSha256: gmailAddressesSha256([]),
				subjectSha256: sha256("DYTEST"),
				textSha256: "0".repeat(64),
				attachmentsSha256: gmailFilesSha256([]),
			};
		this.sends.set(attemptId, {
			attemptId,
			accountId,
			endedBy: this.clock.wall,
			evidence,
			namedId: null,
			...change,
		});
		return attemptId;
	}
	start(): GmailReconciler {
		const { clock, gate, sends, ended, asked } = this,
			usable = (): void => {
				if (this.fault) throw this.fault;
			};
		this.#reconciler = startGmailReconciler({
			clock,
			gate,
			reader: {
				read: async (accountId, request, _signal, { lane }) => {
					expect(lane).toBe("background");
					asked.push({ accountId, request, at: clock.mono });
					const { wall: requestWall, mono: requestMono } = clock,
						result = await this.answer(request, accountId),
						{ wall: responseWall, mono: responseMono } = clock,
						times = { requestWall, requestMono, responseWall, responseMono };
					return result.ok && this.aheadMs !== undefined
						? { ...result, date: observe(responseWall + this.aheadMs, times) }
						: result;
				},
			},
			sends: {
				open: () => {
					usable();
					return [...sends.values()].filter(({ attemptId }) => !ended.has(attemptId));
				},
				read: (id) => (ended.has(id) ? undefined : sends.get(id)),
				isTaken: () => false,
				hasTwin: () => false,
				end: (id, result) => {
					usable();
					ended.set(id, result);
				},
			},
		});
		return this.#reconciler;
	}
	async pass(ms: number, stepMs = 1_000): Promise<void> {
		for (let left = ms; left > 0; left -= stepMs) {
			this.clock.advance(Math.min(stepMs, left));
			await settle();
		}
	}
	/** When each look began, counted from the first one. */
	looks(): number[] {
		const times = this.asked.filter(({ request }) => isBegin(request)).map(({ at }) => at);
		return times.map((at) => at - (times[0] ?? 0));
	}
	async close(): Promise<void> {
		await this.#reconciler?.close();
	}
}
/** One message with the label of sent mail, as Gmail describes it. */
const sentMail = (id: string, messageId: string, internalDate = 1_000): Result =>
	ok({
		id,
		threadId: id,
		labelIds: ["SENT"],
		internalDate: String(internalDate),
		payload: { headers: [{ name: "Message-ID", value: messageId }] },
	});
/** A mailbox with the message of the first send, which Gmail dated long ago. */
const ownMessage = (request: GmailReadRequest): Result =>
	isBegin(request)
		? ok({ messages: [{ id: "sent_1", threadId: "sent_1" }] })
		: request.kind === "metadata"
			? sentMail("sent_1", `<${"1".padStart(40, "0")}@draftyak.invalid>`)
			: ok({});
const expectProven = (w: World): void =>
	expect([...w.ended.values()]).toEqual([
		expect.objectContaining({ message: expect.objectContaining({ providerId: "sent_1" }) }),
	]);
let world: World;
const begin = async (add: (w: World) => void): Promise<World> => {
	world = new World();
	add(world);
	world.start();
	await settle();
	return world;
};
afterEach(async () => {
	await world.close();
});

describe("the looks at an account's sent mail", () => {
	it("begin with the start, and end the send once two of them count", async () => {
		const w = await begin((it) => it.add(1));
		expect(w.looks()).toEqual([0]);
		await w.pass(GMAIL_INDEX_DELAY_MS + GMAIL_SECOND_LOOK_MS - 1_000);
		expect(w.ended.size).toBe(0);
		await w.pass(1_000);
		expect([...w.ended]).toEqual([[ulidFor(1), "not_found"]]);
		await w.pass(20 * MINUTE, 5_000);
		expect(w.looks()).toEqual(EMPTY);
	});

	it("wait while the hub isn't ready", async () => {
		world = new World();
		world.add(1);
		world.gate.value = "paused";
		world.start();
		await world.pass(5 * MINUTE);
		expect(world.asked).toEqual([]);
		world.gate.value = "running";
		await world.pass(2_000);
		expect(world.looks()).toHaveLength(1);
		expect(world.ended.size).toBe(0);
		await world.pass(GMAIL_SECOND_LOOK_MS);
		expect(world.looks()).toHaveLength(2);
		expect(world.ended.size).toBe(1);
	});

	it("stop in the middle when the hub stops being ready, without an end", async () => {
		const page = Promise.withResolvers<Result>(),
			w = await begin((it) => {
				it.add(1, "a", { endedBy: it.clock.wall - MINUTE * 60 });
				it.answer = () => page.promise;
			});
		w.gate.value = "paused";
		page.resolve(ok({}));
		await w.pass(5 * MINUTE);
		expect(w.ended.size).toBe(0);
		expect(w.asked).toHaveLength(1);
		w.gate.value = "running";
		await w.pass(4 * MINUTE);
		expect(w.ended.size).toBe(1);
	});

	it("come one at a time for an account, and side by side for several", async () => {
		const open: (() => void)[] = [],
			w = await begin((it) => {
				for (const [n, account] of ["a", "a", "b"].entries())
					it.add(n + 1, account, { endedBy: it.clock.wall - MINUTE * 60 });
				it.answer = () =>
					new Promise((resolve) => {
						open.push(() => resolve(ok({})));
					});
			});
		const begun = (): string[] =>
				w.asked.flatMap(({ request, accountId }) => (isBegin(request) ? [accountId] : [])),
			/** Lets each look that runs get both of its answers. */
			finish = async (): Promise<void> => {
				for (const _ of [1, 2]) {
					for (const go of open.splice(0)) go();
					await w.pass(1_000);
				}
			};
		await w.pass(20_000);
		expect(begun()).toEqual(["a", "b"]);
		await finish();
		expect(begun()).toEqual(["a", "b", "a"]);
		w.answer = () => ok({});
		await finish();
		await w.pass(4 * MINUTE);
		expect(w.ended.size).toBe(3);
	});

	it("come less and less often while Gmail can't be read, and at least every fifteen minutes", async () => {
		const w = await begin((it) => {
			it.add(1);
			it.answer = () => failed("unavailable");
		});
		await w.pass(60 * MINUTE, 1_000);
		const times = w.looks(),
			pauses = times.slice(1).map((at, index) => at - (times[index] ?? 0));
		expect(pauses.slice(0, 5)).toEqual([1, 2, 4, 8, 16].map((n) => n * GMAIL_LOOK_AGAIN_MS));
		expect(Math.max(...pauses)).toBe(15 * MINUTE);
		w.answer = () => ok({});
		await w.pass(15 * MINUTE + GMAIL_SECOND_LOOK_MS);
		expect([...w.ended.values()]).toEqual(["not_found"]);
	});

	it("wait as long as Gmail says, but not longer than fifteen minutes", async () => {
		let waitMs = 5 * MINUTE;
		const w = await begin((it) => {
			it.add(1);
			it.answer = () => failed("quota", it.clock.wall + waitMs);
		});
		waitMs = 60 * MINUTE;
		await w.pass(25 * MINUTE);
		expect(w.looks()).toEqual([0, 5 * MINUTE, 20 * MINUTE]);
	});

	it("leave it to the owner when Gmail could not be read for a day", async () => {
		const w = await begin((it) => {
			// An old send: what counts is how long this run has tried.
			it.add(1, "a", { endedBy: it.clock.wall - 5 * GMAIL_UNREADABLE_LIMIT_MS });
			it.answer = () => failed("auth");
		});
		await w.pass(GMAIL_UNREADABLE_LIMIT_MS - MINUTE, 15_000);
		expect(w.ended.size).toBe(0);
		await w.pass(16 * MINUTE, 15_000);
		expect([...w.ended.values()]).toEqual(["unreadable"]);
	});

	it("count that day from the last time that Gmail could be read", async () => {
		let failure: Result | undefined = failed("unavailable");
		const w = await begin((it) => {
			it.add(1);
			it.answer = () => failure ?? ok({});
		});
		// Too early to end anything, but Gmail can be read.
		await w.pass(80_000);
		failure = undefined;
		await w.pass(20_000);
		failure = failed("unavailable");
		await w.pass(GMAIL_UNREADABLE_LIMIT_MS - MINUTE, 15_000);
		expect(w.ended.size).toBe(0);
		await w.pass(20 * MINUTE, 15_000);
		expect([...w.ended.values()]).toEqual(["unreadable"]);
	});

	it("don't count the time in which the computer slept as a day without Gmail", async () => {
		const w = await begin((it) => {
			it.add(1);
			it.answer = () => failed("unavailable");
		});
		// The network was gone when the lid was closed, and it still is right after waking.
		w.clock.advance(30 * 60 * MINUTE);
		await settle();
		await w.pass(20_000);
		expect(w.looks()).toHaveLength(2);
		expect(w.ended.size).toBe(0);
		w.answer = ownMessage;
		await w.pass(2 * MINUTE);
		expectProven(w);
	});

	it.each([3 * MINUTE, 24 * 60 * MINUTE, -5 * 60 * MINUTE])(
		"come at the same times when the computer's clock is set by %i ms",
		async (byMs) => {
			const w = await begin((it) => it.add(1));
			w.clock.wall += byMs;
			w.aheadMs = -byMs;
			await w.pass(20 * MINUTE);
			expect(w.looks()).toEqual(EMPTY);
			expect([...w.ended.values()]).toEqual(["not_found"]);
		},
	);

	it("don't count when they began too early, however late they end", async () => {
		// One other message of these minutes, whose reading has to wait for units.
		const units = Promise.withResolvers<Result>(),
			w = await begin((it) => {
				it.add(1);
				it.answer = (request) =>
					request.kind === "search"
						? ok(isBegin(request) ? {} : { messages: [{ id: "other", threadId: "other" }] })
						: units.promise;
			});
		await w.pass(10 * MINUTE);
		units.resolve(sentMail("other", "<other@mail.example>"));
		await settle();
		expect(w.ended.size).toBe(0);
		w.answer = ownMessage;
		await w.pass(GMAIL_INDEX_DELAY_MS + 15_000);
		expectProven(w);
	});

	it("prove nothing while Gmail's answers don't show its clock", async () => {
		const w = await begin((it) => {
			it.add(1);
			it.aheadMs = undefined;
		});
		await w.pass(60 * MINUTE);
		expect(w.ended.size).toBe(0);
		expect(w.asked.every(({ request }) => isBegin(request))).toBe(true);
		w.aheadMs = 0;
		await w.pass(15 * MINUTE + GMAIL_SECOND_LOOK_MS);
		expect([...w.ended.values()]).toEqual(["not_found"]);
	});

	it.each([
		["is gone", "not_found"],
		["can't be asked for", "unavailable"],
	] as const)(
		"never end a send that Gmail had named, also when its message %s",
		async (_name, failure) => {
			const w = await begin((it) => {
				it.add(1, "a", { namedId: "sent_1" });
				it.answer = ({ kind }) => (kind === "metadata" ? failed(failure) : ok({}));
			});
			await w.pass(2 * GMAIL_UNREADABLE_LIMIT_MS, 15_000);
			expect(w.ended.size).toBe(0);
			const times = w.asked
				.filter(({ request }) => request.kind === "metadata")
				.map(({ at }) => at);
			expect((times.at(-1) ?? 0) - (times.at(-2) ?? 0)).toBe(15 * MINUTE);
			w.answer = () => sentMail("sent_1", "<other@mail.example>");
			await w.pass(15 * MINUTE, 15_000);
			expectProven(w);
		},
	);

	it("go on after a failure of the store", async () => {
		const w = await begin((it) => {
			it.add(1, "a", { endedBy: it.clock.wall - MINUTE * 60 });
			it.fault = new Error("DYTEST store failed");
		});
		await w.pass(MINUTE);
		expect(w.asked).toEqual([]);
		w.fault = undefined;
		await w.pass(4 * MINUTE);
		expect(w.ended.size).toBe(1);
	});

	it("try again when the end can't be stored", async () => {
		const w = await begin((it) => {
			it.add(1, "a", { endedBy: it.clock.wall - MINUTE * 60 });
		});
		await w.pass(GMAIL_SECOND_LOOK_MS - 1_000);
		w.answer = () => {
			w.fault = new Error("DYTEST store failed");
			return ok({});
		};
		await w.pass(1_000);
		expect(w.looks()).toEqual([0, GMAIL_SECOND_LOOK_MS]);
		expect(w.ended.size).toBe(0);
		w.fault = undefined;
		w.answer = () => ok({});
		await w.pass(GMAIL_LOOK_AGAIN_MS + 1_000);
		expect([...w.ended.values()]).toEqual(["not_found"]);
	});

	it("end with the channel, once the running one has ended", async () => {
		const page = Promise.withResolvers<Result>(),
			w = await begin((it) => {
				it.add(1, "a", { endedBy: it.clock.wall - MINUTE * 60 });
				it.add(2, "a", { endedBy: it.clock.wall - MINUTE * 60 });
				it.answer = () => page.promise;
			});
		let closed = false;
		const closing = w.close().then(() => {
			closed = true;
		});
		await settle();
		expect(closed).toBe(false);
		page.resolve(ok({}));
		await closing;
		await w.pass(5 * MINUTE);
		expect(w.asked).toHaveLength(1);
		expect(w.ended.size).toBe(0);
	});
});

describe("what one look reads", () => {
	/** A mailbox with this many messages, newest first, each of its own hub claim. */
	const mailbox =
		(count: number, size = 100) =>
		(request: GmailReadRequest) => {
			if (isBegin(request)) return ok({});
			if (request.kind === "search") {
				const from = Number(request.pageToken ?? 0),
					ids = Array.from({ length: count }, (_, n) => `m${count - n}`).slice(from, from + size),
					next = from + size;
				return ok({
					messages: ids.map((id) => ({ id, threadId: id })),
					...(next < count && { nextPageToken: String(next) }),
				});
			}
			if (request.kind !== "metadata") return failed("not_found");
			return ok({
				id: request.id,
				threadId: request.id,
				labelIds: ["SENT"],
				sizeEstimate: 10,
				internalDate: String(world.clock.wall),
				payload: {
					headers: [
						{
							name: "Message-ID",
							value: `<${request.id.slice(1).padStart(40, "0")}@draftyak.invalid>`,
						},
					],
				},
			});
		};
	const read = (): string[] =>
		world.asked.flatMap(({ request }) => (request.kind === "metadata" ? [request.id] : []));

	it.each([
		[0, "after:1799999880 before:1800000152"],
		[3 * MINUTE, "after:1800000060 before:1800000332"],
		[-3 * MINUTE, "after:1799999700 before:1799999972"],
	])(
		"is the hub's own Message-ID at any time, then the time of the request by Gmail's clock: %i ms ahead",
		async (aheadMs, time) => {
			const w = await begin((it) => {
				it.clock.wall = 1_800_000_000_000;
				it.aheadMs = aheadMs;
				it.add(1, "a", { endedBy: 1_800_000_030_000 });
			});
			expect(w.asked.map(({ request }) => request)).toEqual([
				{ kind: "search", query: `rfc822msgid:${"1".padStart(40, "0")}@draftyak.invalid` },
				{ kind: "search", query: `in:sent ${time}` },
			]);
		},
	);

	it("ends with the hub's own Message-ID, whatever date the message has", async () => {
		const w = await begin((it) => {
			it.add(1);
			it.answer = ownMessage;
		});
		expectProven(w);
		expect(w.asked).toHaveLength(2);
	});

	it("is the oldest hundred of a busy mailbox, and the rest proves nothing", async () => {
		const w = await begin((it) => {
			it.add(500);
			it.answer = mailbox(120);
		});
		expect(read()).toEqual(Array.from({ length: 100 }, (_, n) => `m${n + 1}`));
		await w.pass(GMAIL_UNREADABLE_LIMIT_MS - MINUTE, 15_000);
		expect(w.ended.size).toBe(0);
		await w.pass(16 * MINUTE, 15_000);
		expect([...w.ended.values()]).toEqual(["partial"]);
	});

	it("finds a send behind the newest hundred", async () => {
		const w = await begin((it) => {
			it.add(3);
			it.answer = mailbox(120);
		});
		expect(read()).toEqual(["m1", "m2", "m3"]);
		expect([...w.ended.values()]).toEqual([
			expect.objectContaining({ message: expect.objectContaining({ providerId: "m3" }) }),
		]);
	});

	it("ends after five pages", async () => {
		const w = await begin((it) => {
			it.add(500);
			it.answer = mailbox(8, 1);
		});
		expect(
			w.asked.filter(({ request }) => request.kind === "search" && !isBegin(request)),
		).toHaveLength(5);
		await w.pass(60 * MINUTE);
		expect(w.ended.size).toBe(0);
	});
});
