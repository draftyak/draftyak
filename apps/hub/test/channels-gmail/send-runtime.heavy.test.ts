import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type {
	ConnectedMailbox,
	GoogleRequest,
	RuntimeHub as Hub,
	SentItem,
} from "./send-runtime-fixture.ts";

requireLoopbackNetworkGuard();
const { HOUR, inMinutes, isSend, MINUTE, RuntimeHub, SECOND } = await import(
	"./send-runtime-fixture.ts"
);

let hub: Hub;
let mailbox: ConnectedMailbox;
beforeEach(async () => {
	hub = await RuntimeHub.open({ address: "dytest-owner@gmail.com" });
	mailbox = hub.mailboxes[0] ?? expect.unreachable("no mailbox");
	await hub.start();
});
afterEach(async () => {
	await hub.close();
});

const draftOf = ({ draftId }: SentItem): unknown =>
	hub.drafts<{ draft: { state: string } }>("GET", `drafts/${draftId}`).draft.state;
/** One mail in the answered thread, and everything that the hub keeps says so. */
function expectArrived(item: SentItem): void {
	const { gmail, threadId } = mailbox;
	expect(hub.google.sends()).toHaveLength(1);
	const mail = gmail.message("sent_1");
	expect(mail).toMatchObject({ threadId, labelIds: ["SENT"] });
	expect(Buffer.from(mail.raw).toString()).toContain("In-Reply-To: <question@mail.example>");
	expect(() => gmail.message("sent_2")).toThrow();
	expect(hub.state(item)).toEqual({ state: "SENT", reason: null });
	expect(hub.receipt(item)).toMatchObject({
		message: { providerId: "sent_1", threadId, labelIds: ["SENT"] },
	});
	expect(draftOf(item)).toBe("sent");
}

describe("a reply that the owner's device approves for a time", () => {
	it("arrives once, in its thread, when its time has come", async () => {
		const schedule = inMinutes(2),
			item = await hub.approve(mailbox, schedule);
		await hub.pass(schedule.notBefore - hub.clock.wall - 5 * SECOND);
		expect(hub.state(item)).toEqual({ state: "SCHEDULED", reason: null });
		expect(hub.google.sends()).toEqual([]);
		await hub.passUntil(schedule.notBefore);
		expectArrived(item);
		await hub.pass(10 * MINUTE, 5 * SECOND);
		expectArrived(item);
		expect(hub.run.errors).toEqual([]);
	});

	it("arrives once when the hub was stopped and started again before that time", async () => {
		const schedule = inMinutes(5),
			item = await hub.approve(mailbox, schedule);
		await hub.pass(MINUTE);
		expect(await hub.stop()).toMatchObject({ outstanding: 0, failures: 0 });
		await hub.pass(MINUTE);
		expect(hub.google.sends()).toEqual([]);
		await hub.start();
		expect(hub.state(item)).toEqual({ state: "SCHEDULED", reason: null });
		await hub.passUntil(schedule.notBefore);
		expectArrived(item);
		await hub.stop();
		await hub.start();
		await hub.pass(10 * MINUTE, 5 * SECOND);
		expectArrived(item);
	});

	it("arrives once when Gmail's answer gets lost, also over a restart", async () => {
		hub.google.fate = (request) => (isSend(request) ? "lose" : undefined);
		const schedule = inMinutes(2),
			item = await hub.approve(mailbox, schedule);
		await hub.passUntil(schedule.notBefore);
		expect(hub.google.sends()).toHaveLength(1);
		await hub.stop();
		await hub.start();
		await hub.pass(HOUR, 10 * SECOND);
		expectArrived(item);
	});
});

describe("a reply that Gmail took while the hub doesn't know it", () => {
	it("is found when the hub's clock is ten minutes ahead of Google's", async () => {
		hub.googleAheadMs = -10 * MINUTE;
		hub.google.fate = (request) => (isSend(request) ? "lose" : undefined);
		const item = await hub.approve(mailbox);
		await hub.pass(MINUTE);
		await hub.pass(HOUR, 10 * SECOND);
		expectArrived(item);
	});

	it("is found when Gmail names it, but can't show it for four minutes", async () => {
		const isReadBack = ({ method, path }: GoogleRequest): boolean =>
			method === "GET" && path.startsWith("/messages/sent_1");
		let hiddenUntil: number | undefined;
		hub.google.fate = (request) => {
			if (isReadBack(request) && hiddenUntil === undefined) {
				hiddenUntil = hub.clock.wall + 4 * MINUTE;
				return "lose";
			}
			if (hiddenUntil === undefined || hub.clock.wall > hiddenUntil) return undefined;
			if (isReadBack(request)) return { status: 404, body: { error: { code: 404 } } };
			return request.path.startsWith("/messages?") ? { status: 200, body: {} } : undefined;
		};
		const item = await hub.approve(mailbox);
		await hub.pass(MINUTE);
		await hub.pass(HOUR, 10 * SECOND);
		expect(hiddenUntil).toBeDefined();
		expectArrived(item);
	});
});
