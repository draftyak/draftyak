import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApproverConfirmation, DeviceFacts } from "../../src/identity/devices.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { NativeFixture, TestDevice } from "./native-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ DEVICE_API_ROUTES },
	{ CONFIRMATION_PRESETS },
	{ canonicalize },
	{ toBase64Url },
	{ signStatement },
	{ ADMIN_KINDS },
	{
		candidateRefusal,
		effectiveCapabilities,
		PILOT_UNAVAILABLE_KINDS,
		PILOT_UNAVAILABLE_ROUTES,
		peerOf,
	},
	{ AuthzError },
	{ cliConfirmPinScope, pairConfirmPinScope, revokePinScope },
	{ advanceEpochForRestore, confirmForRecovery, revokeDuringRecovery },
	{ newId },
	{ auditActions, bootstrap, closeFixture, device, fixture, idOf, owner, PIN },
] = await Promise.all([
	import("@draftyak/protocol/device-api"),
	import("@draftyak/protocol/entities/device"),
	import("@draftyak/protocol/jcs"),
	import("@draftyak/protocol/scalars"),
	import("@draftyak/protocol/sign"),
	import("@draftyak/protocol/statements/admin"),
	import("../../src/authz/decide.ts"),
	import("../../src/authz/errors.ts"),
	import("../../src/authz/scopes.ts"),
	import("../../src/identity/devices.ts"),
	import("../../src/kernel/ids.ts"),
	import("./native-fixture.ts"),
]);

const ALL = CONFIRMATION_PRESETS.desktop;
const CLASSES = [null, "keyring", "dev"] as const;
const KINDS = ["approval.send.v1", "pair-confirm.v1", "admin.v1", ...ADMIN_KINDS].filter(
	(kind) => !PILOT_UNAVAILABLE_KINDS.has(kind),
);
const ROUTES = DEVICE_API_ROUTES.filter(
	(route) => route.confirmation === "confirmed" && !PILOT_UNAVAILABLE_ROUTES.has(route.id),
).map((route) => route.id);
const OPERATIONS: Readonly<Record<string, { kind?: string; preset?: string }>> = {
	"new-operation": { kind: "pair-confirm", preset: "desktop" },
	"operation-review": { kind: "pair-confirm" },
	challenge: { kind: "pair-confirm.v1", preset: "desktop" },
	"pair-confirmation": { preset: "desktop" },
};

/** "granted", or the refusal's fixed code. */
function answer(check: () => unknown): string {
	try {
		check();
		return "granted";
	} catch (error) {
		if (error instanceof AuthzError) return error.code;
		throw error;
	}
}

it("gives a dev key nothing in any state and leaves the other key classes as they were", () => {
	for (const revoked of [false, true])
		for (const window of ["sidecar", "pairing"] as const)
			for (const pairedEpoch of [0, 1])
				for (const confirmedEpoch of [null, 0, 1]) {
					const [unset, keyring, dev] = CLASSES.map((keyClass) => {
						// Policy data only: never a stored row or an authenticated peer.
						const facts: DeviceFacts = {
							deviceId: "01JAZ3W3B6Q8M2V0G5T9K4X7RH",
							userId: "01JAZ3W3B6Q8M2V0G5T9K4X7RJ",
							role: "device",
							revoked,
							epoch: 1,
							bootstrapDone: false,
							window,
							pairedEpoch,
							pairedAt: 1,
							confirmedEpoch,
							confirmedPreset: confirmedEpoch === null ? null : "desktop",
							keyClass,
							storedCapabilities: confirmedEpoch === null ? [] : ALL,
							spkiSha256: "0".repeat(64),
							approvalKey: "",
							name: "DYTEST policy",
						};
						return {
							held: effectiveCapabilities(facts),
							sidecarClaim: peerOf(facts, facts).sidecarClaim,
							refusal: candidateRefusal(facts, 1),
						};
					});
					expect(dev).toEqual({
						held: [],
						sidecarClaim: false,
						refusal: revoked ? "DEVICE_REVOKED" : "CANDIDATE_INVALID",
					});
					expect(keyring).toEqual(unset);
					expect(unset).toEqual({
						held: !revoked && confirmedEpoch === 1 ? ALL : [],
						sidecarClaim: window === "sidecar" && pairedEpoch === 1,
						refusal: revoked
							? "DEVICE_REVOKED"
							: confirmedEpoch === 1
								? "CANDIDATE_NOT_PENDING"
								: window === "sidecar" && confirmedEpoch === null
									? "CANDIDATE_INVALID"
									: undefined,
					});
				}
});

describe("a stored device row", () => {
	let f: NativeFixture;
	beforeEach(async () => {
		f = await fixture();
	});
	afterEach(async () => {
		if (f) await closeFixture(f);
	});

	/** Row data for a connected device: no product path stores a key class. */
	async function stored(
		keyClass: DeviceFacts["keyClass"],
		row: { readonly window?: DeviceFacts["window"]; readonly confirmed?: boolean } = {},
	): Promise<TestDevice> {
		const client = await device(f),
			{ epoch, ownerUserId } = f.registry.currentState(),
			id = newId(),
			at = Date.now();
		f.store.write((tx) =>
			tx.run(
				"INSERT INTO main.devices(id,user_id,role,name,spki_sha256,approval_key,key_class,claim_window,paired_epoch,paired_at,capabilities,confirmed_epoch,confirmed_via,confirmed_preset,confirmed_at) VALUES(?,?,'device','DYTEST stored',?,?,?,?,?,?,?,?,?,?,?)",
				[
					id,
					ownerUserId,
					client.transportSpkiSha256,
					client.signingKey,
					keyClass,
					row.window ?? "pairing",
					epoch,
					at,
					...(row.confirmed ? [31, epoch, "recovery", "desktop", at] : [0, null, null, null, null]),
				],
			),
		);
		client.id = id;
		return client;
	}
	/** The answer of a write that always rolls back, so each case starts from the same rows. */
	function attempt(work: (tx: SqlTransaction) => unknown): string {
		let result = "";
		expect(() =>
			f.store.write((tx) => {
				result = answer(() => work(tx));
				throw new Error("DYTEST rollback");
			}),
		).toThrow("DYTEST rollback");
		return result;
	}
	function confirmation(
		approver: TestDevice,
		candidate: TestDevice,
		nonce: string,
	): ApproverConfirmation {
		const iat = Date.now();
		const body = {
			v: 1,
			hub: f.identity.hid,
			epoch: f.registry.currentState().epoch,
			device: idOf(approver),
			nonce,
			iat,
			exp: iat + 30_000,
			candidate: idOf(candidate),
			role: "device",
			transportSpkiSha256: candidate.transportSpkiSha256,
			signingKey: candidate.signingKey,
			capabilities: [...ALL],
		};
		return {
			approver: idOf(approver),
			candidate: idOf(candidate),
			preset: "desktop",
			statement: Buffer.from(canonicalize(body)),
			signature: signStatement("pair-confirm.v1", body, approver.privateKey),
		};
	}
	const verify = (scope: string) => f.pins.verify(owner(f), PIN, scope);

	it("refuses a dev key every capability, kind and route it was confirmed with", async () => {
		await bootstrap(f);
		const candidate = idOf(await stored(null));
		for (const keyClass of CLASSES) {
			const client = await stored(keyClass, { confirmed: true }),
				id = idOf(client);
			f.store.read((db) => {
				const { authorizer } = f,
					principal = { kind: "device", id } as const;
				expect(f.registry.facts(db, id)).toMatchObject({
					keyClass,
					confirmedEpoch: 0,
					storedCapabilities: ALL,
				});
				const checks: [string, () => unknown][] = [
					["approver", () => authorizer.requireConfirmable(db, id, candidate, "desktop")],
				];
				for (const need of ALL)
					checks.push(
						[`device ${need}`, () => authorizer.requireDevice(db, id, need)],
						[`peer ${need}`, () => authorizer.requirePeerDevice(db, client.peer, need)],
						[`principal ${need}`, () => authorizer.requirePrincipal(db, principal, need)],
					);
				for (const kind of KINDS)
					checks.push(
						[`kind ${kind}`, () => authorizer.requireKind(db, id, kind)],
						[`peer kind ${kind}`, () => authorizer.requirePeerKind(db, client.peer, kind)],
						[`principal kind ${kind}`, () => authorizer.requirePrincipal(db, principal, kind)],
					);
				for (const route of ROUTES)
					checks.push([
						`route ${route}`,
						() => authorizer.requirePeerRoute(db, client.peer, route, OPERATIONS[route]),
					]);
				const expected = keyClass === "dev" ? "CAPABILITY_MISSING" : "granted";
				expect(checks.map(([name, check]) => `${name}: ${answer(check)}`)).toEqual(
					checks.map(([name]) => `${name}: ${expected}`),
				);
				const seen =
					keyClass === "dev"
						? { confirmed: false, capabilities: [] }
						: { confirmed: true, capabilities: ALL };
				expect(authorizer.status(db, id, false)).toMatchObject(seen);
				expect(authorizer.requirePeerRoute(db, client.peer, "status")).toMatchObject(seen);
			});
		}
	});

	it("refuses a dev key that signs a confirmation or a revocation with the right PIN", async () => {
		await bootstrap(f);
		const candidate = await stored(null);
		for (const keyClass of CLASSES) {
			const approver = await stored(keyClass, { confirmed: true }),
				nonce = toBase64Url(randomBytes(16)),
				signed = confirmation(approver, candidate, nonce),
				confirming = await verify(pairConfirmPinScope(nonce)),
				revoking = await verify(revokePinScope(idOf(candidate)));
			expect({
				confirm: attempt((tx) => f.registry.confirmByApprover(tx, signed, confirming)),
				revoke: attempt((tx) =>
					f.registry.revoke(tx, idOf(candidate), {
						kind: "device",
						id: idOf(approver),
						proof: revoking,
					}),
				),
			}).toEqual(
				keyClass === "dev"
					? { confirm: "CAPABILITY_MISSING", revoke: "CAPABILITY_MISSING" }
					: { confirm: "granted", revoke: "granted" },
			);
		}
	});

	it.each([
		["never confirmed", { window: "pairing", confirmed: false }],
		["confirmed before a restore", { window: "sidecar", confirmed: true }],
	] as const)("never confirms a dev key: %s", async (_state, row) => {
		await bootstrap(f);
		const candidates: { keyClass: DeviceFacts["keyClass"]; candidate: TestDevice }[] = [];
		for (const keyClass of CLASSES)
			candidates.push({ keyClass, candidate: await stored(keyClass, row) });
		f.store.write((tx) => advanceEpochForRestore(f.registry, tx));
		const approver = await bootstrap(f);
		for (const { keyClass, candidate } of candidates) {
			const id = idOf(candidate),
				nonce = toBase64Url(randomBytes(16)),
				signed = confirmation(approver, candidate, nonce),
				confirming = await verify(pairConfirmPinScope(nonce)),
				typed = await verify(cliConfirmPinScope(id));
			const expected = keyClass === "dev" ? "CANDIDATE_INVALID" : "granted";
			expect({
				check: attempt((tx) => f.authorizer.requireConfirmable(tx, idOf(approver), id, "desktop")),
				approver: attempt((tx) => f.registry.confirmByApprover(tx, signed, confirming)),
				cli: attempt((tx) => f.registry.confirmFromCli(tx, id, typed)),
				recovery: attempt((tx) => {
					revokeDuringRecovery(f.registry, tx, idOf(approver));
					confirmForRecovery(f.registry, tx, id);
				}),
			}).toEqual({ check: expected, approver: expected, cli: expected, recovery: expected });
		}
	});

	it("refuses a dev key both the first and a reopened bootstrap", async () => {
		for (const epoch of [0, 1]) {
			if (epoch === 1) f.store.write((tx) => advanceEpochForRestore(f.registry, tx));
			const dev = await stored("dev", { window: "sidecar" }),
				keyring = await stored("keyring", { window: "sidecar" });
			f.store.read((db) => {
				const claim = (client: TestDevice) =>
					answer(() => f.authorizer.requirePeerRoute(db, client.peer, "bootstrap"));
				expect([claim(dev), claim(keyring)]).toEqual(["BOOTSTRAP_REFUSED", "granted"]);
			});
			const before = auditActions(f);
			await expect(f.registry.bootstrap(idOf(dev), PIN)).rejects.toThrow("BOOTSTRAP_REFUSED");
			expect(auditActions(f)).toEqual(before);
			expect(f.registry.currentState()).toMatchObject({ epoch, bootstrapDone: false });
			expect(await f.registry.bootstrap(idOf(keyring), PIN)).toMatchObject({
				deviceId: idOf(keyring),
				epoch,
				capabilities: ALL,
			});
		}
	});

	it("does not count a dev key as an approver", async () => {
		const approver = idOf(await bootstrap(f)),
			candidate = idOf(await stored(null));
		await stored("dev", { confirmed: true });
		const revokeApprover = (tx: SqlTransaction) => f.registry.revoke(tx, approver, { kind: "cli" });
		const recover = (tx: SqlTransaction) => {
			revokeDuringRecovery(f.registry, tx, approver);
			confirmForRecovery(f.registry, tx, candidate);
		};
		expect([attempt(revokeApprover), attempt(recover)]).toEqual(["LAST_APPROVER", "granted"]);
		await stored("keyring", { confirmed: true });
		expect([attempt(revokeApprover), attempt(recover)]).toEqual(["granted", "APPROVER_EXISTS"]);
	});

	it("lists a dev key after the devices that can approve", async () => {
		const approver = idOf(await bootstrap(f)),
			waiting = idOf(await stored(null)),
			dev = idOf(await stored("dev", { confirmed: true })),
			{ devices } = f.store.read((db) => f.registry.list(db));
		expect(devices.map(({ deviceId }) => deviceId)).toEqual([approver, dev, waiting]);
	});

	it("still revokes a dev key by an approver, in recovery and by the CLI", async () => {
		const approver = idOf(await bootstrap(f)),
			signed = await stored("dev", { confirmed: true }),
			recovered = await stored("dev", { confirmed: true }),
			typed = await stored("dev", { confirmed: true }),
			proof = await verify(revokePinScope(idOf(signed)));
		f.store.write((tx) => {
			const actor = { kind: "device", id: approver, proof } as const;
			expect(f.registry.revoke(tx, idOf(signed), actor)).toBe(true);
			expect(revokeDuringRecovery(f.registry, tx, idOf(recovered))).toBe(true);
			expect(revokeDuringRecovery(f.registry, tx, approver)).toBe(true);
			// Now the only row left that stores the approve capability.
			expect(f.registry.revoke(tx, idOf(typed), { kind: "cli" })).toBe(true);
		});
		f.store.read((db) => {
			for (const client of [signed, recovered, typed])
				expect(answer(() => f.authorizer.requirePeerDevice(db, client.peer, "read"))).toBe(
					"DEVICE_REVOKED",
				);
		});
	});
});
