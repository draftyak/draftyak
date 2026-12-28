import { parseStrict } from "@draftyak/protocol/jcs";
import { describe, expect, it } from "vitest";
import { isGmailLabelChange } from "../../../../src/plugins/broker/channel/index.ts";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const MESSAGE = `${GMAIL}/messages/18c2f0a1b2c3d4e5/modify`;
const THREAD = `${GMAIL}/threads/18c2f0a1b2c3d4e5/modify`;
const BATCH = `${GMAIL}/messages/batchModify`;
const WAYS = [
	["addLabelIds", "removeLabelIds"],
	["removeLabelIds", "addLabelIds"],
] as const;
const ARCHIVE = { removeLabelIds: ["INBOX"] };
const LONGEST = `Label_${"a".repeat(122)}`;
const named = (count: number, prefix: string) =>
	Array.from({ length: count }, (_, index) => `${prefix}${index}`);
/** The change as the broker reads it from the request. */
const passes = (href: string, change: unknown) =>
	isGmailLabelChange(href, parseStrict(JSON.stringify(change)));

describe("a label change of the Gmail plugin", () => {
	it("passes for the inbox, for unread and for the owner's own labels, one way at a time", () => {
		for (const labels of [
			["INBOX"],
			["UNREAD"],
			["Label_1"],
			["Label_-_z"],
			[LONGEST],
			named(20, "Label_"),
		])
			for (const [way, other] of WAYS)
				for (const body of [{ [way]: labels }, { [way]: labels, [other]: [] }]) {
					expect(passes(MESSAGE, body)).toBe(true);
					expect(passes(THREAD, body)).toBe(true);
					expect(passes(BATCH, { ...body, ids: ["m1", "m-_2"] })).toBe(true);
				}
	});

	it.each([
		"TRASH",
		"SPAM",
		"SENT",
		"DRAFT",
		"CHAT",
		"STARRED",
		"IMPORTANT",
		"CATEGORY_PROMOTIONS",
		"inbox",
		" INBOX",
		"INBOX\n",
		"UNREAD ",
		"",
		"Label_",
		"label_1",
		"xLabel_1",
		"Label_1\n",
		"Label_a.b",
		"Label_\u00e4",
		`${LONGEST}a`,
	])("fails for the label %j, alone or beside another", (label) => {
		for (const [way] of WAYS)
			for (const labels of [[label], [label, "Label_1"], ["Label_1", label], ["INBOX", label]])
				expect(passes(MESSAGE, { [way]: labels })).toBe(false);
	});

	it.each([
		["two system labels", ["INBOX", "UNREAD"]],
		["a system label beside an own one", ["INBOX", "Label_1"]],
		["a double system label", ["INBOX", "INBOX"]],
		["a double own label", ["Label_1", "Label_2", "Label_1"]],
		["too many labels", named(21, "Label_")],
		["a text", "INBOX"],
		["an object", { 0: "INBOX", length: 1 }],
		["null", null],
		["a number in the list", [7]],
		["null in the list", [null]],
		["a list in the list", [["INBOX"]]],
	])("fails for %s", (_what, labels) => {
		for (const [way] of WAYS) expect(passes(MESSAGE, { [way]: labels })).toBe(false);
		expect(passes(MESSAGE, { ...ARCHIVE, addLabelIds: labels })).toBe(false);
	});

	it("fails without a change, and for a change both ways at once", () => {
		for (const body of [
			{},
			{ addLabelIds: [] },
			{ removeLabelIds: [] },
			{ addLabelIds: [], removeLabelIds: [] },
			{ addLabelIds: ["UNREAD"], removeLabelIds: ["INBOX"] },
			{ addLabelIds: ["Label_1"], removeLabelIds: ["Label_2"] },
			{ addLabelIds: ["Label_1"], removeLabelIds: ["Label_1"] },
		])
			expect(passes(MESSAGE, body)).toBe(false);
	});

	it.each([
		"addClassificationLabels",
		"removeClassificationLabelIds",
		"add_label_ids",
		"AddLabelIds",
		"addLabelIds ",
		"ids",
		"id",
		"__proto__",
		"",
	])("fails with the member %j beside a good change", (member) => {
		for (const value of [["Label_1"], [], null]) {
			const extra = `${JSON.stringify(member)}:${JSON.stringify(value)}`;
			for (const text of [
				`{"removeLabelIds":["INBOX"],${extra}}`,
				`{${extra},"removeLabelIds":["INBOX"]}`,
			])
				expect(isGmailLabelChange(MESSAGE, parseStrict(text))).toBe(false);
		}
	});

	it("needs a batch to name up to a thousand different messages", () => {
		expect(passes(BATCH, { ...ARCHIVE, ids: named(1_000, "m") })).toBe(true);
		expect(passes(BATCH, { ...ARCHIVE, ids: ["a".repeat(128)] })).toBe(true);
		expect(passes(BATCH, ARCHIVE)).toBe(false);
		for (const ids of [
			[],
			named(1_001, "m"),
			["m1", "m2", "m1"],
			["m1", ""],
			["m/1"],
			["m1\n"],
			["a".repeat(129)],
			[7],
			[null],
			"m1",
			null,
			{ 0: "m1", length: 1 },
		])
			expect(passes(BATCH, { ...ARCHIVE, ids })).toBe(false);
		expect(passes(BATCH, { addLabelIds: ["TRASH"], ids: ["m1"] })).toBe(false);
	});

	it("fails with a query and for anything but an object", () => {
		for (const query of ["alt=json", "addLabelIds=TRASH", "fields=id", "=", "&"])
			expect(passes(`${MESSAGE}?${query}`, ARCHIVE)).toBe(false);
		for (const body of [null, undefined, "INBOX", 7, true, [], [ARCHIVE]])
			expect(isGmailLabelChange(MESSAGE, body)).toBe(false);
	});
});
