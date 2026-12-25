import type { Account } from "@draftyak/protocol/entities/account";
import type { Flag } from "@draftyak/protocol/flags";
import type { NativeApprovalPorts } from "../../src/identity/native-account-approvals.ts";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";
import type { TimerClock } from "../../src/kernel/clock.ts";
import type { MasterKey } from "../../src/kernel/master-key.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type {
	NativeProposalFacts,
	NativeProposalProviders,
	NativeProposalRecord,
} from "../../src/outbox/propose.ts";
import type { NativeFixture, TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";

requireLoopbackNetworkGuard();
const native: typeof import("../authz/native-fixture.ts") = await import(
	"../authz/native-fixture.ts"
);
const { closeSessionTransport, sessionFixture, sessionTransport } = await import(
	"../lifecycle/session-helpers.ts"
);
const { pairingExchange } = await import("../identity/original-session-admin-fixture.ts");
const { NativeAccounts } = await import("../../src/accounts/records.ts");
const { NativeDraftRevisions } = await import("../../src/drafts/revisions.ts");
const { EventLog } = await import("../../src/events/log.ts");
const { createNativeApprovalsHandle } = await import(
	"../../src/identity/native-account-approvals.ts"
);
const { createPendingAdminService } = await import("../../src/identity/pending-admin/service.ts");
const { WorkDatabase } = await import("../../src/jobs/database.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { nativeApprovals, nativePairingWindows } = await import("../../src/lifecycle/session.ts");
const { NativeOutboxProposals } = await import("../../src/outbox/propose.ts");
// A session's first pairing window loads the whole hub, which mustn't count against one test's time.
await import("../../src/index.ts");

export { native };

export interface Mailbox {
	/** Labelled synthetic facts, standing in for the providers a later composition binds. */
	readonly providers: NativeProposalProviders;
	/** A chat account, unless a test needs a mailbox. */
	createAccount(
		mode?: Account["mode"],
		channel?: Account["channel"],
		pluginInstanceId?: string,
	): string;
	account(id: string): Account;
	rename(id: string, alias: string): void;
	/** A real saved draft proposed for sending: it waits for the owner's approval. */
	propose(flags?: readonly Flag[], accountId?: string): string;
	outbox(id: string): NativeProposalRecord;
}
export interface ServiceFixture extends Mailbox {
	readonly files: SessionFixture;
	readonly session: HubSession;
	readonly key: MasterKey;
	/** The session's own services in the shape the device helpers take. */
	readonly native: NativeFixture;
	readonly device: TestDevice;
	readonly time: { wall: number; mono: number };
	readonly clock: TimerClock;
	/** The session's own service, or one over other parts when a test brings the facts. */
	create(ports?: NativeApprovalPorts): PendingAdminService;
	/** A second device let in by the owner's pairing window, still waiting for confirmation. */
	candidate(): Promise<TestDevice>;
	/** Every stored audit record, as the export gives it. */
	auditLog(): string;
	/** Closes the session and all it served; the data folder stays for the next hub. */
	retire(): Promise<void>;
	close(): Promise<void>;
}

/** What puts messages into the outbox of any open session, for one of its connected devices. */
export function openMailbox(
	session: HubSession,
	key: MasterKey,
	clock: TimerClock,
	transport: NativeFixture,
	device: TestDevice,
): Mailbox & { release(): void } {
	const owner = session.devices.currentState().ownerUserId;
	if (owner === null) throw new Error("DYTEST owner missing");
	const wall = (): number => clock.wallMs();
	const database = new WorkDatabase(session.store);
	const accounts = new NativeAccounts(database, new EventLog(database, wall), session.audit, wall);
	const revisions = new NativeDraftRevisions(session.store, session.audit, key, clock);
	const TEST_ONLY_FACTS = new Map<string, NativeProposalFacts>();
	const providers = Object.freeze<NativeProposalProviders>({
		facts: (_tx, binding) => TEST_ONLY_FACTS.get(binding.draftId),
		flags: (_tx, _binding, current) => current.revision.flags,
	});
	const proposals = new NativeOutboxProposals(
		session.store,
		session.audit,
		key,
		revisions,
		session.devices,
		transport.authorizer,
		session.identity,
		clock,
		{},
		providers,
	);
	const stored = (id: string) => {
		const value = database.write((scope) => accounts.get(scope, owner, id));
		if (!value) throw new Error("DYTEST account missing");
		return value;
	};
	const createAccount = (
		mode: Account["mode"] = "read_only",
		channel: Account["channel"] = "chat",
		pluginInstanceId = newId(wall()),
	): string => {
		const account: Account = {
			id: newId(wall()),
			userId: owner,
			alias: newId(wall()).toLowerCase(),
			mode,
			status: "active",
			deletionDeadline: null,
			historyLimitDays: 30,
			disclosureVersion: 1,
			createdAt: wall(),
			pluginInstanceId,
			...(channel === "email"
				? { channel, address: "dytest-owner@example.invalid" }
				: { channel, teamId: "DYTEST-team", selfUserId: "DYTEST-user" }),
		};
		return database.write((scope) => accounts.create(scope, account)).account.id;
	};
	return {
		providers,
		createAccount,
		account: (id) => stored(id).account,
		rename(id, alias) {
			const { account, generation } = stored(id);
			database.write((scope) => accounts.replace(scope, { ...account, alias }, generation));
		},
		propose(flags = [], accountId = createAccount("full", "email")) {
			const binding = {
				draftId: newId(wall()),
				accountId,
				conversationId: null,
				channel: "email" as const,
			};
			const email = {
				to: ["dytest-recipient@example.invalid"],
				cc: [],
				bcc: [],
				subject: "DYTEST subject",
			};
			const current = session.store.write((tx) =>
				revisions.createInTransaction(tx, {
					...binding,
					content: { channel: "email", ...email, body: "DYTEST body", attachments: [] },
					flags,
					author: { kind: "owner", id: owner },
				}),
			);
			const from = "dytest-owner@example.invalid";
			const footer = "DYTEST footer";
			TEST_ONLY_FACTS.set(binding.draftId, {
				kind: "email",
				accountId,
				conversationId: null,
				dataClass: "gmail.content",
				footer,
				inboundWatermark: null,
				email: { from, references: [] },
			});
			return proposals.propose(device.peer, {
				binding,
				expectedRev: current.revision.rev,
				snapshot: {
					v: 1,
					hub: session.identity.hid,
					epoch: session.devices.currentState().epoch,
					outbox: newId(wall()),
					account: accountId,
					conversation: null,
					body: { text: "DYTEST body", footer },
					attachments: [],
					schedule: { kind: "now" },
					source: {
						draft: binding.draftId,
						rev: current.revision.rev,
						authors: current.authors,
					},
					kind: "email",
					email: { from, ...email, references: [] },
				},
				dataClass: "gmail.content",
				requiredApprovals: 1,
				requiredUsers: [owner],
				undoWindowMs: 10_000,
				expiresAt: wall() + 86_400_000,
			}).id;
		},
		outbox(id) {
			const record = proposals.write((tx) => proposals.get(tx, id));
			if (!record) throw new Error("DYTEST outbox item missing");
			return record;
		},
		release() {
			proposals.destroy();
			revisions.destroy();
		},
	};
}

export async function serviceFixture(
	configure: (files: SessionFixture) => void = () => {},
): Promise<ServiceFixture> {
	const files = sessionFixture("draftyak-pending-admin-");
	const services: PendingAdminService[] = [];
	const releases: Array<() => unknown> = [];
	const retire = async (): Promise<void> => {
		for (const service of services.splice(0)) await service.close();
		for (const release of releases.splice(0).reverse()) await release();
	};
	const close = async (): Promise<void> => {
		await retire();
		await files.remove();
	};
	try {
		configure(files);
		const key = files.key();
		const time = { wall: Date.now(), mono: 1_000 };
		const clock: TimerClock = {
			wallMs: () => time.wall,
			monotonicMs: () => time.mono,
			after: (ms, signal) =>
				new Promise((resolve, reject) => {
					const timer = setTimeout(resolve, ms);
					signal?.addEventListener(
						"abort",
						() => {
							clearTimeout(timer);
							reject(new Error("DYTEST aborted"));
						},
						{ once: true },
					);
				}),
		};
		const session = await files.open({ masterKey: key, clock });
		releases.push(() => session.close());
		const transport = await sessionTransport(session, key, files.folder);
		releases.push(() => closeSessionTransport(transport));
		const device = await native.bootstrap(transport);
		const { release, ...mailbox } = openMailbox(session, key, clock, transport, device);
		releases.push(release);
		return {
			files,
			session,
			key,
			native: transport,
			device,
			time,
			clock,
			...mailbox,
			create(ports) {
				const service = createPendingAdminService(
					ports
						? createNativeApprovalsHandle(session, key, clock, ports)
						: nativeApprovals(session),
				);
				services.push(service);
				return service;
			},
			async candidate() {
				const windows = await nativePairingWindows(session);
				const opened = await windows.open(device.peer, { role: "device", pin: native.PIN });
				const client = await native.device(transport);
				const exchange = pairingExchange(client as never, opened.pairingCode);
				windows.claim(client.peer, exchange.claim);
				client.id = windows.reveal(client.peer, exchange.reveal).deviceId;
				return client;
			},
			auditLog: () =>
				session.store.read((db) => {
					session.audit.verify(db);
					return session.audit.exportVerifiedJsonl(db).jsonl;
				}),
			retire,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}
