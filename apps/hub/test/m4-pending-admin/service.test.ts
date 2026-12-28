import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ChallengeRequest, OperationRequest } from "@draftyak/protocol/device-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SessionFixture } from "../lifecycle/session-helpers.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
const { count, envelope, refusal, refusalOf, refused, row, SAS } = await import("./fixture.ts");
const { native, serviceFixture } = await import("./service-fixture.ts");
const { configureModule } = await import("../lifecycle/session-helpers.ts");
const { createNativeApprovalsHandle } = await import(
	"../../src/identity/native-account-approvals.ts"
);
const { MAX_DEVICE_PENDING_ADMIN } = await import("../../src/identity/pending-admin/records.ts");
const { createPendingAdminService } = await import("../../src/identity/pending-admin/service.ts");
const { nativeApprovals } = await import("../../src/lifecycle/session.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { checkChallenge, checkRouteResponse } = await import("@draftyak/protocol/device-api");
const { ADMIN_KINDS } = await import("@draftyak/protocol/statements/admin");

const fixtures: ServiceFixture[] = [];
async function setup(configure?: (files: SessionFixture) => void): Promise<ServiceFixture> {
	const f = await serviceFixture(configure);
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	for (const f of fixtures.splice(0)) await f.close();
});

const modeFull = (account: string): OperationRequest => ({
	kind: "account.mode-full",
	ids: [account],
});
/** What the approval window does: review, check the challenge against it, sign with the PIN. */
function approval(
	f: ServiceFixture,
	service: PendingAdminService,
	id: string,
	kind: "admin.v1" | "pair-confirm.v1" = "admin.v1",
	device: TestDevice = f.device,
) {
	const request: ChallengeRequest = { kind, id };
	const review = service.review(device.peer, id);
	const challenge = service.challenge(device.peer, request);
	expect(
		checkChallenge(challenge, review, request, {
			hub: f.session.identity.hid,
			device: native.idOf(device),
		}),
	).toBe(true);
	return { review, challenge, signed: envelope(challenge, device) };
}
/** A module that only ever restricts sending. */
function restrict(files: SessionFixture, result: string): void {
	configureModule(
		files,
		"hold",
		`registry.sendPolicy({ id: "hold", async evaluate() { return ${result}; } });`,
	);
	const filename = path.join(files.folder, "config.json");
	const config = JSON.parse(readFileSync(filename, "utf8")) as {
		modules: { provides: string[] }[];
	};
	config.modules[0]?.provides.push("sendPolicy");
	writeFileSync(filename, JSON.stringify(config));
}

describe("approving over the device channel", () => {
	it("takes an account to full mode from request to effect", async () => {
		const f = await setup();
		const service = f.create();
		const account = f.createAccount();
		const { id } = service.open(f.device.peer, modeFull(account));
		f.time.mono += 500.75;
		const { review, signed } = approval(f, service, id);
		expect(checkRouteResponse("operation-review", review)).toBe(true);
		expect(review).toMatchObject({
			id,
			kind: "account.mode-full",
			digest: row(f, id)?.target_digest,
			subject: { account, address: "dytest-owner@example.invalid" },
			remainingMs: 119_499,
		});
		expect(f.account(account).mode).toBe("read_only");

		expect(await service.accept(f.device.peer, "admin.v1", signed)).toEqual({
			kind: "admin.v1",
			id,
		});
		expect(f.account(account).mode).toBe("full");
		expect(row(f, id)?.consumed_at).toBe(f.time.wall);
		expect((await refusalOf(service.accept(f.device.peer, "admin.v1", signed))).wire).toBe(
			"CHALLENGE_INVALID",
		);
		expect(refusal(() => service.review(f.device.peer, id))).toEqual(refused("STALE"));
		const log = f.auditLog();
		expect(log).toContain("admin.account_mode.applied");
		for (const secret of [native.PIN, signed.signature, signed.statement])
			expect(log).not.toContain(secret);
	});

	it("confirms a paired device with the digits its pairing window kept", async () => {
		const f = await setup();
		const candidate = await f.candidate();
		const service = f.create({
			pairConfirmSas: (id) => (id === candidate.id ? SAS : undefined),
		});
		const request: OperationRequest = {
			kind: "pair-confirm",
			ids: [native.idOf(candidate)],
			preset: "mobile",
		};
		const { id } = service.open(f.device.peer, request);
		f.time.mono += 0.4;
		const { review, signed } = approval(f, service, id, "pair-confirm.v1");
		expect(review).toMatchObject({
			kind: "pair-confirm",
			subject: { candidate: candidate.id, preset: "mobile", sas: SAS },
			remainingMs: 119_999,
		});
		expect(await service.accept(f.device.peer, "pair-confirm.v1", signed)).toEqual({
			kind: "pair-confirm.v1",
			id,
		});
		expect(row(f, id)?.consumed_at).toBe(f.time.wall);
		expect(refusal(() => service.review(f.device.peer, id)).wire).toBe("STALE");
		expect(f.auditLog()).not.toContain(SAS);

		// The device just confirmed holds no approval right of its own.
		const denied = refused("DEVICE_REFUSED", "FORBIDDEN");
		const account = f.createAccount();
		const { id: pending } = service.open(f.device.peer, modeFull(account));
		const window = approval(f, service, pending);
		expect(refusal(() => service.open(candidate.peer, modeFull(account)))).toEqual(denied);
		expect(refusal(() => service.review(candidate.peer, pending))).toEqual(denied);
		expect(
			refusal(() => service.challenge(candidate.peer, { kind: "admin.v1", id: pending })),
		).toEqual(denied);
		expect(
			await refusalOf(
				service.accept(candidate.peer, "admin.v1", envelope(window.challenge, candidate)),
			),
		).toEqual(denied);
		expect(f.account(account).mode).toBe("read_only");
	});

	it("opens no pairing approval without the digits its pairing window kept", async () => {
		const f = await setup();
		const candidate = await f.candidate();
		for (const pairConfirmSas of [
			undefined,
			() => undefined,
			() => "12345",
			() => {
				throw new Error("DYTEST digits");
			},
		]) {
			const service = f.create(pairConfirmSas ? { pairConfirmSas } : {});
			expect(
				refusal(() =>
					service.open(f.device.peer, {
						kind: "pair-confirm",
						ids: [native.idOf(candidate)],
						preset: "desktop",
					}),
				),
			).toEqual(refused("NOT_FOUND"));
		}
		expect(count(f, "pending_admin_operations")).toBe(0);
		expect(count(f, "pair_confirm_operations")).toBe(0);
	});

	it("approves a send, whose outbox item is its pending record, once its flag is acknowledged", async () => {
		const f = await setup();
		const service = f.create({ proposals: f.providers });
		const id = f.propose([{ code: "EXTERNAL_LINK", severity: "ack" }]);
		const ask = (flagsAcked: string[]) =>
			service.challenge(f.device.peer, { kind: "approval.send.v1", id, flagsAcked });
		expect(refusal(() => ask([]))).toEqual(refused("ACK_REQUIRED"));
		expect(count(f, "approval_challenges")).toBe(0);
		const signed = envelope(ask(["EXTERNAL_LINK"]), f.device);
		expect(count(f, "pending_admin_operations")).toBe(0);
		expect(await service.accept(f.device.peer, "approval.send.v1", signed)).toEqual({
			kind: "approval.send.v1",
			id,
		});
		expect(count(f, "approvals")).toBe(1);
		expect(f.outbox(id).state).not.toBe("PENDING_APPROVAL");
		expect((await refusalOf(service.accept(f.device.peer, "approval.send.v1", signed))).wire).toBe(
			"CHALLENGE_INVALID",
		);
		expect(count(f, "approvals")).toBe(1);
	});

	it.each([
		["denies", '{ kind: "deny", reason: "DYTEST hold" }'],
		["asks for a second approval", '{ kind: "require", approvals: 2 }'],
	])("does not send past an installed policy that %s", async (_name, result) => {
		const f = await setup((files) => restrict(files, result));
		const service = f.create({ proposals: f.providers });
		const id = f.propose();
		const challenge = service.challenge(f.device.peer, {
			kind: "approval.send.v1",
			id,
			flagsAcked: [],
		});
		expect(
			await refusalOf(
				service.accept(f.device.peer, "approval.send.v1", envelope(challenge, f.device)),
			),
		).toEqual(refused("POLICY_DENIED"));
		expect(count(f, "approvals")).toBe(0);
		expect(f.outbox(id).state).toBe("PENDING_APPROVAL");
	});

	it("approves no send without current facts about it", async () => {
		const f = await setup();
		const service = f.create();
		const id = f.propose();
		expect(
			refusal(() =>
				service.challenge(f.device.peer, { kind: "approval.send.v1", id, flagsAcked: [] }),
			).wire,
		).toBe("STALE");
		expect(count(f, "approval_challenges")).toBe(0);
	});
});

describe("what the device channel refuses", () => {
	it("refuses every kind that has no reviewed subject or executor yet", async () => {
		const f = await setup();
		const service = f.create();
		const before = f.auditLog();
		const executed = [
			"account.mode-full",
			"data.backup",
			"security.device-capabilities",
			"security.pin-change",
			"access.bind-address-add",
			"access.advertised-addresses-set",
			"policy.routing-loosen",
			"policy.auto-draft-enable",
			"tool.secret-set",
		];
		const kinds = ADMIN_KINDS.filter((kind) => !executed.includes(kind));
		expect(kinds).toEqual(expect.arrayContaining(["plugin.install", "data.export"]));
		const unavailable = refused("KIND_UNAVAILABLE", "INVALID_REQUEST");
		const idCount: Readonly<Record<string, number>> = {
			"plugin.install": 2,
			"plugin.upgrade": 2,
			"account.connect": 1,
			"account.disconnect": 1,
			"data.export": 1,
			"ai.credential-connect": 1,
			"ai.credential-disconnect": 1,
		};
		const wanted: Readonly<Record<string, object>> = {
			"data.export": { recipient: `age1${"q".repeat(58)}` },
		};
		for (const kind of kinds)
			expect(
				refusal(() =>
					service.open(f.device.peer, {
						kind,
						ids: Array.from({ length: idCount[kind] ?? 0 }, () => newId()),
						...wanted[kind],
					}),
				),
				kind,
			).toEqual(unavailable);
		expect(
			refusal(() => service.challenge(f.device.peer, { kind: "agent-session.v1", id: newId() })),
		).toEqual(unavailable);
		expect(count(f, "pending_admin_operations")).toBe(0);
		expect(count(f, "native_admin_operations")).toBe(0);
		expect(f.auditLog()).toBe(before);
	});

	it("takes only the kind and ids, and runs nothing the caller put in the request", async () => {
		const f = await setup();
		const service = f.create();
		const account = f.createAccount();
		const trap = vi.fn(() => modeFull(account));
		const hostile: unknown[] = [
			undefined,
			null,
			"account.mode-full",
			[],
			{},
			{ kind: "account.mode-full" },
			{ kind: "account.mode-full", ids: [] },
			{ kind: "account.mode-full", ids: [account, newId()] },
			{ kind: "account.mode-full", ids: [account.toLowerCase()] },
			{ kind: "account.mode-full", ids: { 0: account, length: 1 } },
			{ kind: "ACCOUNT.MODE-FULL", ids: [account] },
			{ kind: "data.export", ids: Array.from({ length: 101 }, () => newId()) },
			{ kind: "pair-confirm", ids: [account] },
			{ kind: "pair-confirm", ids: [account], preset: "owner" },
			...["origin", "label", "digest", "url", "statement", "challenge", "subject", "user"].map(
				(name) => ({ ...modeFull(account), [name]: "DYTEST forged" }),
			),
			Object.defineProperty({ ids: [account] }, "kind", { enumerable: true, get: trap }),
			new Proxy(modeFull(account), { get: trap, getPrototypeOf: trap }),
			{ ...modeFull(account), toJSON: trap },
			Object.assign(Object.create({ kind: "account.mode-full" }), { ids: [account] }),
			new (class {
				readonly kind = "account.mode-full";
				readonly ids = [account];
			})(),
		];
		for (const [index, request] of hostile.entries())
			expect(
				refusal(() => service.open(f.device.peer, request)),
				String(index),
			).toEqual(refused("INVALID_REQUEST"));
		expect(trap).not.toHaveBeenCalled();
		expect(count(f, "pending_admin_operations")).toBe(0);

		const { id } = service.open(f.device.peer, modeFull(account));
		for (const request of [
			{ kind: "admin.v1" },
			{ kind: "admin.v1", id: id.toLowerCase() },
			{ kind: "admin.v1", id, digest: row(f, id)?.target_digest },
			{ kind: "admin.v1", id, flagsAcked: [] },
			{ kind: "login.v1", id },
			new Proxy({ kind: "admin.v1", id }, {}),
		])
			expect(refusal(() => service.challenge(f.device.peer, request))).toEqual(
				refused("INVALID_REQUEST"),
			);
		expect(refusal(() => service.review(f.device.peer, "../admin"))).toEqual(
			refused("INVALID_REQUEST"),
		);
		expect(row(f, id)?.challenge_id).toBeNull();
	});

	it("takes a secret only for an operation that asks for one", async () => {
		const f = await setup();
		const service = f.create();
		const { id } = service.open(f.device.peer, modeFull(f.createAccount()));
		const body = { secret: "DYTEST-one-secret" };
		const trap = vi.fn(() => body.secret);
		for (const target of [id, newId()])
			expect(refusal(() => service.secret(f.device.peer, target, body))).toEqual(
				refused("NOT_FOUND"),
			);
		for (const [target, sent] of [
			[`${id}/`, body],
			[id, undefined],
			[id, body.secret],
			[id, {}],
			[id, { secret: "" }],
			[id, { secret: "DYTEST secret" }],
			[id, { secret: "1".repeat(8193) }],
			[id, { ...body, pin: native.PIN }],
			[id, Object.defineProperty({}, "secret", { enumerable: true, get: trap })],
			[id, new Proxy(body, { get: trap })],
		] as const)
			expect(refusal(() => service.secret(f.device.peer, target, sent))).toEqual(
				refused("INVALID_REQUEST"),
			);
		expect(trap).not.toHaveBeenCalled();
		await service.accept(f.device.peer, "admin.v1", approval(f, service, id).signed);
	});

	it("refuses an approval without a PIN and leaves the operation pending", async () => {
		const f = await setup();
		const service = f.create();
		const account = f.createAccount();
		const { id } = service.open(f.device.peer, modeFull(account));
		const { signed } = approval(f, service, id);
		const { statement, signature } = signed;
		for (const raw of [
			{ statement, signature },
			{ ...signed, pin: "" },
			{ ...signed, pin: "73829" },
			{ ...signed, label: "DYTEST forged" },
			{ ...signed, statement: `${statement}A` },
			new Proxy(signed, {}),
		])
			expect((await refusalOf(service.accept(f.device.peer, "admin.v1", raw))).wire).toBe(
				"INVALID_REQUEST",
			);
		expect(f.account(account).mode).toBe("read_only");
		await service.accept(f.device.peer, "admin.v1", signed);
		expect(f.account(account).mode).toBe("full");
	});

	it("keeps each statement to its own kind of operation", async () => {
		const f = await setup();
		const candidate = await f.candidate();
		const service = f.create({ pairConfirmSas: () => SAS });
		const { id: account } = service.open(f.device.peer, modeFull(f.createAccount()));
		const { id: pair } = service.open(f.device.peer, {
			kind: "pair-confirm",
			ids: [native.idOf(candidate)],
			preset: "cli",
		});
		for (const request of [
			{ kind: "pair-confirm.v1", id: account },
			{ kind: "admin.v1", id: pair },
			{ kind: "admin.v1", id: newId() },
		])
			expect(refusal(() => service.challenge(f.device.peer, request))).toEqual(
				refused("NOT_FOUND"),
			);
		expect(
			refusal(() =>
				service.challenge(f.device.peer, {
					kind: "approval.send.v1",
					id: account,
					flagsAcked: [],
				}),
			).wire,
		).toBe("NOT_FOUND");
		expect(count(f, "approval_challenges")).toBe(0);
		expect(count(f, "native_admin_challenges")).toBe(0);
		const { signed } = approval(f, service, account);
		expect((await refusalOf(service.accept(f.device.peer, "pair-confirm.v1", signed))).wire).toBe(
			"INVALID_REQUEST",
		);
		expect(row(f, account)?.consumed_at).toBeNull();
	});

	it("keeps an operation to the device that opened it, by either entry", async () => {
		const f = await setup();
		const service = f.create();
		const second = await f.candidate();
		const { id: pair } = service.open(f.device.peer, {
			kind: "pair-confirm",
			ids: [native.idOf(second)],
			preset: "desktop",
		});
		const { signed } = approval(f, service, pair, "pair-confirm.v1");
		await service.accept(f.device.peer, "pair-confirm.v1", signed);

		const accounts = f.session.accountApprovals();
		const account = f.createAccount();
		const { id } = accounts.open(f.device.peer, modeFull(account));
		// An unknown id gets the same answer, so the second device can't tell that this one exists.
		for (const asked of [id, newId()])
			for (const work of [
				() => service.review(second.peer, asked),
				() => service.challenge(second.peer, { kind: "admin.v1", id: asked }),
				() => accounts.review(second.peer, asked),
				() => accounts.issue(second.peer, asked),
			])
				expect(refusal(work)).toEqual(refused("NOT_FOUND"));
		expect(row(f, id)?.challenge_id).toBeNull();

		const own = approval(f, service, id);
		for (const raw of [own.signed, envelope(own.challenge, second)])
			for (const accept of [
				() => service.accept(second.peer, "admin.v1", raw),
				() => accounts.accept(second.peer, raw),
			])
				expect(await refusalOf(accept())).toEqual(refused("CHALLENGE_INVALID"));
		expect(f.account(account).mode).toBe("read_only");
		await accounts.accept(f.device.peer, own.signed);
		expect(f.account(account).mode).toBe("full");
	});

	it("goes stale when its target changes after the review", async () => {
		const f = await setup();
		const service = f.create();
		const account = f.createAccount();
		const { id } = service.open(f.device.peer, modeFull(account));
		const { signed } = approval(f, service, id);
		f.rename(account, "dytest-renamed");
		expect(refusal(() => service.review(f.device.peer, id))).toEqual(refused("STALE"));
		expect(refusal(() => service.challenge(f.device.peer, { kind: "admin.v1", id }))).toEqual(
			refused("STALE"),
		);
		expect((await refusalOf(service.accept(f.device.peer, "admin.v1", signed))).wire).toBe("STALE");
		expect(f.account(account).mode).toBe("read_only");
	});
});

describe("the service's life", () => {
	it("refuses new work at once and waits for an approval already being checked", async () => {
		const f = await setup();
		const service = f.create();
		const account = f.createAccount();
		const { id } = service.open(f.device.peer, modeFull(account));
		const { signed } = approval(f, service, id);
		let settled = false;
		const work = refusalOf(service.accept(f.device.peer, "admin.v1", signed)).finally(() => {
			settled = true;
		});
		const closing = service.close();
		expect(service.close()).toBe(closing);
		expect(() => f.session.accountApprovals()).toThrow("SESSION_UNAVAILABLE");
		const unavailable = refused("UNAVAILABLE");
		expect(refusal(() => service.open(f.device.peer, {}))).toEqual(unavailable);
		expect(refusal(() => service.open(f.device.peer, modeFull(account)))).toEqual(unavailable);
		expect(refusal(() => service.review(f.device.peer, id))).toEqual(unavailable);
		expect(refusal(() => service.challenge(f.device.peer, { kind: "admin.v1", id }))).toEqual(
			unavailable,
		);
		expect(await refusalOf(service.accept(f.device.peer, "admin.v1", signed))).toEqual(unavailable);
		await closing;
		expect(settled).toBe(true);
		expect(await work).toEqual(unavailable);
		expect(f.account(account).mode).toBe("read_only");
		expect(row(f, id)?.consumed_at).toBeNull();
	});

	it.each(["service", "session"] as const)(
		"gives out no digits once the %s starts to close while they are read",
		async (closing) => {
			const f = await setup();
			const service = f.create();
			const candidate = await f.candidate();
			const { id } = service.open(f.device.peer, {
				kind: "pair-confirm",
				ids: [native.idOf(candidate)],
				preset: "mobile",
			});
			const { mono } = f.time;
			let reads = 0;
			let last = 0;
			Object.defineProperty(f.time, "mono", {
				get(): number {
					if (++reads === last) void (closing === "session" ? f.session : service).close();
					return mono;
				},
			});
			service.review(f.device.peer, id);
			last = 2 * reads;
			expect(refusal(() => service.review(f.device.peer, id))).toEqual(refused("UNAVAILABLE"));
			expect(reads).toBe(last);
		},
	);

	it("shares its operations with every other entry of the session and ends with it", async () => {
		const f = await setup();
		const first = f.create();
		const account = f.createAccount();
		const { id } = first.open(f.device.peer, modeFull(account));
		const accounts = f.session.accountApprovals();
		const { signed } = approval(f, first, id);
		expect(accounts.review(f.device.peer, id).id).toBe(id);
		const second = f.create();
		expect(await second.accept(f.device.peer, "admin.v1", signed)).toEqual({
			kind: "admin.v1",
			id,
		});
		expect(f.account(account).mode).toBe("full");

		// The older entry records what it opens, so the device routes can finish it.
		const other = f.createAccount();
		const { id: recorded } = accounts.open(f.device.peer, modeFull(other));
		expect(row(f, recorded)?.device_id).toBe(f.device.id);
		const window = approval(f, first, recorded);
		await accounts.accept(f.device.peer, window.signed);
		expect(f.account(other).mode).toBe("full");
		expect(row(f, recorded)?.consumed_at).toBe(f.time.wall);
		await f.session.close();
		expect(refusal(() => second.open(f.device.peer, modeFull(account))).wire).toBe("UNAVAILABLE");
	});

	it("gives the place of an approved operation to a new one", async () => {
		const f = await setup();
		const service = f.create();
		const account = f.createAccount();
		const other = f.createAccount();
		const open = (target: string) => service.open(f.device.peer, modeFull(target)).id;
		const first = open(account);
		for (let opened = 1; opened < MAX_DEVICE_PENDING_ADMIN; opened++) open(account);
		expect(refusal(() => open(other))).toEqual(refused("UNAVAILABLE"));
		await service.accept(f.device.peer, "admin.v1", approval(f, service, first).signed);
		expect(row(f, open(other))?.consumed_at).toBeNull();
	});

	it("settles an approval already being checked before its session has closed", async () => {
		const f = await setup();
		const service = f.create();
		const account = f.createAccount();
		const { id } = service.open(f.device.peer, modeFull(account));
		const { signed } = approval(f, service, id);
		const order: string[] = [];
		const work = refusalOf(service.accept(f.device.peer, "admin.v1", signed)).finally(() =>
			order.push("settled"),
		);
		await f.session.close();
		order.push("closed");
		await work;
		expect(order).toEqual(["settled", "closed"]);

		const reopened = await f.files.open();
		expect(
			reopened.store.read((db) => [
				db.get("SELECT consumed_at FROM main.pending_admin_operations WHERE id=?", [id]),
				db.get("SELECT json_extract(account_json,'$.mode') AS mode FROM main.accounts WHERE id=?", [
					account,
				]),
			]),
		).toEqual([{ consumed_at: null }, { mode: "read_only" }]);
	});

	it("waits for an approval that was only starting when its session began to close", async () => {
		const f = await setup();
		const service = f.create();
		const { id } = service.open(f.device.peer, modeFull(f.createAccount()));
		const { signed } = approval(f, service, id);
		const order: string[] = [];
		const { mono } = f.time;
		let closing: Promise<unknown> | undefined;
		Object.defineProperty(f.time, "mono", {
			get(): number {
				closing ??= f.session.close().then(() => order.push("closed"));
				return mono;
			},
		});
		const work = refusalOf(service.accept(f.device.peer, "admin.v1", signed)).finally(() =>
			order.push("settled"),
		);
		expect(closing).toBeDefined();
		await Promise.all([work, closing]);
		expect(order).toEqual(["settled", "closed"]);
	});

	it("is not created for another key or a closed session", async () => {
		const f = await setup();
		const own = nativeApprovals(f.session);
		for (const approvals of [
			createNativeApprovalsHandle(f.session, f.files.otherKey(), f.clock, {}),
			createNativeApprovalsHandle({ ...f.session }, f.key, f.clock, {}),
		])
			expect(refusal(() => createPendingAdminService(approvals)).wire).toBe("UNAVAILABLE");
		await f.session.close();
		expect(refusal(() => createPendingAdminService(own)).wire).toBe("UNAVAILABLE");
	});
});
