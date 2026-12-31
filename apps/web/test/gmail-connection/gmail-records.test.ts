// @vitest-environment node
import { readFileSync } from "node:fs";
import type { components } from "@draftyak/client";
import { AccountMode, AccountStatus } from "@draftyak/protocol/entities/common";
import { PluginErrorCode } from "@draftyak/protocol/errors";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
	AccountPage,
	answersStart,
	blocksStart,
	GMAIL_FLOW_CLEANUPS,
	GMAIL_FLOW_PHASES,
	GMAIL_FLOW_REASONS,
	GMAIL_HISTORY_DAYS,
	GmailFlowStart,
	GmailFlowStatus,
	MailboxPage,
	mailState,
} from "../../src/gmail-connection/gmail-records.ts";
import {
	ACCOUNT_STATES,
	CLEANUPS,
	MAIL_STATES,
	MODE_MEANINGS,
	PHASES,
	REASONS,
	REPLACED_CLEANUPS,
} from "../../src/gmail-connection/gmail-texts.ts";
import {
	accountPage,
	gmailFlow,
	id,
	mailbox,
	mailboxPage,
	mailRecord,
} from "../desktop/desktop-fixtures.ts";

type Published = components["schemas"];
type Fixed<Value> = { readonly [Key in keyof Value]: Fixed<Value[Key]> };

const hubFile = (path: string): string =>
	readFileSync(new URL(`../../../hub/${path}`, import.meta.url), "utf8");
const source = hubFile("src/channels/gmail/connection/flow-values.ts");
const { properties } = JSON.parse(hubFile("openapi.json")).components.schemas[
	"draftyak.native.GmailFlowStatus"
];
/** The values of one of the hub's own lists, read from its source. */
function listed(name: string): string[] {
	const list = new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const;`).exec(source)?.[1];
	return [...(list ?? "").matchAll(/"([a-z-]+)"/g)].map(([, value]) => value ?? "");
}

describe("the hub's lists and the words for them", () => {
	it.each([
		["GMAIL_FLOW_PHASES", GMAIL_FLOW_PHASES, properties.phase.enum, PHASES],
		["GMAIL_FLOW_REASONS", GMAIL_FLOW_REASONS, properties.reason.anyOf[0].enum, REASONS],
		["GMAIL_FLOW_CLEANUPS", GMAIL_FLOW_CLEANUPS, properties.cleanup.enum, CLEANUPS],
	])("has its own words for every value of %s", (name, values, published, texts) => {
		expect(listed(name).length).toBeGreaterThan(0);
		expect(values).toEqual(listed(name));
		expect(values).toEqual(published);
		expect(Object.keys(texts)).toEqual([...values]);
		const words = Object.values(texts);
		expect(words.every((text) => /^[A-Z].*[.]$/s.test(text))).toBe(true);
		expect(new Set(words).size).toBe(values.length);
	});

	it("speaks of the earlier app's permission after a success, and only when there was one", () => {
		expect(Object.keys(REPLACED_CLEANUPS)).toEqual(listed("GMAIL_FLOW_CLEANUPS"));
		const silent = Object.entries(REPLACED_CLEANUPS).filter(([, text]) => text === "");
		expect(silent.map(([value]) => value)).toEqual(["none", "kept"]);
	});

	it("has words for every state and mode of an account", () => {
		expect(Object.keys(ACCOUNT_STATES)).toEqual(AccountStatus.options);
		expect(Object.keys(MODE_MEANINGS)).toEqual(AccountMode.options);
	});

	it("takes the days of history the hub takes", () => {
		const range = /GMAIL_HISTORY_DAYS[^=]*= Object.freeze\(\{\s*min: (\d+),\s*max: (\d+),/;
		const [, min, max] = range.exec(source) ?? [];
		expect(GMAIL_HISTORY_DAYS).toEqual({ min: Number(min), max: Number(max), initial: 30 });
	});
});

it("types accounts and sign-ins as the hub's API description does", () => {
	expectTypeOf<Published["draftyak.native.AccountPage"]>().toExtend<AccountPage>();
	expectTypeOf<Fixed<MailboxPage>>().toEqualTypeOf<
		Fixed<Published["draftyak.native.MailboxPage"]>
	>();
	expectTypeOf<Fixed<GmailFlowStatus>>().toEqualTypeOf<
		Fixed<Published["draftyak.native.GmailFlowStatus"]>
	>();
	expectTypeOf<Published["draftyak.native.GmailFlowStart"]>().toExtend<GmailFlowStart>();
});

describe("account pages", () => {
	it("accepts mailboxes and chat workspaces, and a next position at the last one", () => {
		const { address: _, ...shared } = mailbox(51, { mode: "read_only" });
		const chat = { ...shared, channel: "chat", teamId: "T0DYTEST", selfUserId: "U0DYTEST" };
		const page = {
			accounts: [
				...accountPage([mailbox(50, { status: "credential_lost", deletionDeadline: 5 })]).accounts,
				{ account: chat, generation: 2 },
			],
			nextId: id(51),
		};
		expect(AccountPage.parse(page)).toEqual(page);
	});

	it.each<[string, unknown]>([
		["the same account twice", accountPage([mailbox(50), mailbox(50)])],
		["a next position that skips", accountPage([mailbox(50)], id(51))],
		["a next position without accounts", accountPage([], id(50))],
		["more than one hundred", accountPage(Array.from({ length: 101 }, (_, at) => mailbox(at)))],
		["a deadline while it works", accountPage([mailbox(50, { deletionDeadline: 5 })])],
		["no deadline once it is lost", accountPage([mailbox(50, { status: "credential_lost" })])],
		["an unknown state", accountPage([mailbox(50, { status: "dytest" as "active" })])],
		["more than the hub reports", { ...accountPage([]), token: "DYTEST-token" }],
	])("refuses %s", (_name, page) => {
		expect(AccountPage.safeParse(page).success).toBe(false);
	});
});

describe("how current a mailbox is", () => {
	const NOW = 1_750_000_000_000;
	const MINUTE = 60_000;

	it("accepts what the hub reports, and a next position at the last mailbox", () => {
		const page = mailboxPage(
			[
				mailRecord(50, { syncedAt: NOW }),
				mailRecord(51, { syncedAt: null, stopCode: "AUTH_REVOKED", generation: 3 }),
			],
			id(51),
		);
		expect(MailboxPage.parse(page)).toEqual(page);
	});

	it.each<[string, unknown]>([
		["the same mailbox twice", mailboxPage([mailRecord(50), mailRecord(50)])],
		["a next position that skips", mailboxPage([mailRecord(50)], id(51))],
		["a next position without mailboxes", mailboxPage([], id(50))],
		["more than fifty", mailboxPage(Array.from({ length: 51 }, (_, at) => mailRecord(at)))],
		["an unknown reason", mailboxPage([mailRecord(50, { stopCode: "DYTEST" as "TRANSIENT" })])],
		["a time before all times", mailboxPage([mailRecord(50, { syncedAt: -1 })])],
		["more than the hub reports", { ...mailboxPage([]), token: "DYTEST-token" }],
	])("refuses %s", (_name, page) => {
		expect(MailboxPage.safeParse(page).success).toBe(false);
	});

	it("calls a mailbox current only while the hub still asks and had everything just now", () => {
		const at = (syncedAt: number | null) => mailState(mailRecord(50, { syncedAt }), NOW);
		expect([NOW, NOW - 10 * MINUTE, NOW + 10 * MINUTE].map(at)).toEqual(Array(3).fill("current"));
		expect(at(NOW - 10 * MINUTE - 1)).toBe("behind");
		expect(at(NOW + 10 * MINUTE + 1)).toBe("unclear");
		expect(at(null)).toBe("first");
		expect(mailState(undefined, NOW)).toBe("unknown");
		for (const stopCode of PluginErrorCode.options)
			for (const syncedAt of [NOW, null])
				expect(mailState(mailRecord(50, { stopCode, syncedAt }), NOW)).toMatch(
					/^(?:refused|too-much|stopped)$/,
				);
	});

	it("has its own words for every state, and none that promises mail but for a current one", () => {
		const words = Object.entries(MAIL_STATES);
		expect(new Set(words.map(([, text]) => text)).size).toBe(words.length);
		expect(MAIL_STATES.current).toBe(ACCOUNT_STATES.active);
		for (const [state, text] of words) {
			expect(text).toMatch(/^(?:Connected|Not up to date).*[.]$/s);
			if (state !== "current") expect(text).toMatch(/up to date/);
		}
	});
});

describe("sign-ins", () => {
	const accepts = (value: unknown): boolean => GmailFlowStatus.safeParse(value).success;

	it("accepts each phase as the hub reports it", () => {
		for (const phase of GMAIL_FLOW_PHASES)
			expect(
				accepts(
					gmailFlow({
						phase,
						address: "dytest@example.invalid",
						clientId: "dytest.apps.example.invalid",
						reason: phase === "failed" ? "denied" : null,
					}),
				),
			).toBe(true);
		for (const reason of GMAIL_FLOW_REASONS)
			for (const cleanup of GMAIL_FLOW_CLEANUPS)
				expect(accepts(gmailFlow({ phase: "failed", reason, cleanup }))).toBe(true);
	});

	it("accepts a failure that the hub has not finished, and lets no other sign-in start", () => {
		expect(accepts(gmailFlow({ phase: "failed" }))).toBe(true);
		expect(blocksStart(gmailFlow({ phase: "failed" }))).toBe(true);
		expect(blocksStart(gmailFlow({ phase: "failed", reason: "device-changed" }))).toBe(false);
	});

	it.each<[string, object]>([
		["a phase it does not know", { phase: "approved" }],
		["a reason it does not know", { phase: "failed", reason: "dytest" }],
		["a reason while it runs", { reason: "denied" }],
		["a reason for a success", { phase: "connected", reason: "denied" }],
		["a clean-up while it runs", { phase: "exchanging", cleanup: "pending" }],
		["a review without a mailbox", { phase: "review" }],
		["an address with hidden characters", { address: "dytest\u202e@example.invalid" }],
		["another page's id", { id: "../status" }],
		["a code", { code: "DYTEST-code" }],
		["an address for the browser", { authorizationUrl: "https://dytest.example.invalid" }],
	])("refuses %s", (_name, changes) => {
		expect(accepts({ ...gmailFlow(), ...changes })).toBe(false);
	});

	it.each<[string, unknown, boolean]>([
		["a new mailbox", { mode: "full", disclosureVersion: 1, historyLimitDays: 7 }, true],
		[
			"a named one",
			{ mode: "read_only", disclosureVersion: 1, historyLimitDays: 90, alias: "dytest" },
			true,
		],
		["a known account", { mode: "full", disclosureVersion: 1, accountId: id(50) }, true],
		["too little history", { mode: "full", disclosureVersion: 1, historyLimitDays: 6 }, false],
		["too much history", { mode: "full", disclosureVersion: 1, historyLimitDays: 91 }, false],
		["no disclosure", { mode: "full", historyLimitDays: 30 }, false],
		[
			"history for a known account",
			{ mode: "full", disclosureVersion: 1, historyLimitDays: 30, accountId: id(50) },
			false,
		],
		[
			"a client secret",
			{ mode: "full", disclosureVersion: 1, historyLimitDays: 30, client: "DYTEST" },
			false,
		],
	])("asks for %s: %s", (_name, start, allowed) => {
		expect(GmailFlowStart.safeParse(start).success).toBe(allowed);
	});

	it("tells an answer to its question from any other one", () => {
		const fresh = { mode: "full", disclosureVersion: 1, historyLimitDays: 30 } as const;
		const again = { mode: "full", disclosureVersion: 1, accountId: id(50) } as const;
		const known = gmailFlow({ reconnect: true, accountId: id(50) });
		expect(answersStart(fresh, gmailFlow())).toBe(true);
		expect(answersStart({ ...fresh, alias: "gmail-1" }, gmailFlow())).toBe(true);
		expect(answersStart(again, known)).toBe(true);
		expect(answersStart({ ...again, accountId: id(51) }, known)).toBe(false);
		expect(answersStart(again, gmailFlow({ accountId: id(50) }))).toBe(false);
		expect(answersStart(fresh, known)).toBe(false);
		expect(answersStart({ ...fresh, alias: "dytest" }, gmailFlow())).toBe(false);
		for (const changes of [
			{ mode: "read_only" as const },
			{ disclosureVersion: 2 },
			{ historyLimitDays: 90 },
		])
			expect(answersStart(fresh, gmailFlow(changes))).toBe(false);
	});
});
