import {
	AttachmentPart,
	checkAttachmentPart,
	ATTACHMENT_PART_BYTES as PART,
} from "@draftyak/protocol/device-api";
import { MessageBody } from "@draftyak/protocol/inbox-api";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { Mailbox } from "../drafts/mailbox-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import { closeRunning, runHub } from "./running.ts";
import { answer, http, type PreparedStandings, prepareStandings, reply } from "./standings.ts";

requireLoopbackNetworkGuard();
const [
	{ newId },
	{ RAW_CONTENT_MAX_BYTES },
	{ fileOf, mailWithFiles, sha256 },
	{ giveAccount },
	{ mailbox },
	{ sessionFixture },
] = await Promise.all([
	import("../../src/kernel/ids.ts"),
	import("../../src/sync/raw-store.ts"),
	import("../api/attachment-mail.ts"),
	import("../api/mail-fixture.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("../lifecycle/session-helpers.ts"),
]);

const PARTS = "/device/v1/attachments/parts";
let fixture: SessionFixture;
let prepared: PreparedStandings;
let port: number;
let session: HubSession;
const boxes: Mailbox[] = [];

beforeAll(async () => {
	fixture = sessionFixture("draftyak-attachments-");
	prepared = await prepareStandings(fixture);
	({ port, session } = await runHub(fixture));
}, 120_000);
afterAll(async () => {
	for (const box of boxes) box.destroy();
	await closeRunning();
	await fixture?.remove();
}, 60_000);

function box(): Mailbox {
	const { store, audit, devices } = session;
	const { ownerUserId } = devices.currentState();
	if (!ownerUserId) throw new Error("The hub has no owner");
	const parts = { store, audit, devices, key: fixture.key(), ownerUserId };
	const created = mailbox(parts, `dytest-${boxes.length}@example.invalid`);
	boxes.push(created);
	return created;
}
const request = (value: unknown): string =>
	http(port, "POST", PARTS, [], typeof value === "string" ? value : JSON.stringify(value));
/** The status with its error code, as the smallest device with the right to read gets it. */
const answered = (value: unknown): Promise<string> =>
	answer(port, prepared.identities.cli, request(value));

interface Listed {
	readonly size: number;
	readonly sha256: string;
}
/** The mail's own list, from the route that the app reads it from. */
async function list(messageId: string): Promise<readonly [Listed, ...Listed[]]> {
	const { status, body } = await reply(
		port,
		prepared.identities.cli,
		http(port, "GET", `/api/v1/messages/${messageId}/body`),
	);
	expect(status).toBe("200");
	const [first, ...others] = MessageBody.parse(JSON.parse(body)).attachments;
	if (!first) throw new Error("The mail lists no file");
	return [first, ...others];
}
/** The whole file, asked for and checked part by part as the app does it. */
async function fetched(
	messageId: string,
	listed: Listed,
	device = prepared.identities.cli,
): Promise<Buffer> {
	const parts: Buffer[] = [];
	for (let offset = 0; offset === 0 || offset < listed.size; offset += PART) {
		const asked = { messageId, sha256: listed.sha256, offset };
		const { status, body } = await reply(port, device, request(asked));
		expect(status, `${offset}`).toBe("200");
		const part = AttachmentPart.parse(JSON.parse(body));
		expect(checkAttachmentPart(part, asked, listed.size), `${offset}`).toBe(true);
		parts.push(Buffer.from(part.data, "base64url"));
	}
	return Buffer.concat(parts);
}

it("hands the files of a mail to a device part by part, exactly as its list names them", async () => {
	const files = [new Uint8Array(), fileOf(PART, 1), fileOf(PART + 1, 2), fileOf(PART, 1)];
	const { messageId } = await box().receive({ raw: mailWithFiles(files) });
	const listed = await list(messageId);
	expect(listed.map(({ size, sha256 }) => ({ size, sha256 }))).toEqual(
		files.map((file) => ({ size: file.byteLength, sha256: sha256(file) })),
	);
	for (const [index, file] of files.entries())
		expect((await fetched(messageId, listed[index] as Listed)).equals(file), `${index}`).toBe(true);
});

it("hands out the file of the largest mail that the hub stores", async () => {
	// 57 bytes are one line of 78 characters; the rest is for the mail around them.
	const file = fileOf(Math.floor((RAW_CONTENT_MAX_BYTES - 1000) / 78) * 57, 3);
	const raw = mailWithFiles([file]);
	expect(RAW_CONTENT_MAX_BYTES - raw.byteLength).toBeGreaterThanOrEqual(0);
	expect(RAW_CONTENT_MAX_BYTES - raw.byteLength).toBeLessThan(1000);
	const { messageId } = await box().receive({ raw });
	const [listed] = await list(messageId);
	// Taking it apart can last longer than one request may. The hub goes on, so the app asks again.
	await vi.waitFor(
		async () => expect(await answered({ messageId, sha256: listed.sha256, offset: 0 })).toBe("200"),
		{ timeout: 60_000, interval: 1_000 },
	);
	expect((await fetched(messageId, listed)).equals(file)).toBe(true);
}, 120_000);

it("hands a file to two devices at once", async () => {
	const file = fileOf(2 * PART + 5, 7);
	const { messageId } = await box().receive({ raw: mailWithFiles([file]) });
	const [listed] = await list(messageId);
	const { cli, mobile } = prepared.identities;
	const given = await Promise.all(
		[cli, mobile].map((device) => fetched(messageId, listed, device)),
	);
	expect(given.map((bytes) => bytes.equals(file))).toEqual([true, true]);
});

it("tells an unknown message, an unlisted file, another owner's mail and the end alike", async () => {
	const file = fileOf(PART + 1, 4);
	const [mine, theirs] = [box(), box()];
	const { messageId } = await mine.receive({ raw: mailWithFiles([file]) });
	const other = await mine.receive({ raw: mailWithFiles([fileOf(10, 5)]) });
	const foreign = await theirs.receive({ raw: mailWithFiles([file]) });
	const asked = { messageId, sha256: sha256(file), offset: 0 };
	expect(await answered(asked)).toBe("200");
	expect(await answered({ ...asked, messageId: foreign.messageId })).toBe("200");
	giveAccount(session.store, theirs.account.id, newId());
	for (const change of [
		{ messageId: newId() },
		{ messageId: other.messageId },
		{ messageId: foreign.messageId },
		{ sha256: sha256(fileOf(10, 5)) },
		{ offset: 2 * PART },
	])
		expect(await answered({ ...asked, ...change }), JSON.stringify(change)).toBe("404 NOT_FOUND");
	for (const value of [
		{ ...asked, offset: 1 },
		{ ...asked, offset: PART - 1 },
		{ ...asked, offset: `${PART}` },
		{ ...asked, filename: "dytest.bin" },
		{ messageId, sha256: asked.sha256 },
		"not json",
	])
		expect(await answered(value), JSON.stringify(value)).toBe("400 INVALID_REQUEST");
	expect(await answered(JSON.stringify(asked) + " ".repeat(1024))).toBe("413 TOO_LARGE");
	expect(await answer(port, prepared.identities.cli, http(port, "GET", PARTS))).toBe(
		"400 INVALID_REQUEST",
	);
});

it("gives no further part once the message or its account is gone", async () => {
	const file = fileOf(PART + 1, 6);
	const mine = box();
	const [first, second] = [
		await mine.receive({ raw: mailWithFiles([file]) }),
		await mine.receive({ raw: mailWithFiles([file]) }),
	];
	const part = ({ messageId }: typeof first, offset: number): Promise<string> =>
		answered({ messageId, sha256: sha256(file), offset });
	expect([await part(first, 0), await part(second, 0)]).toEqual(["200", "200"]);
	mine.remove(first);
	expect([await part(first, PART), await part(second, PART)]).toEqual(["404 NOT_FOUND", "200"]);
	mine.changeMode("read_only");
	expect(await part(second, PART)).toBe("404 NOT_FOUND");
});

it("stops while it takes a mail apart, and gives the file once it runs again", async () => {
	const file = fileOf(8 * 1_048_576, 8);
	const { messageId } = await box().receive({ raw: mailWithFiles([file]) });
	const [listed] = await list(messageId);
	const unfinished = answered({ messageId, sha256: listed.sha256, offset: 0 });
	// An answer to a later request shows that the hub has this one.
	const status = http(port, "GET", "/device/v1/status");
	expect(await answer(port, prepared.identities.cli, status)).toBe("200");
	await closeRunning();
	expect(await unfinished).not.toBe("200");
	({ port, session } = await runHub(fixture));
	expect((await fetched(messageId, listed)).equals(file)).toBe(true);
}, 60_000);
