import { channelV1 } from "@draftyak/protocol/channel-v1";
import { describe, expect, it } from "vitest";
import {
	decodeHistoryPage,
	GmailRecordTooLargeError,
	type HistoryPart,
} from "../src/history/page.ts";
import { type HistoryReduction, reduceHistoryPage } from "../src/history/reduce.ts";

const START = "1000";
const DATE = 1_710_000_000_123;
const U64_MAX = "18446744073709551615";

function reference(id = "m1", threadId = "t1"): { id: string; threadId: string } {
	return { id, threadId };
}

function added(id = "m1", historyId = "1001", threadId = "t1") {
	return { id: historyId, messagesAdded: [{ message: reference(id, threadId) }] as const };
}

function deleted(id = "m1", historyId = "1001", threadId = "t1") {
	return { id: historyId, messagesDeleted: [{ message: reference(id, threadId) }] };
}

function labels(id = "m1", historyId = "1001", threadId = "t1") {
	return {
		id: historyId,
		labelsAdded: [{ message: reference(id, threadId), labelIds: ["UNREAD"] }],
	};
}

function message(id = "m1", threadId = "t1") {
	return { id, threadId, internalDate: String(DATE), labelIds: ["INBOX"] };
}

function page(history: readonly unknown[] = [added()], historyId = "1001") {
	return { history, historyId };
}

function reduce(wire: unknown = page(), metadata: unknown = [message()]) {
	return reduceHistoryPage(wire, metadata, { startHistoryId: START });
}

function refused(operation: () => unknown): boolean {
	try {
		operation();
		return false;
	} catch (error) {
		if (!(error instanceof Error)) return false;
		const code = Object.getOwnPropertyDescriptor(error, "code");
		const message = Object.getOwnPropertyDescriptor(error, "message");
		return (
			code?.value === "GMAIL_HISTORY_INVALID" &&
			message?.value === "GMAIL_HISTORY_INVALID" &&
			!Object.hasOwn(error, "cause")
		);
	}
}

function messageChange(id = "m1", threadId = "t1") {
	return {
		kind: "email.message",
		providerId: id,
		threadId,
		internalDate: DATE,
		labelIds: ["INBOX"],
	};
}

describe("Gmail history page DATA reduction", () => {
	it("returns an empty completed page without inventing a message", () => {
		const wire = { historyId: START };
		expect(decodeHistoryPage(wire, { startHistoryId: START }).metadataIds).toEqual([]);
		expect(reduce(wire, [])).toEqual({
			changes: [],
			historyId: START,
			nextPageToken: null,
			more: false,
			lastId: null,
			part: null,
		});
	});

	it("keeps an empty continued page truthful", () => {
		const result = reduceHistoryPage({ historyId: "1007", nextPageToken: "next-page" }, [], {
			startHistoryId: START,
			pageToken: "first-page",
			seenPageTokens: ["first-page"],
		});
		expect(result).toEqual({
			changes: [],
			historyId: "1007",
			nextPageToken: "next-page",
			more: true,
			lastId: null,
			part: null,
		});
	});

	it("hydrates an added message from explicit metadata and validates the protocol output", () => {
		const result = reduce();
		expect(result.changes).toEqual([messageChange()]);
		expect(result.historyId).toBe("1001");
		expect(result.nextPageToken).toBeNull();
		expect(result.more).toBe(false);
		expect(result.lastId).toBe("1001");
		expect(
			channelV1.tools.channel_sync.output.safeParse({
				changes: result.changes,
				cursor: result.historyId,
				more: result.more,
			}).success,
		).toBe(true);
	});

	it("uses full matched labels for a labels-only change", () => {
		expect(
			reduce(page([labels()]), [{ ...message(), labelIds: ["INBOX", "UNREAD"] }]).changes,
		).toEqual([
			{ kind: "email.labels", providerId: "m1", threadId: "t1", labelIds: ["INBOX", "UNREAD"] },
		]);
	});

	it("takes all labels of a relabelled message from its last record, if they are in it", () => {
		const relabelled = (historyId: string, ...views: (string[] | undefined)[]) => ({
			id: historyId,
			labelsAdded: views.map((labelIds) => ({
				message: { ...reference(), ...(labelIds === undefined ? {} : { labelIds }) },
				labelIds: ["UNREAD"],
			})),
		});
		const plan = (...history: unknown[]) => {
			const wire = page(history, "1009");
			const { metadataIds } = decodeHistoryPage(wire, { startHistoryId: START });
			return {
				reads: metadataIds.length,
				changes: reduce(
					wire,
					metadataIds.map(() => message()),
				).changes,
			};
		};
		const change = { kind: "email.labels", providerId: "m1", threadId: "t1" };
		const read = { reads: 1, changes: [{ ...change, labelIds: ["INBOX"] }] };
		const first = relabelled("1001", ["INBOX", "UNREAD"]);
		expect(plan(first)).toEqual({
			reads: 0,
			changes: [{ ...change, labelIds: ["INBOX", "UNREAD"] }],
		});
		expect(plan(first, relabelled("1002", []))).toEqual({
			reads: 0,
			changes: [{ ...change, labelIds: [] }],
		});
		// Google leaves out an empty list, so without one only the message itself can tell.
		expect(plan(first, relabelled("1002", undefined))).toEqual(read);
		expect(plan(relabelled("1001", undefined, ["UNREAD"]))).toEqual(read);
		expect(plan(relabelled("1001", ["UNREAD"], ["INBOX"]))).toEqual(read);
		expect(plan(first, added("m1", "1002"))).toEqual({ reads: 1, changes: [messageChange()] });
		expect(plan(added(), relabelled("1002", ["UNREAD"]))).toEqual({
			reads: 1,
			changes: [messageChange()],
		});
	});

	it("does not invent a date for a labels-only change", () => {
		expect(
			reduce(page([labels()]), [{ id: "m1", threadId: "t1", labelIds: ["INBOX"] }]).changes,
		).toEqual([{ kind: "email.labels", providerId: "m1", threadId: "t1", labelIds: ["INBOX"] }]);
	});

	it("keeps an added message after later label changes", () => {
		const wire = page([added(), labels("m1", "1009")], "1010");
		expect(decodeHistoryPage(wire, { startHistoryId: START }).metadataIds).toEqual(["m1"]);
		expect(reduce(wire, [{ ...message(), labelIds: [] }]).changes).toEqual([
			{ ...messageChange(), labelIds: [] },
		]);
	});

	it("uses the final metadata state across label additions and removals", () => {
		const wire = page(
			[
				labels(),
				{ id: "1004", labelsRemoved: [{ message: reference(), labelIds: ["INBOX", "UNREAD"] }] },
			],
			"1004",
		);
		expect(reduce(wire, [{ ...message(), labelIds: [] }]).changes).toEqual([
			{ kind: "email.labels", providerId: "m1", threadId: "t1", labelIds: [] },
		]);
	});

	it("does not hydrate a final explicit deletion", () => {
		const wire = page([added(), deleted("m1", "1003")], "1003");
		expect(decodeHistoryPage(wire, { startHistoryId: START }).metadataIds).toEqual([]);
		expect(reduce(wire, []).changes).toEqual([{ kind: "email.deleted", providerId: "m1" }]);
	});

	it("can report an explicit addition after an earlier deletion", () => {
		expect(reduce(page([deleted(), added("m1", "1002")], "1002")).changes).toEqual([
			messageChange(),
		]);
	});

	it("orders distinct messages within a record by provider id", () => {
		const wire = page([
			{
				id: "1001",
				messagesAdded: [{ message: reference("z", "tz") }, { message: reference("a", "ta") }],
			},
		]);
		expect(reduce(wire, [message("z", "tz"), message("a", "ta")]).changes).toEqual([
			messageChange("a", "ta"),
			messageChange("z", "tz"),
		]);
	});

	it("accepts sparse increasing uint64 history positions without Number rounding", () => {
		const result = reduceHistoryPage(
			page([deleted("a", "9007199254740992"), deleted("b", "9007199254740993")], U64_MAX),
			[],
			{ startHistoryId: "9007199254740991" },
		);
		expect(result.changes).toEqual([
			{ kind: "email.deleted", providerId: "a" },
			{ kind: "email.deleted", providerId: "b" },
		]);
		expect(result.historyId).toBe(U64_MAX);
	});

	it("accepts the uint64 maximum as a real event position", () => {
		expect(
			reduceHistoryPage(page([deleted("a", U64_MAX)], U64_MAX), [], {
				startHistoryId: "18446744073709551614",
			}).changes,
		).toEqual([{ kind: "email.deleted", providerId: "a" }]);
	});

	it.each(["", "01", "+1", "-1", "1.0", "1e3", " 1001", "1001\n", "18446744073709551616"])(
		"refuses noncanonical or oversized history positions",
		(historyId) => {
			expect(refused(() => reduce(page([], historyId), []))).toBe(true);
		},
	);

	it("refuses numeric history positions instead of rounding them", () => {
		expect(refused(() => reduce({ historyId: Number.MAX_SAFE_INTEGER + 1 }, []))).toBe(true);
		expect(
			refused(() => reduceHistoryPage(page(), [message()], { startHistoryId: 1000 } as never)),
		).toBe(true);
	});

	it.each([
		page([], "999"),
		page([deleted("a", "1000")]),
		page([deleted("a", "1002")]),
		page([deleted("a", "1002"), deleted("b", "1001")], "1002"),
		page([deleted("a"), deleted("b")]),
	])("refuses stale, out-of-range, duplicate or unordered event positions", (wire) => {
		expect(refused(() => reduce(wire, []))).toBe(true);
	});

	it("takes a message as deleted when the same record adds or relabels it too", () => {
		for (const change of [added(), labels(), { ...added(), ...labels() }]) {
			const result = reduce(page([{ ...change, ...deleted() }]), []);
			expect(result.changes).toEqual([{ kind: "email.deleted", providerId: "m1" }]);
		}
	});

	it("reads a message again when its record doesn't say what has changed", () => {
		const named = (historyId: string, ...ids: string[]) => ({
			id: historyId,
			messages: ids.map((id) => reference(id)),
		});
		expect(reduce(page([named("1001", "m1")])).changes).toEqual([messageChange()]);
		expect(refused(() => reduce(page([named("1001", "m1")]), []))).toBe(true);
		const both = { ...labels("m2"), ...named("1001", "m2", "m1") };
		expect(reduce(page([both]), [message("m1"), message("m2")]).changes).toEqual([
			messageChange("m1"),
			{ kind: "email.labels", providerId: "m2", threadId: "t1", labelIds: ["INBOX"] },
		]);
		const after = reduce(page([deleted(), named("1002", "m1")], "1002"), []);
		expect(after).toMatchObject({
			changes: [{ kind: "email.deleted", providerId: "m1" }],
			lastId: "1002",
		});
	});

	it.each(["page", "record", "entry", "message"])(
		"passes over a member that Google has added to a %s, and checks the others",
		(place) => {
			const more = (at: string) => (at === place ? { dytest: [{ added: true }] } : {});
			const wire = (labelIds: unknown, id = "m1") => {
				const message = { ...reference(id), ...more("message") };
				const labelsAdded = [{ message, labelIds, ...more("entry") }];
				return {
					...page([{ id: "1001", labelsAdded, ...more("record") }]),
					...more("page"),
				};
			};
			expect(reduce(wire(["UNREAD"])).changes).toEqual([
				{ kind: "email.labels", providerId: "m1", threadId: "t1", labelIds: ["INBOX"] },
			]);
			expect(refused(() => reduce(wire("UNREAD")))).toBe(true);
			expect(refused(() => reduce(wire(["UNREAD"], "a b")))).toBe(true);
		},
	);

	it("goes on after a kind of change that it doesn't know", () => {
		const record = { id: "1001", dytestAdded: [{ message: reference() }] };
		expect(reduce(page([record, added("m2", "1002")], "1002"), [message("m2")])).toMatchObject({
			changes: [messageChange("m2")],
			lastId: "1002",
		});
	});

	it("does not duplicate typed changes when the summary repeats the same message", () => {
		expect(reduce(page([{ ...added(), messages: [reference()] }])).changes).toEqual([
			messageChange(),
		]);
	});

	it("coalesces repeated references of the same family within one record", () => {
		const entry = { message: reference() };
		expect(
			reduce(page([{ id: "1001", messagesAdded: [entry, { message: reference() }] }])).changes,
		).toEqual([messageChange()]);
	});

	it("does not let a label event after deletion silently resurrect a message", () => {
		const wire = page([deleted(), labels("m1", "1002"), added("m2", "1003")], "1003");
		expect(reduce(wire, [message("m2")])).toMatchObject({
			changes: [{ kind: "email.deleted", providerId: "m1" }, messageChange("m2")],
			lastId: "1003",
		});
		const other = labels("m1", "1002", "t2");
		expect(refused(() => reduce(page([deleted(), other], "1002"), []))).toBe(true);
	});

	it("refuses a record that names nothing, or a message in two threads", () => {
		for (const record of [
			{ id: "1001" },
			{ id: "1001", messages: [] },
			{ ...added(), messages: [reference("m1", "t2")] },
			{ id: "1001", messages: [reference("m1", "t1"), reference("m1", "t2")] },
		])
			expect(refused(() => reduce(page([record])))).toBe(true);
	});

	it.each(["id", "threadId", "internalDate"])(
		"refuses metadata missing %s instead of fabricating a fact",
		(field) => {
			const metadata: Record<string, unknown> = message();
			delete metadata[field];
			expect(refused(() => reduce(page(), [metadata]))).toBe(true);
		},
	);

	it("takes missing labels as none, as Google leaves out an empty list", () => {
		const metadata = { id: "m1", threadId: "t1", internalDate: String(DATE) };
		expect(reduce(page([labels()]), [metadata]).changes).toEqual([
			{ kind: "email.labels", providerId: "m1", threadId: "t1", labelIds: [] },
		]);
		expect(refused(() => reduce(page([labels()]), [{ ...metadata, labelIds: null }]))).toBe(true);
	});

	it("accepts newer metadata history but refuses metadata older than the event", () => {
		expect(reduce(page(), [{ ...message(), historyId: U64_MAX }]).changes).toEqual([
			messageChange(),
		]);
		expect(refused(() => reduce(page(), [{ ...message(), historyId: START }]))).toBe(true);
	});

	it("doesn't expect a record that only names a message to be the message's last change", () => {
		const named = { id: "1005", messages: [reference()] };
		const read = (historyId: string, ...before: unknown[]) =>
			reduce(page([...before, named], "1005"), [{ ...message(), historyId }]).changes;
		expect(read(START)).toEqual([messageChange()]);
		expect(read("1001", added())).toEqual([messageChange()]);
		expect(refused(() => read(START, added()))).toBe(true);
	});

	it("refuses missing, duplicate and foreign metadata", () => {
		expect(refused(() => reduce(page(), []))).toBe(true);
		expect(refused(() => reduce(page(), [message(), message()]))).toBe(true);
		expect(refused(() => reduce(page(), [message(), message("other", "other-thread")]))).toBe(true);
		expect(refused(() => reduce(page([deleted()]), [message()]))).toBe(true);
	});

	it.each(["SPAM", "TRASH"])("brings a message that leaves %s, as no listing named it", (label) => {
		const left = (id: string, labelIds: string[], historyId: string) => ({
			id: historyId,
			labelsRemoved: [{ message: reference(id), labelIds }],
		});
		const wire = page([left("m1", [label], "1001"), left("m2", ["UNREAD"], "1002")], "1002");
		expect(reduce(wire, [message("m1"), message("m2")]).changes).toEqual([
			messageChange("m1"),
			{ kind: "email.labels", providerId: "m2", threadId: "t1", labelIds: ["INBOX"] },
		]);
		const after = [deleted("m1"), left("m1", [label], "1002")];
		expect(reduce(page(after, "1002"), []).changes).toEqual([
			{ kind: "email.deleted", providerId: "m1" },
		]);
	});

	it("reports the messages that the provider no longer had as deleted", () => {
		const wire = page([added("m1"), labels("m2", "1002", "t2"), added("m3", "1003", "t3")], "1003");
		const options = { startHistoryId: START };
		expect(reduceHistoryPage(wire, [message("m3", "t3")], options, ["m1", "m2"]).changes).toEqual([
			{ kind: "email.deleted", providerId: "m1" },
			{ kind: "email.deleted", providerId: "m2" },
			messageChange("m3", "t3"),
		]);
	});

	it.each([
		["a message of another page", [message("m2")], ["m9"]],
		["a deleted message", [message("m2")], ["m1", "m0"]],
		["a message that has metadata too", [message("m1"), message("m2")], ["m1"]],
		["an invalid id", [message("m2")], ["a b"]],
	])("refuses %s among the missing", (_name, metadata, missing) => {
		const wire = page([deleted("m0"), added("m1", "1002"), added("m2", "1003")], "1003");
		expect(
			refused(() => reduceHistoryPage(wire, metadata, { startHistoryId: START }, missing)),
		).toBe(true);
	});

	it("refuses mismatched thread identity in metadata and later events", () => {
		expect(refused(() => reduce(page(), [message("m1", "wrong")]))).toBe(true);
		expect(refused(() => reduce(page([added(), labels("m1", "1002", "wrong")], "1002")))).toBe(
			true,
		);
	});

	it.each(["-1", "1.5", "9007199254740992", "not-a-date", 0, null])(
		"refuses invalid metadata dates without converting unknown values",
		(internalDate) => {
			expect(refused(() => reduce(page(), [{ ...message(), internalDate }]))).toBe(true);
		},
	);

	it("preserves zero and maximum safe dates and size estimates", () => {
		for (const value of [0, Number.MAX_SAFE_INTEGER]) {
			expect(
				reduce(page(), [{ ...message(), internalDate: String(value), sizeEstimate: value }])
					.changes,
			).toEqual([{ ...messageChange(), internalDate: value, sizeBytes: value }]);
		}
	});

	it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "3", null])(
		"refuses invalid size estimates",
		(sizeEstimate) => {
			expect(refused(() => reduce(page(), [{ ...message(), sizeEstimate }]))).toBe(true);
		},
	);

	it("accepts exact protocol provider-id and label bounds", () => {
		const id = "m".repeat(256);
		const threadId = "t".repeat(256);
		const labelIds = Array.from({ length: 256 }, (_, index) => `label-${index}`);
		labelIds[0] = "l".repeat(256);
		const result = reduce(page([added(id, "1001", threadId)]), [
			{ ...message(id, threadId), labelIds },
		]);
		expect(result.changes).toEqual([{ ...messageChange(id, threadId), labelIds }]);
	});

	it.each(["", "a".repeat(257), "has space", "a\nb", "é", "\ud800"])(
		"refuses invalid provider ids",
		(id) => {
			expect(refused(() => reduce(page([added(id)]), [message(id)]))).toBe(true);
		},
	);

	it("refuses repeated, oversized and invalid metadata labels", () => {
		for (const labelIds of [
			["INBOX", "INBOX"],
			Array.from({ length: 257 }, (_, n) => `l${n}`),
			["bad label"],
		]) {
			expect(refused(() => reduce(page(), [{ ...message(), labelIds }]))).toBe(true);
		}
	});

	it("accepts exactly 500 changes and refuses a 501st record", () => {
		const records = Array.from({ length: 500 }, (_, index) =>
			deleted(`m${index}`, String(1001 + index)),
		);
		const result = reduce(page(records, "1500"), []);
		expect(result.changes.length).toBe(500);
		expect(result.changes[0]).toEqual({ kind: "email.deleted", providerId: "m0" });
		expect(result.changes[499]).toEqual({ kind: "email.deleted", providerId: "m499" });
		expect(refused(() => reduce(page([...records, deleted("overflow", "1501")], "1501"), []))).toBe(
			true,
		);
	});

	it("accepts 500 references within one record and leaves a 501st for the next page", () => {
		const entries = Array.from({ length: 500 }, (_, index) => ({
			message: reference(`m${index}`),
		}));
		const messages = entries.map((entry) => ({ ...entry.message }));
		const whole = reduce(page([{ id: "1001", messages, messagesDeleted: entries }]), []);
		expect(whole).toMatchObject({ more: false, lastId: "1001", part: null });
		expect(whole.changes.length).toBe(500);
		const overflow = {
			id: "1001",
			messagesDeleted: [...entries, { message: reference("overflow") }],
			messages: [...messages, reference("overflow")],
		};
		const wire = { ...page([overflow, deleted("m0", "1002")], "1002"), nextPageToken: "DYTEST" };
		const { changes, ...position } = reduce(wire, []);
		expect(changes).toEqual(whole.changes);
		const part = { record: "1001", done: "m99" };
		expect(position).toEqual({
			historyId: "1002",
			nextPageToken: null,
			more: true,
			lastId: null,
			part,
		});
		const rest = reduceHistoryPage(wire, [], { startHistoryId: START, part });
		expect(rest).toMatchObject({ lastId: "1002", nextPageToken: "DYTEST", part: null });
		expect(rest.changes).toEqual([
			{ kind: "email.deleted", providerId: "overflow" },
			{ kind: "email.deleted", providerId: "m0" },
		]);
	});

	it("asks for fifty messages of one record at a time without dropping an output", () => {
		const entries = Array.from({ length: 120 }, (_, index) => ({
			message: reference(`m${index}`, `t${index}`),
		}));
		const messages = entries.map((entry) => ({ ...entry.message }));
		const wire = page([{ id: "1001", messages, messagesAdded: entries }]);
		const reads: number[] = [];
		const changes: unknown[] = [];
		let part: HistoryPart | null = null;
		do {
			const options = { startHistoryId: START, ...(part === null ? {} : { part }) };
			const ids = decodeHistoryPage(wire, options).metadataIds;
			const metadata = ids.map((id) => message(id, `t${id.slice(1)}`));
			const result: HistoryReduction = reduceHistoryPage(wire, metadata, options);
			reads.push(ids.length);
			changes.push(...result.changes);
			expect(result.more).toBe(result.part !== null);
			part = result.part;
		} while (part !== null && reads.length < 9);
		expect(reads).toEqual([50, 50, 20]);
		const ids = messages.map(({ id }) => id).sort();
		expect(changes).toEqual(ids.map((id) => messageChange(id, `t${id.slice(1)}`)));
	});

	it("goes on within the record of a part alone, and keeps the part until that comes", () => {
		const both = {
			id: "1001",
			messagesDeleted: ["m1", "m2"]
				.map((id) => deleted(id))
				.flatMap(({ messagesDeleted }) => messagesDeleted),
		};
		const plan = (wire: unknown, record: string) => {
			const options = { startHistoryId: START, part: { record, done: "m1" } };
			const { entries, part } = decodeHistoryPage(wire, options);
			return { ids: entries.map(({ providerId }) => providerId), part };
		};
		expect(plan(page([both]), "1001")).toEqual({ ids: ["m2"], part: null });
		expect(plan(page([both]), "1002")).toEqual({ ids: ["m1", "m2"], part: null });
		expect(plan(page([deleted("m3"), { ...both, id: "1002" }], "1002"), "1002")).toEqual({
			ids: ["m3", "m1", "m2"],
			part: null,
		});
		expect(plan({ historyId: "1001", nextPageToken: "DYTEST" }, "1001")).toEqual({
			ids: [],
			part: { record: "1001", done: "m1" },
		});
		expect(plan({ historyId: "1001" }, "1001")).toEqual({ ids: [], part: null });
	});

	it("takes as many records as name fifty messages to read, and a part of a larger first", () => {
		/** A record that names messages, given as the first number and how many. */
		const naming = (family: string, id: string, ...ranges: (readonly [number, number])[]) => ({
			id,
			[family]: ranges.flatMap(([from, count]) =>
				Array.from({ length: count }, (_, n) => ({
					message: reference(`m${from + n}`, `t${from + n}`),
				})),
			),
		});
		const plan = (...history: unknown[]) => {
			const { lastId, metadataIds, more, nextPageToken, part } = decodeHistoryPage(
				{ ...page(history, "1009"), nextPageToken: "DYTEST" },
				{ startHistoryId: START },
			);
			return { lastId, reads: metadataIds.length, more, nextPageToken, part };
		};
		const cut = { more: true, nextPageToken: null, part: null };
		const whole = { more: true, nextPageToken: "DYTEST", part: null };
		const first = naming("messagesAdded", "1001", [0, 30]);
		const second = naming("messagesAdded", "1002", [30, 20]);
		expect(plan(first, second, naming("messagesAdded", "1003", [50, 1]))).toEqual({
			...cut,
			lastId: "1002",
			reads: 50,
		});
		expect(plan(naming("messagesAdded", "1001", [0, 51]), second)).toEqual({
			...cut,
			lastId: null,
			reads: 50,
			part: { record: "1001", done: "m8" },
		});
		// Neither what is named again nor what is deleted has to be read.
		const third = naming("messagesAdded", "1003", [0, 50]);
		expect(plan(first, second, third, naming("messagesDeleted", "1004", [60, 9]))).toEqual({
			...whole,
			lastId: "1004",
			reads: 50,
		});
		const gone = naming("messagesDeleted", "1003", [0, 1]);
		expect(plan(first, second, gone, naming("messagesAdded", "1004", [50, 1]))).toEqual({
			...whole,
			lastId: "1004",
			reads: 50,
		});
	});

	it("leaves a record that makes a page too large for the next one, but not the first", () => {
		const labelIds = Array.from({ length: 20 }, (_, n) => `label-${n}`);
		const cleaned = (id: string, count: number) => {
			const messages = Array.from({ length: count }, (_, n) => ({
				...reference(`m${id}-${n}`),
				labelIds,
			}));
			return { id, messages, messagesDeleted: messages.map((message) => ({ message })) };
		};
		const wire = page([cleaned("1001", 300), cleaned("1002", 300)], "1002");
		const { changes, ...position } = reduce(wire, []);
		expect(changes.length).toBe(300);
		expect(position).toEqual({
			historyId: "1002",
			nextPageToken: null,
			more: true,
			lastId: "1001",
			part: null,
		});
		const alone = page([cleaned("1001", 450)]);
		expect(refused(() => reduce(alone, []))).toBe(true);
		expect(() => decodeHistoryPage(alone, { startHistoryId: START })).toThrow(
			GmailRecordTooLargeError,
		);
	});

	it("counts a list as too large that alone is longer than a page may be", () => {
		const gone = (id: string, count: number) => ({
			id,
			messagesDeleted: Array.from({ length: count }, (_, n) => ({
				message: reference(`m${id}-${n}`),
			})),
		});
		const large = gone("1002", 20_001);
		expect(() => decodeHistoryPage(page([large], "1002"), { startHistoryId: START })).toThrow(
			GmailRecordTooLargeError,
		);
		const { changes, lastId, more } = reduce(page([gone("1001", 1), large], "1002"), []);
		expect([changes.length, lastId, more]).toEqual([1, "1001", true]);
	});

	it.each(["", "a b", "next\npage", "a".repeat(2049)])(
		"refuses invalid page tokens",
		(nextPageToken) => {
			expect(refused(() => reduce({ historyId: START, nextPageToken }, []))).toBe(true);
		},
	);

	it("preserves the exact bounded next token and rejects cursor loops", () => {
		const nextPageToken = "a".repeat(2048);
		expect(reduce({ historyId: START, nextPageToken }, []).nextPageToken).toBe(nextPageToken);
		for (const options of [
			{ startHistoryId: START, pageToken: "loop" },
			{ startHistoryId: START, seenPageTokens: ["earlier", "loop"] },
		]) {
			expect(
				refused(() => reduceHistoryPage({ historyId: START, nextPageToken: "loop" }, [], options)),
			).toBe(true);
		}
		expect(
			refused(() =>
				reduceHistoryPage({ historyId: START }, [], {
					startHistoryId: START,
					seenPageTokens: Array.from({ length: 129 }, (_, n) => `p${n}`),
				}),
			),
		).toBe(true);
	});

	it("refuses cyclic and over-deep input without a successful partial result", () => {
		const cyclic: Record<string, unknown> = page();
		cyclic.extra = cyclic;
		expect(refused(() => reduce(cyclic))).toBe(true);
		let nested: unknown = 0;
		for (let depth = 0; depth < 18; depth++) nested = { nested };
		expect(refused(() => reduce({ ...page(), extra: nested }))).toBe(true);
	});

	it.each([
		undefined,
		null,
		false,
		"{}",
		[],
		{},
		{ historyId: "1001", history: null },
		{ historyId: "1001", history: [null] },
		{ historyId: "1001", history: [{ id: "1001", messagesAdded: "wrong" }] },
		{ historyId: "1001", history: [{ id: "1001", messagesAdded: [{}] }] },
	])("refuses malformed page shapes through the fixed error surface", (wire) => {
		expect(refused(() => reduceHistoryPage(wire, [message()], { startHistoryId: START }))).toBe(
			true,
		);
	});

	it.each([null, {}, "[]", new Uint8Array(8)])(
		"refuses non-array metadata through the fixed error surface",
		(metadata) => {
			expect(refused(() => reduce(page(), metadata))).toBe(true);
		},
	);

	it("refuses snapshot byte and node excess", () => {
		expect(refused(() => reduce({ ...page(), extra: "x".repeat(4 * 1024 * 1024 + 1) }))).toBe(true);
		expect(
			refused(() => reduce({ ...page(), extra: Array.from({ length: 20_001 }, () => ({})) })),
		).toBe(true);
	});

	it("refuses accessors in wire, metadata and options without invoking them", () => {
		let calls = 0;
		const accessor = (): never => {
			calls++;
			throw new Error("Synthetic getter invoked");
		};
		const wire = page();
		Object.defineProperty(wire, "historyId", { get: accessor, enumerable: true });
		expect(refused(() => reduce(wire))).toBe(true);
		const metadata = message();
		Object.defineProperty(metadata, "internalDate", { get: accessor, enumerable: true });
		expect(refused(() => reduce(page(), [metadata]))).toBe(true);
		const options = { startHistoryId: START };
		Object.defineProperty(options, "startHistoryId", { get: accessor, enumerable: true });
		expect(refused(() => reduceHistoryPage(page(), [message()], options))).toBe(true);
		expect(calls).toBe(0);
	});

	it("refuses root and nested proxies without invoking any traps", () => {
		let calls = 0;
		const trap = (): never => {
			calls++;
			throw new Error("Synthetic proxy invoked");
		};
		const hostile = new Proxy(
			{},
			{ get: trap, ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap },
		);
		expect(refused(() => reduce(hostile))).toBe(true);
		expect(
			refused(() => reduce(page([{ id: "1001", messagesAdded: [{ message: hostile }] }]))),
		).toBe(true);
		expect(refused(() => reduce(page(), [hostile]))).toBe(true);
		expect(refused(() => reduceHistoryPage(page(), [message()], hostile as never))).toBe(true);
		expect(calls).toBe(0);
	});

	it("refuses sparse change arrays and label accessors", () => {
		let calls = 0;
		const sparse = new Array(1);
		expect(refused(() => reduce(page(sparse)))).toBe(true);
		const labelIds = ["INBOX"];
		Object.defineProperty(labelIds, "0", {
			get: () => {
				calls++;
				return "INBOX";
			},
			enumerable: true,
		});
		expect(refused(() => reduce(page(), [{ ...message(), labelIds }]))).toBe(true);
		expect(calls).toBe(0);
	});

	it("detaches plan and reduction output from subsequent caller mutations", () => {
		const entry = added();
		const wire = page([entry]);
		const metadata = message();
		const plan = decodeHistoryPage(wire, { startHistoryId: START });
		const result = reduce(wire, [metadata]);
		entry.messagesAdded[0].message.id = "changed";
		metadata.id = "other";
		metadata.threadId = "other-thread";
		metadata.labelIds[0] = "OTHER";
		expect(plan.metadataIds).toEqual(["m1"]);
		expect(result.changes).toEqual([messageChange()]);
		expect(Object.isFrozen(plan) && Object.isFrozen(plan.metadataIds)).toBe(true);
		expect(Object.isFrozen(result) && Object.isFrozen(result.changes)).toBe(true);
	});

	it("keeps metadata ordering and caller mutation independent over generated pages", () => {
		for (let size = 1; size <= 32; size++) {
			const entries = Array.from({ length: size }, (_, index) => ({
				message: reference(`m${index}`, `t${index}`),
			}));
			const metadata = Array.from({ length: size }, (_, index) =>
				message(`m${index}`, `t${index}`),
			);
			const wire = page([{ id: "1001", messagesAdded: entries }]);
			const first = reduce(wire, metadata);
			const second = reduce(wire, [...metadata].reverse());
			expect(first.changes).toEqual(second.changes);
			metadata[0]?.labelIds.push("LATER");
			expect(
				first.changes.every(
					(change) =>
						change.kind !== "email.deleted" &&
						"labelIds" in change &&
						!change.labelIds.includes("LATER"),
				),
			).toBe(true);
		}
	});

	it("does not retain state from a refused page into a later valid call", () => {
		expect(refused(() => reduce(page(), []))).toBe(true);
		expect(reduce().changes).toEqual([messageChange()]);
	});
});

describe("provider DATA versus Gmail network path IDs", () => {
	it.each([".", ".."])("keeps %s valid as generic history DATA without making a request", (id) => {
		const wire = { historyId: "1001", history: [added(id)] };
		const result = reduceHistoryPage(
			wire,
			[{ id, threadId: "t1", internalDate: String(DATE), labelIds: ["INBOX"] }],
			{ startHistoryId: START },
		);
		expect(result.changes).toEqual([
			{
				kind: "email.message",
				providerId: id,
				threadId: "t1",
				internalDate: DATE,
				labelIds: ["INBOX"],
			},
		]);
	});
});
