import type { HubMode } from "@draftyak/protocol/hub-runtime";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { InstanceLookup } from "../../src/ai/instances/lookup.ts";
import type { NewAiInstance } from "../../src/ai/instances/store.ts";
import { openNativeDeviceApi } from "../../src/api/device/context.ts";
import { createNativeApiRouter, type NativeApiRouter } from "../../src/api/router.ts";
import { revokePinScope } from "../../src/authz/scopes.ts";
import { advanceEpochForRestore } from "../../src/identity/devices.ts";
import type { HubStateAsk } from "../../src/kernel/composition.ts";
import { newId } from "../../src/kernel/ids.ts";
import { type HubSession, nativeAiInstances } from "../../src/lifecycle/session.ts";
import { hosted, signedIn } from "../ai-providers/instances-fixture.ts";
import {
	bootstrap,
	device,
	idOf,
	type NativeFixture,
	owner,
	PIN,
	type TestDevice,
} from "../authz/native-fixture.ts";
import { addNote, type NoteModule, noteModule, notes } from "../lifecycle/composition-helpers.ts";
import { moduleBundle, pins, signInModule } from "../lifecycle/module-plugin-helpers.ts";
import {
	closeSessionTransport,
	nativeBinding,
	type SessionFixture,
	sessionFixture,
	sessionTransport,
} from "../lifecycle/session-helpers.ts";
import { confirm, http, pair, reply } from "../m4-device-routes/standings.ts";
import { bundle } from "../plugins/installer-fixtures.ts";

const KNOWN = newId();
const statePath = (instance: string = KNOWN): string => `/api/v1/ai/instances/${instance}/state`;
const lookup: InstanceLookup = (instance) =>
	instance === KNOWN ? { name: "DYTEST instance", auth: null } : undefined;
const failure = (code: unknown): Error => Object.assign(new Error("DYTEST-PRIVATE"), { code });
const refused = (status: number, code: string) => ({ status, body: `{"code":"${code}"}` });
const UNAVAILABLE = refused(503, "UNAVAILABLE");
const FORBIDDEN = refused(403, "FORBIDDEN");
const NOT_FOUND = refused(404, "NOT_FOUND");

let touched = 0;
/** Stands for code of the module that the hub must not run. */
const touch = (): never => {
	touched++;
	throw new Error("DYTEST-PRIVATE touched");
};
const trapped = <T extends object>(target: T): T =>
	new Proxy(target, new Proxy({}, { get: touch }));

interface StateModule {
	readonly module: NoteModule;
	/** Every question the module got. */
	readonly asked: HubStateAsk[];
	/** How it answers the next one. */
	show(ask: HubStateAsk): unknown;
}
function stateModule(files: SessionFixture): StateModule {
	const asked: HubStateAsk[] = [];
	const state: StateModule = {
		asked,
		show: () => ({}),
		module: noteModule(files, {
			answer: (composed) => ({
				...composed,
				readState(ask: HubStateAsk) {
					asked.push(ask);
					return state.show(ask);
				},
			}),
		}),
	};
	return state;
}

interface Hub extends StateModule {
	readonly files: SessionFixture;
	readonly session: HubSession;
	readonly native: NativeFixture;
	/** The app that runs this hub. */
	readonly desktop: TestDevice;
}
const hubs: Hub[] = [];
async function openHub(): Promise<Hub> {
	const files = sessionFixture("draftyak-instance-state-");
	const state = stateModule(files);
	const key = files.key();
	const session = await files.open({
		masterKey: key,
		composition: state.module.composition,
		instanceLookup: lookup,
	});
	const native = await sessionTransport(session, key, files.folder);
	const hub = Object.assign(state, { files, session, native, desktop: await bootstrap(native) });
	hubs.push(hub);
	return hub;
}
afterAll(async () => {
	for (const { native, files } of hubs) {
		await closeSessionTransport(native);
		await files.remove();
	}
});

function get(router: NativeApiRouter, { peer }: TestDevice, path = statePath()) {
	const response = router.dispatch(peer, "GET", path, undefined);
	expect(Object.isFrozen(response)).toBe(true);
	return { status: response.status, body: Buffer.from(response.body).toString() };
}

let hub: Hub;
let api: NativeApiRouter;
let cli: TestDevice;
beforeAll(async () => {
	// The first pairing window loads the whole hub, which mustn't count against one test's time.
	await import("../../src/index.ts");
	hub = await openHub();
	cli = await pair(hub.session, hub.native, hub.desktop);
	await confirm(hub.native, hub.desktop, cli, "cli");
	api = createNativeApiRouter(hub.session, undefined, undefined, "sidecar");
}, 120_000);
beforeEach(() => {
	touched = 0;
	hub.asked.length = 0;
	hub.show = () => ({});
});

describe("what the module answers", () => {
	it("leaves as canonical JSON of its data", () => {
		hub.show = () =>
			Object.freeze({
				z: -0,
				nested: Object.freeze({ b: Object.freeze([true, null, "\u00e9", 1.5, {}]), a: "" }),
				a: Object.assign(Object.create(null), { toJSON: "text" }),
			});
		expect(get(api, hub.desktop)).toEqual({
			status: 200,
			body: '{"a":{"toJSON":"text"},"nested":{"a":"","b":[true,null,"\u00e9",1.5,{}]},"z":0}',
		});
	});

	it("is asked for with the device's record, the instance and the hub's mode", async () => {
		const other = await openHub();
		// After a restore the old app can only come back as any other device does.
		const former = other.desktop;
		other.session.store.write((tx) => {
			tx.run("DELETE FROM main.approval_pins WHERE user_id=?", [owner(other.native)]);
			advanceEpochForRestore(other.session.devices, tx);
		});
		const desktop = await bootstrap(other.native);
		await confirm(other.native, desktop, former, "desktop");
		const phone = await pair(other.session, other.native, desktop);
		await confirm(other.native, desktop, phone, "mobile");
		const modes: HubMode[] = ["sidecar", "service"];
		for (const mode of modes) {
			const router = createNativeApiRouter(other.session, undefined, undefined, mode);
			for (const [client, admin, ownApp] of [
				[desktop, true, true],
				[former, true, false],
				[phone, false, false],
			] as const) {
				other.show = ({ caller }) => ({ caller: { ...caller } });
				const caller = { kind: "device", admin, ownApp };
				expect(get(router, client)).toEqual({
					status: 200,
					body: `{"caller":{"admin":${admin},"kind":"device","ownApp":${ownApp}}}`,
				});
				const ask = other.asked.pop();
				expect(ask).toEqual({ instance: KNOWN, caller, mode });
				expect([ask, ask?.caller].every(Object.isFrozen)).toBe(true);
				expect(other.asked).toEqual([]);
			}
		}
	});

	it("may come from the store, since the module runs outside a store callback", () => {
		hub.show = () => {
			addNote(hub.session, "DYTEST asked");
			return { notes: [...hub.session.store.read(notes)] };
		};
		expect(get(api, cli)).toEqual({ status: 200, body: '{"notes":["DYTEST asked"]}' });
	});

	it("may take 4,096 bytes and no more", () => {
		for (const [text, status] of [
			["x".repeat(4088), 200],
			["x".repeat(4089), 503],
			[`${"\u20ac".repeat(1362)}xx`, 200],
			["\u20ac".repeat(1363), 503],
		] as const) {
			hub.show = () => ({ a: text });
			const answer = get(api, hub.desktop);
			expect(answer).toEqual(status === 200 ? { status, body: `{"a":"${text}"}` } : UNAVAILABLE);
		}
	});

	it.each<[string, () => unknown]>([
		["nothing", () => undefined],
		["null", () => null],
		["a text", () => "DYTEST"],
		["a list", () => [1]],
		["a function", () => touch],
		["a promise", () => Promise.resolve({})],
		["a promise that rejects", () => Promise.reject(new Error("DYTEST-PRIVATE"))],
		["a proxy", () => trapped({})],
		["a proxy of a list", () => trapped([])],
		["a proxy inside", () => ({ list: [trapped({})] })],
		["a getter", () => Object.defineProperty({}, "a", { get: touch, enumerable: true })],
		[
			"a getter in a list",
			() => ({ list: Object.defineProperty([1], 0, { get: touch, enumerable: true }) }),
		],
		["a toJSON of its own", () => ({ toJSON: touch })],
		["an inherited toJSON", () => Object.create({ toJSON: touch })],
		["an instance of a class", () => new (class Example {})()],
		["a date", () => ({ at: new Date(0) })],
		["bytes", () => ({ bytes: Buffer.from("DYTEST") })],
		["a symbol", () => ({ [Symbol("DYTEST")]: 1 })],
		["a hidden member", () => Object.defineProperty({}, "a", { value: 1 })],
		["an undefined member", () => ({ a: undefined })],
		["a number without a JSON form", () => ({ a: Number.NaN })],
		["a bigint", () => ({ a: 1n })],
		["half a character", () => ({ a: String.fromCharCode(0xd800) })],
		["a list with a hole", () => ({ list: new Array(2) })],
		["a list with a named member", () => ({ list: Object.assign([1], { a: 1 }) })],
		[
			"a cycle",
			() => {
				const state: Record<string, unknown> = {};
				state.a = { b: [state] };
				return state;
			},
		],
		[
			"a list that holds itself many times",
			() => {
				const list: unknown[] = [];
				for (let index = 0; index < 500; index++) list.push(list);
				return { list };
			},
		],
		["a very long text", () => ({ a: "x".repeat(10_000_000) })],
		["a very long list", () => ({ a: new Array(1_000_000).fill(0) })],
	])("is not sent if it is %s", (_name, answer) => {
		hub.show = answer;
		expect(get(api, hub.desktop)).toEqual(UNAVAILABLE);
		expect(hub.asked).toHaveLength(1);
		expect(touched).toBe(0);
	});
});

describe("what the module refuses", () => {
	it("keeps its three codes, and answers 404 for an instance it doesn't find", () => {
		for (const [code, answer] of [
			["FORBIDDEN", FORBIDDEN],
			["NOT_FOUND", NOT_FOUND],
			["UNAVAILABLE", UNAVAILABLE],
		] as const) {
			hub.show = () => {
				throw failure(code);
			};
			for (const client of [hub.desktop, cli]) expect(get(api, client)).toEqual(answer);
		}
		hub.show = ({ instance }) => {
			const found = hub.module.contexts[0]?.lookup(instance);
			if (!found) throw failure("NOT_FOUND");
			return { name: found.name };
		};
		expect(get(api, cli)).toEqual({ status: 200, body: '{"name":"DYTEST instance"}' });
		expect(get(api, cli, statePath(newId()))).toEqual(NOT_FOUND);
	});

	it.each<[string, () => unknown]>([
		["nothing", () => undefined],
		["a text", () => "FORBIDDEN"],
		["an object that is no error", () => ({ code: "FORBIDDEN" })],
		["an error without a code", () => new Error("DYTEST-PRIVATE")],
		["a code of the hub's own", () => failure("INVALID_REQUEST")],
		["a code that is no text", () => failure(["NOT_FOUND"])],
		["a getter for its code", () => Object.defineProperty(new Error(), "code", { get: touch })],
		["a proxy", () => trapped(failure("FORBIDDEN"))],
	])("is unavailable if it throws %s", (_name, thrown) => {
		hub.show = () => {
			throw thrown();
		};
		expect(get(api, hub.desktop)).toEqual(UNAVAILABLE);
		expect(hub.asked).toHaveLength(1);
		expect(touched).toBe(0);
	});
});

describe("the instances of the hub's store", () => {
	const create = (session: HubSession, native: NativeFixture, input: NewAiInstance): string => {
		const { records } = nativeAiInstances(session);
		return session.store.write((tx) => records.create(tx, owner(native), input)).id;
	};

	it("are shown by the module that signs them in, and the others by nobody", async () => {
		const files = sessionFixture("draftyak-instance-state-");
		const asked: string[] = [];
		const module: NoteModule = signInModule(files, {
			answer: (composed) => ({
				...composed,
				readState({ instance }: HubStateAsk) {
					asked.push(instance);
					return { name: module.contexts[0]?.lookup(instance)?.name };
				},
			}),
		});
		const plan = moduleBundle("1.0.0"),
			messages = bundle("ai-messages-api");
		const key = files.key();
		const session = await files.open({
			masterKey: key,
			composition: module.composition,
			bundles: pins(plan, messages),
		});
		const native = await sessionTransport(session, key, files.folder);
		try {
			const desktop = await bootstrap(native);
			const router = createNativeApiRouter(session, undefined, undefined, "sidecar");
			const own = create(session, native, signedIn()),
				keyed = create(session, native, hosted());
			const state = (id: string) => get(router, desktop, statePath(id));
			const others = (): void => {
				for (const other of [keyed, newId()]) expect(state(other)).toEqual(NOT_FOUND);
			};
			// Until the plugins are open, the hub can't say what the module may see of its instance.
			expect(state(own)).toEqual(UNAVAILABLE);
			others();
			const registry = await session.plugins();
			for (const { id, archive } of [plan, messages])
				await registry.stageBundled(id, "1.0.0", archive, 0);
			others();
			expect(asked).toEqual([]);
			expect(state(own)).toEqual({ status: 200, body: '{"name":"DYTEST plan"}' });
			expect(asked).toEqual([own]);
			await nativeAiInstances(session).remove(owner(native), own, () => undefined);
			expect(state(own)).toEqual(NOT_FOUND);
			expect(asked).toEqual([own]);
		} finally {
			await closeSessionTransport(native);
			await files.remove();
		}
	});

	it("are shown by nobody on a hub without a module", async () => {
		const files = sessionFixture("draftyak-instance-state-");
		const key = files.key();
		const session = await files.open({ masterKey: key });
		const native = await sessionTransport(session, key, files.folder);
		try {
			const desktop = await bootstrap(native);
			const router = createNativeApiRouter(session, undefined, undefined, "sidecar");
			const id = create(session, native, hosted());
			expect(get(router, desktop, statePath(id))).toEqual(NOT_FOUND);
		} finally {
			await closeSessionTransport(native);
			await files.remove();
		}
	});
});

describe("the request", () => {
	it("is refused before the module is asked unless it reads one instance", () => {
		const { peer } = hub.desktop;
		const send = (method: string, path: string, body?: Uint8Array) => {
			const response = api.dispatch(peer, method, path, body);
			return { status: response.status, body: Buffer.from(response.body).toString() };
		};
		for (const method of ["POST", "PUT", "DELETE", "HEAD", "get", ""])
			expect(send(method, statePath()), method).toEqual(refused(400, "INVALID_REQUEST"));
		for (const body of [new Uint8Array(), Buffer.from("{}")])
			expect(send("GET", statePath(), body)).toEqual(refused(400, "INVALID_REQUEST"));
		for (const id of [KNOWN.toLowerCase(), KNOWN.slice(1), `${KNOWN}0`, `8${KNOWN.slice(1)}`, "%"])
			expect(send("GET", statePath(id)), id).toEqual(refused(400, "INVALID_REQUEST"));
		for (const path of [
			`${statePath()}?`,
			`${statePath()}?mode=service`,
			`${statePath()}/`,
			`${statePath()}#`,
			`${statePath()}s`,
			`/api/v1/ai/instances/${KNOWN}`,
			`/api/v1/ai/instances/${KNOWN}/${KNOWN}/state`,
			"/api/v1/ai/instances//state",
			`/api/v1${statePath()}`,
		])
			expect(send("GET", path), path).toEqual(NOT_FOUND);
		expect(hub.asked).toEqual([]);
	});

	it("is refused for a device that may not read, whatever the module would answer", async () => {
		const unknown = await device(hub.native);
		const waiting = await pair(hub.session, hub.native, hub.desktop);
		const forged = { peer: Object.freeze({}) } as unknown as TestDevice;
		for (const client of [unknown, waiting, forged, { peer: trapped({}) } as TestDevice])
			expect(get(api, client)).toEqual(FORBIDDEN);
		expect(hub.asked).toEqual([]);
		expect(touched).toBe(0);
	});

	it("finds nothing on a hub without a module, for devices that may read", async () => {
		const files = sessionFixture("draftyak-instance-state-");
		const key = files.key();
		const session = await files.open({ masterKey: key, instanceLookup: lookup });
		const native = await sessionTransport(session, key, files.folder);
		try {
			const desktop = await bootstrap(native);
			for (const mode of ["sidecar", undefined] as const) {
				const router = createNativeApiRouter(session, undefined, undefined, mode);
				expect(get(router, desktop)).toEqual(NOT_FOUND);
				expect(get(router, await device(native))).toEqual(FORBIDDEN);
			}
		} finally {
			await closeSessionTransport(native);
			await files.remove();
		}
	});

	it("is unavailable on a hub that wasn't told its mode", () => {
		expect(get(createNativeApiRouter(hub.session), hub.desktop)).toEqual(UNAVAILABLE);
		expect(hub.asked).toEqual([]);
	});
});

describe("a change while the module answers", () => {
	const answers: readonly (() => unknown)[] = [
		() => ({ state: "DYTEST-PRIVATE" }),
		() => [],
		() => {
			throw failure("NOT_FOUND");
		},
	];

	it("refuses a device that is revoked by then", async () => {
		const { session, native, desktop } = hub;
		for (const answer of answers) {
			const lost = await pair(session, native, desktop);
			await confirm(native, desktop, lost, "mobile");
			const id = idOf(lost);
			const proof = await native.pins.verify(owner(native), PIN, revokePinScope(id));
			hub.show = () => {
				session.store.write((tx) =>
					session.devices.revoke(tx, id, { kind: "device", id: idOf(desktop), proof }),
				);
				return answer();
			};
			expect(get(api, lost)).toEqual(FORBIDDEN);
			hub.show = () => ({});
			expect(get(api, lost)).toEqual(FORBIDDEN);
			expect(get(api, desktop)).toEqual({ status: 200, body: "{}" });
		}
	});

	it("drops what was meant for an administrator once the device is none", async () => {
		const { session, native, desktop } = hub;
		const second = await pair(session, native, desktop);
		await confirm(native, desktop, second, "desktop");
		const demote = (): void => {
			session.store.write((tx) =>
				tx.run("UPDATE main.devices SET capabilities=1 WHERE id=?", [idOf(second)]),
			);
		};
		hub.show = ({ caller }) => {
			demote();
			return { caller: { ...caller } };
		};
		expect(get(api, second)).toEqual(UNAVAILABLE);
		expect(get(api, second)).toEqual({
			status: 200,
			body: '{"caller":{"admin":false,"kind":"device","ownApp":false}}',
		});
	});

	it("answers nothing once the devices are locked", async () => {
		for (const answer of answers) {
			const own = await openHub();
			const router = createNativeApiRouter(own.session, undefined, undefined, "sidecar");
			own.show = () => {
				own.session.devices.lock();
				return answer();
			};
			for (const _ask of [1, 2]) expect(get(router, own.desktop)).toEqual(UNAVAILABLE);
			expect(own.asked).toHaveLength(1);
		}
	});

	it("answers nothing once the session closes", async () => {
		for (const answer of answers) {
			const own = await openHub();
			const router = createNativeApiRouter(own.session, undefined, undefined, "sidecar");
			let closed: Promise<void> | undefined;
			own.show = () => {
				closed = own.session.close();
				return answer();
			};
			for (const _ask of [1, 2]) expect(get(router, own.desktop)).toEqual(UNAVAILABLE);
			await closed;
			expect(get(router, own.desktop)).toEqual(UNAVAILABLE);
			expect(own.asked).toHaveLength(1);
			expect(() => createNativeApiRouter(own.session, undefined, undefined, "sidecar")).toThrow();
		}
	});
});

it("reaches two devices over the hub's listener, each with its own rights", async () => {
	const own = await openHub();
	const { files, desktop } = own;
	const phone = await pair(own.session, own.native, desktop);
	await confirm(own.native, desktop, phone, "mobile");
	const unknown = await device(own.native);
	await closeSessionTransport(own.native);
	await own.session.close();
	const state = stateModule(files);
	const context = await openNativeDeviceApi(
		{
			folder: files.folder,
			nativeBinding,
			masterKey: files.key(),
			composition: state.module.composition,
			instanceLookup: lookup,
		},
		Object.freeze({ testUpstreams: false, runtimeMode: "service" }),
	);
	try {
		const { port } = context.endpoint;
		const send = (client: TestDevice, target = statePath(), method = "GET", body = "") =>
			reply(port, client, http(port, method, target, [], body));
		const text = (status: string, body: string) => ({ status, body });
		state.show = ({ caller, mode }) => ({ mode, caller: { ...caller } });
		expect(await Promise.all([send(desktop), send(phone)])).toEqual(
			[true, false].map((is) =>
				text("200", `{"caller":{"admin":${is},"kind":"device","ownApp":${is}},"mode":"service"}`),
			),
		);
		state.asked.length = 0;
		expect(await send(unknown)).toEqual(text("403", '{"code":"FORBIDDEN"}'));
		expect(await send(phone, `${statePath()}?a=1`)).toEqual(text("404", '{"code":"NOT_FOUND"}'));
		expect(await send(phone, statePath("DYTEST"))).toEqual(
			text("400", '{"code":"INVALID_REQUEST"}'),
		);
		for (const [method, body] of [
			["POST", ""],
			["GET", "{}"],
		] as const)
			expect((await send(phone, statePath(), method, body)).status, method).toBe("400");
		expect(state.asked).toEqual([]);
		state.show = () => ({ a: "x".repeat(4088) });
		expect(await send(phone)).toEqual(text("200", `{"a":"${"x".repeat(4088)}"}`));
		state.show = () => {
			throw failure("NOT_FOUND");
		};
		expect(await send(phone)).toEqual(text("404", '{"code":"NOT_FOUND"}'));
	} finally {
		await context.close();
	}
});
