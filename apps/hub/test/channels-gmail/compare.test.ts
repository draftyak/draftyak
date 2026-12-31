import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "../outbox/claim-fixture.ts";
import type { GmailHub as Gmail, Intercept, WireRequest } from "./send-fixture.ts";

requireLoopbackNetworkGuard();
const { answer, FRIEND, GmailHub, isContent, isReadBack, isSearch, isSend, OWNER, refuse } =
	await import("./send-fixture.ts");
const { MINUTE, SECOND } = await import("../lifecycle/send-path-fixture.ts");
const { attach } = await import("../outbox/claim-port-fixture.ts");
const { GMAIL_INDEX_DELAY_MS, GMAIL_SECOND_LOOK_MS } = await import(
	"../../src/channels/gmail/look-rules.ts"
);

let gmail: Gmail;
beforeEach(async () => {
	gmail = await GmailHub.open();
});
afterEach(async () => {
	await gmail.close();
});

const PARENT = "<parent@mail.example>";
const TEXT = "DYTEST draft body\r\nDYTEST native footer\r\n";
interface Mail {
	readonly id?: string;
	readonly to?: string;
	readonly cc?: string;
	readonly subject?: string;
	readonly text?: string;
	readonly labelIds?: readonly string[];
	readonly threadId?: string;
	/** How long before or after now Gmail dates it. */
	readonly laterMs?: number;
}
let copies = 0;
/** Puts mail in the mailbox which the hub hasn't sent: by default the same as the approved one. */
function add(mail: Mail = {}): string {
	const id = mail.id ?? `copy${++copies}`;
	gmail.fake.addMessage({
		id,
		...(mail.threadId && { threadId: mail.threadId }),
		labelIds: mail.labelIds ?? ["SENT"],
		internalDate: gmail.now() + (mail.laterMs ?? 0),
		raw: Buffer.from(
			[
				`From: ${OWNER}`,
				`To: ${mail.to ?? FRIEND}`,
				...(mail.cc ? [`Cc: ${mail.cc}`] : []),
				`Subject: ${mail.subject ?? "DYTEST subject"}`,
				`Message-ID: <${id}@mail.example>`,
				"Content-Type: text/plain; charset=utf-8",
				"",
				mail.text ?? TEXT,
			].join("\r\n"),
		),
	});
	return id;
}
/** An approved answer to mail of an hour ago. */
const reply = (): Promise<ApprovedItem> => {
	add({ id: "parent", threadId: "talk", labelIds: ["INBOX"], laterMs: -60 * MINUTE });
	return gmail.approve("now", {
		inboundWatermark: (gmail.hub.clock.wall - 60 * MINUTE) * 1_000,
		mail: { thread: { threadId: "talk", inReplyTo: PARENT, references: [PARENT] } },
	});
};
const delivered = async (request: WireRequest): Promise<true> => {
	if (!(await gmail.deliver(request)).ok) throw new Error("DYTEST mail not taken");
	return true;
};
/** Gmail takes the message as it is, and the hub never hears its answer. */
const keepAndLose: Intercept = async (request, _response, socket) => {
	if (!isSend(request)) return false;
	await delivered(request);
	socket.destroy();
	return true;
};
/** Gmail takes the message, gives it another Message-ID, and the hub never hears its answer. */
const loseAnswer: Intercept = async (request, _response, socket) => {
	if (!isSend(request)) return false;
	gmail.fake.queueSend({ kind: "accept", messageId: "<other@mail.example>" });
	await delivered(request);
	socket.destroy();
	return true;
};
/** Gmail never gets the message, and the hub can't know that. */
const loseRequest: Intercept = (request, _response, socket) => {
	if (isSend(request)) socket.destroy();
	return isSend(request);
};
/** Lets the message be sent, and what is given happen before the hub looks for it. */
async function lose(
	item: ApprovedItem,
	how: Intercept,
	then: () => void = () => {},
): Promise<void> {
	const { intercept } = gmail;
	let ready = false;
	gmail.intercept = async (request, response, socket) => {
		if (isSearch(request) && !ready) return answer(response, 503);
		return (await intercept?.(request, response, socket)) || (await how(request, response, socket));
	};
	await gmail.start();
	await gmail.passDue(item);
	expect(gmail.hub.state(item).state).toBe("UNKNOWN");
	then();
	ready = true;
}
const pastDelay = (): Promise<void> =>
	gmail.pass(GMAIL_INDEX_DELAY_MS + GMAIL_SECOND_LOOK_MS + 2 * MINUTE, 5 * SECOND);
const expectOpen = (item: ApprovedItem): void => {
	expect(gmail.hub.state(item)).toEqual({ state: "UNKNOWN", reason: null });
	expect(gmail.draft(item).locked).toBe(true);
};
function expectProven(item: ApprovedItem, providerId: string): void {
	expect(gmail.hub.state(item)).toEqual({ state: "SENT", reason: null });
	expect(gmail.draft(item)).toEqual({ state: "sent", locked: false });
	expect(gmail.kept(item)).toMatchObject({ namedId: providerId, ended: "proven" });
	expect(gmail.attempt(item)?.receipt?.message.providerId).toBe(providerId);
}
function expectUnproven(item: ApprovedItem, ended: string): void {
	expect(gmail.hub.state(item)).toEqual({ state: "NEEDS_REAPPROVAL", reason: "not_found" });
	expect(gmail.draft(item)).toEqual({ state: "open", locked: false });
	expect(gmail.kept(item)).toMatchObject({ ended });
	expect(gmail.attempt(item)).toMatchObject({ state: "NEEDS_REAPPROVAL", receipt: undefined });
}

describe("a send whose end the hub didn't see", () => {
	it("is proven by the id in Gmail's answer, with the receipt of a direct read-back", async () => {
		const item = await gmail.approve();
		let broken = true;
		gmail.intercept = (request, response) => broken && isReadBack(request) && answer(response, 503);
		await gmail.start();
		await gmail.passDue(item);
		expect(gmail.hub.state(item)).toEqual({ state: "UNKNOWN", reason: null });
		expect(gmail.kept(item)).toMatchObject({ namedId: "sent_1", ended: null });
		broken = false;
		await gmail.pass(MINUTE);
		expectProven(item, "sent_1");
		expect(gmail.wire.some(isSearch)).toBe(false);

		// Another send, read back at once, leaves the same receipt but for its own names and times.
		const direct = await gmail.approve();
		await gmail.pass(direct.notBefore - gmail.hub.clock.wall + 10 * SECOND);
		const [late, first] = [item, direct].map((sent) => gmail.attempt(sent)?.receipt);
		expect(late).toEqual({
			...first,
			messageIdHeader: late?.messageIdHeader,
			message: {
				...first?.message,
				providerId: "sent_1",
				threadId: "sent_1",
				internalDate: late?.message.internalDate,
			},
		});
	});

	it("is found by its own Message-ID, whatever else the mailbox holds", async () => {
		const item = await gmail.approve();
		await lose(item, keepAndLose, () => {
			add();
			add();
		});
		await gmail.pass(MINUTE);
		expectProven(item, "sent_1");
		expect(gmail.wire.some(isContent)).toBe(false);
	});

	it("is found by its people, subject and text when Gmail changed the Message-ID", async () => {
		const item = await gmail.approve("now", {
			mail: {
				to: ["b@example.invalid", "a@example.invalid"],
				cc: ["c@example.invalid"],
				body: "one\ntwo",
			},
		});
		await lose(item, loseAnswer, () => {
			add({ subject: "Lunch" });
			add();
		});
		await gmail.pass(MINUTE);
		expectProven(item, "sent_1");
	});

	it("is found in the thread that it answered", async () => {
		const item = await reply();
		await lose(item, loseAnswer);
		await gmail.pass(MINUTE);
		expectProven(item, "sent_1");
		expect(gmail.attempt(item)?.receipt?.message.threadId).toBe("talk");
	});

	it("is found in a new thread that Gmail made for an answer", async () => {
		const item = await reply();
		await lose(item, loseRequest, () => void add({ id: "moved" }));
		await gmail.pass(MINUTE);
		expectProven(item, "moved");
	});

	it("is found although another message can't be read", async () => {
		const item = await gmail.approve();
		add({ id: "gone" });
		gmail.intercept = (request, response) =>
			request.path.startsWith("/messages/gone") && answer(response, 404);
		await lose(item, keepAndLose);
		await gmail.pass(MINUTE);
		expectProven(item, "sent_1");
	});
});

describe("a mail that went out", () => {
	const cases: Readonly<Record<string, { before?: () => void; after?: () => void }>> = {
		"Gmail's clock is three minutes ahead": {
			before: () => {
				gmail.aheadMs = 3 * MINUTE;
			},
		},
		"Gmail's clock is three minutes behind": {
			before: () => {
				gmail.aheadMs = -3 * MINUTE;
			},
		},
		"the computer's clock is set forward right after it": {
			after: () => gmail.setClock(3 * MINUTE),
		},
		"the owner moves it to the bin": {
			after: () => gmail.fake.setLabels("sent_1", ["SENT", "TRASH"]),
		},
	};
	const rows = Object.entries(cases).flatMap(([name, change]) => [
		["keeps", name, keepAndLose, change] as const,
		["replaces", name, loseAnswer, change] as const,
	]);

	it.each(rows)(
		"is found when Gmail %s its Message-ID and %s",
		async (_id, _name, lost, { before, after }) => {
			const item = await gmail.approve();
			before?.();
			gmail.intercept = async (...request) => {
				const isLost = await lost(...request);
				if (isLost) after?.();
				return isLost;
			};
			await gmail.start();
			await gmail.passDue(item);
			await gmail.pass(5 * MINUTE, 5 * SECOND);
			expectProven(item, "sent_1");
			expect(gmail.sends()).toHaveLength(1);
		},
	);

	it("is looked for when Gmail answers with a conflict", async () => {
		const item = await gmail.approve();
		gmail.intercept = async (request, response) =>
			isSend(request) && (await delivered(request)) && refuse(response, 409, "conflict");
		await gmail.start();
		await gmail.pass(item.notBefore - gmail.hub.clock.wall + MINUTE);
		expectProven(item, "sent_1");
		expect(gmail.sends()).toHaveLength(1);
	});

	it("stays open when Gmail had named it and nobody can read it any more", async () => {
		const item = await gmail.approve();
		let isGone = false;
		gmail.intercept = (request, response) =>
			!isGone && isReadBack(request) && answer(response, 503);
		await gmail.start();
		await gmail.passDue(item);
		expect(gmail.kept(item)).toMatchObject({ namedId: "sent_1", ended: null });
		gmail.fake.deleteMessage("sent_1");
		isGone = true;
		await gmail.pass(30 * MINUTE, 15 * SECOND);
		expect(gmail.wire.some(isSearch)).toBe(true);
		expectOpen(item);
	});
});

describe("mail that proves nothing", () => {
	const rows: Readonly<Record<string, Mail>> = {
		"another text": { text: "DYTEST draft body\r\nanother footer\r\n" },
		"another recipient": { to: "other@example.invalid" },
		"one more recipient": { to: `${FRIEND}, other@example.invalid` },
		"a copy recipient": { cc: "other@example.invalid" },
		"recipients that the hub can't read": { to: `Team: ${FRIEND};` },
		"a date before the request": { laterMs: -3 * MINUTE },
		"a date long after the request": { laterMs: 5 * MINUTE },
		"a draft": { labelIds: ["SENT", "DRAFT"] },
		"mail that is scheduled in Gmail": { labelIds: ["SENT", "SCHEDULED"] },
		"mail that was received": { labelIds: ["INBOX"] },
		"a copy in an older thread": { threadId: "old" },
	};

	it("includes every copy that differs", async () => {
		add({ id: "older", threadId: "old", subject: "Old", laterMs: -60 * MINUTE });
		const sends: [string, Mail, ApprovedItem][] = [];
		for (const [name, mail] of Object.entries(rows)) {
			const subject = `DYTEST ${sends.length}`;
			sends.push([name, { ...mail, subject }, await gmail.approve("now", { mail: { subject } })]);
		}
		gmail.intercept = loseRequest;
		await gmail.start();
		await gmail.pass(30 * SECOND);
		for (const [name, mail, item] of sends) {
			expect(gmail.hub.state(item).state, name).toBe("UNKNOWN");
			add(mail);
		}
		await pastDelay();
		for (const [name, , item] of sends) {
			expect(gmail.hub.state(item), name).toEqual({
				state: "NEEDS_REAPPROVAL",
				reason: "not_found",
			});
			expect(gmail.kept(item), name).toMatchObject({ namedId: null, ended: "not_found" });
		}
		expect(gmail.sends()).toHaveLength(sends.length);
	});

	it("includes two equal copies", async () => {
		const item = await gmail.approve();
		await lose(item, loseRequest, () => {
			add();
			add();
		});
		await pastDelay();
		expectUnproven(item, "copies");
	});

	it("includes an equal mail that was sent before in the same thread, although it is listed", async () => {
		const item = await reply();
		let listed = 0;
		await lose(item, loseRequest, () => {
			add({ id: "before", threadId: "talk", laterMs: -3 * MINUTE });
			const { intercept } = gmail;
			gmail.intercept = async (request, response, socket) => {
				if (!isSearch(request)) return (await intercept?.(request, response, socket)) ?? false;
				listed++;
				return answer(response, 200, { messages: [{ id: "before", threadId: "talk" }] });
			};
		});
		await pastDelay();
		expectUnproven(item, "not_found");
		expect(listed).toBeGreaterThanOrEqual(4);
	});

	it("includes a copy without the files, and not the one that has them", async () => {
		const file = { filename: "notes.txt", contentType: "text/plain", bytes: Buffer.from("DYTEST") },
			approve = (subject: string) =>
				gmail.approve("now", {
					mail: { subject },
					prepare: (candidate) => attach(gmail.hub.port, candidate, [file]),
				}),
			[bare, whole, other] = [
				await approve("bare"),
				await approve("whole"),
				await approve("other"),
			];
		let ready = false;
		gmail.intercept = async (request, response, socket) => {
			if (isSearch(request) && !ready) return answer(response, 503);
			if (!isContent(request)) return loseRequest(request, response, socket);
			// The fake doesn't take a message with files apart, so this says what Gmail would.
			const id = /messages\/([a-z]+)/.exec(request.path)?.[1] ?? "",
				message = gmail.fake.message(id),
				part = (filename: string, body: object) => ({ mimeType: "text/plain", filename, body }),
				text = Buffer.from(TEXT);
			return answer(response, 200, {
				id,
				threadId: message.threadId,
				labelIds: message.labelIds,
				internalDate: String(message.internalDate),
				payload: {
					mimeType: "multipart/mixed",
					filename: "",
					body: { size: 0 },
					parts: [
						part("", { size: text.byteLength, data: text.toString("base64url") }),
						...(id === "bare" ? [] : [part("notes.txt", { size: id === "whole" ? 6 : 7 })]),
					],
				},
			});
		};
		await gmail.start();
		await gmail.pass(30 * SECOND);
		for (const id of ["bare", "whole", "other"]) add({ id, subject: id });
		ready = true;
		await pastDelay();
		expectUnproven(bare, "not_found");
		expectUnproven(other, "not_found");
		expectProven(whole, "whole");
	});

	it.each<[string, Intercept]>([
		[
			"a search without an end",
			(request, response) =>
				isSearch(request) &&
				answer(response, 200, {
					messages: [{ id: "copy", threadId: "copy" }],
					nextPageToken: `page${gmail.wire.length}`,
				}),
		],
		[
			"a list that is none",
			(request, response) => isSearch(request) && answer(response, 200, { messages: "x" }),
		],
		[
			"another message than the one asked for",
			(request, response) =>
				isReadBack(request) &&
				answer(response, 200, { id: "x", threadId: "x", internalDate: "1", labelIds: ["SENT"] }),
		],
		[
			"a text that comes without its data",
			(request, response) =>
				isContent(request) &&
				answer(response, 200, {
					id: "copy",
					threadId: "copy",
					labelIds: ["SENT"],
					internalDate: "1",
					payload: { mimeType: "text/plain", filename: "", body: { size: 70_000 } },
				}),
		],
	])("includes a mailbox that can be read only in part: %s", async (_name, intercept) => {
		const item = await gmail.approve();
		let isPart = true;
		await lose(item, loseRequest, () => {
			add({ id: "copy" });
			const before = gmail.intercept;
			gmail.intercept = async (...request) =>
				(isPart && (await intercept(...request))) || (before?.(...request) ?? false);
		});
		await pastDelay();
		expectOpen(item);
		isPart = false;
		await gmail.pass(9 * MINUTE, 15 * SECOND);
		expectProven(item, "copy");
		expect(gmail.sends()).toHaveLength(1);
	});
});

describe("two sends that say the same", () => {
	/** Two items of one account that nothing but their Message-ID tells apart. */
	const twins = async (): Promise<[ApprovedItem, ApprovedItem]> => {
		const first = await gmail.approve();
		return [first, await gmail.approve("now", { accountId: first.binding.accountId })];
	};

	it.each([
		["keeps", undefined, ["not_found", "proven"]],
		// It could be the message of either one.
		["replaces", "<other@mail.example>", ["copies", "copies"]],
	])(
		"aren't both proven by one message when Gmail %s its Message-ID",
		async (_name, messageId, ended) => {
			const items = await twins();
			let taken = 0;
			gmail.intercept = async (request, _response, socket) => {
				if (!isSend(request)) return false;
				if (++taken === 1) {
					if (messageId) gmail.fake.queueSend({ kind: "accept", messageId });
					await delivered(request);
				}
				socket.destroy();
				return true;
			};
			await gmail.start();
			await gmail.pass(30 * SECOND);
			await pastDelay();
			expect(items.map((item) => gmail.kept(item)?.ended).sort()).toEqual(ended);
			for (const item of items)
				expect(gmail.hub.state(item).state).toBe(
					gmail.kept(item)?.ended === "proven" ? "SENT" : "NEEDS_REAPPROVAL",
				);
			expect(gmail.sends()).toHaveLength(2);
		},
	);

	it.each([
		["was read back", false],
		["can't be read back", true],
	])("aren't taken for each other when Gmail has named one, which %s", async (_how, unreadable) => {
		const items = await twins();
		gmail.intercept = async (request, response, socket) => {
			if (unreadable && request.path.startsWith("/messages/sent_1?")) return answer(response, 503);
			if (!isSend(request)) return false;
			// Gmail changes both Message-IDs, and only its second answer is lost.
			const order = gmail.sends().length;
			gmail.fake.queueSend({ kind: "accept", messageId: `<other${order}@mail.example>` });
			if (order === 1) return false;
			await delivered(request);
			socket.destroy();
			return true;
		};
		await gmail.start();
		await gmail.pass(MINUTE);
		await pastDelay();
		const named = items.find((item) => gmail.kept(item)?.namedId === "sent_1"),
			lost = items.find((item) => item !== named);
		if (!named || !lost) throw new Error("DYTEST nothing named");
		if (unreadable) expectOpen(named);
		else expect(gmail.hub.state(named)).toEqual({ state: "SENT", reason: null });
		expectProven(lost, "sent_2");
		expect(gmail.sends()).toHaveLength(2);
	});
});

describe("when the owner is asked again", () => {
	it("is once two looks that count have found nothing, and not before", async () => {
		const item = await gmail.approve();
		gmail.intercept = loseRequest;
		await gmail.start();
		await gmail.passDue(item);
		await gmail.pass(GMAIL_INDEX_DELAY_MS + GMAIL_SECOND_LOOK_MS - 10 * SECOND, 5 * SECOND);
		expect(gmail.hub.state(item)).toEqual({ state: "UNKNOWN", reason: null });
		expect(gmail.draft(item).locked).toBe(true);
		await gmail.pass(30 * SECOND);
		expectUnproven(item, "not_found");
		await gmail.pass(10 * MINUTE, 5 * SECOND);
		expect(gmail.sends()).toHaveLength(1);
	});

	it("isn't while the hub is in maintenance", async () => {
		const item = await gmail.approve();
		gmail.intercept = loseRequest;
		const run = await gmail.start();
		await gmail.passDue(item);
		const lease = await run.lifecycle.enterMaintenance();
		gmail.wire.length = 0;
		await gmail.pass(10 * MINUTE, 5 * SECOND);
		expect(gmail.wire).toEqual([]);
		expect(gmail.hub.state(item).state).toBe("UNKNOWN");
		lease.release();
		await gmail.pass(GMAIL_SECOND_LOOK_MS + MINUTE, 5 * SECOND);
		expectUnproven(item, "not_found");
	});
});
