import type { OperationReview, SignedEnvelope } from "@draftyak/protocol/device-api";
import type { ConfirmationPreset, DeviceCapability } from "@draftyak/protocol/entities/device";
import type { NativeDeviceAuthority } from "../../src/identity/device-confirmation/session-authority.ts";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";
import type { HubSession, HubSessionOptions } from "../../src/lifecycle/session.ts";
import type { NativeFixture } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { FakeDeviceConnection } from "../support/fake-device/harness.ts";
import type { FakeDeviceIdentity } from "../support/fake-device/index.ts";

requireLoopbackNetworkGuard();
const [
	{ decodePairingPayload, pairingEkm, pairingSas },
	native,
	{ pairingExchange },
	sessions,
	{ connectFakeDevice },
	{ nativeApprovals, nativeDeviceAuthority, nativePairingWindows },
	{ createPendingAdminService },
	{ EventLog },
	{ WorkDatabase },
	{ openNativeDeviceApi },
] = await Promise.all([
	import("@draftyak/protocol/pairing"),
	import("../authz/native-fixture.ts"),
	import("../identity/original-session-admin-fixture.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../support/fake-device/harness.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../../src/identity/pending-admin/service.ts"),
	import("../../src/events/log.ts"),
	import("../../src/jobs/database.ts"),
	import("../../src/api/device/context.ts"),
]);

export const PIN: string = native.PIN;
export const WRONG_PIN = "104857";
const CAPABILITIES: readonly DeviceCapability[] = ["read", "draft", "organize", "approve", "admin"];

export interface PairedDevice extends FakeDeviceConnection {
	readonly id: string;
	/** Computed from the device's own end of the TLS connection; the first approver has none. */
	readonly sas: string;
}

export interface SignedConfirmation {
	readonly operation: string;
	readonly review: OperationReview;
	readonly envelope: SignedEnvelope;
}

export interface DeviceHub {
	readonly session: HubSession;
	readonly transport: NativeFixture;
	readonly authority: NativeDeviceAuthority;
	/** What the device routes serve to an approver. */
	readonly approvals: PendingAdminService;
	/** The approver that bootstrap confirmed. */
	readonly owner: PairedDevice;
	/** Closes the hub and opens it again on the same data folder; every connection is new. */
	restart(options?: Partial<HubSessionOptions>): Promise<void>;
	/** Runs the hub's real device API on the same data folder while the work runs. */
	serve(work: () => Promise<void>): Promise<void>;
	connect(device?: FakeDeviceIdentity): Promise<FakeDeviceConnection>;
	/** A real window, claim and reveal, up to the point where only a confirmation is missing. */
	pair(opener?: PairedDevice): Promise<PairedDevice>;
	/** Everything an approver does before the hub decides: select, compare and sign. */
	sign(
		approver: PairedDevice,
		candidate: PairedDevice,
		preset?: ConfirmationPreset,
		pin?: string,
	): SignedConfirmation;
	confirm(
		approver: PairedDevice,
		candidate: PairedDevice,
		preset?: ConfirmationPreset,
	): Promise<void>;
	/** What the authorizer grants this device's live connection right now. */
	held(device: FakeDeviceConnection): DeviceCapability[];
	events(kind: string): { readonly ids: readonly string[]; readonly dataClass: string }[];
	audit(): string[];
	close(): Promise<void>;
}

export async function deviceHub(options: Partial<HubSessionOptions> = {}): Promise<DeviceHub> {
	const files = sessions.sessionFixture("draftyak-m4-devices-");
	let session: HubSession | undefined;
	let transport: NativeFixture | undefined;
	const open = async (next: Partial<HubSessionOptions>): Promise<void> => {
		session = await files.open(next);
		transport = await sessions.sessionTransport(session, files.key(), files.folder);
	};
	const live = (): HubSession => {
		if (!session) throw new Error("DYTEST hub is not open");
		return session;
	};
	const wire = (): NativeFixture => {
		if (!transport) throw new Error("DYTEST transport is not open");
		return transport;
	};
	const shut = async (): Promise<void> => {
		if (transport) await sessions.closeSessionTransport(transport);
		transport = undefined;
		await session?.close();
		session = undefined;
	};
	const connect = (device?: FakeDeviceIdentity): Promise<FakeDeviceConnection> =>
		connectFakeDevice(wire(), device);
	let owner: PairedDevice;
	const restart = async (next: Partial<HubSessionOptions>): Promise<void> => {
		await shut();
		await open(next);
		owner = { ...owner, ...(await connect(owner.client)) };
	};
	try {
		await open(options);
		const first = await connect();
		await native.bootstrap(wire(), first.device);
		owner = { ...first, id: native.idOf(first.device), sas: "" };
	} catch (error) {
		await shut();
		await files.remove();
		throw error;
	}
	const authority = (): NativeDeviceAuthority => nativeDeviceAuthority(live());
	const approvals = (): PendingAdminService => createPendingAdminService(nativeApprovals(live()));
	const sign: DeviceHub["sign"] = (approver, candidate, preset = "desktop", pin = PIN) => {
		const { peer } = approver.device;
		const service = approvals();
		const { id } = service.open(peer, { kind: "pair-confirm", ids: [candidate.id], preset });
		const review = service.review(peer, id);
		const request = { kind: "pair-confirm.v1", id } as const;
		const challenge = service.challenge(peer, request);
		return {
			operation: id,
			review,
			envelope: approver.client.envelope({
				challenge,
				request,
				review,
				device: approver.id,
				pin,
			}),
		};
	};
	return {
		get session() {
			return live();
		},
		get transport() {
			return wire();
		},
		get authority() {
			return authority();
		},
		get approvals() {
			return approvals();
		},
		get owner() {
			return owner;
		},
		restart: (next = options) => restart(next),
		async serve(work) {
			await shut();
			const api = await openNativeDeviceApi(
				{
					folder: files.folder,
					nativeBinding: sessions.nativeBinding,
					masterKey: files.key(),
					...options,
				},
				Object.freeze({ testUpstreams: false }),
			);
			try {
				await work();
			} finally {
				await api.close();
			}
			await restart(options);
		},
		connect,
		async pair(opener = owner) {
			const windows = await nativePairingWindows(live());
			const { pairingCode } = await windows.open(opener.device.peer, { role: "device", pin: PIN });
			const connection = await connect();
			const { claim, reveal } = pairingExchange(connection.client, pairingCode);
			const { pid } = decodePairingPayload(pairingCode, Date.now());
			const { nh } = windows.claim(connection.device.peer, claim);
			const { nd } = JSON.parse(reveal.toString("utf8")) as { nd: string };
			const { deviceId } = windows.reveal(connection.device.peer, reveal);
			connection.device.id = deviceId;
			return {
				...connection,
				id: deviceId,
				sas: pairingSas(
					pairingEkm(connection.client.socket, pid),
					Buffer.from(nd, "base64url"),
					Buffer.from(nh, "base64url"),
				),
			};
		},
		sign,
		async confirm(approver, candidate, preset) {
			const { envelope } = sign(approver, candidate, preset);
			await approvals().accept(approver.device.peer, "pair-confirm.v1", envelope);
		},
		held(device) {
			const { authorizer, store } = wire();
			return CAPABILITIES.filter((capability) => {
				try {
					store.read((db) => authorizer.requirePeerDevice(db, device.device.peer, capability));
					return true;
				} catch {
					return false;
				}
			});
		},
		events(kind) {
			const { devices, store } = live();
			const userId = devices.currentState().ownerUserId;
			if (userId === null) throw new Error("DYTEST hub has no owner");
			const database = new WorkDatabase(store);
			const log = new EventLog(database, () => Date.now());
			return database
				.write((scope) => log.page(scope, { userId, afterSeq: 0 }))
				.events.filter((event) => event.kind === kind)
				.map(({ ids, dataClass }) => ({ ids, dataClass }));
		},
		audit: () => native.auditActions(wire()),
		async close() {
			await shut();
			await files.remove();
		},
	};
}

/** The fixed code of a refusal; a success or an error without one fails the test. */
export async function refusal(work: () => unknown): Promise<string> {
	try {
		await work();
	} catch (error) {
		const { code, detail } = error as { code?: unknown; detail?: unknown };
		if (typeof detail === "string") return detail;
		if (typeof code === "string") return code;
		throw error;
	}
	throw new Error("DYTEST nothing was refused");
}
