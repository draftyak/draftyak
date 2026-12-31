import { readdirSync } from "node:fs";
import {
	type Challenge,
	DEVICE_API_ROUTES,
	type OperationRequest,
	type OperationReview,
	PairingWindow,
} from "@draftyak/protocol/device-api";
import type { ConfirmationPreset } from "@draftyak/protocol/entities/device";
import { canonicalize } from "@draftyak/protocol/jcs";
import {
	decodePairingPayload,
	PairingResult,
	pairingEkm,
	pairingSas,
} from "@draftyak/protocol/pairing";
import { afterEach, expect, it, vi } from "vitest";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { closeRunning, dial, openStream, runHub } from "../m4-device-routes/running.ts";
import { answer, http, reply } from "../m4-device-routes/standings.ts";
import type { FakeDevice, FakeDeviceIdentity } from "../support/fake-device/client.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
/** The store of every challenge service built while these tests run. */
const built = vi.hoisted((): unknown[] => []);
vi.mock("../../src/identity/challenges.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/identity/challenges.ts")>();
	class CountedChallenges extends actual.ChallengeService {
		constructor(...parts: ConstructorParameters<typeof actual.ChallengeService>) {
			super(...parts);
			built.push(parts[0]);
		}
	}
	return { ...actual, ChallengeService: CountedChallenges };
});
const { bounded, candidateRequest, exchange, pairingRequest, socketClosed } = await import(
	"../api/device/route-helpers.ts"
);
const { pairingExchange } = await import("../identity/original-session-admin-fixture.ts");
const { openFakeDevice } = await import("../support/fake-device/client.ts");
const { envelope } = await import("./fixture.ts");
const { native, serviceFixture } = await import("./service-fixture.ts");
const { nativeDeviceAuthority } = await import("../../src/lifecycle/session.ts");
const { openNativeBackupRecovery } = await import("../../src/recovery/backup-recovery.ts");
const { generateRecoveryCode } = await import("../../src/recovery/recovery-code.ts");

type Hub = Awaited<ReturnType<typeof runHub>>;
let f: ServiceFixture | undefined;
afterEach(async () => {
	vi.useRealTimers();
	await closeRunning();
	await f?.close();
	f = undefined;
});
/** The product's own device API over a folder with one confirmed desktop and two accounts. */
async function start(): Promise<{
	readonly hub: Hub;
	readonly owner: TestDevice;
	readonly accounts: readonly [string, string];
}> {
	f = await serviceFixture();
	const accounts = [f.createAccount(), f.createAccount()] as const;
	await openNativeBackupRecovery(f.session).enroll(generateRecoveryCode());
	await f.retire();
	return { hub: await runHub(f.files), owner: f.device, accounts };
}
function bytesFor(hub: Hub, route: string, body?: unknown, id = ""): string {
	const found = DEVICE_API_ROUTES.find((row) => row.id === route);
	if (!found) throw new Error("DYTEST route missing");
	const text = body === undefined ? "" : canonicalize(body);
	return http(hub.port, found.method, found.path.replace("<id>", id), [], text);
}
type Asked = [route: string, body?: unknown, id?: string];
/** One request on a connection of its own. */
async function ask<T>(hub: Hub, device: FakeDeviceIdentity, ...asked: Asked): Promise<T> {
	const { status, body } = await reply(hub.port, device, bytesFor(hub, ...asked));
	expect([status, body]).toEqual(["200", expect.any(String)]);
	return JSON.parse(body) as T;
}
const statusOf = (hub: Hub, device: FakeDeviceIdentity, ...asked: Asked): Promise<string> =>
	answer(hub.port, device, bytesFor(hub, ...asked));

interface Paired {
	readonly device: FakeDevice;
	readonly id: string;
	/** Computed from the new device's own end of its connection. */
	readonly sas: string;
}
/** A window, a claim and a reveal over the listener; only the confirmation is missing. */
async function pair({ port, session }: Hub, approver: FakeDeviceIdentity): Promise<Paired> {
	const opener = await openFakeDevice({ port, hid: session.hid }, approver);
	const device = await openFakeDevice({ port, hid: session.hid });
	try {
		const wanted = Buffer.from(canonicalize({ role: "device", pin: native.PIN }));
		const window = await exchange(opener, pairingRequest(port, wanted), true);
		const { pairingCode } = PairingWindow.parse(JSON.parse(window.body.toString()));
		const { claim, reveal } = pairingExchange(device, pairingCode);
		const claimed = await exchange(device, candidateRequest(port, "claim", claim), true);
		const { deviceId, nh } = PairingResult.parse(JSON.parse(claimed.body.toString()));
		const { pid } = decodePairingPayload(pairingCode, Date.now());
		const { nd } = JSON.parse(reveal.toString()) as { nd: string };
		const sas = pairingSas(
			pairingEkm(device.socket, pid),
			Buffer.from(nd, "base64url"),
			Buffer.from(nh, "base64url"),
		);
		expect((await exchange(device, candidateRequest(port, "reveal", reveal))).status).toBe(204);
		return { device, id: deviceId, sas };
	} finally {
		await opener.close();
		await device.close();
	}
}
/** Every step of one approval, each on its own connection. Returns what the approver saw. */
async function approve(
	hub: Hub,
	approver: FakeDeviceIdentity,
	operation: OperationRequest,
): Promise<OperationReview> {
	const { id } = await ask<{ id: string }>(hub, approver, "new-operation", operation);
	const review = await ask<OperationReview>(hub, approver, "operation-review", undefined, id);
	const [kind, route] =
		operation.kind === "pair-confirm"
			? (["pair-confirm.v1", "pair-confirmation"] as const)
			: (["admin.v1", "admin"] as const);
	const challenge = await ask<Challenge>(hub, approver, "challenge", { kind, id });
	const signed = envelope(challenge, approver);
	expect(await ask(hub, approver, route, signed)).toEqual({ kind, id });
	return review;
}
const modeFull = (account: string): OperationRequest => ({
	kind: "account.mode-full",
	ids: [account],
});
const confirm = ({ id }: Paired, preset: ConfirmationPreset): OperationRequest => ({
	kind: "pair-confirm",
	ids: [id],
	preset,
});

it("confirms a second device by the compared digits, and revoking it ends its connections", async () => {
	// Without its timer the periodic recheck can't be what ends them.
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const { hub, owner, accounts } = await start();
	const second = await pair(hub, owner);
	const early = modeFull(accounts[0]);
	expect(await statusOf(hub, second.device, "new-operation", early)).toBe("403 FORBIDDEN");
	expect(await approve(hub, owner, confirm(second, "desktop"))).toMatchObject({
		kind: "pair-confirm",
		subject: { candidate: second.id, preset: "desktop", sas: second.sas },
	});
	await approve(hub, second.device, early);

	const idle = await dial(hub.port, hub.session.hid, second.device);
	const events = await openStream(hub.port, second.device);
	const ended = Promise.all([socketClosed(idle.socket), events.closed]);
	expect(nativeDeviceAuthority(hub.session).revocation.revokeFromCli(second.id)).toEqual({
		revoked: true,
		reapproval: 0,
	});
	// The stream's own next look at its device would close it with 1008 instead.
	expect(await bounded(ended)).toEqual([undefined, 1006]);
	const late = modeFull(accounts[1]);
	expect(await statusOf(hub, second.device, "status")).toBe("403 FORBIDDEN");
	expect(await statusOf(hub, second.device, "new-operation", late)).toBe("403 FORBIDDEN");
	await approve(hub, owner, late);
});

it("approves accounts and devices in any order, whatever else its session approved", async () => {
	const { hub, owner, accounts } = await start();
	const { session } = hub;
	await approve(hub, owner, modeFull(accounts[0]));
	await approve(hub, owner, confirm(await pair(hub, owner), "mobile"));
	const { id: device, sas } = await pair(hub, owner);
	const { confirmation } = nativeDeviceAuthority(session);
	await confirmation.confirmFromCli({ device, sas, pin: native.PIN });
	expect(Object.isFrozen(session.accountApprovals())).toBe(true);
	await approve(hub, owner, confirm(await pair(hub, owner), "desktop"));
	await approve(hub, owner, modeFull(accounts[1]));
	expect(
		session.store.read((db) =>
			db.all("SELECT json_extract(account_json,'$.mode') AS mode FROM main.accounts"),
		),
	).toEqual([{ mode: "full" }, { mode: "full" }]);
	expect(built.filter((store) => store === session.store)).toHaveLength(1);
});

it("approves a backup with the same services, and leaves nothing of it when the hub closes", async () => {
	const { hub, owner, accounts } = await start();
	const { session } = hub;
	await approve(hub, owner, modeFull(accounts[0]));
	const { id } = await approve(hub, owner, { kind: "data.backup", ids: [] });
	expect(Object.isFrozen(session.accountApprovals())).toBe(true);
	await approve(hub, owner, modeFull(accounts[1]));
	expect(await ask(hub, owner, "backup-file", undefined, id)).toMatchObject({ id });
	expect(built.filter((store) => store === session.store)).toHaveLength(1);
	await closeRunning();
	const { folder } = f?.files ?? expect.unreachable("DYTEST fixture missing");
	expect(readdirSync(folder).filter((name) => name.startsWith(".backup-"))).toEqual([]);
});
