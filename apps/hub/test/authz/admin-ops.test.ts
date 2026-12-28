import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import timers from "node:timers";
import { OperationRequest } from "@draftyak/protocol/device-api";
import { AuditEvent } from "@draftyak/protocol/entities/audit";
import { ADMIN_KINDS } from "@draftyak/protocol/statements/admin";
import { afterEach, expect, it, vi } from "vitest";
import {
	type AdminOp,
	type AdminOpHandler,
	type AdminOpResult,
	type AdminOps,
	approveDeviceAdminOp,
	createAdminOps,
	hasAdminOp,
	runCliAdminOp,
} from "../../src/authz/admin-ops.ts";
import { AuthzError } from "../../src/authz/errors.ts";
import { type PinProof, PinService } from "../../src/identity/pin.ts";
import { systemClock, type TimerClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import * as native from "./native-fixture.ts";

interface Call {
	readonly op: AdminOp;
	readonly context: { readonly signal: AbortSignal };
}
interface Recorded {
	readonly action: string;
	readonly actor: { readonly kind: string; readonly id: string | null };
	readonly refs: Readonly<Record<string, string>>;
	readonly at: number;
}

// Wrapped before admin-ops.ts loads, since that module keeps the verify it finds at load.
const pinChecks = await vi.hoisted(async () => {
	const { PinService: Pins } = await import("../../src/identity/pin.ts");
	const verify = Pins.prototype.verify;
	const seen: { readonly scope: string; readonly proof: Promise<PinProof> }[] = [];
	Pins.prototype.verify = function (this: InstanceType<typeof Pins>, user, pin, scope) {
		const proof = Reflect.apply(verify, this, [user, pin, scope]);
		seen.push({ scope, proof });
		return proof;
	};
	return seen;
});
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const DONE: AdminOpResult = { ok: true, ownerAction: false, notices: [] };
const FAILED: AdminOpResult = { ok: false, code: "ADMIN_OP_FAILED", notices: [] };
// Lets a test refuse an audit entry by its action, and change the owner, which the schema fixes.
const FAULTS = { adminopfaults: path.resolve(import.meta.dirname, "fixtures/admin-op-faults") };
const fixtures: native.NativeFixture[] = [];
afterEach(async () => {
	for (const f of fixtures.splice(0)) await native.closeFixture(f);
});

async function fresh(migrations?: Record<string, string>): Promise<native.NativeFixture> {
	const f = await native.fixture(migrations);
	fixtures.push(f);
	return f;
}
async function setup(migrations?: Record<string, string>): Promise<{ f: native.NativeFixture }> {
	const f = await fresh(migrations);
	await native.bootstrap(f);
	return { f };
}
const build = (f: native.NativeFixture, clock?: TimerClock): AdminOps =>
	createAdminOps({ store: f.store, audit: f.audit, devices: f.registry, pins: f.pins, clock });
function recorder(result: AdminOpResult = DONE): { calls: Call[]; handler: AdminOpHandler } {
	const calls: Call[] = [];
	const handler: AdminOpHandler = async (op, context) => {
		calls.push({ op, context });
		return { notices: [], done: Promise.resolve(result) };
	};
	return { calls, handler };
}
function events(f: native.NativeFixture): Recorded[] {
	return f.store.read((db) =>
		f.audit
			.exportVerifiedJsonl(db, { afterSeq: 0, limit: 1000 })
			.jsonl.split("\n")
			.filter(Boolean)
			.map((line) => {
				const { action, actor, refs, at } = JSON.parse(line) as Recorded;
				return { action, actor, refs, at };
			}),
	);
}
const refused = (code: string): AdminOpResult => ({ ok: false, code, notices: [] });
// The admitted kind whose request still takes any ids, because it has no review subject yet.
const ANY_IDS = "security.key-rotate";
const opRequest = (pin: string | null = native.PIN) => ({
	kind: ANY_IDS,
	ids: [newId()],
	...(pin === null ? {} : { pin }),
});
/** An op as the approvals of a device hand it over. */
function approvedOp(f: native.NativeFixture, ids: readonly string[] = [newId()]) {
	const device = f.registry.currentState().ownerUserId ?? newId();
	return Object.freeze({
		id: newId(),
		kind: "data.export",
		ids: Object.freeze([...ids]),
		approval: Object.freeze({
			device,
			approvedAt: 1_800_000_000_000,
			subject: Object.freeze({ shown: "DYTEST" }),
		}),
	});
}
const approveOp = (f: native.NativeFixture, service: AdminOps, op: ReturnType<typeof approvedOp>) =>
	f.store.write((tx) => approveDeviceAdminOp(service, tx, op));
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** Spends the last PIN check's proof as another write could, and expects it to be gone. */
async function expectProofGone(f: native.NativeFixture): Promise<void> {
	const last = pinChecks.at(-1);
	if (!last) throw new Error("DYTEST no PIN check");
	const proof = await last.proof;
	expect(() =>
		f.store.write((tx) => f.pins.consume(tx, proof, native.owner(f), last.scope)),
	).toThrow("PIN_REQUIRED");
}
/** From now on the store refuses audit entries with this action. */
function failAudit(f: native.NativeFixture, action: string): void {
	f.store.write((tx) => tx.run("UPDATE main.dytest_admin_op_fault SET action=?", [action]));
}
function typeError(action: () => unknown): string {
	try {
		action();
	} catch (error) {
		if (error instanceof TypeError) return error.message;
		throw error;
	}
	throw new Error("DYTEST no TypeError");
}

it("runs a registered CLI op only after its PIN is verified and the approval is recorded", async () => {
	const { f } = await setup();
	const service = build(f);
	const calls: Call[] = [];
	let seen: Recorded[] = [];
	service.registry.registerAdminOp(ANY_IDS, async (op, context) => {
		calls.push({ op, context });
		seen = events(f);
		return {
			notices: [],
			done: Promise.resolve({ ok: true, ownerAction: false, notices: ["exported"] }),
		};
	});
	const ids = [newId(), newId()];
	expect(await runCliAdminOp(service, { kind: ANY_IDS, ids, pin: native.PIN })).toEqual({
		ok: true,
		ownerAction: false,
		notices: ["exported"],
	});
	expect(calls).toHaveLength(1);
	const [call] = calls;
	expect(call?.op).toEqual({
		id: expect.stringMatching(ULID),
		kind: ANY_IDS,
		ids,
	});
	// Only a device's approval comes with the op.
	expect(Object.hasOwn(call?.op ?? {}, "approval")).toBe(false);
	expect(Reflect.ownKeys(call?.context ?? {})).toEqual(["signal"]);
	expect(call?.context.signal).toBeInstanceOf(AbortSignal);
	expect(call?.context.signal.aborted).toBe(false);
	expect(seen.slice(-2).map((event) => event.action)).toEqual([
		"pin.verified",
		"admin.security.key_rotate.approved",
	]);
	expect(seen.at(-1)).toMatchObject({ actor: { kind: "cli", id: null } });
	expect(seen.at(-1)?.refs).toEqual({
		operation: call?.op.id,
		target: ids[0],
		target2: ids[1],
	});
});

it("records every id that a kind's protocol request names, and takes none where it allows none", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	const plugin = [newId(), newId()];
	const cases: [string, string[], Record<string, string | undefined>, string][] = [
		[
			"plugin.install",
			plugin,
			{ target: plugin[0], target2: plugin[1] },
			`plugin.install:${plugin[0]?.toLowerCase()}`,
		],
		[
			"account.disconnect",
			plugin.slice(0, 1),
			{ target: plugin[0] },
			`account.disconnect:${plugin[0]?.toLowerCase()}`,
		],
		["data.backup", [], {}, "data.backup"],
	];
	for (const [kind, ids, refs, scope] of cases) {
		service.registry.registerAdminOp(kind, handler);
		expect(await runCliAdminOp(service, { kind, ids, pin: native.PIN })).toEqual(DONE);
		const op = calls.at(-1)?.op;
		expect(op).toEqual({ id: expect.stringMatching(ULID), kind, ids });
		expect(events(f).at(-2)).toEqual({
			action: `admin.${kind}.approved`,
			actor: { kind: "cli", id: null },
			at: expect.any(Number),
			refs: { operation: op?.id, ...refs },
		});
		expect(pinChecks.at(-1)?.scope).toBe(scope);
	}
	expect(calls).toHaveLength(cases.length);
});

it("records whether an op ended well, once it has ended", async () => {
	const { f } = await setup();
	const service = build(f);
	const outcomes: [() => Promise<unknown>, boolean][] = [
		[async () => DONE, true],
		[async () => ({ ok: true, ownerAction: true, notices: ["one more step"] }), true],
		[async () => refused("EXPORT_STOPPED"), false],
		[async () => ({ ok: "yes" }), false],
		[() => Promise.reject(new Error("DYTEST done")), false],
	];
	let finish = Promise.withResolvers<void>(),
		called = Promise.withResolvers<string>(),
		outcome = outcomes[0]?.[0];
	service.registry.registerAdminOp(ANY_IDS, async (op) => {
		called.resolve(op.id);
		return { notices: [], done: finish.promise.then(outcome) as Promise<AdminOpResult> };
	});
	for (const [next, ended] of outcomes) {
		finish = Promise.withResolvers<void>();
		called = Promise.withResolvers<string>();
		outcome = next;
		const pending = runCliAdminOp(service, opRequest());
		const operation = await called.promise;
		await turn();
		expect(events(f).at(-1)).toMatchObject({
			action: "admin.security.key_rotate.approved",
			refs: { operation },
		});
		finish.resolve();
		expect((await pending).ok).toBe(ended);
		expect(events(f).at(-1)).toEqual({
			action: `admin.security.key_rotate.${ended ? "completed" : "failed"}`,
			actor: { kind: "hub", id: null },
			at: expect.any(Number),
			refs: { operation },
		});
	}
});

it("gives the op's result when its end can't be recorded", async () => {
	const { f } = await setup(FAULTS);
	const service = build(f);
	service.registry.registerAdminOp(ANY_IDS, async () => {
		failAudit(f, "admin.security.key_rotate.completed");
		return { notices: [], done: Promise.resolve(DONE) };
	});
	expect(await runCliAdminOp(service, opRequest())).toEqual(DONE);
	expect(native.auditActions(f).at(-1)).toBe("admin.security.key_rotate.approved");
});

it("verifies the PIN for the op's kind and first target", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const first = newId(),
		second = newId();
	const start = pinChecks.length;
	expect(
		await runCliAdminOp(service, { kind: ANY_IDS, ids: [first, second], pin: native.PIN }),
	).toEqual(DONE);
	expect(pinChecks.slice(start).map((check) => check.scope)).toEqual([
		`security.key-rotate:${first.toLowerCase()}`,
	]);
	expect(calls).toHaveLength(1);
});

it("refuses a missing or wrong PIN before the handler and spends one PIN per op", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	expect(await runCliAdminOp(service, opRequest(null))).toEqual(refused("PIN_REQUIRED"));
	expect(native.auditActions(f)).toEqual(start);
	expect(await runCliAdminOp(service, opRequest("000000"))).toEqual(refused("PIN_INVALID"));
	expect(native.auditActions(f)).toEqual([...start, "pin.failed"]);
	expect(await runCliAdminOp(service, opRequest())).toEqual(DONE);
	const ran = native.auditActions(f);
	expect(ran.slice(start.length + 1)).toEqual([
		"pin.verified",
		"admin.security.key_rotate.approved",
		"admin.security.key_rotate.completed",
	]);
	expect(await runCliAdminOp(service, opRequest(null))).toEqual(refused("PIN_REQUIRED"));
	expect(native.auditActions(f)).toEqual(ran);
	// A PIN service whose clock moves 40 s per reading: its proof is stale when the approving write
	// spends it.
	let wall = Date.now();
	const pins = new PinService(f.store, f.audit, {
		wallMs() {
			wall += 40_000;
			return wall;
		},
	});
	const late = createAdminOps({ store: f.store, audit: f.audit, devices: f.registry, pins });
	late.registry.registerAdminOp(ANY_IDS, handler);
	expect(await runCliAdminOp(late, opRequest())).toEqual(refused("PIN_REQUIRED"));
	expect(native.auditActions(f)).toEqual([...ran, "pin.verified"]);
	expect(calls).toHaveLength(1);
});

it("runs nothing when the approval can't be recorded", async () => {
	const { f } = await setup(FAULTS);
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	failAudit(f, "admin.security.key_rotate.approved");
	expect(await runCliAdminOp(service, opRequest())).toEqual(refused("UNAVAILABLE"));
	expect(native.auditActions(f)).toEqual([...start, "pin.verified"]);
	await expectProofGone(f);
	expect(calls).toHaveLength(0);
});

it("runs nothing when the hub's owner is another one after the PIN check", async () => {
	const { f } = await setup(FAULTS);
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	const pending = runCliAdminOp(service, opRequest());
	const other = newId();
	f.store.write((tx) => {
		tx.run("INSERT INTO main.users(id,created_at) VALUES(?,?)", [other, Date.now()]);
		tx.run("UPDATE main.device_authority SET owner_user_id=? WHERE singleton=1", [other]);
	});
	expect(await pending).toEqual(refused("UNAVAILABLE"));
	expect(native.auditActions(f)).toEqual([...start, "pin.verified"]);
	await expectProofGone(f);
	expect(calls).toHaveLength(0);
});

it("never runs a handler for a kind the policy closes", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp("tool.enable", handler);
	const start = native.auditActions(f);
	const ids = [newId()];
	expect(await runCliAdminOp(service, { kind: "tool.enable", ids, pin: native.PIN })).toEqual(
		refused("KIND_UNAVAILABLE"),
	);
	expect(native.auditActions(f)).toEqual(start);
	expect(calls).toHaveLength(0);
});

it("takes no kind whose request also holds a wanted value", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	for (const kind of ADMIN_KINDS) service.registry.registerAdminOp(kind, handler);
	const start = native.auditActions(f);
	const ids = [newId(), newId()];
	const requests = (kind: string) =>
		[0, 1, 2].map((length) => ({ kind, ids: ids.slice(0, length) }));
	const closed = ADMIN_KINDS.filter(
		(kind) => !requests(kind).some((request) => OperationRequest.safeParse(request).success),
	);
	expect(closed).toEqual([
		"access.bind-address-add",
		"access.advertised-addresses-set",
		"security.device-capabilities",
		"data.export",
	]);
	for (const request of closed.flatMap(requests))
		expect(await runCliAdminOp(service, { ...request, pin: native.PIN })).toEqual(
			refused("INVALID_REQUEST"),
		);
	expect(native.auditActions(f)).toEqual(start);
	expect(calls).toHaveLength(0);
});

it("never treats a capability or approval name as an admin op", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	for (const kind of ADMIN_KINDS) service.registry.registerAdminOp(kind, handler);
	const start = native.auditActions(f);
	for (const kind of ["read", "admin", "approval.send.v1", "pair-confirm"])
		expect(await runCliAdminOp(service, { kind, ids: [newId()], pin: native.PIN })).toEqual(
			refused("KIND_UNKNOWN"),
		);
	expect(native.auditActions(f)).toEqual(start);
	expect(calls).toHaveLength(0);
	expect(f.store.read((db) => f.authorizer.requirePrincipal(db, { kind: "cli" }, "read"))).toEqual({
		kind: "cli",
		pin: "none",
	});
});

it("answers unavailable for an admitted kind with no handler before any PIN check", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	expect(
		await runCliAdminOp(service, {
			kind: "policy.auto-draft-enable",
			ids: [newId(), newId()],
			pin: native.PIN,
		}),
	).toEqual(refused("UNAVAILABLE"));
	expect(native.auditActions(f)).toEqual(start);
	expect(calls).toHaveLength(0);
});

it("records the approval of a kind with dashes under an action with underscores", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp("policy.auto-draft-enable", handler);
	const ids = [newId(), newId()];
	expect(
		await runCliAdminOp(service, { kind: "policy.auto-draft-enable", ids, pin: native.PIN }),
	).toEqual(DONE);
	expect(calls).toHaveLength(1);
	expect(calls[0]?.op.kind).toBe("policy.auto-draft-enable");
	expect(events(f).slice(-3)).toEqual([
		expect.objectContaining({ action: "pin.verified" }),
		{
			action: "admin.policy.auto_draft_enable.approved",
			actor: { kind: "cli", id: null },
			at: expect.any(Number),
			refs: { operation: calls[0]?.op.id, target: ids[0], target2: ids[1] },
		},
		expect.objectContaining({ action: "admin.policy.auto_draft_enable.completed" }),
	]);
});

it("registers each admin kind once and refuses every other registration", async () => {
	const { f } = await setup();
	const all = build(f);
	const registerAll = all.registry.registerAdminOp;
	const first = recorder(),
		later = recorder();
	for (const kind of ADMIN_KINDS) registerAll.call(all.registry, kind, first.handler);
	expect(typeError(() => registerAll.call(all.registry, ANY_IDS, later.handler))).toBe(
		"Admin op kind already registered",
	);
	expect(await runCliAdminOp(all, opRequest())).toEqual(DONE);
	expect(first.calls).toHaveLength(1);
	expect(later.calls).toHaveLength(0);

	const service = build(f);
	const register = service.registry.registerAdminOp;
	const refusals: [() => unknown, string][] = [
		[() => register.call(service.registry, "data.unknown", later.handler), "Admin op kind refused"],
		[() => register.call(service.registry, 7 as never, later.handler), "Admin op kind refused"],
		[() => register.call(service.registry, "read", later.handler), "Admin op kind refused"],
		[() => register.call(service.registry, ANY_IDS, {} as never), "Admin op handler refused"],
		[
			() => register.call(service.registry, ANY_IDS, new Proxy(later.handler, {})),
			"Admin op handler refused",
		],
		[() => register.call({} as never, ANY_IDS, later.handler), "Admin op registry refused"],
		[() => registerAll.call(service.registry, ANY_IDS, later.handler), "Admin op registry refused"],
	];
	for (const [action, message] of refusals) expect(typeError(action)).toBe(message);
	const start = native.auditActions(f);
	expect(await runCliAdminOp(service, opRequest())).toEqual(refused("UNAVAILABLE"));
	expect(native.auditActions(f)).toEqual(start);
	await service.close();
	expect(typeError(() => register.call(service.registry, "data.backup", later.handler))).toBe(
		"Admin op registry closed",
	);
	expect(later.calls).toHaveLength(0);
});

it("gives every admin kind a PIN scope and audit actions the hub accepts", async () => {
	const f = await fresh();
	const target = newId(),
		user = newId();
	const scope = (kind: string): string => `${kind}:${target.toLowerCase()}`;
	// For a user with no PIN, the PIN service refuses a bad scope first and a good one at the lookup.
	await expect(f.pins.verify(user, native.PIN, scope("Data.export"))).rejects.toHaveProperty(
		"code",
		"PIN_INVALID",
	);
	for (const kind of ADMIN_KINDS) {
		await expect(f.pins.verify(user, native.PIN, scope(kind))).rejects.toHaveProperty(
			"code",
			"PIN_REQUIRED",
		);
		for (const step of ["approved", "completed", "failed"]) {
			const event = {
				id: newId(),
				at: Date.now(),
				action: `admin.${kind.replaceAll("-", "_")}.${step}`,
				actor: { kind: "cli", id: null },
				refs: { operation: newId(), target },
			};
			expect(AuditEvent.safeParse(event).success).toBe(true);
		}
	}
	expect(native.auditActions(f)).toEqual([]);
});

it("refuses a CLI op before the hub has an owner", async () => {
	const f = await fresh();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	expect(await runCliAdminOp(service, opRequest())).toEqual(refused("NOT_BOOTSTRAPPED"));
	expect(native.auditActions(f)).toEqual([]);
	expect(calls).toHaveLength(0);
});

it("relays the run's notices before done's and returns done's result", async () => {
	const { f } = await setup();
	const service = build(f);
	const finish = Promise.withResolvers<AdminOpResult>();
	const called = Promise.withResolvers<void>();
	service.registry.registerAdminOp(ANY_IDS, async () => {
		called.resolve();
		return { notices: ["first line", "second line"], done: finish.promise };
	});
	const lines: string[] = [];
	const pending = runCliAdminOp(service, opRequest(), {
		onNotice: (line) => {
			lines.push(line);
		},
	});
	await called.promise;
	await turn();
	expect(lines).toEqual(["first line", "second line"]);
	finish.resolve({ ok: true, ownerAction: true, notices: ["last line"] });
	const result = await pending;
	expect(lines).toEqual(["first line", "second line", "last line"]);
	expect(result).toEqual({ ok: true, ownerAction: true, notices: ["last line"] });
	expect(Object.isFrozen(result)).toBe(true);
	expect(Object.isFrozen(result.notices)).toBe(true);
	const listener = vi.fn(() => {
		throw new Error("DYTEST listener");
	});
	expect(await runCliAdminOp(service, opRequest(), { onNotice: listener })).toEqual(result);
	expect(listener).toHaveBeenCalledTimes(3);
});

it("accepts ids, notices and codes exactly at their bounds", async () => {
	const { f } = await setup();
	const service = build(f);
	const eight = Array.from({ length: 8 }, (_, index) => ` ${"~".repeat(8190)}${index}`);
	expect(eight.every((line) => line.length === 8192)).toBe(true);
	const long = `A${"_0Z9".repeat(15)}BCD`;
	expect(long).toHaveLength(64);
	const most = { ...opRequest(), ids: Array.from({ length: 31 }, () => newId()) };
	let notices = eight;
	let next: AdminOpResult = { ok: false, code: "A", notices: eight };
	service.registry.registerAdminOp(ANY_IDS, async () => ({
		notices,
		done: Promise.resolve(next),
	}));
	const lines: string[] = [];
	const onNotice = (line: string): void => {
		lines.push(line);
	};
	expect(await runCliAdminOp(service, most, { onNotice })).toEqual(next);
	const refs = events(f).at(-2)?.refs ?? {};
	expect(Object.keys(refs)).toHaveLength(32);
	expect(most.ids.map((_, index) => refs[index === 0 ? "target" : `target${index + 1}`])).toEqual(
		most.ids,
	);
	expect(lines).toEqual([...eight, ...eight]);
	notices = ["x"];
	next = { ok: false, code: long, notices: ["x"] };
	expect(await runCliAdminOp(service, opRequest(), { onNotice })).toEqual(next);
	expect(lines.slice(16)).toEqual(["x", "x"]);
});

it("turns a malformed run or result into the fixed failure code", async () => {
	const { f } = await setup();
	const service = build(f);
	let current: () => unknown = () => undefined;
	const signals: AbortSignal[] = [];
	service.registry.registerAdminOp(ANY_IDS, ((_op, context) => {
		signals.push(context.signal);
		return current();
	}) as AdminOpHandler);
	const hidden = ["DYTEST hidden"];
	const run = (result: unknown) => ({ notices: [], done: Promise.resolve(result) });
	const fail = async (result: unknown) => run(result);
	// The handler's own promise reads then once and finds none; a later read would be adopted.
	const thenable = (value: object, adopted: unknown): object => {
		let reads = 0;
		// biome-ignore lint/suspicious/noThenProperty: a then accessor the service must refuse, not adopt.
		return Object.defineProperty(value, "then", {
			get() {
				reads += 1;
				return reads === 1 ? undefined : (resolve: (value: unknown) => void) => resolve(adopted);
			},
		});
	};
	const runs: (() => unknown)[] = [
		() => {
			throw new Error("DYTEST handler");
		},
		async () => {
			throw new Error("DYTEST handler");
		},
		() => run(DONE),
		async () => ({
			notices: Array.from({ length: 9 }, () => "line"),
			done: Promise.resolve(DONE),
		}),
		async () => ({ notices: [""], done: Promise.resolve(DONE) }),
		async () => ({ notices: ["~".repeat(8193)], done: Promise.resolve(DONE) }),
		async () => ({ notices: ["a\tb"], done: Promise.resolve(DONE) }),
		async () => ({ notices: [`caf${String.fromCharCode(0xe9)}`], done: Promise.resolve(DONE) }),
		async () => ({ notices: hidden, done: Promise.resolve(DONE), extra: true }),
		async () => ({
			notices: hidden,
			get done() {
				return Promise.resolve(DONE);
			},
		}),
		async () => new Proxy({ notices: hidden, done: Promise.resolve(DONE) }, {}),
		async () => ({ notices: hidden, done: DONE }),
		() => Promise.resolve(thenable({ notices: hidden, done: Promise.resolve(DONE) }, run(DONE))),
	];
	const results: (() => unknown)[] = [
		async () => ({ notices: [], done: Promise.reject(new Error("DYTEST done")) }),
		() => fail({ ok: false, code: "lower", notices: hidden }),
		() => fail({ ok: false, code: `A${"B".repeat(64)}`, notices: hidden }),
		() => fail({ ok: false, code: "1A", notices: hidden }),
		() => fail({ ok: false, code: "_A", notices: hidden }),
		() => fail({ ok: true, notices: hidden }),
		() => fail({ ok: false, code: "DONE", ownerAction: true, notices: hidden }),
		() => fail({ ok: true, ownerAction: false, code: "DONE", notices: hidden }),
		() => fail({ ok: true, ownerAction: false, notices: hidden, extra: true }),
		() => fail(thenable({ ok: true, ownerAction: false, notices: hidden }, DONE)),
		() => fail({ ok: true, ownerAction: false, notices: ["\u0007"] }),
		// The codes that say no handler ran.
		...["INVALID_REQUEST", "KIND_UNKNOWN", "NOT_BOOTSTRAPPED", "PIN_REQUIRED", "UNAVAILABLE"].map(
			(code) => () => fail({ ok: false, code, notices: hidden }),
		),
		() => fail({ ok: false, code: "CANCELLED", notices: hidden }),
	];
	const lines: string[] = [];
	const onNotice = (line: string): void => {
		lines.push(line);
	};
	const attempt = async (behaviour: () => unknown): Promise<void> => {
		current = behaviour;
		expect(await runCliAdminOp(service, opRequest(), { onNotice })).toEqual(FAILED);
	};
	for (const behaviour of runs) {
		await attempt(behaviour);
		// The handler may have started work before it failed.
		expect(signals.at(-1)?.aborted).toBe(true);
	}
	for (const behaviour of results) await attempt(behaviour);
	expect(lines).toEqual([]);
}, 120_000);

it("stops the work behind a malformed run and waits for it", async () => {
	const { f } = await setup();
	const service = build(f);
	let current: (signal: AbortSignal) => unknown = () => undefined;
	service.registry.registerAdminOp(ANY_IDS, ((_op, context) =>
		current(context.signal)) as AdminOpHandler);
	const lines: string[] = [];
	const onNotice = (line: string): void => {
		lines.push(line);
	};
	const notices = ["DYTEST hidden"];
	const malformed: ((done: Promise<unknown>) => unknown)[] = [
		async (done) => ({ notices, done, extra: true }),
		// Right but for the missing promise around it.
		(done) => ({ notices, done }),
	];
	for (const answer of malformed) {
		const work = Promise.withResolvers<never>();
		const called = Promise.withResolvers<AbortSignal>();
		current = (signal) => {
			called.resolve(signal);
			return answer(work.promise);
		};
		let settled = false;
		const pending = runCliAdminOp(service, opRequest(), { onNotice });
		pending.then(() => {
			settled = true;
		});
		const signal = await called.promise;
		await turn();
		expect(signal.aborted).toBe(true);
		expect(settled).toBe(false);
		work.reject(new Error("DYTEST late"));
		expect(await pending).toEqual(FAILED);
	}
	expect(lines).toEqual([]);
});

it("aborts the handler's signal on the caller's abort and still awaits done", async () => {
	const { f } = await setup();
	const service = build(f);
	const finish = Promise.withResolvers<AdminOpResult>();
	const called = Promise.withResolvers<AbortSignal>();
	service.registry.registerAdminOp(ANY_IDS, async (_op, context) => {
		called.resolve(context.signal);
		return { notices: ["export started"], done: finish.promise };
	});
	const caller = new AbortController();
	const lines: string[] = [];
	let settled = false;
	// node:timers' own exports are faked too, since a module can import its timers from there.
	const real = { setTimeout: timers.setTimeout, setInterval: timers.setInterval };
	const realTimers = (): void => {
		vi.useRealTimers();
		Object.assign(timers, real);
		syncBuiltinESMExports();
	};
	vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
	Object.assign(timers, { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval });
	syncBuiltinESMExports();
	try {
		const pending = runCliAdminOp(service, opRequest(), {
			signal: caller.signal,
			onNotice: (line) => {
				lines.push(line);
			},
		});
		pending.then(() => {
			settled = true;
		});
		const signal = await called.promise;
		await turn();
		// The run's line arrived, so the handler has returned and done is awaited.
		expect(lines).toEqual(["export started"]);
		expect(signal.aborted).toBe(false);
		caller.abort();
		expect(signal.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(600_000);
		await turn();
		expect(settled).toBe(false);
		realTimers();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(settled).toBe(false);
		const stopped: AdminOpResult = {
			ok: false,
			code: "EXPORT_STOPPED",
			notices: ["export stopped at the caller's request"],
		};
		finish.resolve(stopped);
		expect(await pending).toEqual(stopped);
		expect(lines).toEqual(["export started", "export stopped at the caller's request"]);
	} finally {
		realTimers();
	}
});

it("answers cancelled when the caller aborts before the handler runs", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	expect(await runCliAdminOp(service, opRequest(), { signal: AbortSignal.abort() })).toEqual(
		refused("CANCELLED"),
	);
	expect(native.auditActions(f)).toEqual(start);
	const caller = new AbortController();
	const pending = runCliAdminOp(service, opRequest(), { signal: caller.signal });
	caller.abort();
	expect(await pending).toEqual(refused("CANCELLED"));
	expect(native.auditActions(f)).toEqual([...start, "pin.verified"]);
	await expectProofGone(f);
	expect(calls).toHaveLength(0);
});

it("close aborts running ops, waits for them and refuses new ones", async () => {
	const { f } = await setup();
	const service = build(f);
	const register = service.registry.registerAdminOp;
	const finish = Promise.withResolvers<AdminOpResult>();
	const called = Promise.withResolvers<AbortSignal>();
	let runs = 0;
	register.call(service.registry, ANY_IDS, async (_op, context) => {
		runs += 1;
		called.resolve(context.signal);
		return { notices: [], done: finish.promise };
	});
	const running = runCliAdminOp(service, opRequest());
	const signal = await called.promise;
	let closed = false;
	const closing = service.close();
	closing.then(() => {
		closed = true;
	});
	expect(signal.aborted).toBe(true);
	await turn();
	expect(closed).toBe(false);
	finish.resolve(DONE);
	expect(await running).toEqual(DONE);
	await closing;
	const recorded = native.auditActions(f);
	expect(await runCliAdminOp(service, opRequest())).toEqual(refused("UNAVAILABLE"));
	expect(native.auditActions(f)).toEqual(recorded);
	expect(runs).toBe(1);
	expect(typeError(() => register.call(service.registry, "data.backup", recorder().handler))).toBe(
		"Admin op registry closed",
	);
	expect(service.close()).toBe(closing);
	await expect(service.close()).resolves.toBeUndefined();

	const other = build(f);
	const { calls, handler } = recorder();
	other.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	const verifying = runCliAdminOp(other, opRequest());
	await other.close();
	expect(await verifying).toEqual(refused("UNAVAILABLE"));
	expect(native.auditActions(f)).toEqual([...start, "pin.verified"]);
	await expectProofGone(f);
	expect(calls).toHaveLength(0);
});

it("close waits ten seconds at most for a handler that doesn't stop", async () => {
	const { f } = await setup();
	const waits: { readonly ms: number; readonly signal: AbortSignal | undefined }[] = [];
	const elapsed = Promise.withResolvers<void>();
	const clock: TimerClock = {
		...systemClock,
		after: (ms, signal) => {
			waits.push({ ms, signal });
			return elapsed.promise;
		},
	};
	const idle = build(f, clock);
	await idle.close();
	expect(waits).toEqual([]);
	const service = build(f, clock);
	const finish = Promise.withResolvers<AdminOpResult>();
	const called = Promise.withResolvers<AbortSignal>();
	service.registry.registerAdminOp(ANY_IDS, async (_op, context) => {
		called.resolve(context.signal);
		return { notices: [], done: finish.promise };
	});
	const running = runCliAdminOp(service, opRequest());
	const signal = await called.promise;
	let closed = false;
	const closing = service.close();
	closing.then(() => {
		closed = true;
	});
	await turn();
	expect(signal.aborted).toBe(true);
	expect(waits.map((wait) => wait.ms)).toEqual([10_000]);
	expect(closed).toBe(false);
	elapsed.resolve();
	await closing;
	expect(waits[0]?.signal?.aborted).toBe(true);
	finish.resolve(DONE);
	expect(await running).toEqual(DONE);
});

it("runs no accessor or proxy trap of a request or its options", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	const request = opRequest();
	let ran = 0;
	const traps = new Proxy(
		{},
		{
			get: () => () => {
				ran += 1;
				throw new Error("DYTEST trap");
			},
		},
	);
	const proxied = <T extends object>(value: T): T => new Proxy(value, traps);
	const getting = (value: object, key: PropertyKey, answer: unknown): object =>
		Object.defineProperty(value, key, {
			enumerable: true,
			get() {
				ran += 1;
				return answer;
			},
		});
	const requests = [
		proxied(request),
		...(["kind", "ids", "pin"] as const).map((key) => getting({ ...request }, key, request[key])),
		{ ...request, ids: proxied(request.ids) },
		{ ...request, ids: getting([...request.ids], 0, request.ids[0]) },
	];
	for (const hostile of requests)
		expect(await runCliAdminOp(service, hostile as never)).toEqual(refused("INVALID_REQUEST"));
	const signal = new AbortController().signal;
	const settings = [
		proxied({}),
		getting({}, "signal", signal),
		getting({}, "onNotice", () => {}),
		{ signal: proxied(signal) },
		{ onNotice: proxied(() => {}) },
	];
	for (const hostile of settings)
		expect(await runCliAdminOp(service, request, hostile as never)).toEqual(
			refused("INVALID_REQUEST"),
		);
	expect(ran).toBe(0);
	expect(native.auditActions(f)).toEqual(start);
	expect(calls).toHaveLength(0);
});

it("refuses a malformed request or options before any check", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	const id = newId(),
		pin = native.PIN,
		kind = ANY_IDS;
	const cases: [unknown, unknown][] = [
		[{ kind: "plugin.install", ids: [id], pin }, undefined],
		[{ kind: "account.disconnect", ids: [], pin }, undefined],
		[{ kind: "data.backup", ids: [id], pin }, undefined],
		// One more than an audit entry has room for; no PIN is asked for first.
		[{ kind, ids: Array.from({ length: 32 }, () => newId()) }, undefined],
		[{ kind, ids: [id, id], pin }, undefined],
		[{ kind, ids: [id.toLowerCase()], pin }, undefined],
		[{ kind, ids: id, pin }, undefined],
		[{ kind, ids: [id], pin, extra: true }, undefined],
		[{ kind, ids: [id], pin: 738294 }, undefined],
		[{ kind, ids: [id], pin }, { extra: true }],
		[{ kind, ids: [id], pin }, { signal: { aborted: false } }],
		[{ kind, ids: [id], pin }, { onNotice: "log" }],
	];
	for (const [request, options] of cases)
		expect(await runCliAdminOp(service, request as never, options as never)).toEqual(
			refused("INVALID_REQUEST"),
		);
	expect(native.auditActions(f)).toEqual(start);
	expect(calls).toHaveLength(0);
});

it("refuses an abort signal that passes the brand check but takes no listener", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	const real = new AbortController().signal;
	const copy: Record<symbol, unknown> = {};
	for (const key of Object.getOwnPropertySymbols(real)) copy[key] = Reflect.get(real, key);
	const own = new AbortController().signal;
	Object.defineProperty(own, "constructor", { value: Object });
	const bare = Object.setPrototypeOf(new AbortController().signal, null);
	const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
	const rejections: unknown[] = [];
	const record = (reason: unknown): void => {
		rejections.push(reason);
	};
	process.on("unhandledRejection", record);
	try {
		for (const signal of [copy, own, bare]) {
			expect(aborted?.call(signal)).toBe(false);
			expect(await runCliAdminOp(service, opRequest(), { signal } as never)).toEqual(
				refused("INVALID_REQUEST"),
			);
		}
		await turn();
		await turn();
	} finally {
		process.off("unhandledRejection", record);
	}
	expect(rejections).toEqual([]);
	await expect(service.close()).resolves.toBeUndefined();
	expect(native.auditActions(f)).toEqual(start);
	expect(calls).toHaveLength(0);
});

it("tracks an op for close before its caller's signal can run code", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	const signal = new AbortController().signal;
	let closing: Promise<void> | undefined;
	// Adding a listener reads the constructor, so close() is called while the entry reads the signal.
	Object.defineProperty(signal, "constructor", {
		get() {
			closing ??= service.close();
			return AbortSignal;
		},
	});
	let settled = false;
	const entry = runCliAdminOp(service, opRequest(), { signal });
	entry.then(() => {
		settled = true;
	});
	expect(closing).toBeDefined();
	await closing;
	expect(settled).toBe(true);
	expect(await entry).toEqual(refused("UNAVAILABLE"));
	expect(native.auditActions(f)).toEqual([...start, "pin.verified"]);
	expect(calls).toHaveLength(0);
});

it("returns the op's result when its listener can't be removed from the caller's signal", async () => {
	const { f } = await setup();
	const service = build(f);
	const caller = new AbortController();
	service.registry.registerAdminOp(ANY_IDS, async () => {
		Object.setPrototypeOf(caller.signal, null);
		return { notices: [], done: Promise.resolve(DONE) };
	});
	const rejections: unknown[] = [];
	const record = (reason: unknown): void => {
		rejections.push(reason);
	};
	process.on("unhandledRejection", record);
	try {
		expect(await runCliAdminOp(service, opRequest(), { signal: caller.signal })).toEqual(DONE);
		await turn();
		await turn();
	} finally {
		process.off("unhandledRejection", record);
	}
	expect(rejections).toEqual([]);
});

it("answers cancelled when the caller's signal aborts while its listener is added", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	const caller = new AbortController();
	// Adding a listener reads the constructor, so the signal aborts before the entry listens to it.
	Object.defineProperty(caller.signal, "constructor", {
		get() {
			caller.abort();
			return AbortSignal;
		},
	});
	const rejections: unknown[] = [];
	const record = (reason: unknown): void => {
		rejections.push(reason);
	};
	process.on("unhandledRejection", record);
	try {
		expect(await runCliAdminOp(service, opRequest(), { signal: caller.signal })).toEqual(
			refused("CANCELLED"),
		);
		await turn();
		await turn();
	} finally {
		process.off("unhandledRejection", record);
	}
	expect(rejections).toEqual([]);
	expect(caller.signal.aborted).toBe(true);
	await expect(service.close()).resolves.toBeUndefined();
	expect(native.auditActions(f)).toEqual(start);
	expect(calls).toHaveLength(0);
});

it("answers unavailable for anything but a service this module built", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const start = native.auditActions(f);
	for (const other of [service.registry, { ...service }, null])
		expect(await runCliAdminOp(other as never, opRequest())).toEqual(refused("UNAVAILABLE"));
	expect(native.auditActions(f)).toEqual(start);
	expect(calls).toHaveLength(0);
});

it("builds only over a genuine, unlocked store, audit chain and device registry and a brand-checked PIN service", async () => {
	const { f } = await setup();
	const other = await fresh();
	const good = { store: f.store, audit: f.audit, devices: f.registry, pins: f.pins };
	const unavailable = (options: unknown): void => {
		let failure: unknown;
		try {
			createAdminOps(options as never);
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(AuthzError);
		expect((failure as AuthzError).code).toBe("UNAVAILABLE");
		expect(Object.hasOwn(failure as object, "cause")).toBe(false);
	};
	unavailable({ ...good, extra: true });
	unavailable({ store: f.store, audit: f.audit, devices: f.registry });
	unavailable({ ...good, store: new Proxy(f.store, {}) });
	unavailable({ ...good, pins: {} });
	unavailable({ ...good, audit: other.audit });
	unavailable({ ...good, audit: {} });
	unavailable({ ...good, devices: other.registry });
	unavailable({
		...good,
		clock: {
			get wallMs() {
				return () => Date.now();
			},
			monotonicMs: () => 0,
			after: systemClock.after,
		},
	});
	unavailable({ ...good, clock: { wallMs: () => Date.now(), monotonicMs: () => 0 } });
	other.registry.lock();
	unavailable({
		store: other.store,
		audit: other.audit,
		devices: other.registry,
		pins: other.pins,
	});
	const service = createAdminOps(good);
	expect(Object.isFrozen(service)).toBe(true);
	expect(Reflect.ownKeys(service)).toEqual(["registry", "close"]);
	expect(Object.isFrozen(service.registry)).toBe(true);
	expect(Reflect.ownKeys(service.registry)).toEqual(["registerAdminOp"]);
});

it("gives each op a new id and frozen inputs", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	service.registry.registerAdminOp(ANY_IDS, handler);
	const ids = [newId(), newId()],
		copy = [...ids];
	const pending = runCliAdminOp(service, { kind: ANY_IDS, ids, pin: native.PIN });
	ids[0] = newId();
	ids.push(newId());
	expect(await pending).toEqual(DONE);
	expect(await runCliAdminOp(service, { kind: ANY_IDS, ids: copy, pin: native.PIN })).toEqual(DONE);
	const [first, second] = calls;
	expect(first?.op.ids).toEqual(copy);
	expect(first?.op.id).toMatch(ULID);
	expect(second?.op.id).toMatch(ULID);
	expect(first?.op.id).not.toBe(second?.op.id);
	for (const value of [first?.op, first?.op.ids, first?.context])
		expect(Object.isFrozen(value)).toBe(true);
});

it("runs an op that a device approved once, under its own id, and records both ends", async () => {
	const { f } = await setup();
	const service = build(f);
	const checks = pinChecks.length;
	let result: AdminOpResult = DONE;
	const calls: Call[] = [];
	service.registry.registerAdminOp("data.export", async (op, context) => {
		calls.push({ op, context });
		return { notices: [], done: Promise.resolve(result) };
	});
	for (const [answer, end] of [
		[DONE, "completed"],
		[refused("EXPORT_STOPPED"), "failed"],
	] as const) {
		result = answer;
		const op = approvedOp(f, [newId(), newId()]);
		const before = calls.length;
		const start = approveOp(f, service, op);
		expect(calls).toHaveLength(before);
		const approved = {
			action: "admin.data.export.approved",
			actor: { kind: "device", id: op.approval.device },
			at: op.approval.approvedAt,
			refs: { operation: op.id, target: op.ids[0], target2: op.ids[1] },
		};
		expect(events(f).at(-1)).toEqual(approved);
		start();
		start();
		await vi.waitFor(() =>
			expect(events(f).slice(-2)).toEqual([
				approved,
				{
					action: `admin.data.export.${end}`,
					actor: { kind: "hub", id: null },
					at: expect.any(Number),
					refs: { operation: op.id },
				},
			]),
		);
		expect(calls).toHaveLength(before + 1);
		// The handler gets what was approved itself, not a copy that could differ.
		expect(calls.at(-1)?.op).toBe(op);
		expect(calls.at(-1)?.context.signal.aborted).toBe(false);
	}
	// The device's approval was checked before; no PIN is asked for here.
	expect(pinChecks).toHaveLength(checks);
});

it("takes a device's approval only for a kind that it can run", async () => {
	const { f } = await setup();
	const service = build(f);
	const { calls, handler } = recorder();
	const before = events(f);
	expect(hasAdminOp(service, "data.export")).toBe(false);
	expect(() => approveOp(f, service, approvedOp(f))).toThrow("UNAVAILABLE");
	service.registry.registerAdminOp("data.export", handler);
	expect(hasAdminOp(service, "data.export")).toBe(true);
	expect(hasAdminOp(service, "data.backup")).toBe(false);
	for (const other of [{}, { ...service }, null, undefined]) {
		expect(hasAdminOp(other as never, "data.export")).toBe(false);
		expect(() => approveOp(f, other as never, approvedOp(f))).toThrow("UNAVAILABLE");
	}
	await service.close();
	expect(hasAdminOp(service, "data.export")).toBe(false);
	expect(() => approveOp(f, service, approvedOp(f))).toThrow("UNAVAILABLE");
	expect(events(f)).toEqual(before);
	expect(calls).toEqual([]);
});

it("ends an approved op as failed when the hub closes before or while it runs", async () => {
	const { f } = await setup();
	const early = build(f);
	const { calls, handler } = recorder();
	early.registry.registerAdminOp("data.export", handler);
	const unstarted = approvedOp(f);
	const start = approveOp(f, early, unstarted);
	await early.close();
	start();
	await vi.waitFor(() =>
		expect(events(f).at(-1)).toMatchObject({
			action: "admin.data.export.failed",
			refs: { operation: unstarted.id },
		}),
	);
	expect(calls).toEqual([]);

	const service = build(f);
	const finish = Promise.withResolvers<AdminOpResult>();
	const called = Promise.withResolvers<AbortSignal>();
	service.registry.registerAdminOp("data.export", async (_op, { signal }) => {
		called.resolve(signal);
		return { notices: [], done: finish.promise };
	});
	const running = approvedOp(f);
	approveOp(f, service, running)();
	const signal = await called.promise;
	let closed = false;
	const closing = service.close().then(() => {
		closed = true;
	});
	expect(signal.aborted).toBe(true);
	await turn();
	expect(closed).toBe(false);
	finish.resolve(refused("EXPORT_STOPPED"));
	await closing;
	expect(events(f).at(-1)).toMatchObject({
		action: "admin.data.export.failed",
		refs: { operation: running.id },
	});
});
