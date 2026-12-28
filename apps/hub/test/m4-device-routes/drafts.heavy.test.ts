import { createHash } from "node:crypto";
import type { CurrentDraft } from "@draftyak/protocol/draft-read";
import type { DeviceCapability } from "@draftyak/protocol/entities/device";
import {
	DRAFT_COMMAND_BYTES,
	DRAFT_REQUEST_BYTES,
	DraftDiscardResult,
	DraftRevisionPage,
	DraftSaveResult,
	DraftSendResult,
	ReplyDraftResult,
} from "@draftyak/protocol/inbox-api";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { Mailbox } from "../drafts/mailbox-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import { closeRunning, runHub } from "./running.ts";
import {
	answer,
	http,
	type PreparedStandings,
	prepareStandings,
	reply,
	type Standing,
} from "./standings.ts";

requireLoopbackNetworkGuard();
const [
	{ SEND_REQUEST_BYTES },
	{ maskOf },
	{ newId },
	{ emailContent, mailbox },
	{ sessionFixture },
] = await Promise.all([
	import("../../src/api/draft-paths.ts"),
	import("../../src/authz/decide.ts"),
	import("../../src/kernel/ids.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("../lifecycle/session-helpers.ts"),
]);

const NOW = { kind: "now" };
const FORBIDDEN = { status: 403, body: { code: "FORBIDDEN" } };
const NOT_FOUND = { status: 404, body: { code: "NOT_FOUND" } };
let fixture: SessionFixture;
let prepared: PreparedStandings;
let port: number;
let session: HubSession;
let box: Mailbox;

beforeAll(async () => {
	fixture = sessionFixture("draftyak-device-drafts-");
	prepared = await prepareStandings(fixture);
	({ port, session } = await runHub(fixture, { footerPolicy: { footer: "DYTEST footer" } }));
	const { store, audit, devices } = session;
	const { ownerUserId } = devices.currentState();
	if (!ownerUserId) throw new Error("The hub has no owner");
	box = mailbox({ store, audit, devices, key: fixture.key(), ownerUserId });
}, 120_000);
afterAll(async () => {
	box?.destroy();
	await closeRunning();
	await fixture?.remove();
}, 60_000);

interface Answer {
	readonly status: number;
	readonly body: unknown;
}
async function ask(standing: Standing, target: string, value?: unknown): Promise<Answer> {
	const bytes =
		value === undefined
			? http(port, "GET", target)
			: http(port, "POST", target, [], JSON.stringify(value));
	const { status, body } = await reply(port, prepared.identities[standing], bytes);
	const text = Buffer.from(body, "latin1").toString("utf8");
	return { status: Number(status), body: JSON.parse(text) };
}
/** One digest of everything that a request for a draft or a send could change. */
function stored(): string {
	const hash = createHash("sha256");
	session.store.read((db) => {
		for (const table of [
			"native_drafts",
			"native_draft_revisions",
			"native_draft_locks",
			"native_reply_sources",
			"outbox",
			"approvals",
			"approval_challenges",
			"native_send_attempts",
			"audit_events",
		])
			for (const row of db
				.all(`SELECT * FROM main.${table}`)
				.map((row) => JSON.stringify(row))
				.sort())
				hash.update(`${table} ${row}\n`);
	});
	return hash.digest("hex");
}
/** How many approvals, approval challenges and tries to send the hub has. */
const approvedOrSent = (): (number | undefined)[] =>
	session.store.read((db) =>
		["approvals", "approval_challenges", "native_send_attempts"].map(
			(table) => db.get<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`)?.n,
		),
	);
const draftPath = (draftId: string, rest = ""): string => `/api/v1/drafts/${draftId}${rest}`;
const email = (body: string) => ({ expectedRev: 1, content: emailContent({ body }) });
const saved = ({ status, body }: Answer): DraftSaveResult => {
	expect(status).toBe(200);
	return DraftSaveResult.parse(body);
};
const asked = ({ status, body }: Answer): DraftSendResult => {
	expect(status).toBe(200);
	return DraftSendResult.parse(body);
};
/** Every request that changes something, each with a body that its route takes. */
const changes = (draftId: string, messageId: string) =>
	[
		[draftPath(draftId, "/revisions"), email("DYTEST not saved")],
		[`/api/v1/messages/${messageId}/drafts`, { mode: "reply" }],
		[draftPath(draftId, "/discard"), { expectedRev: 1 }],
		[draftPath(draftId, "/send-requests"), { expectedRev: 1, schedule: NOW }],
	] as const;
const reads = (draftId: string, conversationId: string | null, outboxId: string) => [
	`/api/v1/drafts?conversationId=${conversationId}`,
	draftPath(draftId),
	draftPath(draftId, "/revisions"),
	`/api/v1/outbox?accountId=${box.account.id}`,
	`/api/v1/outbox/${outboxId}`,
];

it("takes a reply from its start to a send that waits for the owner's approval", async () => {
	const { messageId, conversationId } = await box.receive({
		headers: ["Message-ID: <dytest@example.invalid>"],
	});
	const started = ReplyDraftResult.parse(
		(await ask("mobile", `/api/v1/messages/${messageId}/drafts`, { mode: "reply" })).body,
	);
	if (started.outcome !== "created") throw new Error(`DYTEST reply ${started.outcome}`);
	const { draft, revision } = started.current;
	expect(draft).toMatchObject({ conversationId, rev: 1, state: "open" });
	expect(await ask("cli", `/api/v1/drafts?conversationId=${conversationId}`)).toEqual({
		status: 200,
		body: { conversationId, drafts: [draft] },
	});

	const content = { ...revision.content, body: "DYTEST reply" };
	const { outcome, current } = saved(
		await ask("desktop", draftPath(draft.id, "/revisions"), { expectedRev: 1, content }),
	);
	expect(outcome).toBe("saved");
	expect(current.revision).toMatchObject({ rev: 2, author: { kind: "owner" }, content });
	expect(await ask("cli", draftPath(draft.id))).toEqual({ status: 200, body: current });
	expect(await ask("cli", draftPath(draft.id, "/revisions?afterRev=1"))).toEqual({
		status: 200,
		body: { draftId: draft.id, revisions: [current.revision], nextAfterRev: null },
	});

	// Every device that asks for this revision gets the same send, also at the same time.
	const request = { expectedRev: 2, schedule: NOW };
	const answers = await Promise.all(
		(["mobile", "cli", "desktop"] as const).map(async (standing) =>
			asked(await ask(standing, draftPath(draft.id, "/send-requests"), request)),
		),
	);
	const [first] = answers;
	if (first?.kind !== "waiting") throw new Error("DYTEST send does not wait");
	expect(answers).toEqual([first, first, first]);
	const { item } = first;
	expect(item).toMatchObject({ draftId: draft.id, rev: 2, state: "PENDING_APPROVAL" });
	expect(await ask("cli", `/api/v1/outbox?accountId=${box.account.id}`)).toEqual({
		status: 200,
		body: { accountId: box.account.id, items: [item], nextBefore: null },
	});
	expect(await ask("mobile", `/api/v1/outbox/${item.id}`)).toEqual({ status: 200, body: item });
	expect(approvedOrSent()).toEqual([0, 0, 0]);

	expect(await ask("desktop", draftPath(draft.id, "/discard"), { expectedRev: 2 })).toMatchObject({
		status: 200,
		body: { outcome: "locked", reason: "PENDING_APPROVAL" },
	});
	// A new text withdraws the send, so that nobody approves the old one.
	const next = { ...content, body: "DYTEST better reply" };
	await ask("cli", draftPath(draft.id, "/revisions"), { expectedRev: 2, content: next });
	expect((await ask("cli", `/api/v1/outbox/${item.id}`)).body).toMatchObject({
		id: item.id,
		state: "SUPERSEDED",
	});
	const dropped = await ask("mobile", draftPath(draft.id, "/discard"), { expectedRev: 3 });
	expect(DraftDiscardResult.parse(dropped.body).outcome).toBe("discarded");
	expect(asked(await ask("desktop", draftPath(draft.id, "/send-requests"), request)).kind).toBe(
		"conflict",
	);
});

it("saves nothing over a newer revision of another device", async () => {
	const { draft } = box.create(emailContent({ body: "DYTEST first" }));
	const revisions = draftPath(draft.id, "/revisions");
	const phone = saved(await ask("mobile", revisions, email("DYTEST from the phone")));
	expect(phone.outcome).toBe("saved");
	const before = stored();
	const late = saved(await ask("desktop", revisions, email("DYTEST from the desktop")));
	expect(late).toEqual({ outcome: "conflict", current: phone.current });
	expect(await ask("desktop", draftPath(draft.id, "/discard"), { expectedRev: 1 })).toEqual({
		status: 200,
		body: { outcome: "conflict", current: phone.current },
	});
	expect(
		asked(
			await ask("desktop", draftPath(draft.id, "/send-requests"), {
				expectedRev: 1,
				schedule: NOW,
			}),
		),
	).toEqual({ kind: "conflict", current: phone.current });
	expect(stored()).toBe(before);

	const together = await Promise.all(
		(["desktop", "mobile", "cli"] as const).map(async (standing) => {
			const content = emailContent({ body: `DYTEST from ${standing}` });
			return saved(await ask(standing, revisions, { expectedRev: 2, content }));
		}),
	);
	const won = together.filter(({ outcome }) => outcome === "saved");
	expect(won).toHaveLength(1);
	const current = won[0]?.current as CurrentDraft;
	expect(together.map((result) => result.current)).toEqual([current, current, current]);
	const { revisions: kept } = DraftRevisionPage.parse((await ask("cli", revisions)).body);
	expect(kept.map(({ content }) => content.body)).toEqual([
		"DYTEST first",
		"DYTEST from the phone",
		current.revision.content.body,
	]);
});

it("refuses every device that may not, and changes nothing for it", async () => {
	const source = await box.receive({ headers: ["Message-ID: <dytest-kept@example.invalid>"] });
	const { messageId, conversationId } = source;
	const { draft } = box.answer(source);
	saved(await ask("desktop", draftPath(draft.id, "/revisions"), email("DYTEST kept")));
	const waiting = asked(
		await ask("desktop", draftPath(draft.id, "/send-requests"), { expectedRev: 2, schedule: NOW }),
	);
	if (waiting.kind !== "waiting") throw new Error("DYTEST send does not wait");
	const read = reads(draft.id, conversationId, waiting.item.id);
	const change = changes(draft.id, messageId);
	const before = stored();
	for (const standing of ["unknown", "revoked", "pending", "stale"] as const)
		for (const [target, value] of [...read.map((path) => [path] as const), ...change])
			expect(await ask(standing, target, value), `${standing} ${target}`).toEqual(FORBIDDEN);

	const allow = (...capabilities: DeviceCapability[]) =>
		session.store.write((tx) =>
			tx.run("UPDATE main.devices SET capabilities=? WHERE id=?", [
				maskOf(capabilities),
				prepared.ids.cli,
			]),
		);
	try {
		allow("read");
		for (const target of read) expect((await ask("cli", target)).status, target).toBe(200);
		for (const [target, value] of change)
			expect(await ask("cli", target, value), target).toEqual(FORBIDDEN);
		allow("draft");
		for (const target of read) expect(await ask("cli", target), target).toEqual(FORBIDDEN);
	} finally {
		allow("read", "draft");
	}
	expect(stored()).toBe(before);
});

it("tells nobody about another owner's draft or account", async () => {
	const other = { ...box.account, id: newId(), userId: newId(), pluginInstanceId: newId() };
	box.database.write((scope) =>
		box.accounts.create(scope, {
			...other,
			alias: "dytest-other",
			address: "dytest-other@example.invalid",
		}),
	);
	const conversationId = newId();
	const { draft } = box.create(emailContent(), { accountId: other.id, conversationId });
	const before = stored();
	for (const draftId of [draft.id, newId()]) {
		for (const [target, value] of changes(draftId, newId()))
			expect(await ask("desktop", target, value), target).toEqual(NOT_FOUND);
		for (const target of [draftPath(draftId), draftPath(draftId, "/revisions")])
			expect(await ask("desktop", target), target).toEqual(NOT_FOUND);
	}
	expect(await ask("desktop", `/api/v1/drafts?conversationId=${conversationId}`)).toEqual({
		status: 200,
		body: { conversationId, drafts: [] },
	});
	for (const target of [`/api/v1/outbox?accountId=${other.id}`, `/api/v1/outbox/${newId()}`])
		expect(await ask("desktop", target), target).toEqual(NOT_FOUND);
	expect(stored()).toBe(before);
});

it("takes a request up to its route's limit and refuses a larger one before its body", async () => {
	const { messageId } = await box.receive();
	const { draft } = box.create(emailContent());
	const { desktop } = prepared.identities;
	const limits = [
		DRAFT_REQUEST_BYTES,
		DRAFT_COMMAND_BYTES,
		DRAFT_COMMAND_BYTES,
		SEND_REQUEST_BYTES,
	];
	const before = stored();
	for (const [index, [target]] of changes(draft.id, messageId).entries()) {
		const announced = [
			`POST ${target} HTTP/1.1`,
			`Host: 127.0.0.1:${port}`,
			"Content-Type: application/json",
			`Content-Length: ${(limits[index] ?? 0) + 1}`,
			"",
			"",
		].join("\r\n");
		expect(await answer(port, desktop, announced), target).toBe("400 INVALID_REQUEST");
		expect(await answer(port, desktop, http(port, "POST", target)), target).toBe(
			"400 INVALID_REQUEST",
		);
	}
	expect(stored()).toBe(before);
	const text = JSON.stringify(email("DYTEST long way")).padEnd(DRAFT_REQUEST_BYTES);
	const target = draftPath(draft.id, "/revisions");
	const { status, body } = await reply(port, desktop, http(port, "POST", target, [], text));
	expect(status).toBe("200");
	expect(DraftSaveResult.parse(JSON.parse(body)).outcome).toBe("saved");
});

it("hands over a page of long revisions whole, and the rest on the next one", async () => {
	const long = (rev: number) => emailContent({ body: `${rev}${"€".repeat(99_999)}` });
	let current = box.create(long(1));
	for (let rev = 2; rev <= 8; rev++) current = box.append(current, long(rev));
	const path = draftPath(current.draft.id, "/revisions");
	const { status, body } = await ask("cli", path);
	expect(status).toBe(200);
	const { revisions, nextAfterRev } = DraftRevisionPage.parse(body);
	expect(revisions.map(({ rev }) => rev)).toEqual([1, 2, 3, 4, 5, 6, 7]);
	expect(revisions.every(({ rev, content }) => content.body === long(rev).body)).toBe(true);
	expect(await ask("cli", `${path}?afterRev=${nextAfterRev}`)).toEqual({
		status: 200,
		body: { draftId: current.draft.id, revisions: [current.revision], nextAfterRev: null },
	});
});
