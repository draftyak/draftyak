import {
	type Challenge,
	DEVICE_API_ROUTES,
	type SendReview,
	type SignedEnvelope,
} from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import type { DraftContent } from "@draftyak/protocol/entities/draft";
import { DraftSendResult } from "@draftyak/protocol/inbox-api";
import { canonicalize } from "@draftyak/protocol/jcs";
import { requiredAckCodes } from "@draftyak/protocol/statements";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeDeviceApiContext } from "../../src/api/device/context.ts";
import type { NativeOutboxFooterPolicy } from "../../src/api/device/outbox-context.ts";
import type { ChannelAccounts } from "../../src/channels/account-ports.ts";
import type { AccountDisconnectPort } from "../../src/identity/pending-admin/accounts.ts";
import type { SendChannel, SendChannelParts } from "../../src/lifecycle/send-path.ts";
import type { HubSession, HubSessionOptions } from "../../src/lifecycle/session.ts";
import type { HubLifecycle } from "../../src/lifecycle/state.ts";
import type { NativeProposalProviders } from "../../src/outbox/propose.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { FakeChannel as Channel } from "./send-path-fixture.ts";
import type { SessionFixture } from "./session-helpers.ts";

requireLoopbackNetworkGuard();
const { PinService } = await import("../../src/identity/pin.ts");
const { verify } = PinService.prototype;
/** Runs once an approval's PIN was right, before the hub saves anything. */
let checked: (() => unknown) | undefined;
// Before the hub's modules load, as they keep the method that they find.
vi.spyOn(PinService.prototype, "verify").mockImplementation(async function (
	this: InstanceType<typeof PinService>,
	...input
) {
	const proof = await verify.apply(this, input);
	await checked?.();
	return proof;
});
const [
	{ openNativeDeviceApi },
	{ createNativeApiRouter },
	{ NativeAccounts },
	{ CredentialVault },
	{ EventLog },
	{ WorkDatabase },
	{ createPendingAdminService },
	{ systemClock },
	sessions,
	{ createHubLifecycle },
	providers,
	{ bootstrap, device: connect, owner },
	{ emailContent, mailbox },
	{ FakeClock, settle },
	{ http, reply },
	{ envelope },
	{ channelChange, chatRoom, messageChange },
	{ credential },
	{ approvedPlugins },
	{ FakeChannel },
	{ closeSessionTransport, nativeBinding, sessionFixture, sessionTransport },
] = await Promise.all([
	import("../../src/api/device/context.ts"),
	import("../../src/api/router.ts"),
	import("../../src/accounts/records.ts"),
	import("../../src/credentials/vault.ts"),
	import("../../src/events/log.ts"),
	import("../../src/jobs/database.ts"),
	import("../../src/identity/pending-admin/service.ts"),
	import("../../src/kernel/clock.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../../src/lifecycle/state.ts"),
	import("../../src/outbox/proposal-providers.ts"),
	import("../authz/native-fixture.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("../kernel/fake-clock.ts"),
	import("../m4-device-routes/standings.ts"),
	import("../m4-pending-admin/fixture.ts"),
	import("../outbox/chat-room-fixture.ts"),
	import("../outbox/claim-port-fixture.ts"),
	import("../plugins/activation/approved-plugins.ts"),
	import("./send-path-fixture.ts"),
	import("./session-helpers.ts"),
]);

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const POLICY = Object.freeze({ footer: "DYTEST footer" });
const ROOT = "1700000000.000100";
/** The one that the stand-in for Slack answers for. */
const CHANNEL = { channelId: "C0DYTEST01" };
const REFUSED = "SESSION_UNAVAILABLE";
const WAIT = { timeout: 15 * SECOND };

let fixture: SessionFixture;
let running: HubLifecycle | undefined;
const spies: { mockRestore(): void }[] = [];
beforeEach(() => {
	fixture = sessionFixture("draftyak-send-approval-");
});
afterEach(async () => {
	checked = undefined;
	await stop();
	for (const spy of spies.splice(0)) spy.mockRestore();
	await fixture.remove();
});

type Kind = "email" | "chat";
interface Reply {
	readonly draftId: string;
	readonly device: TestDevice;
	readonly account: Account;
}
interface Waiting extends Reply {
	readonly id: string;
}
/** Leaves a folder with the owner's device, the channel's plugin switched on and one saved reply. */
async function saved(kind: Kind = "email"): Promise<Reply> {
	const key = fixture.key();
	const session = await fixture.open({ masterKey: key });
	const { store, audit, devices } = session;
	for (const namespace of ["content", "rawcontent", "chatcontent", "replysources"])
		await store.migrate(namespace);
	const native = await sessionTransport(session, key, fixture.folder);
	const device = await bootstrap(native);
	const plugins = await approvedPlugins({ store, audit, devices });
	const pluginInstanceId = await plugins.switchOn(kind);
	await plugins.close();
	const parts = { store, audit, devices, key, ownerUserId: owner(native) };
	const box = mailbox({ ...parts, ...(kind === "email" && { pluginInstanceId }) });
	const vault = new CredentialVault(store, audit, key);
	try {
		let account: Account = box.account;
		let content: DraftContent = emailContent({ body: "DYTEST answer" });
		let draft = kind === "email" ? box.answer(await box.receive()) : undefined;
		if (!draft) {
			const room = chatRoom({ ...parts, pluginInstanceId });
			room.apply(channelChange(CHANNEL), messageChange(ROOT, CHANNEL));
			account = room.account;
			content = { channel: "chat", threadTs: ROOT, broadcast: false, body: "DYTEST answer" };
			const conversationId = room.conversation(ROOT);
			draft = box.create({ ...content, body: "" }, { accountId: account.id, conversationId });
		}
		const { id: ownerId } = account;
		const binding =
			kind === "email"
				? ({ ownerKind: "account", ownerId, kind: "gmail-oauth" } as const)
				: ({ ownerKind: "account", ownerId, kind: "slack-token" } as const);
		store.write((tx) => vault.createInTransaction(tx, binding, credential(kind)));
		const draftId = draft.draft.id;
		const path = `/api/v1/drafts/${draftId}/revisions`;
		const bytes = Buffer.from(canonicalize({ expectedRev: 1, content }));
		const router = createNativeApiRouter(session);
		expect(router.dispatch(device.peer, "POST", path, bytes).status).toBe(200);
		return { draftId, device, account };
	} finally {
		vault.destroy();
		box.destroy();
		await closeSessionTransport(native);
		await session.close();
	}
}

interface Hub {
	readonly context: NativeDeviceApiContext;
	readonly lifecycle: HubLifecycle;
	readonly session: HubSession;
}
/** Runs the hub on the same folder, as the app does. */
async function open(footerPolicy?: NativeOutboxFooterPolicy): Promise<Hub> {
	const lifecycle = createHubLifecycle({ clock: systemClock });
	const actual = sessions.openHubSession;
	let session: HubSession | undefined;
	const opening = vi
		.spyOn(sessions, "openHubSession")
		.mockImplementation(async (options: HubSessionOptions) => {
			session = await actual(options);
			return session;
		});
	const config = { testUpstreams: false, runtimeMode: "sidecar" } as const;
	const context = await lifecycle.unlock(() =>
		openNativeDeviceApi(
			{ folder: fixture.folder, nativeBinding, masterKey: fixture.key() },
			Object.freeze({ ...config, ...(footerPolicy && { footerPolicy }) }),
		),
	);
	opening.mockRestore();
	running = lifecycle;
	if (!session) throw new Error("DYTEST session missing");
	return { context, lifecycle, session };
}
async function stop(): Promise<void> {
	const outcome = await running?.stop("shutdown");
	if (running) expect(outcome).toMatchObject({ outstanding: 0, failures: 0 });
	running = undefined;
}

interface Answer {
	readonly status: string;
	readonly body: unknown;
}
/** One request of the device on a connection of its own. */
async function call(
	{ context }: Hub,
	{ device }: Reply,
	method: string,
	path: string,
	body?: unknown,
): Promise<Answer> {
	const { port } = context.endpoint;
	const text = body === undefined ? "" : canonicalize(body);
	const answer = await reply(port, device, http(port, method, path, [], text));
	return { status: answer.status, body: JSON.parse(answer.body) };
}
/** Asks the running hub to send the reply. */
async function request(hub: Hub, draft: Reply): Promise<Waiting> {
	const path = `/api/v1/drafts/${draft.draftId}/send-requests`;
	const wanted = { expectedRev: 2, schedule: { kind: "now" } };
	const { status, body } = await call(hub, draft, "POST", path, wanted);
	expect(status).toBe("200");
	const result = DraftSendResult.parse(body);
	if (result.kind !== "waiting") throw new Error("DYTEST not waiting");
	return { ...draft, id: result.item.id };
}
async function ask(hub: Hub, item: Waiting, route: string, body?: unknown, id = "") {
	const found = DEVICE_API_ROUTES.find((row) => row.id === route);
	if (!found) throw new Error("DYTEST route missing");
	return call(hub, item, found.method, found.path.replace("<id>", id), body);
}
async function review(hub: Hub, item: Waiting): Promise<SendReview> {
	const answer = await ask(hub, item, "send-review", undefined, item.id);
	expect(answer.status).toBe("200");
	return answer.body as SendReview;
}
const challenge = async (hub: Hub, item: Waiting) =>
	ask(hub, item, "challenge", {
		kind: "approval.send.v1",
		id: item.id,
		flagsAcked: requiredAckCodes((await review(hub, item)).flags),
	});
/** What the owner signs after the review. */
async function signed(hub: Hub, item: Waiting): Promise<SignedEnvelope> {
	const { status, body } = await challenge(hub, item);
	expect(status).toBe("200");
	return envelope(body as Challenge, item.device);
}
const approve = (hub: Hub, item: Waiting, envelope: SignedEnvelope) =>
	ask(hub, item, "send-approval", envelope);
const approved = ({ id }: Waiting) => ({ status: "200", body: { kind: "approval.send.v1", id } });
const refused = (code: string, status = "409") => ({ status, body: { code } });
const approvals = ({ session }: Hub): number | undefined =>
	session.store.read((db) => db.get<{ n: number }>("SELECT count(*) AS n FROM main.approvals"))?.n;

/** Starts the hub's own send path at a time when an item approved now is due. */
function startSending({ context, lifecycle }: Hub, kind: Kind, ended = () => {}) {
	const clock = new FakeClock(Date.now() + 15 * SECOND);
	let channel: Channel | undefined;
	const create = (parts: SendChannelParts): SendChannel => {
		channel = new FakeChannel(parts);
		return { sender: channel, hooks: channel.hooks, close: ended };
	};
	const channels = kind === "email" ? { email: create } : { chat: create };
	const path = context.startSending({ lifecycle, clock, channels });
	if (!channel) throw new Error("DYTEST channel missing");
	return {
		path,
		channel,
		/** Lets time pass in short steps, so that every wait on the way ends at its own moment. */
		async pass(ms: number): Promise<void> {
			for (let left = ms; left > 0; left -= SECOND) {
				clock.advance(SECOND);
				await settle();
			}
		},
	};
}
/** Changes the account's own record in the running hub. */
function change({ session }: Hub, { account }: Waiting, changes: Partial<Account>): void {
	const { store, audit } = session;
	const database = new WorkDatabase(store);
	const events = new EventLog(database, systemClock.wallMs);
	const accounts = new NativeAccounts(database, events, audit, systemClock.wallMs);
	database.write((scope) => {
		const found = accounts.get(scope, account.userId, account.id);
		if (!found) throw new Error("DYTEST account missing");
		accounts.replace(scope, { ...found.account, ...changes } as Account, found.generation);
	});
}

/** A change of the account, and the state it leaves a send in that was approved before. */
const CHANGES = [
	["paused", { status: "paused" }, "APPROVED"],
	["read-only", { mode: "read_only" }, "CANCELLED"],
] as const;

describe("a reply that the owner asked to send", () => {
	it.each(["email", "chat"] as const)(
		"is reviewed, approved and sent once, all by one running hub (%s)",
		async (kind) => {
			const reply = await saved(kind);
			const hub = await open(POLICY);
			const item = await request(hub, reply);
			const { channel, pass } = startSending(hub, kind);
			await pass(MINUTE);
			expect(channel.requests).toEqual([]);
			expect(await review(hub, item)).toMatchObject({
				state: "PENDING_APPROVAL",
				snapshot: { kind, body: { text: "DYTEST answer", footer: POLICY.footer } },
			});

			const answer = await signed(hub, item);
			expect(await approve(hub, item, answer)).toEqual(approved(item));
			expect(await approve(hub, item, answer)).toEqual(refused("CHALLENGE_INVALID"));
			expect(approvals(hub)).toBe(1);
			await pass(MINUTE);
			expect(channel.requests).toEqual([item.id]);
			expect((await review(hub, item)).state).toBe("SENT");
			await pass(MINUTE);
			expect(channel.requests).toEqual([item.id]);
		},
	);

	it.each(CHANGES)(
		"isn't approved when its account is %s while the PIN is checked",
		async (_name, changes) => {
			const reply = await saved();
			const hub = await open(POLICY);
			const item = await request(hub, reply);
			const answer = await signed(hub, item);
			checked = () => change(hub, item, changes);
			expect(await approve(hub, item, answer)).toEqual(refused("STALE"));
			checked = undefined;
			expect(await approve(hub, item, answer)).toEqual(refused("CHALLENGE_INVALID"));
			expect(await challenge(hub, item)).toEqual(refused("STALE"));
			expect(approvals(hub)).toBe(0);
			expect((await review(hub, item)).state).toBe("PENDING_APPROVAL");
			const { channel, pass } = startSending(hub, "email");
			await pass(MINUTE);
			expect(channel.requests).toEqual([]);
		},
	);

	it.each(CHANGES)(
		"isn't sent while its account is %s, and only a pause leaves it approved",
		async (_name, changes, left) => {
			const reply = await saved();
			const hub = await open(POLICY);
			const item = await request(hub, reply);
			expect(await approve(hub, item, await signed(hub, item))).toEqual(approved(item));
			change(hub, item, changes);
			const { channel, pass } = startSending(hub, "email");
			await pass(MINUTE);
			expect(channel.requests).toEqual([]);
			expect((await review(hub, item)).state).toBe(left);
			change(hub, item, { status: "active", mode: "full" });
			await pass(MINUTE);
			expect(channel.requests).toEqual(left === "APPROVED" ? [item.id] : []);
		},
	);

	it.each([
		["no footer", undefined],
		["another footer", { footer: "DYTEST another footer" }],
	] as const)("can't be approved by a hub with %s", async (_name, policy) => {
		const reply = await saved();
		const before = await open(POLICY);
		const item = await request(before, reply);
		const answer = await signed(before, item);
		await stop();
		const hub = await open(policy);
		expect(await challenge(hub, item)).toEqual(refused("STALE"));
		expect(await approve(hub, item, answer)).toEqual(refused("CHALLENGE_INVALID"));
		expect((await review(hub, item)).state).toBe("PENDING_APPROVAL");
		expect(approvals(hub)).toBe(0);
	});

	it("isn't approved once the hub starts to close, and can be after its next start", async () => {
		const reply = await saved();
		const order: string[] = [];
		const { createNativeProposalProviders: create } = providers;
		const creating = vi.spyOn(providers, "createNativeProposalProviders");
		spies.push(creating);
		creating.mockImplementation((...input) => {
			const set = create(...input);
			const close = (): void => {
				order.push("facts");
				set.close();
			};
			return { providers: set.providers, close };
		});
		const hub = await open(POLICY);
		const item = await request(hub, reply);
		const answer = await signed(hub, item);
		startSending(hub, "email", () => order.push("sends"));
		order.length = 0;
		let closing: Promise<void> | undefined;
		checked = async () => {
			closing = hub.context.close();
			await new Promise(setImmediate);
			order.push("approval");
		};
		const outcome = approve(hub, item, answer).then(
			({ status }) => status,
			() => "closed",
		);
		await expect.poll(() => closing !== undefined, WAIT).toBe(true);
		await closing;
		expect(await outcome).not.toBe("200");
		expect(order).toEqual(["approval", "sends", "facts"]);
		checked = undefined;
		await stop();

		const next = await open(POLICY);
		expect(await review(next, item)).toMatchObject({ state: "PENDING_APPROVAL" });
		expect(approvals(next)).toBe(0);
		expect(await approve(next, item, answer)).toEqual(refused("CHALLENGE_INVALID"));
		expect(await approve(next, item, await signed(next, item))).toEqual(approved(item));
	});
});

describe("the sources of the approvals", () => {
	it("are taken once, before the first use, and not while the hub closes", async () => {
		const session = await fixture.open();
		const { startNativeApprovals, nativeApprovals } = sessions;
		const again = () => startNativeApprovals(session, {});
		expect(() => startNativeApprovals({ ...session }, {})).toThrow(REFUSED);
		const handle = again();
		expect(nativeApprovals(session)).toBe(handle);
		expect(again).toThrow(REFUSED);
		await handle.close();
		expect(again).toThrow(REFUSED);
		await session.close();

		const used = await fixture.open();
		used.accountApprovals();
		expect(() => startNativeApprovals(used, {})).toThrow(REFUSED);
		await used.close();

		const closing = await fixture.open();
		const closed = closing.close();
		expect(() => startNativeApprovals(closing, {})).toThrow(REFUSED);
		await closed;
		expect(() => startNativeApprovals(closing, {})).toThrow(REFUSED);
	});

	it.each(["the hub itself", "another account", "another hub"])(
		"let a send be approved with the facts of the hub itself only (%s)",
		async (whose) => {
			const reply = await saved();
			const item = await request(await open(POLICY), reply);
			await stop();
			const key = fixture.key();
			const session = await fixture.open({ masterKey: key });
			const other = sessionFixture("draftyak-send-approval-other-");
			const otherKey = other.key();
			const elsewhere = await other.open({ masterKey: otherKey });
			const own = providers.createNativeProposalProviders(session, key, POLICY);
			const strange = providers.createNativeProposalProviders(elsewhere, otherKey, POLICY);
			const proposals: NativeProposalProviders =
				whose === "another hub"
					? strange.providers
					: {
							...own.providers,
							facts: (...input) => {
								const facts = own.providers.facts(...input);
								return facts && whose === "another account"
									? { ...facts, accountId: item.id }
									: facts;
							},
						};
			const service = createPendingAdminService(
				sessions.startNativeApprovals(session, { proposals }),
			);
			const native = await sessionTransport(session, key, fixture.folder);
			try {
				const { peer } = await connect(native, item.device);
				const asked = { kind: "approval.send.v1", id: item.id, flagsAcked: ["NEW_RECIPIENT"] };
				const challenge = () => service.challenge(peer, asked);
				if (whose === "the hub itself") expect(challenge()).toMatchObject({ id: item.id });
				else expect(challenge).toThrow(expect.objectContaining({ code: "STALE" }));
			} finally {
				await service.close();
				own.close();
				strange.close();
				await closeSessionTransport(native);
				await session.close();
				await other.remove();
			}
		},
	);
});

describe("an account that was being deleted when the hub stopped", () => {
	it("is deleted from the next start on, before anybody asks, until the hub stops", async () => {
		const reply = await saved();
		const before = await open(POLICY);
		const item = await request(before, reply);
		change(before, item, { status: "disconnecting" });
		await stop();

		const steps: string[] = [];
		const run: AccountDisconnectPort["run"] = (accountId, signal) => {
			steps.push(`run ${accountId}`);
			return new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => {
					steps.push("stopped");
					reject(new Error("DYTEST stopped"));
				});
			});
		};
		const channel: ChannelAccounts = {
			disconnect: (accountId) =>
				accountId === item.account.id
					? ({ run } as Partial<AccountDisconnectPort> as AccountDisconnectPort)
					: undefined,
		};
		const { startNativeApprovals: start } = sessions;
		const starting = vi.spyOn(sessions, "startNativeApprovals");
		spies.push(starting);
		starting.mockImplementation((session, sources) =>
			start(session, { ...sources, channels: [channel] }),
		);
		const hub = await open(POLICY);
		await expect.poll(() => steps, WAIT).toEqual([`run ${item.account.id}`]);
		expect(await challenge(hub, item)).toEqual(refused("STALE"));
		await stop();
		expect(steps).toEqual([`run ${item.account.id}`, "stopped"]);
	});
});
