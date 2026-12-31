import { copyFileSync } from "node:fs";
import path from "node:path";
import type { EventFrame } from "@draftyak/protocol/device-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NativeAccounts } from "../../../src/accounts/records.ts";
import { GMAIL_FLOW_TTL_MS } from "../../../src/channels/gmail/connection/flow-values.ts";
import { CredentialVault } from "../../../src/credentials/vault.ts";
import { EventLog } from "../../../src/events/log.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { nativePluginInputs } from "../../../src/lifecycle/native-session-context.ts";
import { requireLoopbackNetworkGuard } from "../../helpers/loopback-network.ts";
import type { DeviceFixture } from "./device-fixture.ts";

requireLoopbackNetworkGuard();
const { deviceFixture, FLOW, kept, NEW_MAILBOX, NOTHING, refused, VERSIONS } = await import(
	"./device-fixture.ts"
);
const { MAILBOX, SOCKET_WAIT } = await import("./google-fixture.ts");
const { mailSource } = await import("../../api/mail-fixture.ts");

const OTHER_MAILBOX = "second@draftyak.example";
const READ_ONLY = { ...NEW_MAILBOX, mode: "read_only", alias: "reading" };
let f: DeviceFixture;
beforeEach(async () => {
	f = await deviceFixture();
	await f.switchOn();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await f.close();
});

const again = (accountId: string, mode = "full") => ({ accountId, mode, disclosureVersion: 3 });
const accountOf = (id: string, alias: string, mode = "full", address = MAILBOX) => ({
	id,
	alias,
	mode,
	status: "active",
	address,
});
const tokensOf = (owner: string, generation = 1) => ({ owner, generation, status: "active" });
/** How often the app was told to ask again about this account, and about nothing else. */
const changes = (frames: readonly EventFrame[], accountId: string): number =>
	frames.filter(
		(frame) =>
			frame.type === "event" && frame.kind === "accounts.changed" && frame.ids.join() === accountId,
	).length;
/** What is stored of the accounts; the newest flow and the used approvals are left out. */
const connections = () => {
	const { flow: _flow, approvals: _approvals, ...rest } = kept(f.session);
	return rest;
};
/** The mailbox that Google names for the next sign-in. */
const answerAs = (emailAddress: string): void =>
	f.google.next("/profile", {
		kind: "reply",
		status: 200,
		body: JSON.stringify({ emailAddress, messagesTotal: 1, threadsTotal: 1, historyId: "1" }),
	});
/** As another of the hub's services would do it. */
function rename(accountId: string, alias: string): void {
	const { audit, devices } = f.session;
	const { database } = nativePluginInputs(f.session);
	const accounts = new NativeAccounts(database, new EventLog(database, Date.now), audit, Date.now);
	const owner = devices.currentState().ownerUserId as string;
	database.write((scope) => {
		const { account, generation } =
			accounts.get(scope, owner, accountId) ?? expect.unreachable("no account");
		accounts.replace(scope, { ...account, alias }, generation);
	});
}

describe("a Gmail account from the app's sign-in to the owner's PIN", () => {
	it("connects a new mailbox and tells the app each time to ask again", async () => {
		const { frames } = await f.events();
		const flow = await f.start({ ...NEW_MAILBOX, alias: "work" });
		const { accountId } = flow;
		const seen = (count: number) =>
			vi.waitFor(() => expect(changes(frames, accountId)).toBe(count), SOCKET_WAIT);
		await seen(1);
		expect(await f.toReview(flow)).toMatchObject({ phase: "review", address: MAILBOX });
		// Google's answer comes when no request is open, so the app has to hear of it.
		await seen(3);
		const { review, signed } = await f.sign(accountId);
		expect(review).toMatchObject({
			kind: "account.connect",
			subject: { account: accountId, alias: "work", mode: "full", address: MAILBOX },
		});
		expect(kept(f.session)).toEqual({ ...NOTHING, flow: "review none" });

		expect(await f.approve(signed)).toEqual({
			status: "200",
			value: { kind: "admin.v1", id: review.id },
		});
		expect(await f.current()).toMatchObject({ phase: "connected", cleanup: "none" });
		await vi.waitFor(() => expect(changes(frames, accountId)).toBeGreaterThan(3), SOCKET_WAIT);
		expect(await f.call(f.phone, "GET", "/api/v1/accounts")).toMatchObject({
			status: "200",
			value: { accounts: [{ account: { id: accountId, status: "active", address: MAILBOX } }] },
		});
		const connected = kept(f.session);
		expect(connected).toEqual({
			accounts: [accountOf(accountId, "work")],
			tokens: [tokensOf(accountId)],
			bindings: 1,
			clients: 1,
			clientSecrets: 1,
			flow: "connected none",
			approvals: 1,
		});

		expect(await f.approve(signed)).toEqual(refused(409, "CHALLENGE_INVALID"));
		expect(await f.open(accountId)).toEqual(refused(409, "STALE"));
		expect(kept(f.session)).toEqual(connected);
	});

	it("gives a read-only mailbox more access by a new sign-in only", async () => {
		const { accountId } = await f.connect(READ_ONLY);
		const reading = accountOf(accountId, "reading", "read_only");
		expect(kept(f.session).accounts).toEqual([reading]);
		expect(
			await f.call(f.desktop, "POST", "/device/v1/operations", {
				kind: "account.mode-full",
				ids: [accountId],
			}),
		).toEqual(refused(409, "STALE"));

		const flow = await f.signIn(again(accountId));
		expect(flow).toMatchObject({ accountId, reconnect: true, phase: "review", mode: "full" });
		expect(connections()).toEqual({
			accounts: [reading],
			tokens: [tokensOf(accountId)],
			bindings: 1,
			clients: 1,
			clientSecrets: 1,
		});
		const { signed } = await f.sign(accountId);
		expect((await f.approve(signed)).status).toBe("200");
		expect(connections()).toEqual({
			accounts: [accountOf(accountId, "reading")],
			tokens: [tokensOf(accountId, 2)],
			bindings: 1,
			clients: 1,
			clientSecrets: 1,
		});
	});

	it("connects a second mailbox beside the first, whatever becomes of its sign-in", async () => {
		const first = await f.connect({ ...NEW_MAILBOX, alias: "one" });
		const before = connections();
		answerAs(OTHER_MAILBOX);
		const dropped = await f.signIn({ ...NEW_MAILBOX, alias: "two" });
		const late = await f.sign(dropped.accountId);
		await f.cancel(dropped);
		expect(await f.approve(late.signed)).toEqual(refused(409, "STALE"));
		// The same mailbox a second time is no second account.
		expect(await f.signIn({ ...NEW_MAILBOX, alias: "two" })).toMatchObject({
			phase: "failed",
			reason: "already-connected",
		});
		expect(connections()).toEqual(before);

		answerAs(OTHER_MAILBOX);
		const second = await f.connect({ ...NEW_MAILBOX, alias: "two" });
		expect(connections()).toEqual({
			accounts: [
				accountOf(first.accountId, "one"),
				accountOf(second.accountId, "two", "full", OTHER_MAILBOX),
			],
			tokens: [tokensOf(first.accountId), tokensOf(second.accountId)],
			bindings: 2,
			clients: 2,
			clientSecrets: 2,
		});
	});
});

describe("the stored mail of a mailbox that is signed in again", () => {
	it("stays as it was, whatever the mode, and is never shown in another mailbox", async () => {
		const { accountId } = await f.connect(READ_ONLY);
		for (const namespace of ["content", "rawcontent"]) await f.session.store.migrate(namespace);
		const box = await mailSource(f.session).mailbox(accountId);
		box.seed([
			{ thread: "DYTEST-one", at: 1 },
			{ thread: "DYTEST-two", at: 2 },
		]);
		const list = (id = accountId) =>
			f.call(f.desktop, "GET", `/api/v1/conversations?accountId=${id}`);
		const before = await list();
		expect(before).toMatchObject({ status: "200", value: { conversations: [{}, {}] } });
		for (const mode of ["read_only", "full", "full"]) {
			expect((await f.connect(again(accountId, mode))).phase).toBe("connected");
			expect(await list(), mode).toEqual(before);
		}
		await f.restart();
		expect(await list()).toEqual(before);

		answerAs(OTHER_MAILBOX);
		const other = await f.connect({ ...NEW_MAILBOX, alias: "two" });
		expect((await list(other.accountId)).value).toMatchObject({ conversations: [] });
		expect(await list()).toEqual(before);
	});
});

describe("what the owner's approval of a sign-in refuses", () => {
	it("starts nothing while the plugin is off, or for a device without the right", async () => {
		await f.switchOff();
		const start = (device = f.desktop) => f.call(device, "POST", `${FLOW}/start`, NEW_MAILBOX);
		expect(await start()).toEqual(refused(503, "UNAVAILABLE"));
		expect(await start(f.phone)).toEqual(refused(403, "FORBIDDEN"));
		expect(await f.open(newId())).toEqual(refused(404, "NOT_FOUND"));
		expect(kept(f.session)).toEqual({ ...NOTHING, flow: undefined });
		await f.switchOn();
		expect((await start()).status).toBe("200");
	});

	it("takes neither a wrong PIN nor another device, and then still the owner's own", async () => {
		const flow = await f.signIn();
		const { accountId } = flow;
		for (const [device, code] of [
			[f.phone, refused(403, "FORBIDDEN")],
			[f.second, refused(404, "NOT_FOUND")],
		] as const) {
			expect(await f.call(device, "GET", `${FLOW}/current`)).toEqual(code);
			expect(await f.call(device, "POST", `${FLOW}/cancel`, { flowId: flow.id })).toEqual(code);
			expect(await f.open(accountId, device)).toEqual(code);
			expect((await f.call(device, "POST", `${FLOW}/start`, NEW_MAILBOX)).status).toBe(
				device === f.phone ? "403" : "503",
			);
		}
		const wrong = await f.sign(accountId, "111111");
		expect(await f.approve(wrong.signed)).toEqual(refused(403, "PIN_INVALID"));
		const { signed } = await f.sign(accountId);
		expect((await f.approve(signed, f.second)).status).not.toBe("200");
		expect((await f.approve(signed, f.phone)).status).toBe("403");
		expect(kept(f.session)).toEqual({ ...NOTHING, flow: "review none" });

		const last = await f.sign(accountId);
		// Sent twice at once, it counts once.
		const answers = await Promise.all([f.approve(last.signed), f.approve(last.signed)]);
		expect(answers.map(({ status }) => status).toSorted()).toEqual(["200", "409"]);
		expect(connections()).toMatchObject({ accounts: [{ id: accountId }], bindings: 1 });
	});

	it.each([
		[
			"ran out",
			"expired",
			async () => {
				f.clock.skipped += 90_000;
			},
		],
		["lost its plugin", "installation-changed", () => f.switchOff()],
		["met a new version", "installation-changed", () => f.switchOn(VERSIONS[1])],
	])("ends a sign-in that %s before the approval", async (_name, reason, change) => {
		const { accountId } = await f.signIn();
		// The approval is asked for so late that the sign-in ends before the challenge does.
		f.clock.skipped += GMAIL_FLOW_TTL_MS - 90_000;
		const { signed } = await f.sign(accountId);
		await change();
		expect(await f.approve(signed)).toEqual(refused(409, "STALE"));
		await vi.waitFor(async () => {
			expect(await f.current()).toMatchObject({ phase: "failed", reason, cleanup: "revoked" });
		}, SOCKET_WAIT);
		expect(await f.open(accountId)).toEqual(refused(409, "STALE"));
		expect(kept(f.session)).toEqual({ ...NOTHING, flow: `failed ${reason} revoked` });
	});

	it("takes no approval for another mode, client, name or mailbox than it showed", async () => {
		const { accountId } = await f.connect(READ_ONLY);
		const before = connections();
		const signInAgain = async (mode: string, clientId?: string) =>
			f.toReview(await f.start(again(accountId, mode)), clientId);
		const stale = async (signed: Parameters<typeof f.approve>[0]) => {
			expect(await f.approve(signed)).toEqual(refused(409, "STALE"));
			expect(connections()).toEqual(before);
		};
		const reading = await signInAgain("read_only");
		const shownReading = await f.sign(accountId);
		await f.cancel(reading);
		const full = await signInAgain("full");
		await stale(shownReading.signed);
		const shownFull = await f.sign(accountId);
		await f.cancel(full);
		const other = await signInAgain("full", "DYTEST-second-client");
		await stale(shownFull.signed);

		const shownName = await f.sign(accountId);
		rename(accountId, "renamed");
		expect(await f.approve(shownName.signed)).toEqual(refused(409, "STALE"));
		const renamed = { ...before, accounts: [accountOf(accountId, "renamed", "read_only")] };
		expect(connections()).toEqual(renamed);
		// The sign-in still waits: what the owner sees next has the new name.
		const { review } = await f.sign(accountId);
		expect(review.subject).toMatchObject({ alias: "renamed", mode: "full" });
		await f.cancel(other);

		answerAs(OTHER_MAILBOX);
		expect(await signInAgain("full")).toMatchObject({ phase: "failed", reason: "wrong-mailbox" });
		expect(connections()).toEqual(renamed);
	});
});

describe("a hub that stops while the owner approves", () => {
	/** The database files as a crash at this moment would leave them. */
	const crash = (): string => {
		const folder = f.files.scratch();
		for (const name of ["draftyak.db", "draftyak.db-wal"])
			copyFileSync(path.join(path.dirname(f.files.database), name), path.join(folder, name));
		return folder;
	};

	it("has connected nothing before the approval is saved, and everything after it", async () => {
		const { accountId } = await f.signIn();
		const { signed } = await f.sign(accountId);
		const store = CredentialVault.prototype.createInTransaction;
		let before: string | undefined;
		vi.spyOn(CredentialVault.prototype, "createInTransaction").mockImplementation(function (
			this: CredentialVault,
			...input
		) {
			const reference = store.apply(this, input);
			// The tokens are the last thing that the approval's transaction stores.
			if (input[1].kind === "gmail-oauth") before ??= crash();
			return reference;
		});
		expect((await f.approve(signed)).status).toBe("200");
		const after = crash();

		await f.restart(before ?? expect.unreachable("no tokens were stored"));
		expect(kept(f.session)).toEqual({ ...NOTHING, flow: "review none" });
		expect(await f.current()).toMatchObject({
			accountId,
			phase: "failed",
			reason: "interrupted",
			cleanup: "unconfirmed",
		});
		expect(await f.approve(signed)).toEqual(refused(409, "CHALLENGE_INVALID"));
		expect(await f.open(accountId)).toEqual(refused(404, "NOT_FOUND"));
		expect((await f.connect()).phase).toBe("connected");

		await f.restart(after);
		expect(kept(f.session)).toMatchObject({
			accounts: [{ id: accountId, status: "active" }],
			tokens: [tokensOf(accountId)],
			bindings: 1,
			clients: 1,
			flow: "connected none",
			approvals: 1,
		});
		expect(await f.current()).toMatchObject({ accountId, phase: "connected" });
		expect((await f.connect(again(accountId))).phase).toBe("connected");
	});

	it("answers nobody once it is locked and has connected nothing", async () => {
		const { accountId } = await f.signIn();
		const { signed } = await f.sign(accountId);
		await f.session.close();
		await expect(f.approve(signed)).rejects.toThrow();
		await f.restart();
		expect(kept(f.session)).toEqual({ ...NOTHING, flow: "review none" });
	});
});
