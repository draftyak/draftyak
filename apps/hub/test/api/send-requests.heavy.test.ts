import { DraftSendResult, OutboxPage, type SendRefusal } from "@draftyak/protocol/inbox-api";
import { renderLocalWallTime } from "@draftyak/protocol/schedule";
import type { Schedule } from "@draftyak/protocol/snapshot";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NativeApiRouter } from "../../src/api/router.ts";
import type { NativeRevision } from "../../src/drafts/revisions.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import type { EmailContent } from "../drafts/mailbox-fixture.ts";
import type { Answer, DraftApi } from "./draft-api-fixture.ts";

const [
	{ createNativeApiRouter },
	{ revokePinScope },
	{ newId },
	{ idOf, PIN },
	{ emailContent },
	{ closeNativeApis, seedAccounts },
	{ openDraftApi },
] = await Promise.all([
	import("../../src/api/router.ts"),
	import("../../src/authz/scopes.ts"),
	import("../../src/kernel/ids.ts"),
	import("../authz/native-fixture.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("./native-api-fixture.ts"),
	import("./draft-api-fixture.ts"),
]);

const NOW: Schedule = { kind: "now" };
let api: DraftApi;
let router: NativeApiRouter;
beforeAll(async () => {
	api = await openDraftApi();
	router = createNativeApiRouter(api.f.session, undefined, { footer: "DYTEST footer" });
}, 120_000);
afterAll(async () => {
	api?.close();
	await closeNativeApis();
}, 60_000);

function dispatch(
	path: string,
	body?: Uint8Array,
	{ method = "POST", peer = api.client.peer, on = router } = {},
): Answer {
	const response = on.dispatch(peer, method, path, body);
	const text = Buffer.from(response.body).toString("utf8");
	return { status: response.status, text, value: JSON.parse(text) };
}
const target = (draftId: string): string => `/api/v1/drafts/${draftId}/send-requests`;
const bytes = (value: unknown): Uint8Array => Buffer.from(JSON.stringify(value));
const ask = (
	{ draft }: Pick<NativeRevision, "draft">,
	more: object = {},
	options: { peer?: TestDevice["peer"]; on?: NativeApiRouter } = {},
): Answer =>
	dispatch(target(draft.id), bytes({ expectedRev: draft.rev, schedule: NOW, ...more }), options);
/** Runs a request that has to leave every table as it is. */
function unchanged(request: () => Answer): Answer {
	const before = api.tables();
	const answer = request();
	expect(api.tables()).toEqual(before);
	return answer;
}
function answered(answer: Answer): DraftSendResult {
	expect(answer.status).toBe(200);
	return DraftSendResult.parse(answer.value);
}
const refused = (answer: Answer): SendRefusal | undefined => {
	const result = answered(answer);
	return result.kind === "refused" ? result.reason : undefined;
};
/** A draft as the owner's own editor saves it. */
function mail(more: Partial<EmailContent> = {}): Pick<NativeRevision, "draft" | "revision"> {
	const { draft } = api.box.create(emailContent({ body: "DYTEST first" }));
	const answer = api.save(draft.id, 1, emailContent({ body: "DYTEST second", ...more }));
	expect(answer.status).toBe(200);
	return (answer.value as { current: Pick<NativeRevision, "draft" | "revision"> }).current;
}
const waitingItems = (draftId: string): readonly string[] => {
	const answer = dispatch(`/api/v1/outbox?accountId=${api.box.account.id}`, undefined, {
		method: "GET",
	});
	return OutboxPage.parse(answer.value)
		.items.filter((item) => item.draftId === draftId && item.state === "PENDING_APPROVAL")
		.map(({ id }) => id);
};

describe("asking for a send", () => {
	it("turns a saved draft into one item that waits for approval", () => {
		const saved = mail();
		const result = answered(ask(saved));
		if (result.kind !== "waiting") throw new Error("DYTEST not waiting");
		expect(result.item).toMatchObject({
			draftId: saved.draft.id,
			accountId: api.box.account.id,
			rev: 2,
			proposedBy: { kind: "owner", id: api.user },
			state: "PENDING_APPROVAL",
			notBefore: null,
		});
		expect(waitingItems(saved.draft.id)).toEqual([result.item.id]);
		expect(api.stored(result.item.id).snapshot).toMatchObject({
			hub: api.f.session.identity.hid,
			body: { text: "DYTEST second", footer: "DYTEST footer" },
			email: { from: api.box.account.address, to: ["sender@example.invalid"] },
		});
	});
	it("takes a chosen time", () => {
		const zone = "America/Chicago";
		const notBefore = Math.ceil(Date.now() / 60_000 + 60) * 60_000;
		const schedule = {
			kind: "at",
			notBefore,
			zone,
			localWallTime: renderLocalWallTime(notBefore, zone),
			latenessSec: 900,
			holdIfNewInbound: true,
		};
		const result = answered(ask(mail(), { schedule }));
		if (result.kind !== "waiting") throw new Error("DYTEST not waiting");
		expect(api.stored(result.item.id).snapshot.schedule).toEqual(schedule);
		const other = mail();
		const wrong = { ...schedule, zone: "Europe/Berlin" };
		expect(refused(unchanged(() => ask(other, { schedule: wrong })))).toBe("LOCAL_TIME_MISMATCH");
	});
	it("makes one item of two requests at the same time", async () => {
		const saved = mail();
		const both = await Promise.all([1, 2].map(async () => ask(saved)));
		expect(both[1]).toEqual(both[0]);
		expect(answered(both[0] as Answer).kind).toBe("waiting");
		expect(unchanged(() => ask(saved))).toEqual(both[0]);
		expect(waitingItems(saved.draft.id)).toHaveLength(1);
	});
	it("answers with the current draft when it changed, or was sent or discarded", () => {
		const { draft, revision } = mail();
		const conflict = { status: 200, value: { kind: "conflict", current: { draft, revision } } };
		expect(unchanged(() => ask({ draft }, { expectedRev: 1 }))).toMatchObject(conflict);
		for (const state of ["sent", "discarded"] as const) {
			const closed = mail();
			api.setState(closed.draft.id, state);
			expect(unchanged(() => ask(closed)).value).toEqual({
				kind: "conflict",
				current: { draft: { ...closed.draft, state }, revision: closed.revision },
			});
		}
	});
	it("withdraws the waiting send when the owner edits the draft", () => {
		const { draft } = mail();
		expect(answered(ask({ draft })).kind).toBe("waiting");
		expect(api.save(draft.id, 2, emailContent({ body: "DYTEST third" })).status).toBe(200);
		expect(waitingItems(draft.id)).toEqual([]);
		expect(answered(unchanged(() => ask({ draft }))).kind).toBe("conflict");
		expect(answered(ask({ draft }, { expectedRev: 3 })).kind).toBe("waiting");
	});
	it("is refused while an approved send holds the draft", async () => {
		const saved = api.box.append(api.box.create(emailContent()), emailContent(), {
			flags: [{ code: "NEW_RECIPIENT", severity: "ack", detail: "sender@example.invalid" }],
		});
		const { id } = api.propose(saved);
		expect((await api.approve(id)).state).toBe("APPROVED");
		expect(refused(unchanged(() => ask(saved)))).toBe("DRAFT_LOCKED");
	});
	it("goes through while the hub still reads other mail, and is refused for a new warning", async () => {
		const [saved, other] = [mail({ body: "DYTEST 2718281828" }), await api.box.receive()];
		api.box.unparse(other);
		expect(answered(ask(saved)).kind).toBe("waiting");
		await api.box.reparse(other, { body: "Someone else's number is 2718281828" });
		expect(refused(unchanged(() => ask(saved)))).toBe("FLAGS_CHANGED");
		expect(answered(ask(mail())).kind).toBe("waiting");
	});
	it("is refused while the hub still reads the answered mail", async () => {
		const headers = ["Message-ID: <a@example.org>"];
		const source = await api.box.receive({ headers });
		const { draft } = api.box.answer(source);
		expect(api.save(draft.id, 1, emailContent({ body: "DYTEST reply" })).status).toBe(200);
		const reply = () => ask({ draft }, { expectedRev: 2 });
		api.box.unparse(source);
		expect(refused(unchanged(reply))).toBe("MAIL_PROCESSING");
		await api.box.reparse(source, { headers });
		expect(answered(reply()).kind).toBe("waiting");
	});
	it("refuses every request without a footer policy, and a policy that isn't one", () => {
		const { session } = api.f;
		const saved = mail();
		expect(refused(unchanged(() => ask(saved, {}, { on: api.router })))).toBe("UNAVAILABLE");
		for (const policy of [{}, { footer: 1 }, { footer: "a\rb" }, { footer: "", more: 1 }])
			expect(() => createNativeApiRouter(session, undefined, policy as never)).toThrow(
				"UNAVAILABLE",
			);
	});
});

describe("what a request may say", () => {
	it("is only the revision and the time", () => {
		const { draft } = mail();
		const request = { expectedRev: 2, schedule: NOW };
		for (const more of [
			{ to: ["other@example.invalid"] },
			{ content: emailContent() },
			{ body: "DYTEST other" },
			{ footer: "" },
			{ flags: [] },
			{ flagsHash: "0".repeat(64) },
			{ contentHash: "0".repeat(64) },
			{ accountId: api.box.account.id },
			{ draftId: draft.id },
			{ requiredApprovals: 0 },
			{ undoWindowMs: 0 },
			{ snapshot: {} },
			{ approved: true },
			{ expectedRev: 0 },
			{ expectedRev: 1.5 },
			{ expectedRev: "2" },
			{ expectedRev: undefined },
			{ schedule: undefined },
			{ schedule: "now" },
			{ schedule: { kind: "soon" } },
			{ schedule: { kind: "now", undoWindowMs: 0 } },
			{ schedule: { kind: "at" } },
		])
			expect([
				more,
				unchanged(() => dispatch(target(draft.id), bytes({ ...request, ...more }))),
			]).toMatchObject([more, { status: 400, value: { code: "INVALID_REQUEST" } }]);
	});
	it("is one small strict document, sent to exactly this path", () => {
		const { draft } = mail();
		const text = JSON.stringify({ expectedRev: 2, schedule: NOW });
		const twice = `{"expectedRev":1,${text.slice(1)}`;
		const invalid = { status: 400, value: { code: "INVALID_REQUEST" } };
		for (const body of [undefined, "", "null", "[]", twice, `${text}x`, text.padEnd(1025)])
			expect([
				body,
				unchanged(() => dispatch(target(draft.id), body === undefined ? body : Buffer.from(body))),
			]).toMatchObject([body, invalid]);
		const path = target(draft.id);
		for (const [method, at] of [
			["GET", path],
			["PUT", path],
			["POST", `${path}/`],
			["POST", `${path}?x=1`],
			["POST", `${path}?afterRev=1`],
			["POST", target(draft.id.toLowerCase())],
		] as const)
			expect([
				method,
				at,
				unchanged(() => dispatch(at, method === "GET" ? undefined : Buffer.from(text), { method })),
			]).toMatchObject([method, at, invalid]);
		expect(answered(dispatch(path, Buffer.from(text.padEnd(1024)))).kind).toBe("waiting");
	});
});

describe("who may ask", () => {
	it("is nobody for a draft that isn't the owner's, known or not", () => {
		const [accountId] = seedAccounts(api.f, 1, newId()) as [string];
		const foreign = api.box.create(emailContent(), { accountId }).draft;
		for (const draft of [foreign, { ...foreign, id: newId() }])
			expect(unchanged(() => ask({ draft }))).toMatchObject({
				status: 404,
				value: { code: "NOT_FOUND" },
			});
	});
	// Last, because the revoked device is the owner's only one.
	it("is only a confirmed device that may write drafts, until it is revoked", async () => {
		const saved = mail();
		const forbidden = { status: 403, value: { code: "FORBIDDEN" } };
		const { peer } = api.unconfirmed;
		expect(unchanged(() => ask(saved, {}, { peer }))).toMatchObject(forbidden);
		api.setRights(1);
		expect(unchanged(() => ask(saved))).toMatchObject(forbidden);
		expect(unchanged(() => ask(saved, { expectedRev: 1 }))).toMatchObject(forbidden);
		api.setRights(31);
		const { native, session } = api.f;
		const id = idOf(api.client);
		const proof = await native.pins.verify(api.user, PIN, revokePinScope(id));
		session.store.write((tx) => native.registry.revoke(tx, id, { kind: "device", id, proof }));
		expect(unchanged(() => ask(saved))).toMatchObject(forbidden);
	});
});
