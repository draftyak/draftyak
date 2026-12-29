import { DraftSendResult } from "@draftyak/protocol/inbox-api";
import { fromBase64Url } from "@draftyak/protocol/scalars";
import { renderLocalWallTime } from "@draftyak/protocol/schedule";
import { signStatement } from "@draftyak/protocol/sign";
import type { Schedule } from "@draftyak/protocol/snapshot";
import { parseStatement, requiredAckCodes } from "@draftyak/protocol/statements";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeDeviceApiContext } from "../../src/api/device/context.ts";
import type { NativeOutboxFooterPolicy } from "../../src/api/device/outbox-context.ts";
import type { CredentialValue } from "../../src/credentials/vault.ts";
import type { ChannelServiceParts } from "../../src/lifecycle/channel-services.ts";
import type { SendPath } from "../../src/lifecycle/send-path.ts";
import type { HubLifecycle } from "../../src/lifecycle/state.ts";
import type { NativeProposalRecord } from "../../src/outbox/propose.ts";
import type { HubStore } from "../../src/store/store.ts";
import type { NativeParsedRecord } from "../../src/sync/parsed.ts";
import type { Mailbox } from "../drafts/mailbox-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { FakeChannel as Channel } from "./send-path-fixture.ts";
import type { SessionFixture } from "./session-helpers.ts";

requireLoopbackNetworkGuard();
const { MasterKey } = await import("../../src/kernel/master-key.ts");
const { derive: deriveKey } = MasterKey.prototype;
// Before the hub's modules load, as they keep the method that they find.
const derive = vi.spyOn(MasterKey.prototype, "derive");
const [
	{ openNativeDeviceApi },
	{ createNativeApiRouter },
	{ CredentialRefreshError, CredentialVault },
	{ ChallengeService },
	{ systemClock },
	{ newId },
	{ createHubLifecycle },
	{ createNativeProposalProviders },
	{ destroyNativeOutboxProposals, NativeOutboxProposals },
	{ SendApprovalVerifier },
	{ saveVerifiedSend },
	{ bootstrap, owner, PIN },
	{ emailContent, mailbox },
	{ FakeClock, settle },
	{ credential },
	{ approvedPlugins },
	{ FakeChannel },
	{ closeSessionTransport, nativeBinding, sessionFixture, sessionTransport },
] = await Promise.all([
	import("../../src/api/device/context.ts"),
	import("../../src/api/router.ts"),
	import("../../src/credentials/vault.ts"),
	import("../../src/identity/challenges.ts"),
	import("../../src/kernel/clock.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/lifecycle/state.ts"),
	import("../../src/outbox/proposal-providers.ts"),
	import("../../src/outbox/propose.ts"),
	import("../../src/outbox/verifier.ts"),
	import("../../src/sync/own-mail.ts"),
	import("../authz/native-fixture.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("../kernel/fake-clock.ts"),
	import("../outbox/claim-port-fixture.ts"),
	import("../plugins/activation/approved-plugins.ts"),
	import("./send-path-fixture.ts"),
	import("./session-helpers.ts"),
]);

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const POLICY = Object.freeze({ footer: "DYTEST footer" });
const NOW: Schedule = { kind: "now" };
/** In some minutes, unless somebody else writes to the thread before. */
function later(): Schedule {
	const zone = "America/Chicago",
		notBefore = Math.ceil(Date.now() / MINUTE + 5) * MINUTE;
	return {
		kind: "at",
		notBefore,
		zone,
		localWallTime: renderLocalWallTime(notBefore, zone),
		latenessSec: 900,
		holdIfNewInbound: true,
	};
}
const MAIL = { threadId: "DYTEST-thread", headers: ["Message-ID: <one@example.org>"] };
const OWNER = "dytest-owner@example.invalid";
const RECIPIENT = "sender@example.invalid";
/** The copy of what the fake channel sends, as the sync finds it in the mailbox. */
const COPY = {
	providerId: "DYTEST-provider-message",
	from: OWNER,
	to: RECIPIENT,
	headers: ["Message-ID: <dytest-sent@example.org>"],
};

let fixture: SessionFixture;
let running: HubLifecycle | undefined;
beforeEach(() => {
	fixture = sessionFixture("draftyak-send-facts-");
});
afterEach(async () => {
	derive.mockImplementation(deriveKey);
	await stop();
	await fixture.remove();
});

/** Asks for the send of a reply and approves it, both as the owner's device does, in one session. */
async function approvedReply(
	schedule: Schedule,
	after: (box: Mailbox, store: HubStore) => unknown = () => {},
): Promise<NativeProposalRecord> {
	const key = fixture.key();
	const session = await fixture.open({ masterKey: key });
	const { store, audit, devices, identity, pins } = session;
	for (const namespace of ["content", "rawcontent", "chatcontent", "replysources"])
		await store.migrate(namespace);
	const native = await sessionTransport(session, key, fixture.folder);
	const { authorizer } = native;
	const { peer, privateKey } = await bootstrap(native);
	const plugins = await approvedPlugins({ store, audit, devices });
	const pluginInstanceId = await plugins.switchOn("email");
	await plugins.close();
	const box = mailbox({ store, audit, devices, key, ownerUserId: owner(native), pluginInstanceId });
	const vault = new CredentialVault(store, audit, key);
	const facts = createNativeProposalProviders(session, key, POLICY);
	const target = new NativeOutboxProposals(
		store,
		audit,
		key,
		box.revisions,
		devices,
		authorizer,
		identity,
		systemClock,
		{},
		facts.providers,
	);
	const send = new SendApprovalVerifier(store, audit, devices, authorizer, {
		identity,
		target,
		masterKey: key,
		clock: systemClock,
	});
	const challenges = new ChallengeService(store, audit, pins, devices, authorizer, {
		identity,
		send,
		clock: systemClock,
	});
	const stored = (id: string): NativeProposalRecord => {
		const record = target.write((tx) => target.get(tx, id));
		if (!record) throw new Error("DYTEST item missing");
		return record;
	};
	try {
		const binding = { ownerKind: "account", ownerId: box.account.id, kind: "gmail-oauth" } as const;
		store.write((tx) => vault.createInTransaction(tx, binding, credential("email")));
		const { draft } = box.answer(await box.receive(MAIL));
		const router = createNativeApiRouter(session, undefined, POLICY);
		const post = (path: string, body: object): unknown => {
			const bytes = Buffer.from(JSON.stringify(body));
			const reply = router.dispatch(peer, "POST", `/api/v1/drafts/${draft.id}/${path}`, bytes);
			expect(reply.status).toBe(200);
			return JSON.parse(Buffer.from(reply.body).toString("utf8"));
		};
		const content = emailContent({ body: "Your number is 1618033988" });
		post("revisions", { expectedRev: 1, content });
		const asked = DraftSendResult.parse(post("send-requests", { expectedRev: 2, schedule }));
		if (asked.kind !== "waiting") throw new Error("DYTEST not waiting");
		const { id } = asked.item;
		const { kind, statement } = challenges.issue(peer, {
			kind: "approval.send.v1",
			id,
			flagsAcked: requiredAckCodes(stored(id).flags),
		});
		const parsed = parseStatement(kind, fromBase64Url(statement) ?? new Uint8Array());
		if (!parsed) throw new Error("DYTEST statement missing");
		const signature = signStatement(kind, parsed, privateKey);
		await challenges.accept(peer, kind, { statement, signature, pin: PIN });
		await after(box, store);
		return stored(id);
	} finally {
		challenges.lock();
		send.lock();
		destroyNativeOutboxProposals(target);
		facts.close();
		vault.destroy();
		box.destroy();
		await closeSessionTransport(native);
		await session.close();
	}
}

/** Opens the hub on the same folder, as the app does. */
async function open(footerPolicy?: NativeOutboxFooterPolicy): Promise<{
	readonly context: NativeDeviceApiContext;
	readonly lifecycle: HubLifecycle;
}> {
	const lifecycle = createHubLifecycle({ clock: systemClock });
	const config = { testUpstreams: false, runtimeMode: "sidecar" } as const;
	const context = await lifecycle.unlock(() =>
		openNativeDeviceApi(
			{ folder: fixture.folder, nativeBinding, masterKey: fixture.key() },
			Object.freeze({ ...config, ...(footerPolicy && { footerPolicy }) }),
		),
	);
	running = lifecycle;
	return { context, lifecycle };
}
async function stop(): Promise<void> {
	const outcome = await running?.stop("shutdown");
	if (running) expect(outcome).toMatchObject({ outstanding: 0, failures: 0 });
	running = undefined;
}
interface Sending {
	readonly path: SendPath;
	readonly channel: Channel;
	readonly store: HubStore;
	state(): { readonly state: unknown; readonly reason: unknown };
	/** Lets time pass in short steps, so that every wait on the way ends at its own moment. */
	pass(ms: number): Promise<void>;
}
/** Starts sending a second after the item is due, over a mailbox that finds nothing new. */
async function startSending(
	{ id, notBefore }: NativeProposalRecord,
	footerPolicy: NativeOutboxFooterPolicy,
): Promise<Sending> {
	const { context, lifecycle } = await open(footerPolicy);
	const clock = new FakeClock((notBefore ?? Number.NaN) + SECOND);
	let channel: Channel | undefined;
	let store: HubStore | undefined;
	let state: Sending["state"] | undefined;
	const path = context.startSending({
		lifecycle,
		clock,
		channels: {
			email(parts) {
				channel = new FakeChannel(parts);
				({ store } = parts);
				state = () => {
					const record = parts.outbox.write((tx) => parts.outbox.get(tx, id));
					return { state: record?.state, reason: record?.stateReason };
				};
				return { sender: channel, hooks: channel.hooks };
			},
		},
	});
	if (!channel || !store || !state) throw new Error("DYTEST channel missing");
	return {
		path,
		channel,
		store,
		state,
		async pass(ms) {
			for (let left = ms; left > 0; left -= SECOND) {
				clock.advance(SECOND);
				await settle();
			}
		},
	};
}
/** What the hub has learned from its own sends. */
const learned = (store: HubStore): { mail: unknown[]; contacts: unknown[] } =>
	store.read((sql) => ({
		mail: sql.all("SELECT kind,provider_id AS id,message_id AS messageId FROM content_own_mail"),
		contacts: sql.all("SELECT address_norm AS address,first_kind AS kind FROM known_contacts"),
	}));
const FROM_THE_SEND = {
	mail: [{ kind: "verified-send", id: COPY.providerId, messageId: "<dytest-sent@example.org>" }],
	contacts: [{ address: RECIPIENT, kind: "verified-send" }],
};
/** Whether each key is erased that was derived for drafts since the last clear. */
const erased = (): boolean[] =>
	derive.mock.results
		.filter((_result, index) => derive.mock.calls[index]?.[0] === "drafts")
		.map(({ value }) => (value as Buffer).every((byte) => byte === 0));

describe("an approved reply", () => {
	it("is sent once, by a hub with the footer that was approved", async () => {
		const item = await approvedReply(NOW);
		const other = await startSending(item, { footer: "DYTEST another footer" });
		await other.pass(MINUTE);
		expect(other.path.holds()).toMatchObject([{ outboxId: item.id, kind: "data" }]);
		expect(other.channel.requests).toEqual([]);
		expect(other.state()).toEqual({ state: "APPROVED", reason: null });
		await stop();

		derive.mockClear();
		const same = await startSending(item, POLICY);
		expect(erased()).toContain(false);
		await same.pass(MINUTE);
		expect(same.channel.requests).toEqual([item.id]);
		expect(same.state()).toEqual({ state: "SENT", reason: null });
		await stop();
		expect(new Set(erased())).toEqual(new Set([true]));

		const next = await startSending(item, POLICY);
		await next.pass(MINUTE);
		expect(next.channel.requests).toEqual([]);
	});

	it("isn't sent once a new mail gives it a warning that the owner hasn't seen", async () => {
		const item = await approvedReply(NOW, (box) =>
			box.receive({ body: "Someone else's number is 1618033988" }),
		);
		const { path, channel, state, pass } = await startSending(item, POLICY);
		await pass(MINUTE);
		expect(path.holds()).toMatchObject([{ outboxId: item.id, kind: "data" }]);
		expect(channel.requests).toEqual([]);
		expect(state()).toEqual({ state: "APPROVED", reason: null });
	});

	it.each([
		["at once", () => NOW],
		["at its time", later],
	])("is sent %s although the owner has written to its thread again", async (_name, schedule) => {
		const messageIdHeader = "<two@example.org>";
		const item = await approvedReply(schedule(), async (box, store) => {
			const { providerId } = await box.receive({
				threadId: MAIL.threadId,
				from: OWNER,
				to: RECIPIENT,
				headers: [`Message-ID: ${messageIdHeader}`],
				internalDate: 991_000,
			});
			const send = { accountId: box.account.id, attemptId: newId(), providerId, messageIdHeader };
			expect(store.write((tx) => saveVerifiedSend(tx, send))).toBe(true);
		});
		const { path, channel, state, pass } = await startSending(item, POLICY);
		await pass(MINUTE);
		expect(path.holds()).toEqual([]);
		expect(channel.requests).toEqual([item.id]);
		expect(state()).toEqual({ state: "SENT", reason: null });
	});

	it("makes its copy the owner's mail and its recipient known, with the outcome", async () => {
		let copy: NativeParsedRecord | undefined;
		const item = await approvedReply(NOW, async (box) => {
			copy = await box.receive(COPY);
		});
		expect(copy?.mail.direction).toBe("inbound");
		const { store, state, pass } = await startSending(item, POLICY);
		expect(learned(store)).toEqual({ mail: [], contacts: [] });
		const events = (): unknown[] =>
			store.read((sql) =>
				sql.all("SELECT kind FROM events WHERE ids IN (?,?) ORDER BY seq", [
					JSON.stringify([copy?.messageId]),
					JSON.stringify([copy?.conversationId]),
				]),
			);
		const before = events();
		await pass(MINUTE);
		expect(state()).toEqual({ state: "SENT", reason: null });
		expect(learned(store)).toEqual(FROM_THE_SEND);
		expect(events()).toEqual([
			...before,
			{ kind: "messages.changed" },
			{ kind: "threads.changed" },
		]);
	});

	it("is learned from later, when an earlier version of the hub sent it", async () => {
		const item = await approvedReply(NOW);
		const first = await startSending(item, POLICY);
		await first.pass(MINUTE);
		first.store.write((tx) => {
			for (const table of ["content_own_mail", "known_contacts"]) tx.run(`DELETE FROM ${table}`);
		});
		await first.pass(MINUTE);
		expect(learned(first.store)).toEqual({ mail: [], contacts: [] });
		await stop();

		const next = await startSending(item, POLICY);
		await next.pass(MINUTE);
		expect(learned(next.store)).toEqual(FROM_THE_SEND);
		expect(next.channel.requests).toEqual([]);
	});

	it("needs a new approval once its thread has a newer mail", async () => {
		const item = await approvedReply(later(), (box) =>
			box.receive({ ...MAIL, internalDate: 991_000 }),
		);
		const { channel, state, pass } = await startSending(item, POLICY);
		await pass(MINUTE);
		expect(channel.reads).toHaveLength(1);
		expect(channel.requests).toEqual([]);
		expect(state()).toEqual({ state: "NEEDS_REAPPROVAL", reason: "new_reply" });
	});

	it("needs a new approval once a background service has lost its account's sign-in", async () => {
		const item = await approvedReply(NOW);
		const { context, lifecycle } = await open();
		let parts: ChannelServiceParts | undefined;
		context.startServices({
			lifecycle,
			channels: {
				email(given) {
					parts = given;
					return { wake() {}, stop() {} };
				},
			},
		});
		const { store, vault } = parts ?? expect.unreachable();
		const owner = {
			ownerKind: "account",
			ownerId: item.binding.accountId,
			kind: "gmail-oauth",
		} as const;
		const { reference } = store.write((tx) => vault.describeBindingInTransaction(tx, owner));
		const signIn = (expiresAt: number): void => {
			const token = { ...credential("email"), expiresAt } as CredentialValue;
			store.write((tx) => vault.replaceInTransaction(tx, reference, owner, token));
		};
		signIn(Date.now());
		const refresh = async (): Promise<never> => {
			throw new CredentialRefreshError("invalid_grant");
		};
		const read = { requestClass: "read", refresh } as const;
		await expect(vault.withCredential(reference, owner, read, () => {})).rejects.toThrow();
		signIn(4_000_000_000_000);
		await stop();

		const { channel, state, pass } = await startSending(item, POLICY);
		expect(state()).toEqual({ state: "NEEDS_REAPPROVAL", reason: "credential_lost" });
		await pass(MINUTE);
		expect(channel.requests).toEqual([]);
	});
});

describe("a hub", () => {
	it("without a footer policy doesn't start sending", async () => {
		const { context, lifecycle } = await open();
		const email = vi.fn<() => never>();
		derive.mockClear();
		expect(() => context.startSending({ lifecycle, channels: { email } })).toThrow(
			expect.objectContaining({ code: "SEND_PATH_NO_FOOTER_POLICY" }),
		);
		expect(email).not.toHaveBeenCalled();
		expect(erased()).toEqual([]);
	});

	it("erases the keys of its facts when it stops, and when it can't open", async () => {
		derive.mockClear();
		const { context, lifecycle } = await open(POLICY);
		expect(() => context.startSending({ lifecycle })).toThrow(
			expect.objectContaining({ code: "SEND_PATH_NO_OWNER" }),
		);
		expect(erased()).toContain(false);
		await stop();
		expect(new Set(erased())).toEqual(new Set([true]));

		derive.mockClear();
		let drafts = 0;
		derive.mockImplementation(function (this: InstanceType<typeof MasterKey>, purpose) {
			const key = deriveKey.call(this, purpose);
			// The second store that needs a key refuses this shorter one.
			return purpose === "drafts" && ++drafts === 2 ? key.subarray(1) : key;
		});
		await expect(open(POLICY)).rejects.toMatchObject({ code: "HUB_UNLOCK_FAILED" });
		expect(erased()).toEqual([true, true]);
	});
});
