import type { CurrentDraft } from "@draftyak/protocol/draft-read";
import { DeviceCapability } from "@draftyak/protocol/entities/device";
import {
	ConversationDrafts,
	DRAFT_COMMAND_BYTES,
	DRAFT_RESPONSE_BYTES,
	DraftDiscardResult,
	DraftSaveResult,
	ReplyDraftResult,
} from "@draftyak/protocol/inbox-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestDevice } from "../authz/native-fixture.ts";
import type { Answer, DraftApi } from "./draft-api-fixture.ts";

const [
	{ operateNativeDrafts },
	{ maskOf },
	{ revokePinScope },
	{ NativeDraftService },
	{ newId },
	{ nativeOutboxContext },
	{ idOf, PIN },
	{ emailContent },
	{ closeNativeApis, seedAccounts },
	{ openDraftApi },
] = await Promise.all([
	import("../../src/api/device/outbox-context.ts"),
	import("../../src/authz/decide.ts"),
	import("../../src/authz/scopes.ts"),
	import("../../src/drafts/service.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../authz/native-fixture.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("./native-api-fixture.ts"),
	import("./draft-api-fixture.ts"),
]);

const opened = new Set<DraftApi>();
async function open(): Promise<DraftApi> {
	const made = await openDraftApi();
	opened.add(made);
	return made;
}
let api: DraftApi;
beforeAll(async () => {
	api = await open();
}, 120_000);
afterAll(async () => {
	for (const made of opened) made.close();
	await closeNativeApis();
}, 60_000);

const error = (status: number, code: string): object => ({ status, value: { code } });
const INVALID = error(400, "INVALID_REQUEST");
const FORBIDDEN = error(403, "FORBIDDEN");
const NOT_FOUND = error(404, "NOT_FOUND");
const UNAVAILABLE = error(503, "UNAVAILABLE");
const bytes = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const startPath = (messageId: string): string => `/api/v1/messages/${messageId}/drafts`;
const discardPath = (draftId: string): string => `/api/v1/drafts/${draftId}/discard`;
function start(
	messageId: string,
	mode = "reply",
	on = api,
	peer: TestDevice["peer"] = on.client.peer,
): Answer {
	const answer = on.post(startPath(messageId), bytes({ mode }), peer);
	// Whatever the outcome is, it names the message that was asked for.
	if (answer.status === 200) expect(answer.value).toMatchObject({ messageId });
	return answer;
}
const discard = (
	draftId: string,
	expectedRev = 1,
	on = api,
	peer: TestDevice["peer"] = on.client.peer,
): Answer => on.post(discardPath(draftId), bytes({ expectedRev }), peer);

const stored = (on: DraftApi): unknown => [
	on.tables(),
	on.f.session.store.read((db) =>
		db.all("SELECT * FROM main.native_reply_sources ORDER BY draft_id"),
	),
];
/** Runs a request that has to leave every table as it is. */
function unchanged(request: () => Answer, on = api): Answer {
	const before = stored(on);
	const answer = request();
	expect(stored(on)).toEqual(before);
	return answer;
}
function reply(answer: Answer, outcome: "created" | "existing" = "created"): CurrentDraft {
	expect(answer.status).toBe(200);
	const result = ReplyDraftResult.parse(answer.value);
	if (result.outcome !== outcome) return expect.unreachable(`it was ${result.outcome}`);
	return result.current;
}
const discarded = (answer: Answer): DraftDiscardResult => {
	expect(answer.status).toBe(200);
	return DraftDiscardResult.parse(answer.value);
};
const saved = (answer: Answer): CurrentDraft => {
	expect(answer.status).toBe(200);
	const result = DraftSaveResult.parse(answer.value);
	expect(result.outcome).toBe("saved");
	return result.current;
};
const listed = (conversationId: string | null): readonly [string, string][] =>
	ConversationDrafts.parse(
		api.get(`/api/v1/drafts?conversationId=${conversationId}`).value,
	).drafts.map(({ id, state }) => [id, state]);

describe("starting a reply", () => {
	it("gives a new reply that can be read, listed and saved", async () => {
		const { messageId, conversationId } = await api.box.receive({
			to: "dytest-owner@example.invalid, other@example.invalid",
			subject: "RE: DYTEST plan",
		});
		const current = reply(start(messageId, "reply-all"));
		const { draft, revision } = current;
		expect(draft).toMatchObject({ accountId: api.box.account.id, conversationId, rev: 1 });
		expect(revision).toMatchObject({
			author: { kind: "owner", id: api.user },
			content: {
				to: ["sender@example.invalid", "other@example.invalid"],
				cc: [],
				bcc: [],
				subject: "Re: DYTEST plan",
				body: "",
			},
		});
		expect(revision.flags.map(({ code }) => code)).toEqual(["NEW_RECIPIENT", "NEW_RECIPIENT"]);
		expect(api.get(`/api/v1/drafts/${draft.id}`)).toMatchObject({ status: 200, value: current });
		expect(listed(conversationId)).toEqual([[draft.id, "open"]]);
		const content = { ...revision.content, body: "DYTEST answer" };
		const after = saved(api.save(draft.id, 1, content));
		expect(after).toMatchObject({ draft: { rev: 2 }, revision: { content } });
		// The body is all that changed, so the flags are still those of the first revision.
		expect(after.revision.flags).toEqual(revision.flags);
	});
	it("answers a repeated request with the reply that is there, however long it is", async () => {
		const { messageId } = await api.box.receive();
		const current = reply(start(messageId));
		for (const mode of ["reply", "reply-all"])
			expect(
				reply(
					unchanged(() => start(messageId, mode)),
					"existing",
				),
			).toEqual(current);
		const body = "€".repeat(100_000);
		const long = saved(api.save(current.draft.id, 1, { ...current.revision.content, body }));
		const answer = unchanged(() => start(messageId));
		expect(reply(answer, "existing")).toEqual(long);
		expect(Buffer.byteLength(answer.text)).toBeLessThanOrEqual(DRAFT_RESPONSE_BYTES);
	});
	it("follows the mode until somebody writes in the reply", async () => {
		const { messageId, conversationId } = await api.box.receive({
			to: "dytest-owner@example.invalid, other@example.invalid",
		});
		const first = reply(start(messageId));
		const { draft, revision } = reply(start(messageId, "reply-all"));
		const to = ["sender@example.invalid", "other@example.invalid"];
		expect(revision.content).toMatchObject({ to, body: "" });
		expect(listed(conversationId)).toHaveLength(2);
		expect(listed(conversationId)).toEqual(
			expect.arrayContaining([
				[first.draft.id, "discarded"],
				[draft.id, "open"],
			]),
		);
		const written = saved(api.save(draft.id, 1, { ...revision.content, body: "DYTEST answer" }));
		expect(
			reply(
				unchanged(() => start(messageId)),
				"existing",
			),
		).toEqual(written);
	});
	it("gives the owner's text back, to go on writing, after another mode of the mailbox", async () => {
		const own = await open();
		const mail = await own.box.receive();
		const { draft, revision } = reply(start(mail.messageId, "reply", own));
		const content = { ...revision.content, body: "DYTEST long answer" };
		const written = saved(own.save(draft.id, 1, content));
		own.box.changeMode("read_only");
		const kept = unchanged(() => start(mail.messageId, "reply", own), own);
		expect(reply(kept, "existing")).toEqual(written);
		// Earlier versions of the hub stored the mail anew, under other ids.
		own.box.startOver();
		expect(unchanged(() => start(mail.messageId, "reply", own), own)).toMatchObject(NOT_FOUND);
		const { messageId } = await own.box.receive({ providerId: mail.providerId });
		expect(messageId).not.toBe(mail.messageId);
		const again = unchanged(() => start(messageId, "reply", own), own);
		expect(reply(again, "existing")).toEqual(written);
		const longer = { ...content, body: "DYTEST longer answer" };
		expect(saved(own.save(draft.id, 2, longer)).revision.content).toEqual(longer);
	});
	it("still saves a reply when its message was stored again with another content", async () => {
		const mail = await api.box.receive();
		const { draft, revision } = reply(start(mail.messageId));
		const content = { ...revision.content, body: "DYTEST answer" };
		const written = saved(api.save(draft.id, 1, content));
		await api.box.reparse(mail, { body: "DYTEST something else" });
		expect(
			reply(
				unchanged(() => start(mail.messageId)),
				"existing",
			),
		).toEqual(written);
		const longer = { ...content, body: "DYTEST longer answer" };
		expect(saved(api.save(draft.id, 2, longer)).revision.content).toEqual(longer);
	});
	it("says why a message has nobody to answer", async () => {
		const { messageId } = await api.box.receive({ from: "dytest-owner@example.invalid" });
		expect(unchanged(() => start(messageId))).toMatchObject({
			status: 200,
			value: { outcome: "refused", messageId, reason: "NO_RECIPIENTS" },
		});
	});
	it("answers alike for every message that it doesn't have", async () => {
		const waiting = await api.box.receive();
		api.f.session.store.write((tx) =>
			tx.run("DELETE FROM main.content_parsed_messages WHERE message_id=?", [waiting.messageId]),
		);
		const deleted = await api.box.receive();
		api.box.remove(deleted);
		const { draft } = api.box.create(emailContent());
		for (const id of [newId(), waiting.messageId, deleted.messageId, draft.id])
			expect(unchanged(() => start(id))).toMatchObject(NOT_FOUND);
	});
});

describe("discarding a draft", () => {
	it("ends a reply, and the message can get a new one", async () => {
		const { messageId, conversationId } = await api.box.receive();
		const { draft, revision } = reply(start(messageId));
		const result = discarded(discard(draft.id));
		const { updatedAt } = result.current.draft;
		expect(result).toEqual({
			outcome: "discarded",
			current: { draft: { ...draft, state: "discarded", updatedAt }, revision },
		});
		expect(discarded(unchanged(() => discard(draft.id)))).toEqual(result);
		expect(api.get(`/api/v1/drafts/${draft.id}`)).toMatchObject({
			status: 200,
			value: result.current,
		});
		for (const body of ["", "DYTEST later"])
			expect(unchanged(() => api.save(draft.id, 1, { ...revision.content, body }))).toMatchObject(
				INVALID,
			);
		expect(() => api.propose({ draft, revision })).toThrow();
		const next = reply(start(messageId)).draft;
		expect(listed(conversationId)).toHaveLength(2);
		expect(listed(conversationId)).toEqual(
			expect.arrayContaining([
				[draft.id, "discarded"],
				[next.id, "open"],
			]),
		);
	});
	it("shows the text of another window instead of throwing it away", () => {
		const { draft } = api.box.create(emailContent());
		const current = saved(api.save(draft.id, 1, emailContent({ body: "DYTEST other window" })));
		for (const expectedRev of [1, 3])
			expect(discarded(unchanged(() => discard(draft.id, expectedRev)))).toEqual({
				outcome: "conflict",
				current,
			});
		expect(discarded(discard(draft.id, 2))).toMatchObject({ outcome: "discarded" });
	});
	it("leaves a draft alone while a send holds it", async () => {
		const { draft } = api.box.create(emailContent());
		const current = saved(api.save(draft.id, 1, emailContent({ body: "DYTEST to be sent" })));
		const { id } = api.propose(current);
		const locked = (): DraftDiscardResult => discarded(unchanged(() => discard(draft.id, 2)));
		expect(locked()).toMatchObject({ outcome: "locked", reason: "PENDING_APPROVAL" });
		await api.approve(id);
		expect(locked()).toMatchObject({ outcome: "locked", reason: "APPROVED" });
		expect(api.stored(id).state).toBe("APPROVED");
	});
	it("answers alike for an unknown draft and for another owner's", () => {
		const [accountId] = seedAccounts(api.f, 1, newId()) as [string];
		const foreign = api.box.create(emailContent(), { accountId });
		for (const id of [newId(), foreign.draft.id])
			expect(unchanged(() => discard(id))).toMatchObject(NOT_FOUND);
	});
	it("changes nothing about a draft whose row was altered", async () => {
		const { messageId } = await api.box.receive();
		const { draft } = reply(start(messageId));
		api.f.session.store.write((tx) =>
			tx.run("UPDATE main.native_drafts SET mac=? WHERE id=?", ["0".repeat(64), draft.id]),
		);
		expect(unchanged(() => discard(draft.id))).toMatchObject(UNAVAILABLE);
		expect(unchanged(() => start(messageId))).toMatchObject(UNAVAILABLE);
	});
});

describe("requests", () => {
	it("takes exactly the described paths and methods", async () => {
		const { messageId } = await api.box.receive();
		const { draft } = api.box.create(emailContent());
		const { client, router } = api;
		const reads = [bytes({ mode: "reply" }), bytes({ expectedRev: 1 })] as const;
		for (const [method, path, body] of [
			["GET", startPath(messageId), undefined],
			["PUT", startPath(messageId), reads[0]],
			["post", startPath(messageId), reads[0]],
			["POST", startPath(messageId.toLowerCase()), reads[0]],
			["POST", startPath(""), reads[0]],
			["POST", startPath(`%30${messageId.slice(1)}`), reads[0]],
			["POST", `${startPath(messageId)}/`, reads[0]],
			["POST", `${startPath(messageId)}?mode=reply`, reads[0]],
			["GET", discardPath(draft.id), undefined],
			["DELETE", discardPath(draft.id), reads[1]],
			["POST", discardPath(draft.id.toLowerCase()), reads[1]],
			["POST", `${discardPath(draft.id)}/`, reads[1]],
			["POST", `${discardPath(draft.id)}?expectedRev=1`, reads[1]],
		] as const)
			expect([
				method,
				path,
				unchanged(() => {
					const { status, body: answer } = router.dispatch(client.peer, method, path, body);
					const text = Buffer.from(answer).toString("utf8");
					return { status, text, value: JSON.parse(text) };
				}),
			]).toMatchObject([method, path, INVALID]);
		// Everything else below a message belongs to somebody else.
		expect(api.get(`${startPath(newId())}-export`)).toMatchObject(NOT_FOUND);
	});
	it("takes exactly the described fields, in a small body", async () => {
		const { messageId } = await api.box.receive();
		const { draft } = api.box.create(emailContent());
		const refused = (path: string, sent: Uint8Array | undefined): void =>
			expect([
				path,
				sent && Buffer.from(sent).toString("utf8"),
				unchanged(() => api.post(path, sent)),
			]).toMatchObject([path, sent && Buffer.from(sent).toString("utf8"), INVALID]);
		for (const value of [
			null,
			[],
			"reply",
			{},
			{ mode: "forward" },
			{ mode: null },
			{ mode: "reply", to: ["other@example.invalid"] },
			{ mode: "reply", flags: [] },
			{ mode: "reply", author: { kind: "ai", id: newId() } },
			{ mode: "reply", draftId: newId() },
		])
			refused(startPath(messageId), bytes(value));
		for (const value of [
			null,
			{},
			...[0, -1, 1.5, "1", null, 2 ** 53].map((expectedRev) => ({ expectedRev })),
			{ expectedRev: 1, force: true },
			{ expectedRev: 1, draftId: draft.id },
		])
			refused(discardPath(draft.id), bytes(value));
		const requests = [
			[startPath(messageId), '{"mode":"reply"}'],
			[discardPath(draft.id), '{"expectedRev":1}'],
		] as const;
		for (const [path, text] of requests)
			for (const sent of [
				undefined,
				Buffer.alloc(0),
				Buffer.from(text.slice(0, -1)),
				Buffer.from(text + text),
				Buffer.from(text.replace("{", `${text.slice(0, -1)},`)),
				Buffer.concat([Buffer.from(text), Buffer.from([0xff])]),
				Buffer.from(text.padEnd(DRAFT_COMMAND_BYTES + 1)),
			])
				refused(path, sent);
		for (const [path, text] of requests)
			expect(api.post(path, Buffer.from(text.padEnd(DRAFT_COMMAND_BYTES))).status).toBe(200);
	});
});

describe("devices", () => {
	it("asks for the draft right before it looks for anything", async () => {
		const own = await open();
		const { messageId } = await own.box.receive();
		const { draft } = own.box.create(emailContent());
		const refusesAll = (peer = own.client.peer): void => {
			for (const id of [messageId, newId()])
				expect(unchanged(() => start(id, "reply", own, peer), own)).toMatchObject(FORBIDDEN);
			for (const id of [draft.id, newId()])
				expect(unchanged(() => discard(id, 1, own, peer), own)).toMatchObject(FORBIDDEN);
		};
		const others = DeviceCapability.options.filter((right) => right !== "draft");
		for (const rights of [["read"] as const, others]) {
			own.setRights(maskOf(rights));
			refusesAll();
		}
		own.setRights(maskOf(["read", "draft"]));
		for (const forged of [api.client.peer, own.unconfirmed.peer, {}] as never[]) refusesAll(forged);
		reply(start(messageId, "reply", own));
		expect(discarded(discard(draft.id, 1, own))).toMatchObject({ outcome: "discarded" });
	});
	it("stores nothing for a device that is revoked before or after the write", async () => {
		const own = await open();
		const { session, native } = own.f;
		const { messageId } = await own.box.receive();
		const { draft } = own.box.create(emailContent());
		const id = idOf(own.client);
		const { startReply, discard: end } = NativeDraftService.prototype;
		for (const change of ["start", "discard"])
			for (const order of ["before", "after"]) {
				const proof = await native.pins.verify(own.user, PIN, revokePinScope(id));
				const before = stored(own);
				let outcome: string | undefined;
				const work = () =>
					operateNativeDrafts(
						nativeOutboxContext(session),
						own.client.peer,
						(scope, _grant, stores) => {
							const revoke = () =>
								native.registry.revoke(scope.sql, id, { kind: "device", id, proof });
							if (order === "before") revoke();
							const service = new NativeDraftService(stores);
							outcome = (
								change === "start"
									? startReply.call(service, scope, { messageId, mode: "reply" })
									: end.call(service, scope, { draftId: draft.id, expectedRev: 1 })
							)?.outcome;
							if (order === "after") revoke();
						},
					);
				expect(work).toThrow(expect.objectContaining({ code: "DEVICE_REVOKED" }));
				expect(outcome).toBe(change === "start" ? "created" : "discarded");
				expect(stored(own)).toEqual(before);
			}
		const proof = await native.pins.verify(own.user, PIN, revokePinScope(id));
		session.store.write((tx) => native.registry.revoke(tx, id, { kind: "device", id, proof }));
		expect(unchanged(() => start(messageId, "reply", own), own)).toMatchObject(FORBIDDEN);
		expect(unchanged(() => discard(draft.id, 1, own), own)).toMatchObject(FORBIDDEN);
	});
});

it("rolls a new reply back when its session closes meanwhile", async () => {
	const own = await open();
	const { session, storage } = own.f;
	const { messageId } = await own.box.receive();
	const { startReply } = NativeDraftService.prototype;
	let closing: Promise<void> | undefined;
	let outcome: string | undefined;
	const work = () =>
		operateNativeDrafts(nativeOutboxContext(session), own.client.peer, (scope, _grant, stores) => {
			outcome = startReply.call(new NativeDraftService(stores), scope, {
				messageId,
				mode: "reply",
			})?.outcome;
			closing = session.close();
		});
	expect(work).toThrow(expect.objectContaining({ code: "UNAVAILABLE" }));
	expect(outcome).toBe("created");
	expect(start(messageId, "reply", own)).toMatchObject(UNAVAILABLE);
	await closing;
	const reopened = await storage.open({ masterKey: storage.key() });
	expect(reopened.store.read((db) => db.all("SELECT id FROM main.native_drafts"))).toEqual([]);
});
