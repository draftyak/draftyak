import { parseMail } from "@draftyak/content";
import type { Contact } from "@draftyak/protocol/entities/contact";
import { RoutingDestination } from "@draftyak/protocol/entities/routing";
import { describe, expect, it, vi } from "vitest";
import {
	AUTOMATIC_DRAFT_CAP,
	AUTOMATIC_DRAFT_CAP_WINDOW_MS,
	type AutomaticDraftFacts,
	type AutomaticDraftMail,
	type AutomaticDraftRefusal,
	decideAutomaticDraft,
} from "../../src/ai/triggers.ts";

type Header = readonly [name: string, value: string];

const ACCOUNT = "01JC0000000000000000000001";
const OWNER = "dytest-owner@example.test";
const DOMAIN = "contact.example.test";
const SENDER = `dytest-friend@${DOMAIN}`;
const NOW = 1_800_000_000_000;
const PASS: Header = ["Authentication-Results", `mx.google.com; dmarc=pass header.from=${DOMAIN}`];
const FROM: Header = ["From", `DYTEST Friend <${SENDER}>`];
const TO: Header = ["To", OWNER];

/** Facts as the hub's own parser reads them from a raw message. */
async function received(...headers: readonly Header[]): Promise<AutomaticDraftMail> {
	const raw = `${headers.map((header) => header.join(": ")).join("\r\n")}\r\n\r\nDYTEST body`;
	const { direction, auth, from, replyTo, to } = await parseMail(Buffer.from(raw), {
		provider: "gmail",
		ownerAddresses: [OWNER],
	});
	const block = headers.map(([name, value]) => ({ key: name.toLowerCase(), value }));
	return { direction, auth, from, replyTo, to, headers: block };
}

const contact = (address: string = SENDER, change: Partial<Contact> = {}): Contact => ({
	accountId: ACCOUNT,
	addressNorm: { untrusted: true, text: address },
	name: null,
	known: true,
	lastActivityAt: NOW - 86_400_000,
	...change,
});

async function eligible(): Promise<AutomaticDraftFacts> {
	return {
		accountId: ACCOUNT,
		ownerAddress: OWNER,
		optedIn: true,
		gmailConsent: true,
		destination: "local",
		thread: [await received(PASS, FROM, TO)],
		contact: contact(),
		recentDraftsAt: [],
		now: NOW,
	};
}

const decide = async (change: Partial<AutomaticDraftFacts> = {}) =>
	decideAutomaticDraft({ ...(await eligible()), ...change });
const mail = async (...headers: readonly Header[]) =>
	decide({ thread: [await received(...headers)] });
const refused = (reason: AutomaticDraftRefusal) => ({ allowed: false, reason });

describe("what the owner allowed", () => {
	it.each(["local", "cloud-no-train"] as const)(
		"drafts automatically on %s when every condition holds",
		async (destination) => {
			expect(await decide({ destination })).toEqual({ allowed: true });
		},
	);

	it.each([
		...RoutingDestination.options.filter((name) => name !== "local" && name !== "cloud-no-train"),
		"DYTEST-later-destination" as RoutingDestination,
	])("leaves %s to drafts the owner asks for", async (destination) => {
		expect(await decide({ destination })).toEqual(refused("destination-refused"));
	});

	it.each([false, null, undefined, 1, "true"])(
		"stays off while the account's opt-in reads %s",
		async (value) => {
			expect(await decide({ optedIn: value as boolean })).toEqual(refused("automatic-off"));
		},
	);

	it.each(["local", "cloud-no-train"] as const)(
		"needs the separate Gmail consent on %s too",
		async (destination) => {
			for (const value of [false, null, undefined, 1, "true"])
				expect(await decide({ destination, gmailConsent: value as boolean })).toEqual(
					refused("gmail-consent-missing"),
				);
		},
	);
});

describe("who wrote to whom", () => {
	it.each<readonly [string, readonly Header[]]>([
		[
			"a copy",
			[
				["To", `dytest-other@${DOMAIN}`],
				["Cc", OWNER],
			],
		],
		[
			"a blind copy",
			[
				["To", `dytest-other@${DOMAIN}`],
				["Bcc", OWNER],
			],
		],
		["undisclosed recipients", [["To", "undisclosed-recipients:;"]]],
		["another mailbox of the domain", [["To", `x-${OWNER}`]]],
	])("refuses mail that reached the owner as %s", async (_name, to) => {
		expect(await mail(PASS, FROM, ...to)).toEqual(refused("not-direct"));
	});

	it.each<readonly [string, readonly string[]]>([
		["no result", []],
		["a failed result", [`mx.google.com; dmarc=fail header.from=${DOMAIN}`]],
		["another domain's pass", ["mx.google.com; dmarc=pass header.from=other.example.test"]],
		["a pass from another service", [`mx.example.test; dmarc=pass header.from=${DOMAIN}`]],
		[
			"a forged pass below the provider's own result",
			[`mx.google.com; dmarc=fail header.from=${DOMAIN}`, PASS[1]],
		],
	])("refuses a sender with %s", async (_name, results) => {
		const headers = results.map((value): Header => [PASS[0], value]);
		expect(await mail(...headers, FROM, TO)).toEqual(refused("dmarc-not-passed"));
	});

	it("refuses a sender result that contradicts itself or the message", async () => {
		const read = await received(PASS, FROM, TO);
		for (const auth of [
			{ ...read.auth, dmarc: "fail" as const },
			{ ...read.auth, reason: "untrusted-authserv" as const },
			{ dmarc: "pass" as const, reason: "verified" as const },
			{ ...read.auth, verifiedSender: `dytest-other@${DOMAIN}` },
		])
			expect(await decide({ thread: [{ ...read, auth }] })).toEqual(refused("dmarc-not-passed"));
	});

	it.each<readonly [string, Contact | null]>([
		["has no row", null],
		["never got mail from the owner", contact(SENDER, { known: false })],
		[
			"is known to another account only",
			contact(SENDER, { accountId: `${ACCOUNT.slice(0, -1)}2` }),
		],
		["is somebody else", contact(`dytest-other@${DOMAIN}`)],
	])("refuses a sender whose contact %s", async (_name, row) => {
		expect(await decide({ contact: row })).toEqual(refused("unknown-contact"));
	});

	it("doesn't let a stranger borrow a known contact through Reply-To", async () => {
		const stranger: Header = ["From", `DYTEST Friend <dytest-stranger@${DOMAIN}>`];
		expect(await mail(PASS, stranger, TO, ["Reply-To", SENDER])).toEqual(
			refused("unknown-contact"),
		);
	});

	it("never answers the owner's own mail", async () => {
		const note = await received(
			[PASS[0], "mx.google.com; dmarc=pass header.from=example.test"],
			["From", OWNER],
			TO,
		);
		expect(note.auth.dmarc).toBe("pass");
		expect(await decide({ thread: [note], contact: contact(OWNER) })).toEqual(refused("own-mail"));
		const [first] = (await eligible()).thread;
		const sent = { ...(first as AutomaticDraftMail), direction: "outbound" as const };
		expect(await decide({ thread: [first as AutomaticDraftMail, sent] })).toEqual(
			refused("own-mail"),
		);
	});
});

describe("bulk, list and no-reply threads", () => {
	it.each<readonly [string, string, AutomaticDraftRefusal]>([
		["List-Id", "<dytest.lists.example.test>", "mailing-list"],
		["LIST-UNSUBSCRIBE", "<https://lists.example.test/leave>", "mailing-list"],
		["List-Post", "NO", "mailing-list"],
		["Precedence", "bulk", "bulk-mail"],
		["Precedence", "first-class", "bulk-mail"],
		["Auto-Submitted", "auto-replied", "automated-mail"],
		["Auto-Submitted", "", "automated-mail"],
		["Reply-To", "noreply", "no-reply"],
		["Reply-To", "no-reply@localhost", "no-reply"],
	])("refuses a known contact's mail with %s: %s", async (name, value, reason) => {
		expect(await mail(PASS, FROM, TO, [name, value])).toEqual(refused(reason));
	});

	it("reads Auto-Submitted: no as written by a person, unless another one disagrees", async () => {
		const no: Header = ["Auto-Submitted", " No "];
		expect(await mail(PASS, FROM, TO, no)).toEqual({ allowed: true });
		expect(await mail(PASS, FROM, TO, ["Auto-Submitted", "auto-replied"], no)).toEqual(
			refused("automated-mail"),
		);
	});

	it.each(["no-reply", "NoReply+4711", "do_not.reply", "billing-noreply", "mailer-daemon"])(
		"refuses mail from %s, even as a known contact",
		async (local) => {
			const address = `${local}@${DOMAIN}`;
			const thread = [await received(PASS, ["From", address], TO)];
			expect(await decide({ thread, contact: contact(address) })).toEqual(refused("no-reply"));
			expect(await mail(PASS, FROM, TO, ["Reply-To", address])).toEqual(refused("no-reply"));
		},
	);

	it.each(["noreen", "reply-team", "dytest.replies"])("still answers %s", async (local) => {
		const address = `${local}@${DOMAIN}`;
		const thread = [await received(PASS, ["From", address], TO)];
		expect(await decide({ thread, contact: contact(address) })).toEqual({ allowed: true });
	});

	it("looks at the whole thread, apart from the owner's own messages", async () => {
		const direct = await received(PASS, FROM, TO);
		const list = await received(FROM, TO, ["List-Id", "<dytest.lists.example.test>"]);
		expect(await decide({ thread: [list, direct] })).toEqual(refused("mailing-list"));
		const sent = { ...direct, direction: "outbound" as const, headers: [] };
		expect(await decide({ thread: [direct, sent, direct] })).toEqual({ allowed: true });
	});
});

describe("the account's rate cap", () => {
	const drafts = (count: number, at: number) => Array.from({ length: count }, () => at);

	it("allows the last place and refuses the next draft", async () => {
		expect(await decide({ recentDraftsAt: drafts(AUTOMATIC_DRAFT_CAP - 1, NOW) })).toEqual({
			allowed: true,
		});
		expect(await decide({ recentDraftsAt: drafts(AUTOMATIC_DRAFT_CAP, NOW) })).toEqual(
			refused("rate-limited"),
		);
	});

	it("frees a place once a draft is a whole window old", async () => {
		const oldest = NOW - AUTOMATIC_DRAFT_CAP_WINDOW_MS;
		const others = drafts(AUTOMATIC_DRAFT_CAP - 1, NOW);
		expect(await decide({ recentDraftsAt: [oldest + 1, ...others] })).toEqual(
			refused("rate-limited"),
		);
		expect(await decide({ recentDraftsAt: [oldest, ...others] })).toEqual({ allowed: true });
	});

	it("still counts earlier drafts after the clock was set back", async () => {
		expect(await decide({ recentDraftsAt: drafts(AUTOMATIC_DRAFT_CAP, NOW + 1) })).toEqual(
			refused("rate-limited"),
		);
	});

	it("depends on the stored drafts only, so a restart neither lifts nor fills the cap", async () => {
		for (let turn = 0; turn <= AUTOMATIC_DRAFT_CAP; turn++)
			expect(await decide()).toEqual({ allowed: true });
		vi.resetModules();
		const restarted = await import("../../src/ai/triggers.ts");
		const full = { ...(await eligible()), recentDraftsAt: drafts(AUTOMATIC_DRAFT_CAP, NOW) };
		expect(restarted.decideAutomaticDraft(full)).toEqual(refused("rate-limited"));
	});
});

describe("facts that are missing or unreadable", () => {
	it("refuses when any single fact is missing", async () => {
		const facts = await eligible();
		for (const key of Object.keys(facts)) {
			const { [key as keyof AutomaticDraftFacts]: _missing, ...rest } = facts;
			expect(decideAutomaticDraft(rest as AutomaticDraftFacts), key).toEqual(
				refused("facts-unavailable"),
			);
		}
		expect(decideAutomaticDraft(null as never)).toEqual(refused("facts-unavailable"));
	});

	it.each<readonly [string, Partial<Record<keyof AutomaticDraftFacts, unknown>>]>([
		["an empty thread", { thread: [] }],
		["an unreadable account", { accountId: "DYTEST" }],
		["an unreadable owner address", { ownerAddress: "" }],
		["an unreadable contact", { contact: { known: true } }],
		["an unreadable clock", { now: Number.NaN }],
		["an unreadable draft time", { recentDraftsAt: [Number.NaN] }],
		["a gap in the draft times", { recentDraftsAt: new Array(1) }],
	])("refuses %s", async (_name, change) => {
		expect(await decide(change as Partial<AutomaticDraftFacts>)).toEqual(
			refused("facts-unavailable"),
		);
	});

	it("doesn't take a cut header block for mail without list headers", async () => {
		const read = await received(PASS, FROM, TO);
		const gap = Object.assign([...read.headers], { length: read.headers.length + 1 });
		for (const headers of [[], read.headers.filter(({ key }) => key !== "from"), gap])
			expect(await decide({ thread: [{ ...read, headers }] })).toEqual(
				refused("facts-unavailable"),
			);
	});

	it("takes no message text into the decision", async () => {
		const read = await received(PASS, FROM, TO);
		const withBody = { ...read, body: "DYTEST body" };
		expect(await decide({ thread: [withBody] })).toEqual(refused("facts-unavailable"));
	});
});
