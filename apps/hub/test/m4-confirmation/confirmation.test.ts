import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { DeviceHub, PairedDevice } from "./fixture.ts";

requireLoopbackNetworkGuard();
const [{ deviceHub, PIN, refusal, WRONG_PIN }, { admit }, { nativePairingWindows }] =
	await Promise.all([
		import("./fixture.ts"),
		import("../authz/native-fixture.ts"),
		import("../../src/lifecycle/session.ts"),
	]);

const DESKTOP = ["read", "draft", "organize", "approve", "admin"];

describe("confirming a later device", { concurrent: false }, () => {
	let hub: DeviceHub;
	const accept = (by: PairedDevice, envelope: unknown): Promise<unknown> =>
		hub.approvals.accept(by.device.peer, "pair-confirm.v1", envelope);
	beforeAll(async () => {
		hub = await deviceHub();
	});
	afterAll(async () => {
		await hub.close();
	});

	it("gives a claimed device nothing until an approver signs and enters the PIN", async () => {
		const candidate = await hub.pair();
		expect(hub.held(candidate)).toEqual([]);
		const signed = hub.sign(hub.owner, candidate);
		expect(signed.review).toMatchObject({
			kind: "pair-confirm",
			subject: {
				candidate: candidate.id,
				name: "DYTEST non-approver",
				preset: "desktop",
				sas: candidate.sas,
				signingKey: candidate.client.signingKey,
			},
		});
		expect(hub.held(candidate)).toEqual([]);
		const seen = hub.events("devices.changed").length;

		await accept(hub.owner, signed.envelope);
		expect(hub.held(candidate)).toEqual(DESKTOP);
		expect(hub.events("devices.changed").slice(seen)).toEqual([
			{ ids: [candidate.id], dataClass: "hub.state" },
		]);
		expect(hub.audit()).toEqual(
			expect.arrayContaining(["device.claimed", "device.confirmed", "pair_confirm.accepted"]),
		);
		expect(await refusal(() => accept(hub.owner, signed.envelope))).toBe("CHALLENGE_INVALID");
		expect(hub.events("devices.changed")).toHaveLength(seen + 1);
	});

	it("refuses a missing or wrong PIN and never takes that statement again", async () => {
		const candidate = await hub.pair();
		const { envelope } = hub.sign(hub.owner, candidate, "desktop", WRONG_PIN);
		const { pin: _pin, ...unsigned } = envelope;
		expect(await refusal(() => accept(hub.owner, unsigned))).toBe("INVALID_REQUEST");
		expect(await refusal(() => accept(hub.owner, envelope))).toBe("PIN_INVALID");
		expect(await refusal(() => accept(hub.owner, { ...envelope, pin: PIN }))).toBe(
			"CHALLENGE_INVALID",
		);
		expect(hub.held(candidate)).toEqual([]);
		await hub.confirm(hub.owner, candidate);
		expect(hub.held(candidate)).toEqual(DESKTOP);
	});

	it("never lets a pending device confirm itself or use an approver's statement", async () => {
		const candidate = await hub.pair();
		const { envelope } = hub.sign(hub.owner, candidate);
		expect(
			await refusal(() =>
				hub.approvals.open(candidate.device.peer, {
					kind: "pair-confirm",
					ids: [candidate.id],
					preset: "desktop",
				}),
			),
		).toBe("DEVICE_PENDING");
		expect(await refusal(() => accept(candidate, envelope))).toBe("DEVICE_PENDING");
		expect(hub.held(candidate)).toEqual([]);
	});

	it("refuses a statement whose signer was revoked after signing it", async () => {
		const signer = await hub.pair();
		await hub.confirm(hub.owner, signer);
		const candidate = await hub.pair(signer);
		const { envelope } = hub.sign(signer, candidate);
		hub.session.store.write((tx) => hub.session.devices.revoke(tx, signer.id, { kind: "cli" }));
		expect(await refusal(() => accept(signer, envelope))).toBe("DEVICE_REVOKED");
		expect(hub.held(candidate)).toEqual([]);
	});

	it("confirms a device once when two approvers decide at the same time", async () => {
		const second = await hub.pair();
		await hub.confirm(hub.owner, second);
		const candidate = await hub.pair();
		const seen = hub.events("devices.changed").length;
		const outcomes = await Promise.allSettled([
			accept(hub.owner, hub.sign(hub.owner, candidate).envelope),
			accept(second, hub.sign(second, candidate, "mobile").envelope),
		]);
		expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
		expect(hub.events("devices.changed")).toHaveLength(seen + 1);
	});

	it("gives a phone no approval rights and opens no window for another role", async () => {
		const phone = await hub.pair();
		await hub.confirm(hub.owner, phone, "mobile");
		expect(hub.held(phone)).toEqual(["read", "draft", "organize"]);
		const windows = await nativePairingWindows(hub.session);
		const { peer } = hub.owner.device;
		for (const role of ["sms-host", "mcp", "approver"])
			expect(await refusal(() => windows.open(peer, { role, pin: PIN } as never))).toBe(
				"UNAVAILABLE",
			);
		expect(
			await refusal(() =>
				hub.approvals.open(peer, {
					kind: "pair-confirm",
					ids: [phone.id],
					preset: "sms-host",
				}),
			),
		).toBe("INVALID_REQUEST");
	});

	it("gives a device confirmed at the hub read and draft, and nothing raises it", async () => {
		const { confirmation } = hub.authority;
		const cli = await hub.pair();
		expect(confirmation.pending(cli.id)).toEqual({
			device: cli.id,
			name: "DYTEST non-approver",
			sas: cli.sas,
			transportSpkiSha256: cli.client.transportSpkiSha256,
			signingKey: cli.client.signingKey,
		});
		expect(hub.held(cli)).toEqual([]);
		const seen = hub.events("devices.changed").length;
		const input = { device: cli.id, sas: cli.sas, pin: PIN };
		expect(await confirmation.confirmFromCli(input)).toEqual({
			device: cli.id,
			capabilities: ["read", "draft"],
		});
		expect(hub.held(cli)).toEqual(["read", "draft"]);
		expect(hub.events("devices.changed")).toHaveLength(seen + 1);

		const raise = { kind: "pair-confirm", ids: [cli.id], preset: "desktop" };
		expect(await refusal(() => hub.approvals.open(cli.device.peer, raise))).toBe(
			"CAPABILITY_MISSING",
		);
		expect(await refusal(() => hub.approvals.open(hub.owner.device.peer, raise))).toBe(
			"CANDIDATE_NOT_PENDING",
		);
		expect(await refusal(() => confirmation.confirmFromCli(input))).toBe("CANDIDATE_NOT_PENDING");
		const windows = await nativePairingWindows(hub.session);
		expect(await refusal(() => windows.open(cli.device.peer, { role: "device", pin: PIN }))).toBe(
			"CAPABILITY_MISSING",
		);
		expect(hub.held(cli)).toEqual(["read", "draft"]);
	});

	it("needs the compared code, the PIN and plain input at the hub", async () => {
		const { confirmation } = hub.authority;
		const cli = await hub.pair();
		const input = { device: cli.id, sas: cli.sas, pin: PIN };
		const other = cli.sas === "000000" ? "000001" : "000000";
		expect(await refusal(() => confirmation.confirmFromCli({ ...input, sas: other }))).toBe(
			"STATEMENT_MISMATCH",
		);
		expect(await refusal(() => confirmation.confirmFromCli({ ...input, pin: WRONG_PIN }))).toBe(
			"PIN_INVALID",
		);
		let ran = 0;
		const count = () => {
			ran++;
			return cli.sas;
		};
		for (const hostile of [
			undefined,
			null,
			[],
			{ device: cli.id, sas: cli.sas },
			{ ...input, preset: "desktop" },
			{ ...input, pin: Number(PIN) },
			Object.defineProperty({ ...input }, "sas", { get: count, enumerable: true }),
			new Proxy(input, { get: count, ownKeys: () => [String(count())] }),
			{ ...input, toJSON: count },
		])
			expect(await refusal(() => confirmation.confirmFromCli(hostile))).toBe("CANDIDATE_INVALID");
		expect(ran).toBe(0);
		expect(await refusal(() => confirmation.pending("01DYTEST000000000000000000"))).toBe(
			"DEVICE_UNKNOWN",
		);
		expect(hub.held(cli)).toEqual([]);
	});
});

describe("restarting the hub", { concurrent: false }, () => {
	let hub: DeviceHub;
	beforeAll(async () => {
		hub = await deviceHub();
	});
	afterAll(async () => {
		await hub.close();
	});

	it("keeps bootstrap done, and a claim from before it can no longer be confirmed", async () => {
		const candidate = await hub.pair();
		const { envelope } = hub.sign(hub.owner, candidate);
		const before = hub.session.devices.currentState();
		await hub.restart();
		expect(before.bootstrapDone).toBe(true);
		expect(hub.session.devices.currentState()).toEqual(before);
		expect(hub.held(hub.owner)).toEqual(DESKTOP);

		const stranger = await hub.connect();
		expect(await refusal(() => admit(hub.transport, stranger.device))).toBe("PAIR_WINDOW_CLOSED");
		for (const id of [candidate.id, hub.owner.id])
			expect(await refusal(() => hub.session.devices.bootstrap(id, PIN))).toBe("BOOTSTRAP_DONE");

		const { confirmation } = hub.authority;
		const { approvals } = hub;
		const { peer } = hub.owner.device;
		const request = { kind: "pair-confirm", ids: [candidate.id], preset: "desktop" };
		const input = { device: candidate.id, sas: candidate.sas, pin: PIN };
		expect(await refusal(() => approvals.accept(peer, "pair-confirm.v1", envelope))).toBe(
			"CHALLENGE_INVALID",
		);
		expect(await refusal(() => approvals.open(peer, request))).toBe("NOT_FOUND");
		expect(await refusal(() => confirmation.pending(candidate.id))).toBe("CANDIDATE_NOT_PENDING");
		expect(await refusal(() => confirmation.confirmFromCli(input))).toBe("CANDIDATE_NOT_PENDING");
		expect(hub.held(await hub.connect(candidate.client))).toEqual([]);
	});

	it("confirms nothing when the hub closes while the PIN is checked", async () => {
		const candidate = await hub.pair();
		const seen = hub.events("devices.changed").length;
		const { confirmation } = hub.authority;
		const deciding = refusal(() =>
			confirmation.confirmFromCli({ device: candidate.id, sas: candidate.sas, pin: PIN }),
		);
		await hub.session.close();
		expect(["UNAVAILABLE", "PIN_REQUIRED"]).toContain(await deciding);
		expect(await refusal(() => confirmation.pending(candidate.id))).toBe("UNAVAILABLE");
		await hub.restart();
		expect(hub.held(await hub.connect(candidate.client))).toEqual([]);
		expect(hub.events("devices.changed")).toHaveLength(seen);
	});
});
