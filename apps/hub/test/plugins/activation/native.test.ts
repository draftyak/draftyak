import { existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	AdminAcceptContext,
	AdminAcceptedFacts,
} from "../../../src/identity/challenges-admin.ts";
import { systemClock } from "../../../src/kernel/clock.ts";
import type { HubSession } from "../../../src/lifecycle/session.ts";
import {
	activePluginInstance,
	type PluginActivations,
	type PluginApprovals,
} from "../../../src/plugins/activation/index.ts";
import {
	type NativePluginActivationsOptions,
	openNativePluginActivations,
} from "../../../src/plugins/activation/native.ts";
import type { PluginRelease } from "../../../src/plugins/activation/release.ts";
import type { PluginHostHandler } from "../../../src/plugins/supervisor/index.ts";
import {
	bootstrap,
	device,
	type NativeFixture,
	type TestDevice,
} from "../../authz/native-fixture.ts";
import {
	closeSessionTransport,
	type SessionFixture,
	sessionFixture,
	sessionTransport,
} from "../../lifecycle/session-helpers.ts";
import { isAlive, recordingHost, until } from "../supervisor-helpers.ts";
import {
	acceptedFacts,
	ask,
	madeReady,
	plugin,
	request,
	settled,
	signedRelease,
} from "./helpers.ts";

const release = vi.hoisted(() => ({
	/** Stands in for the signed release that only the packaged app has. */
	signed: undefined as ((session: unknown) => Promise<PluginRelease>) | undefined,
}));
vi.mock("../../../src/plugins/activation/release.ts", async (original) => {
	const actual = await original<typeof import("../../../src/plugins/activation/release.ts")>();
	return {
		...actual,
		openNativePluginRelease: (session: unknown) =>
			(release.signed ?? actual.openNativePluginRelease)(session),
	};
});

const gmail = plugin();
const facts = new WeakMap<object, AdminAcceptedFacts>();
const approvals: PluginApprovals = {
	consume(context) {
		const found = facts.get(context);
		if (!found) throw new Error("DYTEST unknown approval");
		return found;
	},
};
const host = recordingHost() as unknown as PluginHostHandler;
const switchedOff = (): void => {};
const surfaceReplaced = (): void => {};
const options: NativePluginActivationsOptions = { host, approvals, switchedOff, surfaceReplaced };

const signed = (session: unknown): Promise<PluginRelease> => signedRelease(session, gmail);

let hub: SessionFixture;
const transports: NativeFixture[] = [];
beforeEach(() => {
	hub = sessionFixture("draftyak-plugin-activation-");
});
afterEach(async () => {
	release.signed = undefined;
	for (const transport of transports.splice(0)) await closeSessionTransport(transport);
	await hub.remove();
});

/** The hub's own session; the first one also gets an owner and the owner's device. */
async function open(
	known?: TestDevice,
): Promise<{ session: HubSession; transport: NativeFixture; owner: TestDevice }> {
	const masterKey = hub.key();
	const session = await hub.open({
		masterKey,
		bundles: [{ id: gmail.id, package: { ...gmail.bundle.lock } }],
	});
	const transport = await sessionTransport(session, masterKey, hub.folder);
	transports.push(transport);
	const owner = known ? await device(transport, known) : await bootstrap(transport);
	return { session, transport, owner };
}
const data = (): string => path.join(hub.folder, "plugin-data");
const active = (session: HubSession) =>
	session.store.read((sql) => activePluginInstance(sql, gmail.id));

async function switchOn(
	service: PluginActivations,
	transport: NativeFixture,
	owner: TestDevice,
): Promise<void> {
	await madeReady(service);
	const candidate = await service.stage(gmail.id, gmail.version);
	const review = await service.open(owner.peer, request(candidate));
	await service.prepare(owner.peer, review.id);
	const context = Object.freeze({}) as unknown as AdminAcceptContext;
	facts.set(context, acceptedFacts(transport, systemClock, review, owner));
	service.write((scope) => service.apply(scope, context));
}

describe("a session's plugin activations", { concurrent: false }, () => {
	it("aren't opened for an app release that doesn't sign what its plugins answer", async () => {
		const { session } = await open();
		for (let attempt = 0; attempt < 2; attempt++)
			expect(await settled(openNativePluginActivations(session, options))).toEqual({
				code: "unavailable",
			});
		expect(existsSync(data())).toBe(false);
		expect((await session.plugins()).get(gmail.id)).toBeUndefined();
	});

	it("are opened once, and only with the same services", async () => {
		const { session } = await open();
		release.signed = () => Promise.reject(new Error("DYTEST not yet"));
		expect(await settled(openNativePluginActivations(session, options))).toEqual({
			code: "unavailable",
		});
		release.signed = signed;
		const [one, two] = await Promise.all([
			openNativePluginActivations(session, options),
			openNativePluginActivations(session, { ...options }),
		]);
		expect(one === two).toBe(true);
		expect(Object.isFrozen(one)).toBe(true);
		for (const other of [
			{ host, switchedOff, surfaceReplaced },
			{ host, approvals, switchedOff },
			{ ...options, host: { ...host } },
			{ ...options, approvals: { ...approvals } },
			{ ...options, switchedOff: () => {} },
			{ ...options, surfaceReplaced: () => {} },
			undefined,
		])
			expect(
				await settled(
					openNativePluginActivations(session, other as NativePluginActivationsOptions),
				),
			).toEqual({ code: "unavailable" });
		expect(await openNativePluginActivations(session, options)).toBe(one);
		const folder = lstatSync(data());
		expect(folder.isDirectory()).toBe(true);
		if (process.platform !== "win32") expect(folder.mode & 0o777).toBe(0o700);
	});

	it.each(["a file", "a link"])(
		"refuse %s where the plugins' data folder belongs",
		async (kind) => {
			const { session } = await open();
			release.signed = signed;
			if (kind === "a file") writeFileSync(data(), "DYTEST");
			else {
				const elsewhere = path.join(hub.scratch(), "elsewhere");
				mkdirSync(elsewhere);
				symlinkSync(elsewhere, data(), "junction");
			}
			expect(await settled(openNativePluginActivations(session, options))).toEqual({
				code: "unavailable",
			});
		},
	);

	it("are only for the hub's own open session", async () => {
		const { session } = await open();
		release.signed = signed;
		const service = await openNativePluginActivations(session, options);
		for (const other of [undefined, null, {}, { ...session }, new Proxy(session, {})])
			expect(await settled(openNativePluginActivations(other, options))).toEqual({
				code: "unavailable",
			});
		await session.close();
		expect(await settled(openNativePluginActivations(session, options))).toEqual({
			code: "unavailable",
		});
		expect(await settled(service.start(gmail.id))).toEqual({ code: "unavailable" });
	});

	it("make the release's plugins ready by themselves, and again after a switch-off", async () => {
		const { session, transport, owner } = await open();
		release.signed = signed;
		// What it is told can fail; the plugin is offered again all the same.
		const told = vi.fn(() => {
			throw new Error("DYTEST not now");
		});
		const service = await openNativePluginActivations(session, { ...options, switchedOff: told });
		const registry = await session.plugins();
		const waits = () => registry.findCandidate(gmail.id, gmail.version) !== undefined;
		await madeReady(service);
		expect(waits()).toBe(true);
		expect(told).not.toHaveBeenCalled();

		await switchOn(service, transport, owner);
		await madeReady(service);
		expect(waits()).toBe(false);
		service.write((scope) => service.disable(scope, gmail.id, 1));
		expect(told).toHaveBeenCalledOnce();
		expect(waits()).toBe(false);
		await madeReady(service);
		expect(waits()).toBe(true);
	});

	it("keep a plugin off while what is told of its switch-off answers with a promise", async () => {
		const { session, transport, owner } = await open();
		release.signed = signed;
		const told = vi.fn((): unknown => Promise.resolve());
		const service = await openNativePluginActivations(session, {
			...options,
			switchedOff: told as () => void,
		});
		await switchOn(service, transport, owner);
		service.write((scope) => service.disable(scope, gmail.id, 1));
		await madeReady(service);
		const asked = request(await service.stage(gmail.id, gmail.version));
		expect(await settled(service.open(owner.peer, asked))).toEqual({ code: "unsettled" });
		told.mockReturnValue(undefined);
		expect(await service.open(owner.peer, asked)).toMatchObject({
			subject: { intent: "re-enable" },
		});
	});

	it("let the session close while a plugin is unpacked, and go on at the next start", async () => {
		const reached = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		release.signed = async (session) => {
			const { archive, ...rest } = await signed(session);
			return {
				...rest,
				async archive(...wanted) {
					reached.resolve();
					await released.promise;
					return archive(...wanted);
				},
			};
		};
		const first = await open();
		await openNativePluginActivations(first.session, options);
		await reached.promise;
		await closeSessionTransport(first.transport);
		const closing = first.session.close();
		released.resolve();
		await closing;

		release.signed = signed;
		const next = await open(first.owner);
		await madeReady(await openNativePluginActivations(next.session, options));
		const registry = await next.session.plugins();
		expect(registry.findCandidate(gmail.id, gmail.version)).toBeDefined();
	});

	it("keep an installed plugin over a restart, and end its processes with the session", async () => {
		release.signed = signed;
		const first = await open();
		const service = await openNativePluginActivations(first.session, options);
		await switchOn(service, first.transport, first.owner);
		const instance = active(first.session);
		expect(instance).toMatchObject({ generation: 1 });
		const running = await service.start(gmail.id);
		await closeSessionTransport(first.transport);
		await first.session.close();
		expect(running.revoked).toBe(true);

		const next = await open(first.owner);
		expect(active(next.session)).toEqual(instance);
		const again = await openNativePluginActivations(next.session, options);
		const activation = await again.start(gmail.id);
		const { pid } = await ask(activation, gmail, { do: "facts" });
		expect(isAlive(pid as number)).toBe(true);
		await next.session.close();
		expect(activation.revoked).toBe(true);
		await until(() => !isAlive(pid as number));
	});
});
