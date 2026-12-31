import type { OperationRequest } from "@draftyak/protocol/device-api";
import type { ConfirmationPreset } from "@draftyak/protocol/entities/device";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminOpResult } from "../../src/authz/admin-ops.ts";
import type { NativeApprovalPorts } from "../../src/identity/native-account-approvals.ts";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { MadeUpModule, ModuleHooks } from "./module-fixture.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
const { count, envelope, fixture, misSigned, refusal, refusalOf, refused, row, SAS } = await import(
	"./fixture.ts"
);
const { native, serviceFixture } = await import("./service-fixture.ts");
const { ACTION, finished, KIND, madeUpModule, subjectOf } = await import("./module-fixture.ts");
const { ChallengeError, ChallengeService } = await import("../../src/identity/challenges.ts");
const { createRegisteredAdminOperations } = await import(
	"../../src/identity/pending-admin/registered.ts"
);
const { newId } = await import("../../src/kernel/ids.ts");
const { checkChallenge } = await import("@draftyak/protocol/device-api");
const { jcsSha256 } = await import("@draftyak/protocol/hash");

const fixtures: Pick<ServiceFixture, "close">[] = [];
afterEach(async () => {
	for (const f of fixtures.splice(0)) await f.close();
});

interface Made {
	readonly f: ServiceFixture;
	readonly module: MadeUpModule;
	readonly service: PendingAdminService;
}
const PORTS: NativeApprovalPorts = { mode: "sidecar", pairConfirmSas: () => SAS };
async function setup(hooks: ModuleHooks = {}, ports: NativeApprovalPorts = PORTS): Promise<Made> {
	let module: MadeUpModule | undefined;
	const f = await serviceFixture(undefined, (files) => {
		module = madeUpModule(files, hooks);
		return module.composition;
	});
	fixtures.push(f);
	if (!module) throw new Error("DYTEST module missing");
	return { f, module, service: f.create(ports) };
}
const asks = (instance: string = newId()): OperationRequest => ({ kind: KIND, ids: [instance] });
const signed = (service: PendingAdminService, id: string, device: TestDevice, pin?: string) =>
	envelope(service.challenge(device.peer, { kind: "admin.v1", id }), device, pin);
/** Another device of the owner, confirmed by the first one. */
async function confirmed({ f, service }: Made, preset: ConfirmationPreset): Promise<TestDevice> {
	const candidate = await f.candidate();
	const ids = [native.idOf(candidate)] as const;
	const { id } = service.open(f.device.peer, { kind: "pair-confirm", ids, preset });
	const challenge = service.challenge(f.device.peer, { kind: "pair-confirm.v1", id });
	await service.accept(f.device.peer, "pair-confirm.v1", envelope(challenge, f.device));
	return candidate;
}
/** The module's operations alone, without the pending records that check the same again. */
const issuer = ({ session, native: { authorizer }, clock }: ServiceFixture) =>
	createRegisteredAdminOperations({ session, authorizer, clock, mode: "sidecar" });
interface AuditRow {
	readonly action: string;
	readonly actor: { readonly kind: string; readonly id: string | null };
	readonly refs: Readonly<Record<string, string>>;
}
/** What the audit chain holds about one operation, oldest first. */
const history = (f: ServiceFixture, id: string): AuditRow[] =>
	f
		.auditLog()
		.split("\n")
		.filter((line) => line.includes(id))
		.map((line) => JSON.parse(line) as AuditRow)
		.map(({ action, actor, refs }) => ({ action, actor, refs }));
const ended = (f: ServiceFixture, id: string, end: "completed" | "failed") =>
	vi.waitFor(() =>
		expect(history(f, id).at(-1)).toEqual({
			action: `${ACTION}.${end}`,
			actor: { kind: "hub", id: null },
			refs: { operation: id },
		}),
	);

describe("an operation that a composed module registered", () => {
	it("is shown, approved and run once, only after its approval is on disk", async () => {
		const found: unknown[] = [];
		const made = await setup({
			subject(ids, _asked, { store }) {
				// A builder may use the store, so no transaction of the hub's is open.
				store.write((tx) => tx.run("INSERT INTO main.notes(body) VALUES('DYTEST built')"));
				return subjectOf(ids[0]);
			},
			run({ id }, _signal, { store }) {
				store.write((tx) => tx.run("INSERT INTO main.notes(body) VALUES('DYTEST ran')"));
				found.push(row(made.f, id)?.consumed_at, history(made.f, id).at(-1)?.action);
				return finished();
			},
		});
		const { f, module, service } = made;
		const device = native.idOf(f.device);
		const instance = newId();
		expect(module.ports.map(({ mode }) => mode)).toEqual(["sidecar"]);
		expect(module.ports[0]?.device(device)).toMatchObject({ deviceId: device, window: "sidecar" });
		expect(module.ports[0]?.device(newId())).toBeUndefined();

		const { id } = service.open(f.device.peer, asks(instance));
		expect(module.asked).toEqual([["subject", [instance], { device }]]);
		f.time.mono += 500.75;
		const wanted = { kind: "admin.v1", id } as const;
		const review = service.review(f.device.peer, id);
		expect(review).toEqual({
			id,
			kind: KIND,
			digest: jcsSha256(subjectOf(instance)),
			subject: subjectOf(instance),
			expiresAt: f.time.wall + 120_000,
			remainingMs: 119_499,
		});
		const challenge = service.challenge(f.device.peer, wanted);
		const { hid } = f.session.identity;
		expect(checkChallenge(challenge, review, wanted, { hub: hid, device })).toBe(true);
		expect(module.ops).toEqual([]);

		const given = envelope(challenge, f.device);
		f.time.wall += 25;
		expect(await service.accept(f.device.peer, "admin.v1", given)).toEqual(wanted);
		const approval = { device, approvedAt: f.time.wall, subject: subjectOf(instance) };
		expect(module.ops).toEqual([{ id, kind: KIND, ids: [instance], approval }]);
		const [op] = module.ops;
		for (const part of [op, op?.ids, op?.approval, op?.approval?.subject])
			expect(Object.isFrozen(part)).toBe(true);
		expect(found).toEqual([f.time.wall, `${ACTION}.approved`]);
		await ended(f, id, "completed");
		expect(history(f, id)[0]).toEqual({
			action: `${ACTION}.approved`,
			actor: { kind: "device", id: device },
			refs: { operation: id, target: instance },
		});

		const again = await refusalOf(service.accept(f.device.peer, "admin.v1", given));
		expect(again.wire).toBe("CHALLENGE_INVALID");
		expect(refusal(() => service.review(f.device.peer, id))).toEqual(refused("STALE"));
		expect(refusal(() => service.challenge(f.device.peer, wanted))).toEqual(refused("STALE"));
		expect(module.ops).toHaveLength(1);
		// The module was asked once; what it said then is what was approved.
		expect(module.asked).toHaveLength(1);
		for (const secret of [native.PIN, given.signature, "dytest-owner@example.invalid"])
			expect(f.auditLog()).not.toContain(secret);
	});

	it("runs exactly when its approval committed", async () => {
		const { f, module, service } = await setup();
		let samples = 0,
			late = Number.POSITIVE_INFINITY;
		// The clock jumps past the operation's time at one sample of the approval after another.
		Object.defineProperty(f.time, "mono", { get: () => (++samples >= late ? 200_000 : 1_000) });
		const outcomes = new Set<boolean>();
		for (let sample = 1; sample <= 14; sample++) {
			const { id } = service.open(f.device.peer, asks());
			const given = signed(service, id, f.device);
			[samples, late] = [0, sample];
			const accepted = await service.accept(f.device.peer, "admin.v1", given).then(
				() => true,
				() => false,
			);
			late = Number.POSITIVE_INFINITY;
			expect(module.ops.some((op) => op.id === id)).toBe(accepted);
			expect(typeof row(f, id)?.consumed_at === "number").toBe(accepted);
			expect(history(f, id).some(({ action }) => action.endsWith(".approved"))).toBe(accepted);
			outcomes.add(accepted);
		}
		expect(outcomes).toEqual(new Set([true, false]));
	});

	it("needs the owner's PIN and signature for each approval, within two minutes", async () => {
		const { f, module, service } = await setup();
		const { id } = service.open(f.device.peer, asks());
		for (const [work, wire] of [
			[() => signed(service, id, f.device, "111111"), "PIN_INVALID"],
			[() => misSigned(signed(service, id, f.device)), "SIGNATURE_INVALID"],
		] as const) {
			const given = work();
			expect((await refusalOf(service.accept(f.device.peer, "admin.v1", given))).wire).toBe(wire);
			// A refused challenge is spent, whatever comes with it next.
			const retry = { ...given, pin: native.PIN };
			expect((await refusalOf(service.accept(f.device.peer, "admin.v1", retry))).wire).toBe(
				"CHALLENGE_INVALID",
			);
		}
		const earlier = signed(service, id, f.device);
		const later = signed(service, id, f.device);
		expect((await refusalOf(service.accept(f.device.peer, "admin.v1", earlier))).wire).toBe(
			"CHALLENGE_INVALID",
		);
		const { id: other } = service.open(f.device.peer, asks());
		f.time.mono += 120_001;
		expect(refusal(() => service.review(f.device.peer, id))).toEqual(refused("STALE"));
		expect((await refusalOf(service.accept(f.device.peer, "admin.v1", later))).wire).toBe(
			"CHALLENGE_INVALID",
		);
		expect(refusal(() => signed(service, other, f.device))).toEqual(refused("STALE"));
		expect(module.ops).toEqual([]);
		expect(count(f, "pending_admin_operations WHERE consumed_at IS NOT NULL")).toBe(0);
	});

	it("belongs to the device that asked for it", async () => {
		const made = await setup({
			authorization: (id, device) => ({ status: 200, body: { id, device } }),
		});
		const { f, module, service } = made;
		const second = await confirmed(made, "desktop");
		const phone = await confirmed(made, "mobile");
		const [first, instance] = [newId(), newId()];
		const { id } = service.open(f.device.peer, asks(first));
		const { id: own } = service.open(second.peer, asks(instance));
		const given = signed(service, id, f.device);
		const notFound = refused("NOT_FOUND");
		expect(refusal(() => service.review(second.peer, id))).toEqual(notFound);
		expect(refusal(() => signed(service, id, second))).toEqual(notFound);
		expect((await refusalOf(service.accept(second.peer, "admin.v1", given))).wire).toBe(
			"CHALLENGE_INVALID",
		);
		expect(refusal(() => service.open(phone.peer, asks())).wire).toBe("FORBIDDEN");
		expect(module.ops).toEqual([]);

		await service.accept(second.peer, "admin.v1", signed(service, own, second));
		await service.accept(f.device.peer, "admin.v1", given);
		expect(module.ops.map((op) => [op.id, op.ids[0], op.approval?.device])).toEqual([
			[own, instance, native.idOf(second)],
			[id, first, native.idOf(f.device)],
		]);

		// The module learns who asks, and only a confirmed admin device gets that far.
		for (const device of [f.device, second])
			expect(service.authorization(device.peer, id)).toEqual({
				status: 200,
				body: { id, device: native.idOf(device) },
			});
		expect(refusal(() => service.authorization(phone.peer, id)).wire).toBe("FORBIDDEN");
		const waiting = await f.candidate();
		expect(refusal(() => service.authorization(waiting.peer, id)).wire).toBe("FORBIDDEN");
		expect(module.asked.filter(([call]) => call === "authorization")).toHaveLength(2);
	});
});

describe("a review builder", () => {
	class Refused extends Error {
		readonly code: unknown;
		constructor(code: unknown) {
			super("DYTEST refused");
			this.code = code;
		}
	}
	/** One hub whose module answers each review with what the test sets. */
	async function answering() {
		let answer: () => unknown = () => undefined;
		const made = await setup({ subject: () => answer() });
		const { f, module, service } = made;
		const instance = newId();
		return {
			...made,
			instance,
			/** The refusal of one request, which must leave nothing behind. */
			refusedWith(work: () => unknown) {
				answer = work;
				const before = module.asked.length;
				const got = refusal(() => service.open(f.device.peer, asks(instance)));
				expect(module.asked).toHaveLength(before + 1);
				expect(count(f, "pending_admin_operations")).toBe(0);
				return got;
			},
		};
	}

	it("refuses an operation with its own code, and the hub keeps no record", async () => {
		const { f, refusedWith } = await answering();
		const before = f.auditLog();
		for (const code of ["NOT_FOUND", "FORBIDDEN", "UNAVAILABLE"])
			expect(
				refusedWith(() => {
					throw new Refused(code);
				}),
			).toEqual(refused(code));
		expect(f.auditLog()).toBe(before);
	});

	it("gets no other word through, whatever it throws", async () => {
		const { refusedWith } = await answering();
		const trap = vi.fn(() => "NOT_FOUND");
		const strange: unknown[] = [
			undefined,
			null,
			0,
			"NOT_FOUND",
			Symbol("DYTEST"),
			() => "NOT_FOUND",
			new Error("NOT_FOUND"),
			new Refused("PIN_INVALID"),
			new Refused("STALE"),
			new Refused("not_found"),
			new Refused(["NOT_FOUND"]),
			new ChallengeError("KIND_UNAVAILABLE"),
			Object.create({ code: "NOT_FOUND" }),
			Object.defineProperty(new Error("DYTEST"), "code", { get: trap }),
			new Proxy({ code: "NOT_FOUND" }, { get: trap, getOwnPropertyDescriptor: trap as never }),
			Promise.resolve({ code: "NOT_FOUND" }),
		];
		for (const [index, thrown] of strange.entries())
			expect(
				refusedWith(() => {
					throw thrown;
				}),
				String(index),
			).toEqual(refused("UNAVAILABLE"));
		expect(trap).not.toHaveBeenCalled();
	});

	it("is never waited for", async () => {
		const { instance, refusedWith } = await answering();
		const trap = vi.fn();
		for (const work of [
			() => new Promise(() => {}),
			async () => subjectOf(instance),
			// Nobody else would see this rejection, and it would end the process.
			async () => {
				throw new Refused("NOT_FOUND");
			},
			// biome-ignore lint/suspicious/noThenProperty: a then accessor the hub must refuse, not adopt.
			() => Object.defineProperty({ ...subjectOf(instance) }, "then", { get: trap }),
		])
			expect(refusedWith(work)).toEqual(refused("UNAVAILABLE"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(trap).not.toHaveBeenCalled();
	});

	it("shows nothing that its kind's contract doesn't know or that names another target", async () => {
		const { instance, refusedWith } = await answering();
		const trap = vi.fn(() => instance);
		const subject = subjectOf(instance);
		const { account: _account, ...incomplete } = subject;
		for (const [index, shown] of [
			undefined,
			null,
			"DYTEST",
			[subject],
			{},
			incomplete,
			{ ...subject, note: "DYTEST" },
			{ ...subject, account: 1.5 },
			{ ...subject, name: "DYTEST\u0000" },
			subjectOf(newId()),
			Object.defineProperty({ ...subject }, "instance", { enumerable: true, get: trap }),
			new Proxy(subject, { get: trap, ownKeys: trap as never }),
			new (class {
				readonly instance = instance;
			})(),
		].entries())
			expect(
				refusedWith(() => shown),
				String(index),
			).toEqual(refused("UNAVAILABLE"));
		expect(trap).not.toHaveBeenCalled();
	});

	it("can't change its answer afterwards", async () => {
		const kept: Record<string, unknown>[] = [];
		const { f, module, service } = await setup({
			subject(ids) {
				kept.push(subjectOf(ids[0]));
				return kept[0];
			},
		});
		const instance = newId();
		const { id } = service.open(f.device.peer, asks(instance));
		const change = (name: string): unknown => Object.assign(kept[0] ?? {}, { name, extra: true });
		change("DYTEST other");
		const { subject, digest } = service.review(f.device.peer, id);
		expect([subject, digest]).toEqual([subjectOf(instance), jcsSha256(subjectOf(instance))]);
		const given = signed(service, id, f.device);
		change("DYTEST another");
		await service.accept(f.device.peer, "admin.v1", given);
		expect(module.ops[0]?.approval?.subject).toEqual(subjectOf(instance));
	});
});

describe("what a device may ask for", () => {
	it("is only a kind with both a builder and a handler, and never one of the hub's own", async () => {
		const unavailable = refused("KIND_UNAVAILABLE", "INVALID_REQUEST");
		const other = { kind: "security.key-rotate", ids: [] } as const;
		const { f, module, service } = await setup({ reviews: [KIND], runs: [other.kind] });
		expect(refusal(() => service.open(f.device.peer, asks()))).toEqual(unavailable);
		expect(refusal(() => service.open(f.device.peer, other))).toEqual(unavailable);
		expect(module.asked).toEqual([]);

		for (const kind of [
			"plugin.install",
			"account.connect",
			"account.disconnect",
			"account.mode-full",
			"policy.routing-loosen",
			"security.pin-change",
			"data.backup",
			"account.unknown",
			"pair-confirm",
		]) {
			const hub = await serviceFixture(
				undefined,
				(files) => madeUpModule(files, { reviews: [kind] }).composition,
			);
			fixtures.push(hub);
			expect(
				refusal(() => hub.create(PORTS)),
				kind,
			).toEqual(refused("UNAVAILABLE"));
		}
	});

	it("is no kind whose request wants more than its ids, which the module never sees", async () => {
		const request = {
			kind: "data.export",
			ids: [newId()],
			recipient: `age1${"q".repeat(58)}`,
		} as const;
		const { f, module, service } = await setup({
			reviews: [request.kind],
			runs: [request.kind],
			subject: ([account]) => ({
				scope: "export",
				channel: "email",
				account,
				alias: "dytest",
				address: "dytest-owner@example.invalid",
				recipient: `age1${"p".repeat(58)}`,
			}),
		});
		expect(refusal(() => service.open(f.device.peer, request))).toEqual(
			refused("KIND_UNAVAILABLE", "INVALID_REQUEST"),
		);
		expect(module.asked).toEqual([]);
		expect(count(f, "pending_admin_operations")).toBe(0);
	});

	it("needs a composed module and a known way of running", async () => {
		const unavailable = refused("KIND_UNAVAILABLE", "INVALID_REQUEST");
		const { f, module, service } = await setup({}, {});
		const plain = await serviceFixture();
		fixtures.push(plain);
		for (const [hub, given] of [
			[f, service],
			[plain, plain.create(PORTS)],
		] as const) {
			expect(refusal(() => given.open(hub.device.peer, asks()))).toEqual(unavailable);
			expect(refusal(() => given.authorization(hub.device.peer, newId()))).toEqual(
				refused("NOT_FOUND"),
			);
			expect(refusal(() => given.authorization(hub.device.peer, "../admin"))).toEqual(
				refused("INVALID_REQUEST"),
			);
		}
		expect(module.ports).toEqual([]);
	});
});

describe("what the module answers about an approved operation", () => {
	it("is data with a status of its own, or nothing", async () => {
		let answer: () => unknown = () => undefined;
		const { f, service } = await setup({ authorization: () => answer() });
		const trap = vi.fn();
		const ask = () => service.authorization(f.device.peer, newId());
		const body = { code: "DYTEST_OWN" };
		for (const status of [200, 400, 409, 503]) {
			answer = () => ({ status, body });
			expect(ask()).toEqual({ status, body });
		}
		for (const [index, work] of [
			() => {
				throw Object.assign(new Error("DYTEST"), { code: "NOT_FOUND" });
			},
			() => new Promise(() => {}),
			async () => {
				throw new Error("DYTEST");
			},
			() => null,
			() => "DYTEST",
			() => ({ status: 200 }),
			() => ({ status: 200, body: null }),
			() => ({ status: 200, body: [] }),
			() => ({ status: 200, body: "DYTEST" }),
			() => ({ status: 200, body: { until: new Date() } }),
			() => ({ body }),
			() => ({ status: "200", body }),
			() => ({ status: 204, body }),
			() => ({ status: 302, body }),
			() => ({ status: 101, body }),
			() => ({ status: 600, body }),
			() => ({ status: 200.5, body }),
			() => ({
				status: 200,
				body: Object.defineProperty({}, "url", { enumerable: true, get: trap }),
			}),
			() => new Proxy({ status: 200, body }, { get: trap }),
		].entries()) {
			answer = work;
			expect(refusal(ask), String(index)).toEqual(refused("UNAVAILABLE"));
		}
		expect(trap).not.toHaveBeenCalled();
	});
});

describe("the module's operations by themselves", () => {
	it("keep each one for its device and two minutes", async () => {
		const made = await setup();
		const { f } = made;
		const second = await confirmed(made, "desktop");
		const operations = issuer(f);
		const { peer } = f.device;
		const { id } = operations.open(peer, asks());
		expect(refusal(() => operations.review(second.peer, id))).toEqual(refused("STALE"));
		for (const [wall, mono] of [
			[120_001, 0],
			[0, 120_001],
			[-1, 0],
			[0, -1],
		] as const) {
			f.time.wall += wall;
			f.time.mono += mono;
			expect(
				refusal(() => operations.review(peer, id)),
				`${wall} ${mono}`,
			).toEqual(refused("STALE"));
			f.time.wall -= wall;
			f.time.mono -= mono;
		}
		f.time.wall += 120_000;
		f.time.mono += 120_000;
		expect(operations.review(peer, id)).toMatchObject({ id, remainingMs: 0 });
	});
});

describe("the challenges of these operations", () => {
	it("need this store's own operations and the pending records that hold them", async () => {
		const [f, foreign] = [await fixture(), await fixture()];
		fixtures.push(f, foreign);
		const operationsOf = ({ native: hub, clock }: typeof f) =>
			createRegisteredAdminOperations({
				session: { store: hub.store, devices: hub.registry } as never,
				authorizer: hub.authorizer,
				clock,
				mode: undefined,
			});
		const { store, audit, pins, registry, authorizer, identity } = f.native;
		const { clock, send, records: pending } = f;
		const registered = operationsOf(f);
		const build = (options: object) =>
			new ChallengeService(store, audit, pins, registry, authorizer, {
				identity,
				clock,
				send,
				...options,
			});
		for (const options of [
			{ registered },
			{ registered: Object.freeze({ ...registered }), pending },
			{ registered: operationsOf(foreign), pending },
		])
			expect(refusal(() => build(options))).toEqual(refused("UNAVAILABLE"));
		build({ registered, pending }).lock();
		registered.lock();
		expect(refusal(() => build({ registered, pending }))).toEqual(refused("UNAVAILABLE"));
	});
});

describe("closing in the middle", () => {
	it("opens nothing for a builder that outlives the service", async () => {
		let close: () => unknown = () => undefined;
		const { f, service } = await setup({
			subject(ids) {
				close();
				return subjectOf(ids[0]);
			},
		});
		close = () => void service.close();
		expect(refusal(() => service.open(f.device.peer, asks()))).toEqual(refused("UNAVAILABLE"));
		expect(count(f, "pending_admin_operations")).toBe(0);
	});

	it("forgets every operation once locked, also in the middle of a builder", async () => {
		let during: () => void = () => {};
		const { f } = await setup({
			subject(ids) {
				during();
				return subjectOf(ids[0]);
			},
		});
		const operations = issuer(f);
		const { peer } = f.device;
		const { id } = operations.open(peer, asks());
		expect([operations.owns(id), operations.review(peer, id).id]).toEqual([true, id]);
		during = () => operations.lock();
		for (const work of [
			() => operations.open(peer, asks()),
			() => operations.open(peer, asks()),
			() => operations.review(peer, id),
			() => operations.authorization(peer, id),
			() => operations.write(() => undefined),
		])
			expect(refusal(work)).toEqual(refused("UNAVAILABLE"));
		expect(operations.owns(id)).toBe(false);
	});

	it("runs nothing when the hub locks while the PIN is checked", async () => {
		const { f, module, service } = await setup();
		const { id } = service.open(f.device.peer, asks());
		const work = refusalOf(
			service.accept(f.device.peer, "admin.v1", signed(service, id, f.device)),
		);
		await service.close();
		expect(await work).toEqual(refused("UNAVAILABLE"));
		expect(module.ops).toEqual([]);
		expect(row(f, id)?.consumed_at).toBeNull();
		expect(refusal(() => service.authorization(f.device.peer, id))).toEqual(refused("UNAVAILABLE"));
		// Nothing of the operation passes to a later service of the same session.
		const next = f.create(PORTS);
		expect(refusal(() => next.review(f.device.peer, id))).toEqual(refused("STALE"));
	});

	it("stops a running operation and waits for its end before the store closes", async () => {
		const stopped: unknown[] = [];
		const { f, module, service } = await setup({
			run(_op, signal) {
				const { promise, resolve } = Promise.withResolvers<AdminOpResult>();
				signal.addEventListener("abort", () =>
					setImmediate(() => {
						stopped.push(signal.aborted);
						resolve({ ok: false, code: "STOPPED", notices: [] });
					}),
				);
				return { notices: [], done: promise };
			},
		});
		const { id } = service.open(f.device.peer, asks());
		await service.accept(f.device.peer, "admin.v1", signed(service, id, f.device));
		expect(module.ops).toHaveLength(1);
		// Closing the device's side ends no operation that was approved.
		await service.close();
		expect(stopped).toEqual([]);
		await f.retire();
		expect(stopped).toEqual([true]);
		const later = await f.files.open({ composition: madeUpModule(f.files).composition });
		const log = later.store.read((db) => later.audit.exportVerifiedJsonl(db).jsonl);
		expect(log.split("\n").filter((line) => line.includes(id))).toEqual([
			expect.stringContaining(`${ACTION}.approved`),
			expect.stringContaining(`${ACTION}.failed`),
		]);
	});
});
