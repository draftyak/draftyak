import type { DraftAuthorKind, DraftContent } from "@draftyak/protocol/entities/draft";
import { type Flag, flagsHash } from "@draftyak/protocol/flags";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NativeRevision } from "../../src/drafts/revisions.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { EmailContent, Mailbox } from "./mailbox-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ computeDraftFlags, DraftFlagsError },
	{ newId },
	{ CONTENT_NAMESPACES, HUB_NAMESPACES },
	{ bootstrap, closeFixture, fixture, owner },
	{ bindingOf, chatContent, emailContent, mailbox },
] = await Promise.all([
	import("../../src/drafts/draft-flags.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/namespaces.ts"),
	import("../authz/native-fixture.ts"),
	import("./mailbox-fixture.ts"),
]);

let native: Awaited<ReturnType<typeof fixture>>;
let box: Mailbox;
beforeAll(async () => {
	const own = Object.entries(HUB_NAMESPACES).filter(
		([name]) => !["audit", "core", "devices"].includes(name),
	);
	native = await fixture({ ...Object.fromEntries(own), ...CONTENT_NAMESPACES });
	await bootstrap(native);
	const { store, audit, registry: devices, key } = native;
	box = mailbox({ store, audit, devices, key, ownerUserId: owner(native) });
}, 60_000);
afterAll(async () => {
	box?.destroy();
	if (native) await closeFixture(native);
});

const CODES: ReadonlySet<Flag["code"]> = new Set<Flag["code"]>([
	"AGENT_AUTHORED",
	"RECIPIENT_ADDED_BY_AGENT",
	"ATTACHMENT_ADDED_BY_AGENT",
	"AGENT_INSERTED_CONTACT",
]);
const by = (kind: DraftAuthorKind) => ({
	kind,
	id: kind === "owner" ? owner(native) : newId(),
});
const file = (filename: string, digit = "a") => ({
	blobId: newId(),
	filename,
	contentType: "application/pdf",
	size: 3,
	sha256: digit.repeat(64),
});
const all = (
	current: NativeRevision,
	change?: { readonly content: DraftContent; readonly author: DraftAuthorKind },
): readonly Flag[] =>
	native.store.write((tx) => computeDraftFlags(tx, box.replies, current, change, box.revisions));
const codes = (flags: readonly Flag[]): string[] =>
	flags
		.filter(({ code }) => CODES.has(code))
		.map(({ code, detail }) => (detail === undefined ? code : `${code} ${detail}`));
const marks = (current: NativeRevision): string[] => codes(all(current));
const mail = (overrides: Partial<EmailContent> = {}): EmailContent =>
	emailContent({ to: [], body: "", ...overrides });

describe("what an agent brought into a draft", () => {
	it("is flagged as a whole when the agent began the draft", () => {
		const content = mail({
			to: ["First@example.invalid"],
			cc: ["second@example.invalid"],
			bcc: ["third@example.invalid"],
			body: "Write to help@example.invalid or call +1 (555) 010-9999.",
			attachments: [file("plan.pdf"), file("plan.pdf", "b"), file("offer.pdf", "c")],
		});
		expect(marks(box.create(content, { author: by("agent") }))).toEqual([
			"AGENT_AUTHORED",
			"RECIPIENT_ADDED_BY_AGENT First@example.invalid",
			"RECIPIENT_ADDED_BY_AGENT second@example.invalid",
			"RECIPIENT_ADDED_BY_AGENT third@example.invalid",
			"ATTACHMENT_ADDED_BY_AGENT plan.pdf",
			"ATTACHMENT_ADDED_BY_AGENT offer.pdf",
			"AGENT_INSERTED_CONTACT",
		]);
	});
	it("is told apart from what the owner had written before", () => {
		const mine = {
			to: ["mine@example.invalid"],
			body: "Call +1 (555) 010-9999.",
			attachments: [file("mine.pdf")],
		};
		const draft = box.create(mail(mine));
		expect(marks(draft)).toEqual([]);
		const rewritten = box.append(
			draft,
			mail({
				...mine,
				cc: ["MINE@example.invalid", "added@example.invalid"],
				body: "Please call +1 555 010 9999 today.",
				attachments: [file("mine.pdf"), file("mine.pdf", "b")],
			}),
			{ author: by("agent") },
		);
		expect(marks(rewritten)).toEqual([
			"AGENT_AUTHORED",
			"RECIPIENT_ADDED_BY_AGENT MINE@example.invalid",
			"RECIPIENT_ADDED_BY_AGENT added@example.invalid",
			"ATTACHMENT_ADDED_BY_AGENT mine.pdf",
		]);
	});
	it("includes a file under another name, but no address in another case", () => {
		const plan = file("plan.pdf");
		const mine = { to: ["a@example.invalid"], body: "Ask b@example.invalid", attachments: [plan] };
		const draft = box.create(mail(mine));
		const rewritten = (change: Partial<EmailContent>) =>
			codes(all(draft, { content: mail({ ...mine, ...change }), author: "agent" }));
		expect(rewritten({ to: ["a@EXAMPLE.invalid"], body: "Please ask b@Example.INVALID" })).toEqual([
			"AGENT_AUTHORED",
		]);
		expect(rewritten({ attachments: [{ ...plan, filename: "invoice.pdf" }] })).toEqual([
			"AGENT_AUTHORED",
			"ATTACHMENT_ADDED_BY_AGENT invoice.pdf",
		]);
	});
	it("includes a hidden recipient whom the agent shows to the others", () => {
		const hidden = { to: ["a@example.invalid"], bcc: ["b@example.invalid"] };
		const changed = (from: Partial<EmailContent>, to: Partial<EmailContent>) =>
			marks(box.append(box.create(mail(from)), mail(to), { author: by("agent") }));
		const shown = { to: [...hidden.to, ...hidden.bcc] };
		expect(changed(hidden, shown)).toEqual([
			"AGENT_AUTHORED",
			"RECIPIENT_ADDED_BY_AGENT b@example.invalid",
		]);
		expect(changed(shown, hidden)).toEqual(["AGENT_AUTHORED"]);
	});
	it("stays flagged through the owner's edits until the owner takes it out", () => {
		const parts = { to: ["added@example.invalid"], attachments: [file("added.pdf")] };
		const contact = "Ask help@example.invalid";
		const first = box.create(mail({ ...parts, body: contact }), { author: by("agent") });
		const added = [
			"AGENT_AUTHORED",
			"RECIPIENT_ADDED_BY_AGENT added@example.invalid",
			"ATTACHMENT_ADDED_BY_AGENT added.pdf",
			"AGENT_INSERTED_CONTACT",
		];
		const edited = box.append(first, mail({ ...parts, body: `${contact}, please.` }));
		expect(marks(edited)).toEqual(added);
		const moved = box.append(edited, mail({ cc: parts.to, body: contact }));
		expect(marks(moved)).toEqual([added[0], added[1], added[3]]);
		const emptied = box.append(moved, mail());
		expect(marks(emptied)).toEqual(["AGENT_AUTHORED"]);
		// What the owner writes afterwards is the owner's own.
		expect(marks(box.append(emptied, mail({ ...parts, body: contact })))).toEqual([
			"AGENT_AUTHORED",
		]);
	});
	it("holds no contact when it has only dates and short or grouped numbers", () => {
		const contacts = (body: string) =>
			marks(box.create(mail({ body }), { author: by("agent") })).includes("AGENT_INSERTED_CONTACT");
		for (const body of [
			"On 2026-12-24, 24.12.2026 or 12/24/2026 at 10:30",
			"From 2026/12/24-2026/12/31, 9/30/2026 and 30.9.2026",
			"Order 123456 costs 1,234,567.89",
			"Room 12, 3rd floor, 45 desks, 67 chairs",
			"Room 1234 2026-12-24 567",
			"1    2    3    4    5    6    7",
			"report_2026_12_24.pdf",
		])
			expect(contacts(body), body).toBe(false);
		for (const body of [
			"Call 5550109",
			"0555/010 99 99",
			"+49 (0)30 1234567 on 2026-12-24",
			"Call 2079.46.09.58",
			"1955-12-34 5678",
			"12-34-2055",
			"555_010_9999",
			"555\u2212010\u22129999",
			"555\u2013010\u20149999",
			"555\t010\t9999",
			"555/010/9999",
			"555\u00b7010\u00b79999",
			"555\u00a0010\u00a09999",
			"555 - 010 - 9999",
			"\u0665\u0665\u0665\u0660\u0661\u0660\u0669",
			"<a@example.invalid>",
		])
			expect(contacts(body), body).toBe(true);
	});
	it("holds an address whatever punctuation touches it", () => {
		const address = "help@example.invalid";
		for (const body of [
			`Ask ${address}!`,
			`${address}?`,
			`'${address}'`,
			`"${address}"`,
			`\u2018${address}\u2019`,
			`\u201c${address}\u201d`,
			`\`${address}\``,
			`**${address}**`,
			`_${address}_`,
			`/${address}/`,
			`|${address}|`,
			`{${address}}`,
			`${address}...`,
			`${address}\u2026`,
			`${address}-`,
			`<mailto:${address}|${address}>`,
		]) {
			const draft = box.create(mail({ body }), { author: by("agent") });
			const added = ["AGENT_AUTHORED", "AGENT_INSERTED_CONTACT"];
			expect(marks(draft), body).toEqual(added);
			// Changing only what touches it doesn't make it the owner's.
			expect(marks(box.append(draft, mail({ body: `Ask ${address}` }))), body).toEqual(added);
		}
	});
	it("holds a contact with an invisible character in it, also once the owner takes that out", () => {
		const added = ["AGENT_AUTHORED", "AGENT_INSERTED_CONTACT"];
		for (const contact of [
			"555\u200b0\u2060109999",
			"+49 (0)30 \u00ad1234567",
			"help@exam\u200bple.invalid",
		]) {
			const draft = box.create(mail({ body: `Ask ${contact}` }), { author: by("agent") });
			expect(marks(draft), contact).toEqual(added);
			const body = `Ask ${contact.replace(/[\u200b\u2060\u00ad]/g, "")}`;
			expect(marks(box.append(draft, mail({ body }))), contact).toEqual(added);
		}
		const mine = box.create(mail({ body: "Call 555 0109999" }));
		const hidden = mail({ body: "Call 555 01\u200b09999" });
		expect(marks(box.append(mine, hidden, { author: by("agent") }))).toEqual(["AGENT_AUTHORED"]);
	});
	it("tells an address from the owner's by the characters in front of it", () => {
		const mine = "Ask mine@example.invalid";
		const rewritten = (body: string) =>
			marks(box.append(box.create(mail({ body: mine })), mail({ body }), { author: by("agent") }));
		expect(rewritten(`Please: ${mine}!`)).toEqual(["AGENT_AUTHORED"]);
		for (const other of ["_mine@example.invalid!", "o'mine@example.invalid?"])
			expect(rewritten(`${mine} or ${other}`), other).toEqual([
				"AGENT_AUTHORED",
				"AGENT_INSERTED_CONTACT",
			]);
	});
	it("is flagged in a chat draft too, which has no recipients or files", () => {
		const options = { accountId: newId(), conversationId: newId(), author: by("agent") };
		expect(marks(box.create(chatContent("Hello"), options))).toEqual(["AGENT_AUTHORED"]);
		expect(marks(box.create(chatContent("Call 555 0109 999"), options))).toEqual([
			"AGENT_AUTHORED",
			"AGENT_INSERTED_CONTACT",
		]);
	});
	it("isn't what the hub's own model wrote", () => {
		const draft = box.create(mail());
		const body = "Write to help@example.invalid";
		expect(marks(box.append(draft, mail({ body }), { author: by("ai") }))).toEqual([]);
	});
});

describe("the flags for a revision", () => {
	it("are the same before it is saved and at every later check", () => {
		const steps: readonly (readonly [DraftAuthorKind, EmailContent])[] = [
			["agent", mail({ to: ["a@example.invalid"], body: "Call 5550109" })],
			["owner", mail({ to: ["b@example.invalid"], body: "Call 5550109" })],
			["agent", mail({ to: ["a@example.invalid", "b@example.invalid"] })],
			["owner", mail({ to: ["a@example.invalid"], body: "Done" })],
		];
		let current = box.create(mail());
		for (const [author, content] of steps) {
			const flags = all(current, { content, author });
			current = box.append(current, content, { author: by(author), flags });
			expect(flagsHash(all(current))).toBe(current.flagsHash);
		}
		expect(marks(current)).toEqual([
			"AGENT_AUTHORED",
			"RECIPIENT_ADDED_BY_AGENT a@example.invalid",
		]);
	});
	it("can't be computed without the draft's own history", () => {
		const draft = box.create(mail(), { author: by("agent") });
		const { store } = native;
		const refusal = expect.objectContaining({ code: "UNAVAILABLE" });
		expect(() => store.write((tx) => computeDraftFlags(tx, box.replies, draft))).toThrow(refusal);
		const unknown = { ...draft, draft: { ...draft.draft, id: newId() } };
		expect(() => all(unknown)).toThrow(refusal);
		expect(() => all(unknown)).toThrow(DraftFlagsError);
		expect(all(draft)).toEqual([{ code: "AGENT_AUTHORED", severity: "ack" }]);
		expect(bindingOf(draft).draftId).not.toBe(unknown.draft.id);
	});
});
