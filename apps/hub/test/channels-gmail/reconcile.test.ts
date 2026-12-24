import { afterEach, describe, expect, it } from "vitest";
import type {
	GmailReadFailure,
	GmailReadRequest,
	GmailReadResult,
} from "../../src/channels/gmail/readback-http.ts";
import {
	GMAIL_INDEX_DELAY_MS,
	GMAIL_LOOK_AGAIN_MS,
	GMAIL_UNREADABLE_LIMIT_MS,
	type GmailReconciler,
	startGmailReconciler,
} from "../../src/channels/gmail/reconcile.ts";
import {
	type GmailSendEvidence,
	gmailAddressesSha256,
	gmailFilesSha256,
	gmailSubjectSha256,
} from "../../src/channels/gmail/send-evidence.ts";
import type { GmailUnproven, UncertainGmailSend } from "../../src/channels/gmail/sent-evidence.ts";
import type { NativeGmailSendReceiptData } from "../../src/outbox/gmail-receipt.ts";
import { FakeClock, FakeGate, settle, ulidFor } from "../outbox/scheduler-fixture.ts";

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

/** Uncertain sends in memory, and a Gmail that answers what the test says. */
class World {
	readonly clock = new FakeClock();
	readonly gate = new FakeGate();
	readonly sends = new Map<string, UncertainGmailSend>();
	readonly ended = new Map<string, NativeGmailSendReceiptData | GmailUnproven>();
	readonly asked: { accountId: string; request: GmailReadRequest; at: number }[] = [];
	answer: (request: GmailReadRequest, accountId: string) => Result | Promise<Result> = () => ok({});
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
					return this.answer(request, accountId);
				},
			},
			sends: {
				open: () => {
					usable();
					return [...sends.values()].filter(({ attemptId }) => !ended.has(attemptId));
				},
				read: (id) => (ended.has(id) ? undefined : sends.get(id)),
				isTaken: () => false,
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
	/** When each search was made, counted from the first one. */
	searches(): number[] {
		const times = this.asked.filter(({ request }) => request.kind === "search").map(({ at }) => at);
		return times.map((at) => at - (times[0] ?? 0));
	}
	async close(): Promise<void> {
		await this.#reconciler?.close();
	}
}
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
	it("begin with the start, and end the send once the search has caught up", async () => {
		const w = await begin((it) => it.add(1));
		expect(w.searches()).toEqual([0]);
		await w.pass(GMAIL_INDEX_DELAY_MS - 1_000);
		expect(w.ended.size).toBe(0);
		await w.pass(16_000);
		expect([...w.ended]).toEqual([[ulidFor(1), "not_found"]]);
		expect(w.searches()).toHaveLength(2);
		await w.pass(20 * MINUTE, 5_000);
		expect(w.searches()).toHaveLength(2);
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
		expect(world.searches()).toHaveLength(1);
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
		await w.pass(MINUTE);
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
		await w.pass(20_000);
		expect(w.asked.map(({ accountId }) => accountId)).toEqual(["a", "b"]);
		for (const go of open.splice(0)) go();
		await w.pass(1_000);
		expect(w.asked.map(({ accountId }) => accountId)).toEqual(["a", "b", "a"]);
		for (const go of open.splice(0)) go();
		await w.pass(1_000);
		expect(w.ended.size).toBe(3);
	});

	it("come less and less often while Gmail can't be read, and at least every fifteen minutes", async () => {
		const w = await begin((it) => {
			it.add(1);
			it.answer = () => failed("unavailable");
		});
		await w.pass(60 * MINUTE, 1_000);
		const times = w.searches(),
			pauses = times.slice(1).map((at, index) => at - (times[index] ?? 0));
		expect(pauses.slice(0, 5)).toEqual([1, 2, 4, 8, 16].map((n) => n * GMAIL_LOOK_AGAIN_MS));
		expect(Math.max(...pauses)).toBe(15 * MINUTE);
		w.answer = () => ok({});
		await w.pass(16 * MINUTE);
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
		expect(w.searches()).toEqual([0, 5 * MINUTE, 20 * MINUTE]);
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

	it("go on after a failure of the store", async () => {
		const w = await begin((it) => {
			it.add(1, "a", { endedBy: it.clock.wall - MINUTE * 60 });
			it.fault = new Error("DYTEST store failed");
		});
		await w.pass(MINUTE);
		expect(w.asked).toEqual([]);
		w.fault = undefined;
		await w.pass(20_000);
		expect(w.ended.size).toBe(1);
	});

	it("try again when the end can't be stored", async () => {
		const w = await begin((it) => {
			it.add(1, "a", { endedBy: it.clock.wall - MINUTE * 60 });
			it.answer = () => {
				it.fault = new Error("DYTEST store failed");
				return ok({});
			};
		});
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

	it("is only the time in which the request can have arrived", async () => {
		const w = await begin((it) => {
				it.clock.wall = 1_800_000_000_000;
				it.add(1, "a", { endedBy: 1_800_000_030_000 });
			}),
			[first] = w.asked;
		expect(first?.request).toEqual({
			kind: "search",
			query: "in:sent after:1799999880 before:1800000151",
		});
	});

	it("is the oldest hundred of a busy mailbox, and the rest proves nothing", async () => {
		const w = await begin((it) => {
			it.add(500);
			it.answer = mailbox(120);
		});
		expect(read()).toEqual(Array.from({ length: 100 }, (_, n) => `m${n + 1}`));
		await w.pass(GMAIL_INDEX_DELAY_MS + 20_000);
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
		expect(w.asked.filter(({ request }) => request.kind === "search")).toHaveLength(5);
		await w.pass(GMAIL_INDEX_DELAY_MS + 20_000);
		expect([...w.ended.values()]).toEqual(["partial"]);
	});
});
