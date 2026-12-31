import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "../outbox/claim-fixture.ts";
import type { GmailHub as Gmail, Intercept } from "./send-fixture.ts";

requireLoopbackNetworkGuard();
const { answer, FRIEND, GmailHub, isReadBack, isSearch, isSend, refuse } = await import(
	"./send-fixture.ts"
);
const { MINUTE, SECOND } = await import("../lifecycle/send-path-fixture.ts");
const { attach, renewToken } = await import("../outbox/claim-port-fixture.ts");
const { GMAIL_UNITS, GMAIL_UNITS_PER_MINUTE, GmailUnitBudget } = await import(
	"../../src/channels/gmail/quota.ts"
);
const { GMAIL_INDEX_DELAY_MS, GMAIL_SECOND_LOOK_MS } = await import(
	"../../src/channels/gmail/look-rules.ts"
);
const { createGmailSender } = await import("../../src/channels/gmail/send.ts");
const { GmailSends } = await import("../../src/channels/gmail/sent-evidence.ts");

const HOUR = 60 * MINUTE;
/** By then the hub knows that a send isn't in the mailbox. */
const LOOKED = GMAIL_INDEX_DELAY_MS + GMAIL_SECOND_LOOK_MS + MINUTE;
let gmail: Gmail;
beforeEach(async () => {
	gmail = await GmailHub.open();
});
afterEach(async () => {
	await gmail.close();
});

const paths = (): string[] => gmail.wire.map(({ method, path }) => `${method} ${path}`);
/** Gmail takes the message, and the hub never hears its answer. */
const loseAnswer: Intercept = async (request, _response, socket) => {
	if (!isSend(request)) return false;
	if (!(await gmail.deliver(request)).ok) throw new Error("DYTEST mail not taken");
	socket.destroy();
	return true;
};
function setMode({ binding }: ApprovedItem, mode: "full" | "read_only"): void {
	gmail.hub.f.replaceAccount(binding.accountId, (account) => ({ ...account, mode }));
}
const expectSent = (item: ApprovedItem): void => {
	expect(gmail.hub.state(item)).toEqual({ state: "SENT", reason: null });
	expect(gmail.draft(item)).toEqual({ state: "sent", locked: false });
	expect(gmail.attempt(item)?.state).toBe("SENT");
	expect(gmail.sends()).toHaveLength(1);
};
const expectOpen = (item: ApprovedItem, state: string, reason: string | null): void => {
	expect(gmail.hub.state(item)).toEqual({ state, reason });
	expect(gmail.draft(item)).toEqual({ state: "open", locked: false });
};
const expectUnknown = (item: ApprovedItem): void => {
	expect(gmail.hub.state(item)).toEqual({ state: "UNKNOWN", reason: null });
	expect(gmail.draft(item).locked).toBe(true);
};

describe("an approved email", () => {
	it.each(["now", "at"] as const)(
		"arrives once, byte for byte, with its receipt: %s",
		async (kind) => {
			const item = await gmail.approve(kind),
				run = await gmail.start();
			await gmail.passDue(item);
			expectSent(item);
			const attempt = gmail.attempt(item),
				[request] = gmail.sends();
			expect(request?.body.equals(attempt?.body ?? new Uint8Array())).toBe(true);
			expect(Buffer.from(gmail.sent().raw).toString()).toContain(`To: ${FRIEND}`);
			expect(attempt?.receipt).toMatchObject({
				message: { providerId: "sent_1", threadId: "sent_1", labelIds: ["SENT"] },
			});
			expect(gmail.kept(item)).toMatchObject({ namedId: "sent_1", ended: null });
			expect(paths()).toEqual([
				// Before a scheduled send: whose mailbox this is, once ahead of time and once at the end.
				...(kind === "at" ? Array(2).fill("GET /profile") : []),
				"POST /messages/send?uploadType=multipart",
				"GET /messages/sent_1?format=metadata",
			]);
			expect(run.errors).toEqual([]);

			await gmail.stop(run);
			await gmail.start();
			await gmail.pass(5 * MINUTE, 5 * SECOND);
			expectSent(item);
		},
	);

	it("arrives with its files", async () => {
		const bytes = Buffer.from("DYTEST notes\n"),
			item = await gmail.approve("now", {
				prepare: (candidate) =>
					attach(gmail.hub.port, candidate, [
						{ filename: "notes.txt", contentType: "text/plain", bytes },
					]),
			});
		await gmail.start();
		await gmail.passDue(item);
		expectSent(item);
		const raw = Buffer.from(gmail.sent().raw).toString();
		expect(raw).toContain("notes.txt");
		expect(raw).toContain(bytes.toString("base64"));
	});

	it("doesn't leave when the hub couldn't recognise it in the mailbox any more", async () => {
		const item = await gmail.approve();
		gmail.hub.alter(
			"CREATE TRIGGER dytest_changed AFTER INSERT ON native_gmail_sends BEGIN UPDATE native_gmail_sends SET claimed_at=claimed_at+1; END",
		);
		await gmail.start();
		await gmail.passDue(item);
		expectOpen(item, "NEEDS_REAPPROVAL", "policy");
		expect(gmail.wire).toEqual([]);
	});

	it("waits until the account has Gmail units again", async () => {
		const item = await gmail.approve(),
			units = new GmailUnitBudget(gmail.hub.clock);
		// Enough for the request itself, but not for the read-back after it.
		units.reserve(item.binding.accountId, "claim", GMAIL_UNITS_PER_MINUTE - GMAIL_UNITS.send);
		await gmail.start({
			email: (parts) => {
				const sends = new GmailSends(parts);
				return {
					sender: createGmailSender({ ...parts, sends, units, isAllowed: () => true }),
					hooks: { preclaim: () => Promise.reject(new Error("DYTEST not scheduled")) },
					issue: (tx, issue) => sends.issue(tx, issue),
					close: () => sends.destroy(),
				};
			},
		});
		await gmail.passDue(item);
		expect(gmail.attempt(item)?.state).toBe("ISSUED");
		expect(gmail.wire).toEqual([]);
		await gmail.pass(MINUTE);
		expectSent(item);
	});
});

describe("Gmail's answer", () => {
	it.each([
		[400, "invalidArgument"],
		[401, "authError"],
		[403, "insufficientPermissions"],
		[404, "notFound"],
		[413, "uploadTooLarge"],
	] as const)("ends the item as failed when it refuses the message: %i", async (status, reason) => {
		const item = await gmail.approve();
		gmail.intercept = (request, response) => isSend(request) && refuse(response, status, reason);
		await gmail.start();
		await gmail.passDue(item);
		expectOpen(item, "FAILED", null);
		await gmail.pass(5 * MINUTE, 5 * SECOND);
		expect(gmail.sends()).toHaveLength(1);
		expect(gmail.wire.some(isSearch)).toBe(false);
	});

	it.each([
		["a wait of an hour", 429, "rateLimitExceeded", 3_600],
		["a wait of a second", 429, "rateLimitExceeded", 1],
		["a daily limit", 403, "dailyLimitExceeded", undefined],
	] as const)(
		"asks the owner again after %s, and never sends later by itself",
		async (_name, status, reason, retryAfter) => {
			const item = await gmail.approve();
			gmail.intercept = (request, response) => {
				if (!isSend(request)) return false;
				if (retryAfter !== undefined) response.setHeader("retry-after", String(retryAfter));
				return refuse(response, status, reason);
			};
			await gmail.start();
			await gmail.passDue(item);
			expectOpen(item, "NEEDS_REAPPROVAL", "missed");
			expect(gmail.attempt(item)?.state).toBe("EXPIRED");
			gmail.intercept = undefined;
			await gmail.pass(70 * MINUTE, 15 * SECOND);
			expect(gmail.sends()).toHaveLength(1);
			expectOpen(item, "NEEDS_REAPPROVAL", "missed");
		},
	);

	it.each([408, 409, 422, 499, 500, 503])(
		"leaves the end open when it proves nothing: %i",
		async (status) => {
			const item = await gmail.approve();
			gmail.intercept = (request, response) =>
				isSend(request) && refuse(response, status, "backendError");
			await gmail.start();
			await gmail.passDue(item);
			expectUnknown(item);
			await gmail.pass(LOOKED, 5 * SECOND);
			expectOpen(item, "NEEDS_REAPPROVAL", "not_found");
			expect(gmail.sends()).toHaveLength(1);
		},
	);

	it.each([[[]], [["SENT", "DRAFT"]], [["SENT", "SCHEDULED"]]])(
		"counts as sent only once its message is sent mail, not with the labels %j",
		async (labelIds) => {
			const item = await gmail.approve();
			let ready = false;
			gmail.intercept = async (request, response) => {
				if (ready || !isReadBack(request)) return false;
				const given = await (await gmail.deliver(request)).json();
				return answer(response, 200, { ...given, labelIds });
			};
			await gmail.start();
			await gmail.passDue(item);
			expectUnknown(item);
			expect(gmail.kept(item)).toMatchObject({ namedId: "sent_1", ended: null });
			ready = true;
			await gmail.pass(LOOKED, 5 * SECOND);
			expectSent(item);
		},
	);

	it("leaves the end open when it names no message", async () => {
		const item = await gmail.approve();
		gmail.intercept = async (request, response) =>
			isSend(request) && (await gmail.deliver(request)).ok && answer(response, 200, {});
		await gmail.start();
		await gmail.pass(item.notBefore - gmail.hub.clock.wall + 2 * SECOND);
		expect(gmail.kept(item)).toMatchObject({ namedId: null });
		await gmail.pass(MINUTE);
		expectSent(item);
	});
});

describe("a hub that stops on the way", () => {
	it.each(["ISSUED", "REDEEMED"] as const)(
		"asks for a new approval when nothing had left: %s",
		async (step) => {
			const item = await gmail.approve();
			await gmail.leave(item, step);
			await gmail.start({ session: await gmail.hub.reopen() });
			await gmail.pass(5 * MINUTE, 5 * SECOND);
			expectOpen(item, "NEEDS_REAPPROVAL", "policy");
			expect(gmail.wire).toEqual([]);
		},
	);

	/** The hub is killed during the request, and Gmail gets it all the same. */
	async function arrive(item: ApprovedItem): Promise<void> {
		await gmail.leave(item, "SENDING");
		await gmail.deliver({
			method: "POST",
			url: "/upload/gmail/v1/users/me/messages/send?uploadType=multipart",
			path: "",
			contentType: String(
				/multipart[^"]*"[^"]*"/.exec(gmail.attempt(item)?.contentType ?? "")?.[0],
			),
			body: Buffer.from(gmail.attempt(item)?.body ?? []),
		});
	}

	it("looks for a request that may have left, and asks again when it isn't there", async () => {
		const item = await gmail.approve();
		await gmail.leave(item, "SENDING");
		await gmail.start({ session: await gmail.hub.reopen() });
		await gmail.pass(LOOKED, 5 * SECOND);
		expectOpen(item, "NEEDS_REAPPROVAL", "not_found");
		expect(gmail.sends()).toEqual([]);
	});

	it.each<[string, () => void]>([
		["its message is among the sent mail", () => {}],
		[
			"the owner has put its message into the bin",
			() => gmail.fake.setLabels("sent_1", ["SENT", "TRASH"]),
		],
		[
			"Gmail answers the first search with 404",
			() => {
				let isFirst = true;
				gmail.intercept = (request, response) => {
					if (!isFirst || !isSearch(request)) return false;
					isFirst = false;
					return answer(response, 404);
				};
			},
		],
	])("finds the message an hour later when %s", async (_name, change) => {
		const item = await gmail.approve();
		await arrive(item);
		change();
		gmail.hub.clock.advance(HOUR);
		await gmail.start({ session: await gmail.hub.reopen() });
		await gmail.pass(LOOKED, 5 * SECOND);
		expect(gmail.hub.state(item)).toEqual({ state: "SENT", reason: null });
		expect(gmail.draft(item)).toEqual({ state: "sent", locked: false });
		expect(gmail.sends()).toEqual([]);
		expect(() => gmail.sent(2)).toThrow();
	});

	it.each([
		["its request is open", isSend],
		["its read-back is open", isReadBack],
	] as const)("finds the message after the next start when %s", async (_name, isHeld) => {
		const item = await gmail.approve();
		gmail.intercept = async (request, _response, socket) => {
			if (!isHeld(request)) return false;
			if (isSend(request)) await gmail.deliver(request);
			return gmail.hold(socket);
		};
		const run = await gmail.start();
		await gmail.passDue(item);
		expect(gmail.hub.state(item).state).toBe("SENDING");
		await gmail.stop(run);
		expectUnknown(item);
		expect(gmail.kept(item)?.namedId).toBe(isHeld === isSend ? null : "sent_1");

		gmail.intercept = undefined;
		await gmail.start();
		await gmail.pass(MINUTE);
		expectSent(item);
	});

	it("leaves a comparison that was under way to the next start", async () => {
		const item = await gmail.approve();
		gmail.intercept = async (request, response, socket) =>
			isSearch(request) ? gmail.hold(socket) : loseAnswer(request, response, socket);
		const run = await gmail.start();
		await gmail.passDue(item);
		expect(gmail.wire.some(isSearch)).toBe(true);
		await gmail.stop(run);
		expectUnknown(item);
		gmail.intercept = undefined;
		await gmail.start();
		await gmail.pass(5 * SECOND);
		expectSent(item);
	});
});

describe("an account that can't send", () => {
	const changes = {
		"is read-only": (item: ApprovedItem) => setMode(item, "read_only"),
		"is signed out": (item: ApprovedItem) => gmail.signOut(item),
	};

	it.each([
		["is read-only", "at", "CANCELLED", null],
		["is read-only", "now", "CANCELLED", null],
		["is signed out", "at", "SCHEDULED", null],
		["is signed out", "now", "APPROVED", null],
	] as const)("claims nothing when it %s: %s", async (name, kind, state, reason) => {
		const item = await gmail.approve(kind);
		changes[name](item);
		await gmail.start();
		await gmail.pass(item.notBefore - gmail.hub.clock.wall + MINUTE);
		expect(gmail.hub.state(item)).toEqual({ state, reason });
		expect(gmail.attempt(item)).toBeUndefined();
		expect(gmail.wire).toEqual([]);
	});

	it.each(["is read-only", "is signed out"] as const)(
		"sends nothing when it %s in the last moment",
		async (name) => {
			const item = await gmail.approve();
			await gmail.start();
			gmail.beforeDial = () => {
				// Right before the connection for the message opens, after every other check.
				if (gmail.attempt(item)?.state === "SENDING") changes[name](item);
			};
			await gmail.passDue(item);
			expect(gmail.attempt(item)?.state).toBe("FAILED");
			expect(gmail.sends()).toEqual([]);
			expectOpen(item, "FAILED", null);
		},
	);

	it("sends once the owner has signed in again", async () => {
		const item = await gmail.approve("at");
		gmail.signOut(item);
		await gmail.start();
		await gmail.pass(item.notBefore - gmail.hub.clock.wall + MINUTE);
		expect(gmail.wire).toEqual([]);
		gmail.google.signedOut.clear();
		await gmail.pass(MINUTE);
		expectSent(item);
	});

	it("keeps its sign-in when the hub stops while a check ahead renews it", async () => {
		const item = await gmail.approve("at"),
			cut: boolean[] = [];
		let isBegun = false;
		renewToken(gmail.hub.port, item, 20 * MINUTE);
		const { saves } = gmail.signIn(item);
		gmail.google.refresh = async (value, { signal }) => {
			isBegun = true;
			await gmail.hub.clock.after(2 * SECOND);
			cut.push(signal.aborted);
			return { ...value, expiresAt: Date.now() + HOUR } as typeof value;
		};
		const run = await gmail.start();
		for (let turn = 0; turn < 60 && !isBegun; turn++) await gmail.pass(SECOND);
		expect(gmail.signIn(item)).toEqual({ status: "active", saves });
		await gmail.stop(run);
		expect(cut).toEqual([false]);
		expect(gmail.signIn(item)).toEqual({ status: "active", saves: saves + 1 });
		expect(gmail.hub.state(item).state).toBe("SCHEDULED");
	});

	it("gets a new token for its send from the stored sign-in", async () => {
		const item = await gmail.approve(),
			asked: string[] = [];
		renewToken(gmail.hub.port, item, 30 * SECOND);
		gmail.google.refresh = async (value, { binding }) => {
			asked.push(`${value.kind} ${binding.ownerId}`);
			return { ...value, expiresAt: Date.now() + HOUR } as typeof value;
		};
		await gmail.start();
		await gmail.passDue(item);
		expect(asked).toEqual([`gmail-oauth ${item.binding.accountId}`]);
		expectSent(item);
	});
});

describe("a send that waits for replies", () => {
	const PARENT = "<parent@mail.example>";
	/** A question of the friend an hour ago, and an approved answer to it. */
	async function reply(): Promise<ApprovedItem> {
		const at = gmail.hub.clock.wall - HOUR;
		incoming("parent", at);
		return gmail.approve("at", {
			mail: { thread: { threadId: "talk", inReplyTo: PARENT, references: [PARENT] } },
			inboundWatermark: at * 1_000,
		});
	}
	function incoming(id: string, internalDate = gmail.hub.clock.wall, from = FRIEND): void {
		gmail.fake.addMessage({
			id,
			threadId: "talk",
			internalDate,
			raw: Buffer.from(
				[
					`From: Dytest <${from}>`,
					"To: dytest-owner@example.invalid",
					"Subject: DYTEST subject",
					`Message-ID: <${id}@mail.example>`,
					"Content-Type: text/plain; charset=utf-8",
					"",
					"DYTEST question",
				].join("\r\n"),
			),
		});
	}

	it("goes out into its thread while nobody has written", async () => {
		const item = await reply();
		await gmail.start();
		await gmail.passDue(item);
		expectSent(item);
		expect(gmail.sent().threadId).toBe("talk");
		expect(gmail.attempt(item)?.receipt?.message.threadId).toBe("talk");
	});

	it("is held for the owner when a new reply has come in", async () => {
		const item = await reply();
		await gmail.start();
		await gmail.pass(item.notBefore - gmail.hub.clock.wall - 10 * SECOND);
		incoming("news");
		await gmail.pass(MINUTE);
		expectOpen(item, "NEEDS_REAPPROVAL", "new_reply");
		expect(gmail.sends()).toEqual([]);
	});

	it("waits while Gmail can't say whether somebody has written", async () => {
		const item = await reply();
		let broken = true;
		gmail.intercept = (request, response) =>
			broken && request.path.startsWith("/threads/") && answer(response, 503);
		await gmail.start();
		await gmail.pass(item.notBefore - gmail.hub.clock.wall + MINUTE);
		expect(gmail.hub.state(item).state).toBe("SCHEDULED");
		expect(gmail.sends()).toEqual([]);
		broken = false;
		await gmail.pass(MINUTE);
		expectSent(item);
	});
});

describe("the account's daily limit", () => {
	const mail = (providerId: string, internalDate = gmail.hub.clock.wall - HOUR) => ({
		providerId,
		internalDate,
		labelIds: ["SENT"],
	});

	it("stops a send of today that would be one too many", async () => {
		const item = await gmail.approve();
		gmail.google.limit = 2;
		gmail.google.synced = [mail("one"), mail("two")];
		await gmail.start();
		await gmail.passDue(item);
		expectOpen(item, "NEEDS_REAPPROVAL", "policy");
		expect(gmail.sends()).toEqual([]);
	});

	it("lets the last one of the day go out, and doesn't count it against itself", async () => {
		const item = await gmail.approve();
		gmail.google.limit = 2;
		gmail.google.synced = [mail("one"), mail("old", gmail.hub.clock.wall - 25 * HOUR)];
		await gmail.start();
		await gmail.passDue(item);
		expectSent(item);
	});

	it("counts what the hub itself has sent for the account", async () => {
		const first = await gmail.approve(),
			second = await gmail.approve("now", { accountId: first.binding.accountId });
		gmail.google.limit = 1;
		await gmail.start();
		await gmail.pass(20 * SECOND);
		// Both are due at the same time, so either may go first.
		const isFirst = gmail.hub.state(first).state === "SENT";
		expectSent(isFirst ? first : second);
		expectOpen(isFirst ? second : first, "NEEDS_REAPPROVAL", "policy");
	});

	it("is found out ahead of a scheduled send, which goes out when there is room again", async () => {
		const item = await gmail.approve("at");
		gmail.google.limit = 1;
		gmail.google.synced = [mail("one")];
		const run = await gmail.start();
		await gmail.pass(MINUTE);
		expect(run.path.holds()).toEqual([
			expect.objectContaining({ accountId: item.binding.accountId, kind: "preflight" }),
		]);
		expect(gmail.hub.state(item).state).toBe("SCHEDULED");
		gmail.google.synced = [];
		await gmail.pass(3 * MINUTE);
		expectSent(item);
	});

	it("is part of what the owner hears before a send is scheduled", async () => {
		const item = await gmail.approve("at"),
			{ accountId } = item.binding;
		await gmail.start();
		const advise = () => gmail.channel?.advise(accountId, item.deliverBy);
		expect(advise()).toEqual({ schedule: true, warnings: [] });
		gmail.google.limit = 5;
		gmail.google.synced = [mail("one"), mail("two"), mail("three")];
		// The scheduled item itself is the fourth of five.
		expect(advise()).toEqual({
			schedule: true,
			warnings: [{ kind: "daily_limit", expected: 4, limit: 5, complete: true }],
		});
		gmail.google.synced = undefined;
		gmail.google.limit = 1;
		expect(advise()).toMatchObject({ warnings: [{ expected: 1, complete: false }] });
		gmail.google.limit = 500;
		gmail.google.grant = {
			publishing: "testing",
			consentedAt: item.deliverBy - 7 * 24 * HOUR,
		};
		expect(advise()).toEqual({
			schedule: true,
			warnings: [{ kind: "sign_in_ends", endsAt: item.deliverBy }],
		});
		gmail.google.grant = undefined;
		gmail.signOut(item);
		expect(advise()).toMatchObject({ warnings: [{ kind: "sign_in_ends" }] });
		setMode(item, "read_only");
		expect(advise()).toEqual({ schedule: false, reason: "read_only" });
	});
});
