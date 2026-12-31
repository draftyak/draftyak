import { writeFileSync } from "node:fs";
import path from "node:path";
import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { Migrator } from "kysely/migration";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beforeRemove } from "../../src/ai/instances/lifecycle.ts";
import type { InstanceLookup } from "../../src/ai/instances/lookup.ts";
import {
	type AdminOpHandler,
	type AdminOpResult,
	type AdminOps,
	runCliAdminOp,
} from "../../src/authz/admin-ops.ts";
import {
	CredentialKindRegistry,
	findProfileCredentialKind,
} from "../../src/credentials/registry.ts";
import { systemClock, type TimerClock } from "../../src/kernel/clock.ts";
import type {
	HubApprovalWindow,
	HubComposed,
	HubComposition,
	HubCompositionContext,
	HubReviewPorts,
	HubStateAsk,
} from "../../src/kernel/composition.ts";
import { admitDataFolder } from "../../src/kernel/data-directory.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { MasterKey } from "../../src/kernel/master-key.ts";
import { type HubSession, HubSessionError } from "../../src/lifecycle/session.ts";
import type { HubSessionComposition } from "../../src/lifecycle/session-composition.ts";
import {
	builtinRegistrations,
	createBuiltinAiProfileRegistry,
} from "../../src/plugins/broker/ai/index.ts";
import { HUB_DENIED_PORTS } from "../../src/plugins/broker/network/index.ts";
import type { ProviderHttpBroker } from "../../src/plugins/broker/provider-http.ts";
import type { GuardedProviderBroker } from "../../src/plugins/broker/provider-production.ts";
import * as native from "../authz/native-fixture.ts";
import {
	deferred,
	example,
	exampleKind,
	exampleKinds,
	exampleValue,
	keyValue,
	provider,
} from "../credentials/helpers.ts";
import { blockNativeClose } from "../extensions/helpers.ts";
import { addNote, type NoteHooks, noteModule, notes } from "./composition-helpers.ts";
import {
	closeSessionTransport,
	configureModule,
	expectErased,
	expectLocked,
	expectUsable,
	nativeBinding,
	refusal,
	type SessionFixture,
	sessionFixture,
	sessionTransport,
} from "./session-helpers.ts";

const faults = vi.hoisted(() => ({ lostFolder: false }));
vi.mock("../../src/kernel/data-directory.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/kernel/data-directory.ts")>();
	return {
		...actual,
		admitDataFolder: (...args: Parameters<typeof actual.admitDataFolder>) => {
			const admission = actual.admitDataFolder(...args);
			return Object.freeze({
				...admission,
				assertHeld() {
					if (faults.lostFolder) throw new Error("DYTEST-PRIVATE-LOST-FOLDER");
					admission.assertHeld();
				},
			});
		},
	};
});

let f: SessionFixture;
beforeEach(() => {
	faults.lostFolder = false;
	f = sessionFixture();
});
afterEach(() => f.remove());

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const services = (session: HubSession): HubSessionComposition => {
	if (!session.composition) throw new Error("DYTEST no composition");
	return session.composition;
};
const only = (contexts: readonly HubCompositionContext[]): HubCompositionContext => {
	expect(contexts).toHaveLength(1);
	return contexts[0] as HubCompositionContext;
};
/** The folder's lock as another process meets it. */
const lockHeld = (): boolean => {
	try {
		admitDataFolder(f.folder, { nativeBinding }).release();
		return false;
	} catch (error) {
		expect(error).toMatchObject({ code: "DATA_DIR_LOCKED" });
		return true;
	}
};
// The admitted kind whose request still takes any ids, because it has no review subject yet.
const ANY_IDS = "security.key-rotate";
const runOp = (adminOps: AdminOps): Promise<AdminOpResult> =>
	runCliAdminOp(adminOps, { kind: ANY_IDS, ids: [newId()], pin: native.PIN });
/** The one profile that no plugin of the hub's own has. */
const FREE: AiProfile = "responses-plan-v1";
const add = (kinds: CredentialKindRegistry, ...profiles: readonly AiProfile[]): void =>
	kinds.registerCredentialKind("example-kind", exampleKind(profiles).registration);
/** A session with an owner and a PIN, so that its operations run. */
const owned = async (composition: HubComposition): Promise<HubSession> => {
	const key = f.key();
	const session = await f.open({ masterKey: key, composition });
	const transport = await sessionTransport(session, key, f.folder);
	try {
		await native.bootstrap(transport);
	} finally {
		await closeSessionTransport(transport);
	}
	return session;
};
/** The system clock with some waits replaced, and every wait it was asked for. */
const timedClock = (
	replace: (ms: number) => Promise<void> | undefined,
): { readonly clock: TimerClock; readonly waits: number[] } => {
	const waits: number[] = [];
	const after = (ms: number, signal?: AbortSignal): Promise<void> => {
		waits.push(ms);
		return replace(ms) ?? systemClock.after(ms, signal);
	};
	return { clock: Object.freeze({ ...systemClock, after }), waits };
};

describe("opening", () => {
	it("composes the module over the migrated store, under the folder's lock", async () => {
		const seen: unknown[] = [];
		const lookup: InstanceLookup = () => ({ name: "DYTEST instance", auth: null });
		const module = noteModule(f, {
			compose(context) {
				seen.push(
					context.store.read((db) => db.get("SELECT name FROM _migrations_gmailcredentials")),
					lockHeld(),
				);
				addNote(context, "DYTEST first");
			},
		});
		const session = await f.open({
			clock: systemClock,
			composition: module.composition,
			instanceLookup: lookup,
		});
		expect(seen).toEqual([{ name: "0001_credentials" }, true]);
		expect(session.store.read(notes)).toEqual(["DYTEST first"]);

		const context = only(module.contexts);
		expect(Object.getPrototypeOf(context)).toBe(Object.prototype);
		expect(Object.isFrozen(context)).toBe(true);
		expect(Object.getOwnPropertyDescriptors(context)).toEqual(
			Object.fromEntries(
				Object.entries({
					store: session.store,
					audit: session.audit,
					clock: systemClock,
					egressPolicy: {
						deniedAddresses: [],
						deniedPorts: [...HUB_DENIED_PORTS],
						allowLocal: false,
					},
					vault: services(session).vault,
					lookup,
					adminOps: services(session).adminOps.registry,
					lifecycle: {
						registerBeforeRemove: expect.any(Function),
						registerInstanceHosts: expect.any(Function),
					},
				}).map(([name, value]) => [
					name,
					{ value, enumerable: true, writable: false, configurable: false },
				]),
			),
		);
		expect(context.store).toBe(session.store);
		expect(context.audit).toBe(session.audit);
		expect(context.vault).toBe(services(session).vault);
		expect(context.adminOps).toBe(services(session).adminOps.registry);
		await session.close();
	});

	it("needs the module's schema again to open a store that holds its tables", async () => {
		const first = noteModule(f, { compose: (context) => addNote(context, "DYTEST kept") });
		await (await f.open({ composition: first.composition })).close();
		expect((await refusal(f.open())).code).toBe("STORE_UNAVAILABLE");
		const second = noteModule(f);
		const session = await f.open({ composition: second.composition });
		expect(session.store.read(notes)).toEqual(["DYTEST kept"]);
		expect(only(second.contexts).lookup(newId())).toBeUndefined();
	});

	it("never composes for a folder that another session or process holds", async () => {
		const module = noteModule(f);
		const open = await f.open();
		expect("composition" in open).toBe(false);
		expect((await refusal(f.open({ composition: module.composition }))).code).toBe(
			"SESSION_ACTIVE",
		);
		await open.close();
		const held = admitDataFolder(f.folder, { nativeBinding });
		try {
			expect((await refusal(f.open({ composition: module.composition }))).code).toBe(
				"SESSION_ACTIVE",
			);
		} finally {
			held.release();
		}
		expect(module.contexts).toEqual([]);
	});

	it("hands out what the module answered, on the module's own object and without its close", async () => {
		class Composed implements HubComposed {
			readonly registry = createBuiltinAiProfileRegistry();
			readonly guarded = {} as GuardedProviderBroker;
			readonly inners: ProviderHttpBroker[] = [];
			readonly #calls = new Set<object>();
			readonly wrap = (inner: ProviderHttpBroker): GuardedProviderBroker => {
				this.inners.push(inner);
				return this.guarded;
			};
			beginCall(...options: Parameters<HubComposed["beginCall"]>): object {
				const call = Object.freeze({ options });
				this.#calls.add(call);
				return call;
			}
			closeCall(call: object): void {
				if (!this.#calls.delete(call)) throw new Error("DYTEST unknown call");
			}
			approvalWindow(ports: HubReviewPorts): HubApprovalWindow {
				return {
					subjects: {
						"data.export": (ids, { device }) => ({ ids, device, facts: ports.device(device) }),
					},
					authorization: (id, device) => ({
						status: 200,
						body: { id, device, mode: ports.mode, registry: this.registry },
					}),
				};
			}
			readState(ask: HubStateAsk): object {
				return { ask, registry: this.registry };
			}
			async close(): Promise<void> {}
		}
		const composed = new Composed();
		const module = noteModule(f, { answer: () => composed });
		const known = newId();
		const composition = services(
			await f.open({
				composition: module.composition,
				instanceLookup: (id) =>
					id === known ? { name: "DYTEST instance", auth: null } : undefined,
			}),
		);
		expect(Object.keys(composition)).toEqual([
			"registry",
			"wrap",
			"beginCall",
			"closeCall",
			"approvalWindow",
			"readState",
			"vault",
			"adminOps",
			"lifecycle",
		]);
		expect(Object.isFrozen(composition)).toBe(true);
		expect(composition.registry).toBe(composed.registry);
		const inner = {} as ProviderHttpBroker;
		expect(composition.wrap(inner)).toBe(composed.guarded);
		expect(composed.inners).toEqual([inner]);
		const options = {
			instance: newId(),
			operation: "ai_probe",
			signal: AbortSignal.timeout(1_000),
		} as const;
		const call = composition.beginCall(options);
		expect(call).toEqual({ options: [options] });
		composition.closeCall(call);
		expect(() => composition.closeCall(call)).toThrow("DYTEST unknown call");

		const { registry } = composed,
			mode = "sidecar",
			id = newId(),
			device = newId();
		const window = composition.approvalWindow({ mode, device: () => undefined });
		expect(Object.keys(window.subjects)).toEqual(["data.export"]);
		expect([window, window.subjects].every(Object.isFrozen)).toBe(true);
		expect(window.subjects["data.export"]?.([id], { device })).toEqual({
			ids: [id],
			device,
			facts: undefined,
		});
		expect(window.authorization(id, device)).toEqual({
			status: 200,
			body: { id, device, mode, registry },
		});
		const ask = { instance: known, caller: { kind: "session" }, mode } as const;
		expect(composition.readState(ask)).toEqual({ ask, registry });
		expect(() => composition.readState({ ...ask, instance: newId() })).toThrow(
			expect.objectContaining({ code: "NOT_FOUND" }),
		);
	});

	it.each([
		["before", true],
		["while", false],
	])("keeps a credential kind added %s the module is composed", async (_name, early) => {
		const kinds = new CredentialKindRegistry();
		if (early) add(kinds, FREE);
		const { composition } = noteModule(f, {
			credentialKinds: kinds,
			compose() {
				if (!early) add(kinds, FREE);
			},
		});
		const session = await f.open({ composition });
		expect(findProfileCredentialKind(kinds, FREE)?.kind).toBe("example-kind");
		const { vault } = services(session);
		session.store.write((tx) => vault.createInTransaction(tx, example(), exampleValue()));
	});

	it("takes no credential kind once the module is composed", async () => {
		const kinds = new CredentialKindRegistry();
		// The registry is the module's own object: a close it adds must not leave it open.
		Object.defineProperty(kinds, "close", { value: () => undefined });
		await f.open({ composition: noteModule(f, { credentialKinds: kinds }).composition });
		for (const profile of [FREE, "messages-api-v1"] as const) {
			expect(() => add(kinds, profile)).toThrow("Credential kind registration refused");
			expect(findProfileCredentialKind(kinds, profile)).toBeUndefined();
		}
	});

	it("gives each session a registrar and an operation registry of its own", async () => {
		const other = sessionFixture("draftyak-session-other-");
		const hooks = (name: string): NoteHooks => ({
			compose({ adminOps, lifecycle }) {
				adminOps.registerAdminOp("data.export", unused);
				lifecycle.registerBeforeRemove("example-kind", () => name);
				lifecycle.registerInstanceHosts("example-kind", () => [`${name}.example`]);
			},
		});
		const unused: AdminOpHandler = async () => {
			throw new Error("DYTEST unused");
		};
		try {
			const sessions = await Promise.all([
				f.open({ composition: noteModule(f, hooks("first")).composition }),
				other.open({ composition: noteModule(other, hooks("second")).composition }),
			]);
			const instance = newId();
			const told = sessions.map(async (session) => {
				const { lifecycle } = services(session);
				const { instanceHosts } = await lifecycle.destinationData(instance, []);
				return [await lifecycle.beforeRemove(instance), instanceHosts];
			});
			expect(await Promise.all(told)).toEqual([
				[["first"], ["first.example"]],
				[["second"], ["second.example"]],
			]);
			expect(await beforeRemove(instance)).toEqual([]);
		} finally {
			await other.remove();
		}
	});
});

describe("a module that fails to compose", () => {
	const fault = new Error("DYTEST-PRIVATE-COMPOSE");
	const trap = {
		getPrototypeOf(): never {
			throw fault;
		},
	};
	const expectNothingOpen = async (
		key: MasterKey,
		{ store, audit, adminOps, vault }: HubCompositionContext,
	): Promise<void> => {
		expectErased(key);
		expect(lockHeld()).toBe(false);
		expect(() => store.read(notes)).toThrow("unavailable");
		expect(() => audit.verify({ get: () => undefined, all: () => [] })).toThrow("Audit is locked");
		expect(() => adminOps.registerAdminOp("data.export", async () => expect.unreachable())).toThrow(
			"closed",
		);
		await expect(
			vault.withCredential(newId(), example(), { requestClass: "read" }, async () => "used"),
		).rejects.toThrow("Credential unavailable");
	};
	it.each<[string, NoteHooks, number]>([
		["rejects", { compose: () => Promise.reject(fault) }, 0],
		[
			"rejects with the hub's own error",
			{ compose: () => Promise.reject(new HubSessionError("UNLOCK_REFUSED")) },
			0,
		],
		["rejects with a trap", { compose: () => Promise.reject(new Proxy({}, trap)) }, 0],
		["answers nothing", { answer: () => undefined }, 0],
		["answers without a close", { answer: ({ close: _, ...rest }) => rest }, 0],
		["answers without a wrapper", { answer: ({ wrap: _, ...rest }) => rest }, 1],
		["answers a registry that is no object", { answer: (all) => ({ ...all, registry: "all" }) }, 1],
		[
			"answers an accessor",
			{ answer: (all) => Object.defineProperty(all, "wrap", { get: () => () => undefined }) },
			1,
		],
	])("closes the hub and refuses the open when it %s", async (_name, hooks, closes) => {
		const alive: unknown[] = [];
		const module = noteModule(f, {
			...hooks,
			close: ({ store }) => alive.push(store.read(notes)),
		});
		const key = f.key();
		const error = await refusal(f.open({ masterKey: key, composition: module.composition }));
		expect(error).toMatchObject({
			code: "COMPOSITION_UNAVAILABLE",
			message: "COMPOSITION_UNAVAILABLE",
		});
		expect(Object.hasOwn(error, "cause")).toBe(false);
		expect(alive).toEqual(Array(closes).fill([]));
		await expectNothingOpen(key, only(module.contexts));
		const session = await f.open({ composition: noteModule(f).composition });
		expect(session.store.read(notes)).toEqual([]);
	});

	it.each(builtinRegistrations.map(({ profile }) => profile))(
		"closes the hub and refuses the open when it has a credential kind for the hub's own %s",
		async (profile) => {
			for (const early of [true, false]) {
				const kinds = new CredentialKindRegistry();
				if (early) add(kinds, profile);
				const module = noteModule(f, {
					credentialKinds: kinds,
					compose() {
						if (!early) add(kinds, FREE, profile);
					},
				});
				const key = f.key();
				const error = await refusal(f.open({ masterKey: key, composition: module.composition }));
				expect(error.code).toBe("COMPOSITION_UNAVAILABLE");
				expect(module.closes).toHaveLength(1);
				await expectNothingOpen(key, only(module.contexts));
			}
		},
	);

	it("closes the hub and refuses the open when it takes longer than ten seconds", async () => {
		const passed = deferred<void>();
		const { clock, waits } = timedClock((ms) => (ms === 10_000 ? passed.promise : undefined));
		const { kinds } = exampleKinds("example-kind", [FREE]);
		const module = noteModule(f, {
			credentialKinds: kinds,
			compose() {
				passed.resolve();
				return new Promise(() => undefined);
			},
		});
		const key = f.key(),
			{ composition } = module;
		const error = await refusal(f.open({ clock, masterKey: key, composition }));
		expect(error.code).toBe("COMPOSITION_UNAVAILABLE");
		expect(waits).toEqual([10_000]);
		expect(() =>
			kinds.registerCredentialKind("late-kind", exampleKind(["messages-api-v1"]).registration),
		).toThrow("Credential kind registration refused");
		await expectNothingOpen(key, only(module.contexts));
	});

	it("waits for a migration that it left running before it refuses the open", async () => {
		const { migrateToLatest } = Migrator.prototype;
		const lent: HubCompositionContext[] = [];
		let migrated: Promise<string[]> | undefined;
		const composition: HubComposition = Object.freeze({
			...noteModule(f).composition,
			async compose(context: HubCompositionContext) {
				lent.push(context);
				const slow = vi.spyOn(Migrator.prototype, "migrateToLatest");
				slow.mockImplementation(async function (this: Migrator) {
					await systemClock.after(150);
					return migrateToLatest.call(this);
				});
				migrated = context.store.migrate("notes");
				slow.mockRestore();
				throw fault;
			},
		});
		const key = f.key();
		const error = await refusal(f.open({ masterKey: key, composition }));
		expect(error.code).toBe("COMPOSITION_UNAVAILABLE");
		await expectNothingOpen(key, only(lent));
		expect(await migrated).toEqual([]);
	});

	it("is never composed when its own schema can't be migrated", async () => {
		const module = noteModule(f);
		writeFileSync(
			path.join(module.composition.entry.migrations, "0002_broken.sql"),
			"DYTEST-PRIVATE;",
		);
		const key = f.key();
		const error = await refusal(f.open({ masterKey: key, composition: module.composition }));
		expect(error.code).toBe("COMPOSITION_UNAVAILABLE");
		expect(module.contexts).toEqual([]);
		expectErased(key);
		expect(lockHeld()).toBe(false);
		const session = await f.open({ composition: noteModule(f).composition });
		expect(session.store.read(notes)).toEqual([]);
	});

	it.each<[string, () => Promise<void>, number]>([
		["within five seconds", () => Promise.resolve(), 50],
		["before the clock fails", () => Promise.reject(fault), 1],
	])("leaves a store that doesn't close %s to the next open", async (_name, wait, tries) => {
		const key = f.key(),
			erased: boolean[] = [];
		const { clock, waits } = timedClock((ms) => {
			if (ms !== 100) return undefined;
			try {
				key.derive("db").fill(0);
				erased.push(false);
			} catch {
				erased.push(true);
			}
			return wait();
		});
		const control = blockNativeClose();
		control.blocked = false;
		const { composition } = noteModule(f, {
			compose() {
				control.blocked = true;
				throw fault;
			},
		});
		try {
			const error = await refusal(f.open({ clock, masterKey: key, composition }));
			expect(error.code).toBe("COMPOSITION_UNAVAILABLE");
			expect(waits).toEqual([10_000, ...Array(tries).fill(100)]);
			expect(erased).toEqual(Array(tries).fill(true));
			expect((await refusal(f.open())).code).toBe("STORE_UNAVAILABLE");
			control.blocked = false;
			await f.open({ composition: noteModule(f).composition });
		} finally {
			control.restore();
		}
	});

	it("is never composed when the folder is lost while the extensions start", async () => {
		configureModule(f, "example", 'registry.log.info("example.started");');
		const module = noteModule(f);
		const log = (): void => {
			faults.lostFolder = true;
		};
		const error = await refusal(f.open({ log, composition: module.composition }));
		expect(error.code).toBe("COMPOSITION_UNAVAILABLE");
		expect(module.contexts).toEqual([]);
	});

	it("closes a composed module when the folder is lost before the open ends", async () => {
		const alive: unknown[] = [],
			owner = example();
		const module = noteModule(f, {
			credentialKinds: exampleKinds("example-kind", [FREE]).kinds,
			compose() {
				faults.lostFolder = true;
			},
			close({ store, vault }) {
				alive.push(store.read(notes));
				store.write((tx) => vault.createInTransaction(tx, owner, exampleValue()));
			},
		});
		const key = f.key();
		const error = await refusal(f.open({ masterKey: key, composition: module.composition }));
		expect(error.code).toBe("COMPOSITION_UNAVAILABLE");
		expect(String(error)).not.toContain("DYTEST-PRIVATE");
		expect(alive).toEqual([[]]);
		faults.lostFolder = false;
		await expectNothingOpen(key, only(module.contexts));
		const next = await f.open({ composition: noteModule(f).composition });
		next.store.read((db) => next.audit.verify(db));
		expect(next.store.read((db) => db.get("SELECT owner_id FROM main.credentials"))).toEqual({
			owner_id: owner.ownerId,
		});
	});
});

describe("closing", () => {
	it("keeps the store, audit key and master key until the module has closed", async () => {
		const ending = deferred<void>(),
			owner = example();
		const module = noteModule(f, {
			credentialKinds: exampleKinds("example-kind", [FREE]).kinds,
			async close(context) {
				await ending.promise;
				addNote(context, "DYTEST last");
				context.store.write((tx) => context.vault.createInTransaction(tx, owner, exampleValue()));
			},
		});
		const key = f.key();
		const session = await f.open({ masterKey: key, composition: module.composition });
		let closed = false;
		const closing = session.close().then(() => {
			closed = true;
		});
		expect(() => session.devices.currentState()).toThrow("UNAVAILABLE");
		expect(() => session.identity.tlsPrivateKey()).toThrow("Hub is locked");
		await turn();
		expect(closed).toBe(false);
		expect((await refusal(f.open())).code).toBe("SESSION_ACTIVE");
		expect(lockHeld()).toBe(true);
		expectUsable(key);
		session.store.read((db) => session.audit.verify(db));

		ending.resolve();
		await closing;
		expect(only(module.closes)).toBe(only(module.contexts));
		await expectLocked(session);
		expectErased(key);
		expect(lockHeld()).toBe(false);

		const next = await f.open({ composition: noteModule(f).composition });
		next.store.read((db) => next.audit.verify(db));
		expect(next.store.read(notes)).toEqual(["DYTEST last"]);
		expect(next.store.read((db) => db.get("SELECT owner_id FROM main.credentials"))).toEqual({
			owner_id: owner.ownerId,
		});
	});

	it("closes the store although the module's close fails, and closes the module once", async () => {
		const module = noteModule(f, {
			close() {
				throw new Error("DYTEST-PRIVATE-CLOSE");
			},
		});
		const key = f.key();
		const session = await f.open({ masterKey: key, composition: module.composition });
		const control = blockNativeClose();
		try {
			expect((await refusal(session.close())).code).toBe("CLOSE_INCOMPLETE");
			expect((await refusal(f.open())).code).toBe("SESSION_ACTIVE");
			control.blocked = false;
			await session.close();
		} finally {
			control.restore();
		}
		expect(module.closes).toHaveLength(1);
		await expectLocked(session);
		expectErased(key);
		expect(lockHeld()).toBe(false);
	});

	it("ends a credential use that is still running", async () => {
		const session = await f.open({ composition: noteModule(f).composition });
		const { vault } = services(session),
			owner = provider(),
			reference = session.store.write((tx) => vault.createInTransaction(tx, owner, keyValue()));
		const started = deferred<AbortSignal>();
		const use = vault.withCredential(
			reference,
			owner,
			{ requestClass: "read" },
			(_value, { signal }) => {
				started.resolve(signal);
				return new Promise<never>(() => undefined);
			},
		);
		const ended = expect(use).rejects.toThrow("Credential unavailable");
		const signal = await started.promise;
		expect(signal.aborted).toBe(false);
		await session.close();
		expect(signal.aborted).toBe(true);
		await ended;
	});

	it("lets the module write its last changes when the close starts inside a store callback", async () => {
		const module = noteModule(f, { close: (context) => addNote(context, "DYTEST last") });
		const session = await f.open({ composition: module.composition });
		const { closed } = session.store.read(() => ({ closed: session.close() }));
		await closed;
		const next = await f.open({ composition: noteModule(f).composition });
		expect(next.store.read(notes)).toEqual(["DYTEST last"]);
	});

	it("starts no module code once it begins, and lets a call in progress end", async () => {
		const ending = deferred<void>(),
			ran: string[] = [];
		const module = noteModule(f, {
			compose({ lifecycle }) {
				lifecycle.registerBeforeRemove("example-kind", () => void ran.push("beforeRemove"));
				lifecycle.registerInstanceHosts("example-kind", () => [`${ran.push("hosts")}.example`]);
			},
			answer: (composed) => ({
				...composed,
				wrap: () => ran.push("wrap"),
				beginCall: () => ({ call: ran.push("beginCall") }),
				closeCall: () => ran.push("closeCall"),
				approvalWindow: () => ({
					subjects: { "data.export": () => ({ subject: ran.push("subject") }) },
					authorization: () => ({ status: ran.push("authorization"), body: {} }),
				}),
				readState: () => ({ state: ran.push("readState") }),
			}),
			close: () => ending.promise,
		});
		const session = await f.open({ composition: module.composition });
		const { wrap, beginCall, closeCall, approvalWindow, readState, lifecycle } = services(session);
		const instance = newId();
		const options = {
			instance,
			operation: "ai_probe",
			signal: AbortSignal.timeout(1_000),
		} as const;
		const call = beginCall(options);
		const ports: HubReviewPorts = { mode: "sidecar", device: () => undefined };
		const window = approvalWindow(ports);
		const refused = "Composed module refused";
		const expectRefused = async (): Promise<void> => {
			expect(() => wrap({} as ProviderHttpBroker)).toThrow(refused);
			expect(() => beginCall(options)).toThrow(refused);
			expect(() => approvalWindow(ports)).toThrow(refused);
			expect(() => window.subjects["data.export"]?.([instance], { device: instance })).toThrow(
				refused,
			);
			expect(() => window.authorization(instance, instance)).toThrow(refused);
			expect(() => readState({ instance, caller: { kind: "session" }, mode: "sidecar" })).toThrow(
				refused,
			);
			await expect(lifecycle.beforeRemove(instance)).rejects.toThrow(refused);
			await expect(lifecycle.destinationData(instance, [])).rejects.toThrow(refused);
		};
		const closing = session.close();
		await expectRefused();
		closeCall(call);
		expect(ran).toEqual(["beginCall", "closeCall"]);
		ending.resolve();
		await closing;
		await expectRefused();
		closeCall(call);
		expect(ran).toEqual(["beginCall", "closeCall"]);
	});

	it("cancels a running operation before the module closes, with the store free for its last write", async () => {
		const running = deferred<void>(),
			ended = deferred<void>();
		const module = noteModule(f, {
			compose(context) {
				context.adminOps.registerAdminOp(ANY_IDS, async (_op, { signal }) => {
					const { promise, resolve } = Promise.withResolvers<AdminOpResult>();
					signal.addEventListener("abort", () => {
						addNote(context, "DYTEST stopped");
						resolve({ ok: false, code: "STOPPED", notices: [] });
						ended.resolve();
					});
					running.resolve();
					return { notices: [], done: promise };
				});
			},
			async close(context) {
				await ended.promise;
				addNote(context, "DYTEST last");
			},
		});
		const session = await owned(module.composition);
		const result = runOp(services(session).adminOps);
		await running.promise;
		const { closed } = session.store.read(() => ({ closed: session.close() }));
		await closed;
		expect(await result).toEqual({ ok: false, code: "STOPPED", notices: [] });
		const next = await f.open({ composition: noteModule(f).composition });
		expect(next.store.read(notes)).toEqual(["DYTEST stopped", "DYTEST last"]);
	});

	it("stops a running operation and waits for it before the store closes", async () => {
		const running = deferred<void>();
		const module = noteModule(f, {
			compose(context) {
				context.adminOps.registerAdminOp(ANY_IDS, async (_op, { signal }) => {
					const { promise, resolve } = Promise.withResolvers<AdminOpResult>();
					signal.addEventListener("abort", () =>
						setImmediate(() => {
							addNote(context, "DYTEST stopped");
							resolve({ ok: false, code: "STOPPED", notices: [] });
						}),
					);
					running.resolve();
					return { notices: [], done: promise };
				});
			},
		});
		const session = await owned(module.composition);
		const { adminOps } = services(session);
		const result = runOp(adminOps);
		await running.promise;
		await session.close();
		expect(await result).toEqual({ ok: false, code: "STOPPED", notices: [] });
		expect(await runOp(adminOps)).toEqual({ ok: false, code: "UNAVAILABLE", notices: [] });
		const next = await f.open({ composition: noteModule(f).composition });
		expect(next.store.read(notes)).toEqual(["DYTEST stopped"]);
	});
});
